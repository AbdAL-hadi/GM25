import { BadRequestException, ForbiddenException, HttpException, Module, ServiceUnavailableException } from "@nestjs/common";
import { randomBytes, randomUUID } from "node:crypto";
import * as argon2 from "argon2";
import QRCode from "qrcode";
import type { ClientSession, Db } from "mongodb";
import type { Connection } from "mongoose";
import { getConnectionToken } from "@nestjs/mongoose";
import { MongoRuntimeModule } from "../database/mongodb/runtime.module.js";
import { hashToken, passwordOptions } from "../auth/auth.shared.js";
import type { MongoUser, MongoSession } from "../auth/mongo-identity.store.js";
import { takeMongoRateLimit } from "../auth/mongo-rate-limit.js";
import { acceptedStep, decryptSecret, encryptSecret, encryptionKey, factorUri, newFactor } from "./crypto.js";

type Factor = {
  userId: string; secret: string | null; confirmedAt: Date | null;
  lastStep: string | null; pending: string | null; pendingSession: string | null;
  pendingUntil: Date | null; failures: number; windowStarted: Date | null;
};
type Recovery = { userId: string; hash: string; consumedAt: Date | null };
type Proof = { code?: string; recoveryCode?: string };
type Names = { users: string; sessions: string; factors: string; recovery: string; audit: string; limits: string };
const defaults: Names = {
  users: "auth_users", sessions: "auth_sessions", factors: "staff_mfa_factors",
  recovery: "staff_recovery_codes", audit: "staff_audit_events", limits: "operational_rate_limits",
};
const rejected = (code: string) => new BadRequestException({ code });

/** MFA state changes and their audit event commit atomically; QR and secrets never enter audit. */
export class MongoMfaStore {
  constructor(
    private readonly connection: Connection,
    private readonly key: Buffer,
    private readonly names: Names = defaults,
  ) {
    if (key.length !== 32) throw new Error("Invalid MFA encryption key");
  }

  private db(): Db {
    if (!this.connection.db) throw new ServiceUnavailableException();
    return this.connection.db;
  }

  private async rate(userId: string) {
    await takeMongoRateLimit(this.db(), "mfa-operation", userId, 40,
      15 * 60_000, this.names.limits);
  }

  private async context(userId: string, tokenHash: string, transaction: ClientSession) {
    const db = this.db();
    const user = await db.collection<MongoUser>(this.names.users).findOne({ id: userId }, { session: transaction });
    const current = await db.collection<MongoSession>(this.names.sessions)
      .findOne({ tokenHash, userId }, { session: transaction });
    if (!user || user.role === "customer" || user.suspendedAt || !current ||
      current.securityVersion !== user.securityVersion || current.expiresAt.getTime() <= Date.now())
      throw new ForbiddenException();
    return { user, current };
  }

  private async audit(user: MongoUser, action: string, transaction: ClientSession) {
    await this.db().collection(this.names.audit).insertOne({
      id: randomUUID(), actorId: user.id, actorRole: user.role, action,
      target: user.id, requestId: randomUUID(), requestKey: null,
      fingerprint: null, changes: {}, createdAt: new Date(),
    }, { session: transaction });
  }

  private async proof(user: MongoUser, factor: Factor, input: Proof, transaction: ClientSession) {
    if (!!input.code === !!input.recoveryCode || !factor.confirmedAt || !factor.secret) return false;
    if (input.code) {
      const step = await acceptedStep(decryptSecret(factor.secret, user.id, this.key),
        input.code, factor.lastStep);
      if (step === null) return false;
      factor.lastStep = step;
      return true;
    }
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{8}){3}$/.test(input.recoveryCode ?? "")) return false;
    const used = await this.db().collection<Recovery>(this.names.recovery).updateOne(
      { userId: user.id, hash: hashToken(input.recoveryCode!), consumedAt: null },
      { $set: { consumedAt: new Date() } }, { session: transaction });
    return used.matchedCount === 1;
  }

  private fail(factor: Factor, current: MongoSession) {
    const now = new Date();
    if (!factor.windowStarted || now.getTime() - factor.windowStarted.getTime() >= 15 * 60_000) {
      factor.windowStarted = now;
      factor.failures = 0;
    }
    factor.failures++;
    if (current.assurance !== "mfa") {
      current.attempts++;
      if (current.attempts >= 5) current.expiresAt = new Date(0);
    }
  }

  private checkFailures(factor: Factor) {
    if (factor.failures >= 10 && factor.windowStarted &&
      factor.windowStarted.getTime() > Date.now() - 15 * 60_000)
      throw new HttpException("Too many requests", 429);
  }

  async status(userId: string, tokenHash: string) {
    const db = this.db();
    const current = await db.collection<MongoSession>(this.names.sessions)
      .findOne({ userId, tokenHash });
    if (!current || current.expiresAt.getTime() <= Date.now()) throw new ForbiddenException();
    const factor = await db.collection<Factor>(this.names.factors).findOne({ userId });
    const recoveryRemaining = await db.collection<Recovery>(this.names.recovery)
      .countDocuments({ userId, consumedAt: null });
    return {
      enrolled: !!factor?.confirmedAt,
      restricted: current.assurance !== "mfa",
      challengeExpiresAt: current.expiresAt,
      recoveryRemaining,
      recent: !!current.mfaAt && !!current.authenticatedAt &&
        Math.min(current.mfaAt.getTime(), current.authenticatedAt.getTime()) >
          Date.now() - 5 * 60_000,
    };
  }

  async begin(userId: string, tokenHash: string, password: string, input: Proof = {}) {
    await this.rate(userId);
    const db = this.db();
    const secret = newFactor();
    const pending = encryptSecret(secret, userId, this.key);
    const expiresAt = new Date(Date.now() + 5 * 60_000);
    const outcome = await this.connection.transaction(async (transaction) => {
      const { user, current } = await this.context(userId, tokenHash, transaction);
      if (!user.emailVerifiedAt) throw new ForbiddenException({ code: "EMAIL_UNVERIFIED" });
      const factors = db.collection<Factor>(this.names.factors);
      const existing = await factors.findOne({ userId }, { session: transaction });
      const factor: Factor = existing ?? {
        userId, secret: null, confirmedAt: null, lastStep: null,
        pending: null, pendingSession: null, pendingUntil: null,
        failures: 0, windowStarted: null,
      };
      this.checkFailures(factor);
      let error = !(await argon2.verify(user.passwordHash, password))
        ? "INVALID_CURRENT_PASSWORD" : "";
      if (!error && factor.confirmedAt && !(await this.proof(user, factor, input, transaction)))
        error = "MFA_INVALID";
      if (error) {
        this.fail(factor, current);
        await factors.replaceOne({ userId }, factor, { session: transaction, upsert: true });
        await db.collection(this.names.sessions).replaceOne({ tokenHash }, current, { session: transaction });
        await this.audit(user, "security.factor_rejected", transaction);
        return { error };
      }
      factor.failures = 0;
      factor.pending = pending;
      factor.pendingSession = tokenHash;
      factor.pendingUntil = expiresAt;
      await factors.replaceOne({ userId }, factor, { session: transaction, upsert: true });
      await this.audit(user, "security.enrollment_started", transaction);
      return { email: user.email };
    });
    if ("error" in outcome && outcome.error) throw rejected(outcome.error);
    const uri = factorUri(secret, outcome.email!);
    return {
      secret, uri,
      qr: await QRCode.toDataURL(uri, { type: "image/png", width: 260, errorCorrectionLevel: "M" }),
      expiresAt,
    };
  }

  async confirm(userId: string, tokenHash: string, code: string) {
    await this.rate(userId);
    const db = this.db();
    const recoveryCodes = Array.from({ length: 10 }, () =>
      randomBytes(16).toString("hex").match(/.{8}/g)!.join("-"));
    const token = randomBytes(32).toString("hex");
    const result = await this.connection.transaction(async (transaction) => {
      const { user, current } = await this.context(userId, tokenHash, transaction);
      const factors = db.collection<Factor>(this.names.factors);
      const factor = await factors.findOne({ userId }, { session: transaction });
      if (factor) this.checkFailures(factor);
      if (!factor?.pending || !factor.pendingUntil || factor.pendingUntil.getTime() <= Date.now() ||
        factor.pendingSession !== tokenHash) throw rejected("MFA_EXPIRED");
      const step = await acceptedStep(decryptSecret(factor.pending, userId, this.key), code, null);
      if (step === null) {
        this.fail(factor, current);
        await factors.replaceOne({ userId }, factor, { session: transaction });
        await db.collection(this.names.sessions).replaceOne({ tokenHash }, current, { session: transaction });
        await this.audit(user, "security.factor_rejected", transaction);
        return { error: "MFA_INVALID" };
      }
      const replaced = !!factor.confirmedAt;
      const authenticatedAt = new Date(factor.pendingUntil.getTime() - 5 * 60_000);
      factor.secret = factor.pending;
      factor.confirmedAt = new Date();
      factor.lastStep = step;
      factor.pending = factor.pendingSession = null;
      factor.pendingUntil = null;
      factor.failures = 0;
      await factors.replaceOne({ userId }, factor, { session: transaction });
      await db.collection<Recovery>(this.names.recovery).deleteMany({ userId }, { session: transaction });
      await db.collection<Recovery>(this.names.recovery).insertMany(
        recoveryCodes.map((value) => ({ userId, hash: hashToken(value), consumedAt: null })),
        { session: transaction });
      const version = user.securityVersion + 1;
      const updated = await db.collection<MongoUser>(this.names.users).updateOne(
        { id: userId, securityVersion: user.securityVersion },
        { $inc: { securityVersion: 1, staffRevision: 1 } }, { session: transaction });
      if (updated.matchedCount !== 1) throw rejected("MFA_CONFLICT");
      await db.collection<MongoSession>(this.names.sessions).deleteMany({ userId }, { session: transaction });
      const next: MongoSession = {
        tokenHash: hashToken(token), userId, securityVersion: version,
        assurance: "mfa", authenticatedAt, mfaAt: new Date(), attempts: 0,
        expiresAt: new Date(Date.now() + 12 * 60 * 60_000),
      };
      await db.collection<MongoSession>(this.names.sessions).insertOne(next, { session: transaction });
      await this.audit(user, replaced ? "security.mfa_replaced" : "security.mfa_enrolled", transaction);
      return { next };
    });
    if ("error" in result && result.error) throw rejected(result.error);
    return { token, session: result.next!, recoveryCodes };
  }

  async challenge(userId: string, tokenHash: string, input: Proof) {
    await this.rate(userId);
    const db = this.db();
    const token = randomBytes(32).toString("hex");
    const result = await this.connection.transaction(async (transaction) => {
      const { user, current } = await this.context(userId, tokenHash, transaction);
      if (current.assurance === "mfa") throw new BadRequestException();
      const factor = await db.collection<Factor>(this.names.factors)
        .findOne({ userId }, { session: transaction });
      if (!factor) throw rejected("MFA_INVALID");
      this.checkFailures(factor);
      let error = !current.authenticatedAt ||
        current.authenticatedAt.getTime() <= Date.now() - 5 * 60_000
          ? "MFA_EXPIRED" : "";
      if (!error && !(await this.proof(user, factor, input, transaction))) error = "MFA_INVALID";
      if (error) {
        this.fail(factor, current);
        await db.collection<Factor>(this.names.factors).replaceOne({ userId }, factor, { session: transaction });
        await db.collection<MongoSession>(this.names.sessions).replaceOne({ tokenHash }, current, { session: transaction });
        await this.audit(user, "security.factor_rejected", transaction);
        return { error };
      }
      factor.failures = 0;
      await db.collection<Factor>(this.names.factors).replaceOne({ userId }, factor, { session: transaction });
      await db.collection<MongoSession>(this.names.sessions).deleteOne({ tokenHash }, { session: transaction });
      const next: MongoSession = {
        tokenHash: hashToken(token), userId, securityVersion: user.securityVersion,
        assurance: "mfa", authenticatedAt: current.authenticatedAt,
        mfaAt: new Date(), attempts: 0,
        expiresAt: new Date(Date.now() + 12 * 60 * 60_000),
      };
      await db.collection<MongoSession>(this.names.sessions).insertOne(next, { session: transaction });
      await this.audit(user, "security.mfa_authenticated", transaction);
      return { next };
    });
    if ("error" in result && result.error) throw rejected(result.error);
    return { token, session: result.next! };
  }

  async sensitive(
    userId: string, tokenHash: string, password: string, input: Proof,
    action: "reauthenticate" | "recovery" | "password", newPassword?: string,
  ) {
    await this.rate(userId);
    if (action === "password" && (!newPassword || newPassword.length < 15 ||
      newPassword.length > 128)) throw new BadRequestException();
    const db = this.db();
    const nextHash = action === "password"
      ? await argon2.hash(newPassword!, passwordOptions) : null;
    const token = randomBytes(32).toString("hex");
    const recoveryCodes = action === "recovery"
      ? Array.from({ length: 10 }, () => randomBytes(16).toString("hex").match(/.{8}/g)!.join("-"))
      : undefined;
    const result = await this.connection.transaction(async (transaction) => {
      const { user, current } = await this.context(userId, tokenHash, transaction);
      if (current.assurance !== "mfa" || !current.mfaAt || !current.authenticatedAt)
        throw new ForbiddenException({ code: "MFA_REQUIRED" });
      const factors = db.collection<Factor>(this.names.factors);
      const factor = await factors.findOne({ userId }, { session: transaction });
      if (!factor) throw rejected("MFA_INVALID");
      this.checkFailures(factor);
      const validPassword = await argon2.verify(user.passwordHash, password);
      const validProof = validPassword && await this.proof(user, factor, input, transaction);
      if (!validProof) {
        this.fail(factor, current);
        await factors.replaceOne({ userId }, factor, { session: transaction });
        await db.collection<MongoSession>(this.names.sessions)
          .replaceOne({ tokenHash }, current, { session: transaction });
        await this.audit(user, "security.factor_rejected", transaction);
        return { error: validPassword ? "MFA_INVALID" : "INVALID_CURRENT_PASSWORD" };
      }
      factor.failures = 0;
      await factors.replaceOne({ userId }, factor, { session: transaction });
      if (recoveryCodes) {
        await db.collection<Recovery>(this.names.recovery).deleteMany({ userId }, { session: transaction });
        await db.collection<Recovery>(this.names.recovery).insertMany(recoveryCodes.map((value) =>
          ({ userId, hash: hashToken(value), consumedAt: null })), { session: transaction });
      }
      const revoke = action !== "reauthenticate";
      const version = user.securityVersion + (revoke ? 1 : 0);
      if (revoke) {
        const update = await db.collection<MongoUser>(this.names.users).updateOne(
          { id: userId, securityVersion: user.securityVersion },
          { $set: nextHash ? { passwordHash: nextHash } : {},
            $inc: { securityVersion: 1, staffRevision: 1 } }, { session: transaction });
        if (update.matchedCount !== 1) throw rejected("MFA_CONFLICT");
        await db.collection<MongoSession>(this.names.sessions).deleteMany({ userId }, { session: transaction });
      } else {
        await db.collection<MongoSession>(this.names.sessions).deleteOne({ tokenHash }, { session: transaction });
      }
      const now = new Date();
      const next: MongoSession = {
        tokenHash: hashToken(token), userId, securityVersion: version,
        assurance: "mfa", authenticatedAt: now, mfaAt: now, attempts: 0,
        expiresAt: new Date(now.getTime() + 12 * 60 * 60_000),
      };
      await db.collection<MongoSession>(this.names.sessions).insertOne(next, { session: transaction });
      await this.audit(user, `security.${action}`, transaction);
      return { next };
    });
    if ("error" in result && result.error) throw rejected(result.error);
    return { token, session: result.next!, recoveryCodes };
  }
}

@Module({
  imports: [MongoRuntimeModule],
  providers: [{
    provide: MongoMfaStore,
    inject: [getConnectionToken()],
    useFactory: (connection: Connection) => new MongoMfaStore(connection, encryptionKey()),
  }],
  exports: [MongoMfaStore],
})
export class MongoMfaCoreModule {}
