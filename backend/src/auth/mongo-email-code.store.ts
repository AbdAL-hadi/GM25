import { BadRequestException, HttpException, Module, ServiceUnavailableException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import type { ClientSession, Db } from "mongodb";
import type { Connection } from "mongoose";
import { getConnectionToken } from "@nestjs/mongoose";
import { ENVIRONMENT } from "../config/configuration.module.js";
import type { MongoRuntimeEnvironment } from "../config/mongo-runtime-environment.js";
import { MongoRuntimeModule } from "../database/mongodb/runtime.module.js";
import { AUTH_CONFIG, authConfiguration, safeReturnPath } from "./auth.config.js";
import { MailService } from "./mail.service.js";
import { hashToken } from "./auth.shared.js";
import {
  EMAIL_CODE_KEY, emailCodeKey, emailCodeBucket, emailCodeMac,
  emailCodePolicy as policy, generateEmailCode,
  maskEmail, matchesEmailCode,
} from "./email-code.crypto.js";
import { takeMongoRateLimit } from "./mongo-rate-limit.js";
import type { MongoUser, MongoSession } from "./mongo-identity.store.js";

type Purpose = "verify" | "reset";
type Limit = {
  bucket: string; windowStartedAt: Date; sends: number; failures: number;
  nextSendAt: Date; pendingId: string | null; activeId: string | null;
};
type Challenge = {
  id: string; bucket: string; userId: string | null; purpose: Purpose;
  sessionHash: string; securityVersion: number; verifier: string;
  state: "pending" | "active" | "failed" | "superseded" | "used";
  failures: number; expiresAt: Date; recipient: string; lang: "ar" | "en"; returnTo: string;
};
type Grant = {
  tokenHash: string; userId: string; sessionHash: string; securityVersion: number;
  expiresAt: Date; consumedAt: Date | null;
};
type Names = { users: string; sessions: string; limits: string; codes: string; grants: string; rateLimits: string };
const defaultNames: Names = {
  users: "auth_users", sessions: "auth_sessions", limits: "auth_email_code_limits",
  codes: "auth_email_codes", grants: "auth_password_reset_grants",
  rateLimits: "operational_rate_limits",
};
const invalid = (code = "EMAIL_CODE_INVALID") => new BadRequestException({ code });

/** Transactional email-code state. Mail delivery is deliberately outside retryable callbacks. */
export class MongoEmailCodeStore {
  constructor(
    private readonly connection: Connection,
    private readonly key: Buffer,
    private readonly sendCode: (to: string, purpose: Purpose, code: string, lang: "ar" | "en") => Promise<unknown>,
    private readonly names: Names = defaultNames,
  ) {
    if (key.length !== 32) throw new Error("Invalid email-code key");
  }

  private db(): Db {
    if (!this.connection.db) throw new ServiceUnavailableException();
    return this.connection.db;
  }

  private async liveSession(sessionHash: string, transaction?: ClientSession) {
    const current = await this.db().collection<MongoSession>(this.names.sessions)
      .findOne({ tokenHash: sessionHash }, { session: transaction });
    if (!current || current.expiresAt.getTime() <= Date.now()) throw invalid();
    return current;
  }

  private view(challenge: Challenge, limit: Limit) {
    return {
      accepted: true as const, challengeId: challenge.id, recipient: challenge.recipient,
      purpose: challenge.purpose, expiresAt: challenge.expiresAt.toISOString(),
      resendAt: limit.nextSendAt.toISOString(), lang: challenge.lang, returnTo: challenge.returnTo,
    };
  }

  async status(sessionHash: string, id: string) {
    const db = this.db();
    const challenge = await db.collection<Challenge>(this.names.codes).findOne({ id, sessionHash });
    if (!challenge) throw invalid();
    const limit = await db.collection<Limit>(this.names.limits).findOne({ bucket: challenge.bucket });
    if (!limit) throw new ServiceUnavailableException();
    return this.view(challenge, limit);
  }

  async issue(
    emailInput: string, purpose: Purpose, sessionHash: string, ip: string,
    lang: "ar" | "en" = "ar", returnTo?: string,
  ) {
    const email = emailInput.trim().toLowerCase();
    const bucket = emailCodeBucket(this.key, email, purpose);
    return this.issuePrepared({ bucket, email, purpose, sessionHash, ip, lang,
      returnTo: safeReturnPath(returnTo), recipient: maskEmail(email) });
  }

  async resend(id: string, sessionHash: string, ip: string) {
    const challenge = await this.db().collection<Challenge>(this.names.codes)
      .findOne({ id, sessionHash });
    if (!challenge) throw invalid();
    const user = challenge.userId
      ? await this.db().collection<MongoUser>(this.names.users).findOne({ id: challenge.userId })
      : null;
    return this.issuePrepared({ bucket: challenge.bucket, email: user?.email ?? null,
      purpose: challenge.purpose, sessionHash, ip, lang: challenge.lang,
      returnTo: challenge.returnTo, recipient: challenge.recipient });
  }

  private async issuePrepared(input: {
    bucket: string; email: string | null; purpose: Purpose; sessionHash: string;
    ip: string; lang: "ar" | "en"; returnTo: string; recipient: string;
  }) {
    const { bucket, purpose, sessionHash, ip, lang, returnTo, recipient } = input;
    const db = this.db();
    await takeMongoRateLimit(db, "email-code:send-ip", ip, 10, policy.windowMs, this.names.rateLimits);
    const id = randomBytes(32).toString("hex");
    let code = generateEmailCode();
    const user = input.email
      ? await db.collection<MongoUser>(this.names.users).findOne({ email: input.email })
      : null;
    const eligible = user && !user.suspendedAt && (purpose !== "verify" || !user.emailVerifiedAt)
      ? user : null;
    const challenge: Challenge = {
      id, bucket, userId: eligible?.id ?? null, purpose, sessionHash,
      securityVersion: eligible?.securityVersion ?? 0,
      verifier: emailCodeMac(this.key, id, eligible?.id ?? null, purpose, code),
      state: "pending", failures: 0,
      expiresAt: new Date(Date.now() + policy.lifetimeMs), recipient,
      lang, returnTo,
    };
    let view: ReturnType<MongoEmailCodeStore["view"]> | undefined;
    await this.connection.transaction(async (session) => {
      await this.liveSession(sessionHash, session);
      const limits = db.collection<Limit>(this.names.limits);
      const now = new Date();
      await limits.updateOne({ bucket }, {
        $setOnInsert: {
          bucket, windowStartedAt: now, sends: 0, failures: 0,
          nextSendAt: now, pendingId: null, activeId: null,
        },
      }, { upsert: true, session });
      const current = await limits.findOne({ bucket }, { session });
      if (!current) throw new ServiceUnavailableException();
      const fresh = now.getTime() - current.windowStartedAt.getTime() >= policy.windowMs;
      const sends = fresh ? 0 : current.sends;
      const failures = fresh ? 0 : current.failures;
      if (failures >= policy.maxFailures) throw new HttpException({ code: "EMAIL_CODE_EXHAUSTED" }, 429);
      if (sends >= policy.maxSends) throw new HttpException({ code: "EMAIL_CODE_SEND_LIMIT" }, 429);
      if (current.nextSendAt.getTime() > now.getTime())
        throw new HttpException({ code: "EMAIL_CODE_COOLDOWN" }, 429);
      const old = current.activeId
        ? await db.collection<Challenge>(this.names.codes)
          .findOne({ id: current.activeId }, { session })
        : null;
      while (old && matchesEmailCode(old.verifier,
        emailCodeMac(this.key, old.id, old.userId, old.purpose, code)))
        code = generateEmailCode();
      challenge.verifier = emailCodeMac(this.key, id, eligible?.id ?? null, purpose, code);
      const next: Limit = {
        ...current, windowStartedAt: fresh ? now : current.windowStartedAt,
        sends: sends + 1, failures, pendingId: id,
        nextSendAt: new Date(now.getTime() + policy.cooldownMs),
      };
      await db.collection<Challenge>(this.names.codes).insertOne(challenge, { session });
      await limits.replaceOne({ bucket }, next, { session });
      view = this.view(challenge, next);
    });
    let delivered = !eligible;
    if (eligible) {
      try { await this.sendCode(eligible.email, purpose, code, lang); delivered = true; }
      catch { process.stderr.write('{"event":"email_code_mail_failed"}\n'); }
    }
    await this.connection.transaction(async (session) => {
      const limits = db.collection<Limit>(this.names.limits);
      const current = await limits.findOne({ bucket }, { session });
      if (!current) throw new ServiceUnavailableException();
      const activeUser = eligible
        ? await db.collection<MongoUser>(this.names.users).findOne({ id: eligible.id }, { session })
        : null;
      const validUser = !eligible || (activeUser && !activeUser.suspendedAt &&
        activeUser.securityVersion === challenge.securityVersion &&
        (purpose !== "verify" || !activeUser.emailVerifiedAt));
      const ready = current.pendingId === id && delivered && validUser &&
        challenge.expiresAt.getTime() > Date.now();
      await db.collection<Challenge>(this.names.codes).updateOne({ id, state: "pending" },
        { $set: { state: ready ? "active" : "failed" } }, { session });
      if (ready) {
        if (current.activeId)
          await db.collection<Challenge>(this.names.codes).updateOne({ id: current.activeId, state: "active" },
            { $set: { state: "superseded" } }, { session });
        current.activeId = id;
        if (purpose === "reset" && activeUser)
          await db.collection<Grant>(this.names.grants).updateMany(
            { userId: activeUser.id, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
      }
      if (current.pendingId === id) current.pendingId = null;
      await limits.replaceOne({ bucket }, current, { session });
    });
    if (!view) throw new ServiceUnavailableException();
    return view;
  }

  async redeem(
    id: string, code: string, purpose: Purpose, sessionHash: string, ip: string,
    sessionUserId?: string,
  ) {
    const db = this.db();
    await takeMongoRateLimit(db, "email-code:check-ip", ip, 30, policy.windowMs, this.names.rateLimits);
    const found = await db.collection<Challenge>(this.names.codes)
      .findOne({ id, purpose, sessionHash });
    if (!found) throw invalid();
    const authorization = purpose === "reset" ? randomBytes(32).toString("hex") : undefined;
    const result = await this.connection.transaction(async (session) => {
      await this.liveSession(sessionHash, session);
      const challenges = db.collection<Challenge>(this.names.codes);
      const limits = db.collection<Limit>(this.names.limits);
      const challenge = await challenges.findOne({ id, purpose, sessionHash }, { session });
      const limit = await limits.findOne({ bucket: found.bucket }, { session });
      if (!challenge || !limit) throw invalid();
      const user = challenge.userId
        ? await db.collection<MongoUser>(this.names.users).findOne({ id: challenge.userId }, { session })
        : null;
      let error = challenge.state === "used" ? "EMAIL_CODE_USED" :
        challenge.state === "superseded" ? "EMAIL_CODE_SUPERSEDED" :
        challenge.expiresAt.getTime() <= Date.now() ? "EMAIL_CODE_EXPIRED" :
        challenge.failures >= policy.maxFailures || limit.failures >= policy.maxFailures
          ? "EMAIL_CODE_EXHAUSTED" : "";
      if (!error && (challenge.state !== "active" || limit.activeId !== id))
        error = "EMAIL_CODE_INVALID";
      if (!error && (!user || user.suspendedAt || user.securityVersion !== challenge.securityVersion ||
        (sessionUserId && sessionUserId !== user.id) ||
        !matchesEmailCode(challenge.verifier,
          emailCodeMac(this.key, id, challenge.userId, purpose, code)))) {
        challenge.failures++;
        limit.failures++;
        error = challenge.failures >= policy.maxFailures || limit.failures >= policy.maxFailures
          ? "EMAIL_CODE_EXHAUSTED" : "EMAIL_CODE_INVALID";
      }
      if (error) {
        await challenges.replaceOne({ id }, challenge, { session });
        await limits.replaceOne({ bucket: found.bucket }, limit, { session });
        return { error };
      }
      const used = await challenges.updateOne({ id, state: "active" },
        { $set: { state: "used" } }, { session });
      if (used.matchedCount !== 1) return { error: "EMAIL_CODE_USED" };
      if (purpose === "verify") {
        const updated = await db.collection<MongoUser>(this.names.users).updateOne(
          { id: user!.id, securityVersion: challenge.securityVersion, emailVerifiedAt: null },
          { $set: { emailVerifiedAt: new Date() } }, { session });
        if (updated.matchedCount !== 1) throw invalid();
        return { returnTo: challenge.returnTo };
      }
      await db.collection<Grant>(this.names.grants).updateMany(
        { userId: user!.id, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
      await db.collection<Grant>(this.names.grants).insertOne({
        tokenHash: hashToken(authorization!), userId: user!.id, sessionHash,
        securityVersion: user!.securityVersion,
        expiresAt: new Date(Date.now() + policy.resetLifetimeMs), consumedAt: null,
      }, { session });
      return { authorization, returnTo: challenge.returnTo };
    });
    if ("error" in result && result.error) throw invalid(result.error);
    return result;
  }

  async reset(
    authorization: string, sessionHash: string, ip: string,
    hashPassword: () => Promise<string>,
  ) {
    const db = this.db();
    await takeMongoRateLimit(db, "email-code:reset-ip", ip, 10, policy.windowMs, this.names.rateLimits);
    if (!/^[a-f0-9]{64}$/.test(authorization)) throw invalid("RESET_AUTH_INVALID");
    const tokenHash = hashToken(authorization);
    const grant = await db.collection<Grant>(this.names.grants).findOne({ tokenHash });
    if (!grant || grant.consumedAt || grant.expiresAt.getTime() <= Date.now() ||
      grant.sessionHash !== sessionHash) throw invalid("RESET_AUTH_INVALID");
    // Argon2 work happens before the transaction, as in the existing MySQL flow.
    const passwordHash = await hashPassword();
    await this.connection.transaction(async (session) => {
      await this.liveSession(sessionHash, session);
      const active = await db.collection<Grant>(this.names.grants).findOne({ tokenHash }, { session });
      const user = active
        ? await db.collection<MongoUser>(this.names.users).findOne({ id: active.userId }, { session })
        : null;
      if (!active || !user || user.suspendedAt || active.consumedAt ||
        active.expiresAt.getTime() <= Date.now() || active.sessionHash !== sessionHash ||
        active.securityVersion !== user.securityVersion)
        throw invalid("RESET_AUTH_INVALID");
      const update = await db.collection<MongoUser>(this.names.users).updateOne(
        { id: user.id, securityVersion: user.securityVersion },
        { $set: { passwordHash }, $inc: { securityVersion: 1 } }, { session });
      if (update.matchedCount !== 1) throw invalid("RESET_AUTH_INVALID");
      await db.collection<Grant>(this.names.grants).updateMany(
        { userId: user.id, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
      await db.collection<MongoSession>(this.names.sessions).deleteMany({ userId: user.id }, { session });
      await db.collection<Challenge>(this.names.codes).updateMany(
        { userId: user.id, state: { $in: ["pending", "active"] } },
        { $set: { state: "superseded" } }, { session });
    });
  }
}

@Module({
  imports: [MongoRuntimeModule],
  providers: [
    { provide: AUTH_CONFIG, inject: [ENVIRONMENT],
      useFactory: (environment: MongoRuntimeEnvironment) => authConfiguration(environment) },
    { provide: EMAIL_CODE_KEY, useFactory: () => emailCodeKey() },
    MailService,
    { provide: MongoEmailCodeStore,
      inject: [getConnectionToken(), EMAIL_CODE_KEY, MailService],
      useFactory: (connection: Connection, key: Buffer, mail: MailService) =>
        new MongoEmailCodeStore(connection, key,
          (to, purpose, code, lang) => mail.sendCode(to, purpose, code, lang)),
    },
  ],
  exports: [MongoEmailCodeStore],
})
export class MongoEmailCodeCoreModule {}
