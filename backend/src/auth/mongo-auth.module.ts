import {
  BadRequestException, Body, CanActivate, ConflictException, Controller, ExecutionContext,
  ForbiddenException, Get, Inject, Injectable, Module, Optional, Patch, Post, Req, Res,
  UnauthorizedException, UseGuards,
} from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import * as argon2 from "argon2";
import { ENVIRONMENT } from "../config/configuration.module.js";
import type { MongoRuntimeEnvironment } from "../config/mongo-runtime-environment.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { MongoRuntimeModule } from "../database/mongodb/runtime.module.js";
import { hasPermission, permissionMatrix, type Permission } from "../security/permissions.js";
import type { Role } from "./auth.entities.js";
import { AUTH_CONFIG, authConfiguration, type AuthConfig } from "./auth.config.js";
import {
  ChangePasswordDto, ChallengeIdDto, EmailCodeDto, EmailDto, LoginDto,
  ProfileDto, RegisterDto, ResetDto,
} from "./auth.dto.js";
import { csrfToken, passwordOptions, publicUser } from "./auth.shared.js";
import { MongoEmailCodeCoreModule, MongoEmailCodeStore } from "./mongo-email-code.store.js";
import { MongoIdentityCoreModule, MongoIdentityStore,
  type MongoSession, type MongoUser } from "./mongo-identity.store.js";
import { takeMongoRateLimit } from "./mongo-rate-limit.js";
import { emailCodePolicy } from "./email-code.crypto.js";

type Context = { token: string; session: MongoSession; user: MongoUser | null };
export type MongoAuthRequest = Request & { auth?: Context; sessionExpired?: boolean };
const ip = (request: Request) => request.ip || request.socket.remoteAddress || "unknown";

@Injectable()
export class MongoAuthService {
  readonly cookieName: string;
  constructor(
    private readonly identity: MongoIdentityStore,
    private readonly codes: MongoEmailCodeStore,
    private readonly connection: MongoConnection,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
    @Optional() private readonly limitsCollection = "operational_rate_limits",
    @Optional() private readonly factorsCollection = "staff_mfa_factors",
    private readonly customerOnly = false,
  ) {
    this.cookieName = config.production ? "__Host-voic_session" : "voic_session";
  }

  private async limit(scope: string, identity: string, max: number, windowMs = 15 * 60_000) {
    await this.connection.run((db) => takeMongoRateLimit(db, scope, identity, max,
      windowMs, this.limitsCollection));
  }

  async boundary(req: MongoAuthRequest, allowQuery = false) {
    await this.connection.run((db) => db.command({ ping: 1 }));
    await this.limit("all", ip(req), 1000);
    if (!allowQuery && Object.keys(req.query).length) throw new BadRequestException();
    const raw = req.headers.cookie?.split(";").map((value) => value.trim())
      .filter((value) => value.startsWith(`${this.cookieName}=`));
    const token = raw?.length === 1 ? raw[0]!.slice(this.cookieName.length + 1) : "";
    if (/^[a-f0-9]{64}$/.test(token)) req.auth = await this.identity.resolve(token) ?? undefined;
    if (this.customerOnly && req.auth?.user && req.auth.user.role !== "customer")
      throw new ForbiddenException();
    req.sessionExpired = !!raw?.length && !req.auth;
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const supplied = req.get("X-CSRF-Token") || "";
      if (!req.auth || !/^[a-f0-9]{64}$/.test(supplied) ||
        !timingSafeEqual(Buffer.from(supplied), Buffer.from(csrfToken(req.auth.token))) ||
        !this.config.origins.includes(req.get("Origin") || "") ||
        !req.is("application/json")) throw new ForbiddenException();
    }
  }

  private user(req: MongoAuthRequest) {
    const user = req.auth?.user;
    if (!user) throw new UnauthorizedException();
    if (user.suspendedAt) throw new ForbiddenException({ code: "STAFF_SUSPENDED" });
    return user;
  }

  staffIdentity(req: MongoAuthRequest) {
    const user = this.user(req);
    if (user.role === "customer") throw new ForbiddenException();
    return user;
  }

  require(req: MongoAuthRequest, roles?: readonly Role[]) {
    const user = this.user(req);
    if (user.role !== "customer") {
      const session = req.auth!.session;
      if (session.assurance !== "mfa" || !session.mfaAt || !session.authenticatedAt)
        throw new ForbiddenException({ code: "MFA_REQUIRED" });
    }
    if (roles && !roles.includes(user.role)) throw new ForbiddenException();
    return user;
  }

  permission(req: MongoAuthRequest, permission: Permission) {
    const user = this.require(req);
    if (!hasPermission(user.role, permission))
      throw new ForbiddenException({ code: "STAFF_FORBIDDEN" });
    return user;
  }

  private cookie(res: Response, token: string, maxAge: number) {
    res.cookie(this.cookieName, token, {
      httpOnly: true, secure: this.config.production, sameSite: "lax", path: "/", maxAge,
    });
  }

  private clearCookie(res: Response) {
    res.clearCookie(this.cookieName, {
      httpOnly: true, secure: this.config.production, sameSite: "lax", path: "/",
    });
  }

  private async sessionView(context: Context, sessionExpired = false) {
    const user = context.user;
    const enrolled = user && user.role !== "customer"
      ? await this.connection.run(async (db) =>
        !!(await db.collection(this.factorsCollection).findOne({ userId: user.id }))?.confirmedAt)
      : false;
    const complete = user && user.role !== "customer" && !user.suspendedAt &&
      context.session.assurance === "mfa" && !!context.session.mfaAt &&
      !!context.session.authenticatedAt;
    return {
      user: user ? publicUser(user) : null,
      csrfToken: csrfToken(context.token), sessionExpired,
      staffAuth: !user || user.role === "customer" ? "none"
        : user.suspendedAt ? "suspended" : !user.emailVerifiedAt ? "verify_email"
          : complete ? "complete" : enrolled ? "challenge" : "enroll",
      permissions: complete ? permissionMatrix[user!.role] : [],
    };
  }

  async current(req: MongoAuthRequest, res: Response) {
    if (!req.auth) {
      await this.limit("session", ip(req), 120);
      const next = await this.identity.newSession(null);
      this.cookie(res, next.token, next.maxAge);
      req.auth = next;
    }
    return this.sessionView(req.auth, !!req.sessionExpired);
  }

  async register(req: MongoAuthRequest, dto: RegisterDto) {
    try {
      await this.identity.createCustomer(dto, ip(req));
    } catch (error) {
      // Existing MySQL contract returns the same verification challenge for duplicates.
      if (!(error instanceof ConflictException &&
        (error.getResponse() as { code?: string }).code === "ACCOUNT_EXISTS")) throw error;
    }
    return this.codes.issue(dto.email, "verify", req.auth!.session.tokenHash, ip(req),
      dto.lang, dto.returnTo);
  }

  async login(req: MongoAuthRequest, res: Response, dto: LoginDto) {
    const next = await this.identity.login(dto.email, dto.password, ip(req),
      req.auth?.session.tokenHash, this.customerOnly);
    this.cookie(res, next.token, next.maxAge);
    req.auth = next;
    return this.sessionView(next);
  }

  async finishMfa(req: MongoAuthRequest, res: Response, token: string, maxAge: number) {
    const next = await this.identity.resolve(token);
    if (!next?.user || next.session.assurance !== "mfa") throw new UnauthorizedException();
    this.cookie(res, token, maxAge);
    req.auth = next;
    return this.sessionView(next);
  }

  async logout(req: MongoAuthRequest, res: Response) {
    if (req.body && Object.keys(req.body).length) throw new BadRequestException();
    await this.identity.revokeSession(req.auth!.session.tokenHash);
    this.clearCookie(res);
    return { ok: true };
  }

  requestMail(req: MongoAuthRequest, dto: EmailDto, purpose: "verify" | "reset") {
    return this.codes.issue(dto.email, purpose, req.auth!.session.tokenHash, ip(req),
      dto.lang, dto.returnTo);
  }

  codeStatus(req: MongoAuthRequest, id: string) {
    return this.codes.status(req.auth!.session.tokenHash, id);
  }

  codeResend(req: MongoAuthRequest, id: string) {
    return this.codes.resend(id, req.auth!.session.tokenHash, ip(req));
  }

  redeem(req: MongoAuthRequest, dto: EmailCodeDto, purpose: "verify" | "reset") {
    return this.codes.redeem(dto.challengeId, dto.code, purpose,
      req.auth!.session.tokenHash, ip(req), req.auth?.user?.id);
  }

  get resetCookie() {
    return this.config.production ? "__Secure-voic_reset" : "voic_reset";
  }

  get resetCookieOptions() {
    return { httpOnly: true, secure: this.config.production, sameSite: "strict" as const,
      path: "/api/v1/auth/password" };
  }

  async reset(req: MongoAuthRequest, dto: ResetDto, res: Response) {
    const values = req.headers.cookie?.split(";").map((value) => value.trim())
      .filter((value) => value.startsWith(`${this.resetCookie}=`));
    const raw = values?.length === 1 ? values[0]!.slice(this.resetCookie.length + 1) : "";
    await this.codes.reset(raw, req.auth!.session.tokenHash, ip(req),
      () => argon2.hash(dto.password, passwordOptions));
    res.clearCookie(this.resetCookie, this.resetCookieOptions);
    return { ok: true };
  }

  profileRead(req: MongoAuthRequest) {
    return publicUser(this.require(req, ["customer"]));
  }

  async profileUpdate(req: MongoAuthRequest, dto: ProfileDto) {
    const user = this.require(req, ["customer"]);
    const updated = await this.identity.updateProfile(user.id, req.auth!.session.tokenHash, dto);
    req.auth!.user = updated;
    return publicUser(updated);
  }

  async changePassword(req: MongoAuthRequest, dto: ChangePasswordDto, res: Response) {
    const user = this.require(req, ["customer"]);
    await this.limit("password", user.id, 5);
    await this.identity.changePassword(user.id, user.securityVersion,
      dto.currentPassword, dto.password);
    this.clearCookie(res);
    return { ok: true };
  }
}

@Injectable()
class MongoAuthBoundary implements CanActivate {
  constructor(private readonly auth: MongoAuthService) {}
  async canActivate(context: ExecutionContext) {
    await this.auth.boundary(context.switchToHttp().getRequest<MongoAuthRequest>());
    return true;
  }
}

@Controller()
@UseGuards(MongoAuthBoundary)
class MongoAuthController {
  constructor(private readonly auth: MongoAuthService) {}
  @Get("auth/session") current(@Req() r: MongoAuthRequest, @Res({ passthrough: true }) s: Response) {
    return this.auth.current(r, s);
  }
  @Post("auth/register") register(@Req() r: MongoAuthRequest, @Body() d: RegisterDto) {
    return this.auth.register(r, d);
  }
  @Post("auth/login") login(@Req() r: MongoAuthRequest, @Body() d: LoginDto,
    @Res({ passthrough: true }) s: Response) { return this.auth.login(r, s, d); }
  @Post("auth/logout") logout(@Req() r: MongoAuthRequest,
    @Res({ passthrough: true }) s: Response) { return this.auth.logout(r, s); }
  @Post("auth/verification/resend") resend(@Req() r: MongoAuthRequest, @Body() d: EmailDto) {
    return this.auth.requestMail(r, d, "verify");
  }
  @Post("auth/email-code/status") status(@Req() r: MongoAuthRequest, @Body() d: ChallengeIdDto) {
    return this.auth.codeStatus(r, d.challengeId);
  }
  @Post("auth/email-code/resend") codeResend(@Req() r: MongoAuthRequest,
    @Body() d: ChallengeIdDto) { return this.auth.codeResend(r, d.challengeId); }
  @Post("auth/verification/confirm") async verify(@Req() r: MongoAuthRequest,
    @Body() d: EmailCodeDto) {
    const result = await this.auth.redeem(r, d, "verify");
    return { ok: true, returnTo: result.returnTo };
  }
  @Post("auth/password/forgot") forgot(@Req() r: MongoAuthRequest, @Body() d: EmailDto) {
    return this.auth.requestMail(r, d, "reset");
  }
  @Post("auth/password/code") async recoveryCode(@Req() r: MongoAuthRequest,
    @Body() d: EmailCodeDto, @Res({ passthrough: true }) s: Response) {
    const result = await this.auth.redeem(r, d, "reset");
    s.cookie(this.auth.resetCookie, result.authorization, {
      ...this.auth.resetCookieOptions, maxAge: emailCodePolicy.resetLifetimeMs,
    });
    return { ok: true, expiresIn: emailCodePolicy.resetLifetimeMs / 1000 };
  }
  @Post("auth/password/reset") reset(@Req() r: MongoAuthRequest, @Body() d: ResetDto,
    @Res({ passthrough: true }) s: Response) { return this.auth.reset(r, d, s); }
  @Get("account/profile") profile(@Req() r: MongoAuthRequest) { return this.auth.profileRead(r); }
  @Patch("account/profile") update(@Req() r: MongoAuthRequest, @Body() d: ProfileDto) {
    return this.auth.profileUpdate(r, d);
  }
  @Post("account/password") password(@Req() r: MongoAuthRequest, @Body() d: ChangePasswordDto,
    @Res({ passthrough: true }) s: Response) { return this.auth.changePassword(r, d, s); }
  @Get("staff/access") staff(@Req() r: MongoAuthRequest) {
    const user = this.auth.permission(r, "staff:access");
    return { role: user.role, permissions: permissionMatrix[user.role] ?? [] };
  }
}

@Module({
  imports: [MongoRuntimeModule, MongoIdentityCoreModule, MongoEmailCodeCoreModule],
  controllers: [MongoAuthController],
  providers: [
    { provide: MongoAuthService,
      inject: [MongoIdentityStore, MongoEmailCodeStore, MongoConnection, AUTH_CONFIG, ENVIRONMENT],
      useFactory: (identity: MongoIdentityStore, codes: MongoEmailCodeStore,
        connection: MongoConnection, config: AuthConfig, environment: MongoRuntimeEnvironment) =>
        new MongoAuthService(identity, codes, connection, config,
          "operational_rate_limits", "staff_mfa_factors", !!environment.customerAuth),
    },
    MongoAuthBoundary,
    { provide: AUTH_CONFIG, inject: [ENVIRONMENT],
      useFactory: (environment: MongoRuntimeEnvironment) => authConfiguration(environment) }],
  exports: [MongoAuthService, AUTH_CONFIG],
})
export class MongoAuthModule {}
