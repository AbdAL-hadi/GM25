import { BadRequestException, HttpException, Inject, Injectable } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { type DataSource, type EntityManager } from "typeorm";
import { DATABASE_SOURCE } from "../database/database.service.js";
import { AUTH_CONFIG, safeReturnPath, type AuthConfig } from "./auth.config.js";
import { AuthUser, AuthSession } from "./auth.entities.js";
import { EmailCodeChallenge, EmailCodeLimit, PasswordResetGrant } from "./email-code.entities.js";
import {
  EMAIL_CODE_KEY,
  emailCodePolicy as policy,
  emailCodeBucket,
  emailCodeMac,
  generateEmailCode,
  maskEmail,
  matchesEmailCode,
} from "./email-code.crypto.js";
import { MailService } from "./mail.service.js";
import { AuthRateLimit } from "./rate-limit.js";
import type { AuthRequest } from "./auth.service.js";
type Purpose = "verify" | "reset";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const invalid = (code = "EMAIL_CODE_INVALID") => new BadRequestException({ code });

@Injectable()
export class EmailCodeService {
  constructor(
    @Inject(DATABASE_SOURCE) private readonly source: DataSource,
    @Inject(EMAIL_CODE_KEY) private readonly key: Buffer,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
    private readonly mail: MailService,
    private readonly limits: AuthRateLimit,
  ) {}
  private ip(req: AuthRequest) {
    return req.ip || req.socket.remoteAddress || "unknown";
  }
  private async lock(m: EntityManager, bucket: string) {
    const now = new Date();
    await m.query(
      `INSERT INTO auth_email_code_limits
      (bucket,windowStartedAt,sends,failures,nextSendAt,pendingId,activeId)
      VALUES (?,?,0,0,?,NULL,NULL) ON DUPLICATE KEY UPDATE bucket=VALUES(bucket)`,
      [bucket, now, now],
    );
    const row = await m.findOneOrFail(EmailCodeLimit, {
      where: { bucket },
      lock: { mode: "pessimistic_write" },
    });
    if (Date.now() - row.windowStartedAt.getTime() >= policy.windowMs) {
      row.windowStartedAt = now;
      row.sends = 0;
      row.failures = 0;
    }
    return row;
  }
  private user(m: EntityManager, id: string) {
    return m
      .getRepository(AuthUser)
      .createQueryBuilder("u")
      .addSelect("u.securityVersion")
      .where("u.id=:id", { id })
      .setLock("pessimistic_write")
      .getOne();
  }
  private async session(m: EntityManager, req: AuthRequest) {
    const row = await m.findOne(AuthSession, {
      where: { tokenHash: req.auth!.session.tokenHash },
      lock: { mode: "pessimistic_write" },
    });
    if (!row || row.expiresAt.getTime() <= Date.now()) throw invalid();
    return row;
  }
  private view(c: EmailCodeChallenge, limit: EmailCodeLimit) {
    return {
      accepted: true as const,
      challengeId: c.id,
      recipient: c.recipient,
      purpose: c.purpose,
      expiresAt: c.expiresAt.toISOString(),
      resendAt: limit.nextSendAt.toISOString(),
      lang: c.lang,
      returnTo: c.returnTo,
    };
  }
  async status(req: AuthRequest, id: string) {
    const c = await this.source
      .getRepository(EmailCodeChallenge)
      .findOneBy({ id, sessionHash: req.auth!.session.tokenHash });
    if (!c) throw invalid();
    const limit = await this.source
      .getRepository(EmailCodeLimit)
      .findOneByOrFail({ bucket: c.bucket });
    return this.view(c, limit);
  }
  async request(req: AuthRequest, email: string, purpose: Purpose, lang = "ar", returnTo?: string) {
    const normalized = email.trim().toLowerCase();
    const user = await this.source.getRepository(AuthUser).findOneBy({ email: normalized });
    return this.issue(
      req,
      emailCodeBucket(this.key, normalized, purpose),
      user?.id || null,
      maskEmail(normalized),
      purpose,
      lang === "en" ? "en" : "ar",
      safeReturnPath(returnTo),
    );
  }
  async resend(req: AuthRequest, id: string) {
    const c = await this.source
      .getRepository(EmailCodeChallenge)
      .findOneBy({ id, sessionHash: req.auth!.session.tokenHash });
    if (!c) throw invalid();
    return this.issue(req, c.bucket, c.userId, c.recipient, c.purpose, c.lang, c.returnTo);
  }
  private async issue(
    req: AuthRequest,
    bucket: string,
    userId: string | null,
    recipient: string,
    purpose: Purpose,
    lang: "ar" | "en",
    returnTo: string,
  ) {
    await this.limits.take("email-code:send-ip", this.ip(req), 10, policy.windowMs);
    const reserved = await this.source.transaction("READ COMMITTED", async (m) => {
      const limit = await this.lock(m, bucket);
      if (limit.failures >= policy.maxFailures)
        throw new HttpException({ code: "EMAIL_CODE_EXHAUSTED" }, 429);
      if (limit.sends >= policy.maxSends)
        throw new HttpException({ code: "EMAIL_CODE_SEND_LIMIT" }, 429);
      if (limit.nextSendAt.getTime() > Date.now())
        throw new HttpException({ code: "EMAIL_CODE_COOLDOWN" }, 429);
      const u = userId ? await this.user(m, userId) : null;
      const session = await this.session(m, req);
      // Unknown, already-verified and suspended identities receive the same public challenge shape.
      const eligible =
        u && !u.suspendedAt && (purpose !== "verify" || !u.emailVerifiedAt) ? u : null;
      const id = randomBytes(32).toString("hex");
      let code = generateEmailCode();
      const old = limit.activeId
        ? await m
            .getRepository(EmailCodeChallenge)
            .createQueryBuilder("c")
            .addSelect("c.verifier")
            .where("c.id=:id", { id: limit.activeId })
            .getOne()
        : null;
      while (
        old &&
        matchesEmailCode(
          old.verifier,
          emailCodeMac(this.key, old.id, old.userId, old.purpose, code),
        )
      )
        code = generateEmailCode();
      const c = m.create(EmailCodeChallenge, {
        id,
        bucket,
        userId: eligible?.id || null,
        purpose,
        sessionHash: session.tokenHash,
        securityVersion: eligible?.securityVersion || 0,
        verifier: emailCodeMac(this.key, id, eligible?.id || null, purpose, code),
        state: "pending",
        failures: 0,
        expiresAt: new Date(Date.now() + policy.lifetimeMs),
        recipient,
        lang,
        returnTo,
      });
      await m.insert(EmailCodeChallenge, c);
      limit.pendingId = id;
      limit.sends++;
      limit.nextSendAt = new Date(Date.now() + policy.cooldownMs);
      await m.save(limit);
      return { c, code, email: eligible?.email, view: this.view(c, limit) };
    });
    let delivered = !reserved.email;
    if (reserved.email) {
      try {
        await this.mail.sendCode(reserved.email, purpose, reserved.code, lang);
        delivered = true;
      } catch {
        process.stderr.write('{"event":"email_code_mail_failed"}\n');
      }
    }
    // No network call holds database locks. The pending generation fences late completions.
    await this.source.transaction("READ COMMITTED", async (m) => {
      const limit = await this.lock(m, bucket);
      const user = reserved.c.userId ? await this.user(m, reserved.c.userId) : null;
      const validUser =
        !reserved.c.userId ||
        (user &&
          !user.suspendedAt &&
          user.securityVersion === reserved.c.securityVersion &&
          (purpose !== "verify" || !user.emailVerifiedAt));
      if (
        limit.pendingId !== reserved.c.id ||
        !delivered ||
        !validUser ||
        reserved.c.expiresAt.getTime() <= Date.now()
      ) {
        await m.update(
          EmailCodeChallenge,
          { id: reserved.c.id, state: "pending" },
          { state: "failed" },
        );
      } else {
        if (limit.activeId)
          await m.update(
            EmailCodeChallenge,
            { id: limit.activeId, state: "active" },
            { state: "superseded" },
          );
        await m.update(
          EmailCodeChallenge,
          { id: reserved.c.id, state: "pending" },
          { state: "active" },
        );
        limit.activeId = reserved.c.id;
        if (purpose === "reset" && user)
          await m.update(PasswordResetGrant, { userId: user.id }, { consumedAt: new Date() });
      }
      if (limit.pendingId === reserved.c.id) limit.pendingId = null;
      await m.save(limit);
    });
    return reserved.view;
  }
  async redeem(req: AuthRequest, id: string, code: string, purpose: Purpose) {
    await this.limits.take("email-code:check-ip", this.ip(req), 30, policy.windowMs);
    const found = await this.source
      .getRepository(EmailCodeChallenge)
      .findOneBy({ id, sessionHash: req.auth!.session.tokenHash, purpose });
    if (!found) throw invalid();
    const outcome = await this.source.transaction("READ COMMITTED", async (m) => {
      const limit = await this.lock(m, found.bucket);
      const user = found.userId ? await this.user(m, found.userId) : null;
      const c = await m
        .getRepository(EmailCodeChallenge)
        .createQueryBuilder("c")
        .addSelect("c.verifier")
        .where("c.id=:id", { id })
        .setLock("pessimistic_write")
        .getOneOrFail();
      await this.session(m, req);
      let error =
        c.state === "used"
          ? "EMAIL_CODE_USED"
          : c.state === "superseded"
            ? "EMAIL_CODE_SUPERSEDED"
            : c.expiresAt.getTime() <= Date.now()
              ? "EMAIL_CODE_EXPIRED"
              : c.failures >= policy.maxFailures || limit.failures >= policy.maxFailures
                ? "EMAIL_CODE_EXHAUSTED"
                : "";
      if (!error && (c.state !== "active" || limit.activeId !== c.id)) error = "EMAIL_CODE_INVALID";
      if (
        !error &&
        (!user ||
          user.suspendedAt ||
          user.securityVersion !== c.securityVersion ||
          (req.auth?.user && req.auth.user.id !== user.id) ||
          !matchesEmailCode(c.verifier, emailCodeMac(this.key, c.id, c.userId, purpose, code)))
      ) {
        c.failures++;
        limit.failures++;
        error =
          c.failures >= policy.maxFailures || limit.failures >= policy.maxFailures
            ? "EMAIL_CODE_EXHAUSTED"
            : "EMAIL_CODE_INVALID";
      }
      if (error) {
        await m.save(c);
        await m.save(limit);
        return { error };
      }
      c.state = "used";
      await m.save(c);
      await m.save(limit);
      if (purpose === "verify") {
        await m.update(AuthUser, { id: user!.id }, { emailVerifiedAt: new Date() });
        return { returnTo: c.returnTo };
      }
      const authorization = randomBytes(32).toString("hex");
      await m.update(PasswordResetGrant, { userId: user!.id }, { consumedAt: new Date() });
      await m.insert(PasswordResetGrant, {
        tokenHash: digest(authorization),
        userId: user!.id,
        sessionHash: req.auth!.session.tokenHash,
        securityVersion: user!.securityVersion,
        expiresAt: new Date(Date.now() + policy.resetLifetimeMs),
        consumedAt: null,
      });
      return { authorization, returnTo: c.returnTo };
    });
    if (outcome.error) throw invalid(outcome.error);
    return outcome;
  }
  get resetCookie() {
    return this.config.production ? "__Secure-voic_reset" : "voic_reset";
  }
  get resetCookieOptions() {
    return {
      httpOnly: true,
      secure: this.config.production,
      sameSite: "strict" as const,
      path: "/api/v1/auth/password",
    };
  }
  async reset(req: AuthRequest, hashPassword: () => Promise<string>) {
    await this.limits.take("email-code:reset-ip", this.ip(req), 10, policy.windowMs);
    const values = req.headers.cookie
      ?.split(";")
      .map((c) => c.trim())
      .filter((c) => c.startsWith(`${this.resetCookie}=`));
    const raw = values?.length === 1 ? values[0]!.slice(this.resetCookie.length + 1) : "";
    if (!/^[a-f0-9]{64}$/.test(raw)) throw invalid("RESET_AUTH_INVALID");
    const tokenHash = digest(raw);
    const found = await this.source.getRepository(PasswordResetGrant).findOneBy({ tokenHash });
    if (
      !found ||
      found.consumedAt ||
      found.expiresAt.getTime() <= Date.now() ||
      found.sessionHash !== req.auth!.session.tokenHash
    )
      throw invalid("RESET_AUTH_INVALID");
    // Reject absent/stale authority and enforce its IP quota before expensive password hashing.
    // Recheck every condition under locks after hashing; no network/hash work holds DB locks.
    const passwordHash = await hashPassword();
    await this.source.transaction("READ COMMITTED", async (m) => {
      const user = await this.user(m, found.userId);
      const grant = await m.findOneOrFail(PasswordResetGrant, {
        where: { tokenHash },
        lock: { mode: "pessimistic_write" },
      });
      await this.session(m, req);
      if (
        !user ||
        user.suspendedAt ||
        grant.consumedAt ||
        grant.expiresAt.getTime() <= Date.now() ||
        grant.sessionHash !== req.auth!.session.tokenHash ||
        grant.securityVersion !== user.securityVersion
      )
        throw invalid("RESET_AUTH_INVALID");
      await m.update(
        AuthUser,
        { id: user.id },
        { passwordHash, securityVersion: user.securityVersion + 1 },
      );
      await m.delete(AuthSession, { userId: user.id });
      await this.invalidate(m, user.id);
    });
  }
  async invalidate(m: EntityManager, userId: string) {
    await m.update(PasswordResetGrant, { userId }, { consumedAt: new Date() });
    await m
      .createQueryBuilder()
      .update(EmailCodeChallenge)
      .set({ state: "superseded" })
      .where("userId=:userId AND state IN ('pending','active')", { userId })
      .execute();
  }
}
