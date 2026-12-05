import { Body, CanActivate, Controller, ExecutionContext, Injectable, Module,
  Post, Get, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { MongoAuthModule, MongoAuthService, type MongoAuthRequest } from "../auth/mongo-auth.module.js";
import { exact, text, bad } from "../content/content.validation.js";
import { MongoMfaCoreModule, MongoMfaStore } from "./mongo-mfa.store.js";

@Injectable()
class MongoMfaBoundary implements CanActivate {
  constructor(private readonly auth: MongoAuthService) {}
  async canActivate(context: ExecutionContext) {
    await this.auth.boundary(context.switchToHttp().getRequest<MongoAuthRequest>());
    return true;
  }
}

type Proof = { code?: string; recoveryCode?: string };
const proof = (input: any): Proof => ({ code: input.code, recoveryCode: input.recoveryCode });
const password = (value: unknown) => {
  text(value, 128);
  if (typeof value !== "string" || !value.length) bad();
  return value as string;
};

@Controller("staff-security")
@UseGuards(MongoMfaBoundary)
class MongoMfaController {
  constructor(private readonly auth: MongoAuthService, private readonly mfa: MongoMfaStore) {}
  @Get("status") status(@Req() req: MongoAuthRequest) {
    const user = this.auth.staffIdentity(req);
    return this.mfa.status(user.id, req.auth!.session.tokenHash);
  }
  @Post("enrollment") enrollment(@Req() req: MongoAuthRequest, @Body() input: any) {
    exact(input, ["password", "code", "recoveryCode"]);
    const user = this.auth.staffIdentity(req);
    return this.mfa.begin(user.id, req.auth!.session.tokenHash,
      password(input.password), proof(input));
  }
  @Post("enrollment/confirm") async confirm(@Req() req: MongoAuthRequest,
    @Res({ passthrough: true }) res: Response, @Body() input: any) {
    exact(input, ["code"]);
    text(input.code, 6);
    const user = this.auth.staffIdentity(req);
    const result = await this.mfa.confirm(user.id, req.auth!.session.tokenHash, input.code);
    return { session: await this.auth.finishMfa(req, res, result.token, 12 * 60 * 60_000),
      recoveryCodes: result.recoveryCodes };
  }
  @Post("challenge") async challenge(@Req() req: MongoAuthRequest,
    @Res({ passthrough: true }) res: Response, @Body() input: any) {
    exact(input, ["code", "recoveryCode"]);
    const user = this.auth.staffIdentity(req);
    const result = await this.mfa.challenge(user.id, req.auth!.session.tokenHash, proof(input));
    return this.auth.finishMfa(req, res, result.token, 12 * 60 * 60_000);
  }
  private async sensitive(req: MongoAuthRequest, res: Response, input: any,
    action: "reauthenticate" | "recovery" | "password") {
    exact(input, ["password", "code", "recoveryCode",
      ...(action === "password" ? ["newPassword"] : [])]);
    const user = this.auth.require(req);
    password(input.password);
    if (action === "password") {
      text(input.newPassword, 128);
      if (input.newPassword.length < 15) bad();
    }
    const result = await this.mfa.sensitive(user.id, req.auth!.session.tokenHash,
      input.password, proof(input), action, input.newPassword);
    return { session: await this.auth.finishMfa(req, res, result.token, 12 * 60 * 60_000),
      ...(result.recoveryCodes ? { recoveryCodes: result.recoveryCodes } : {}) };
  }
  @Post("reauthenticate") recent(@Req() req: MongoAuthRequest,
    @Res({ passthrough: true }) res: Response, @Body() input: any) {
    return this.sensitive(req, res, input, "reauthenticate");
  }
  @Post("recovery-codes") recovery(@Req() req: MongoAuthRequest,
    @Res({ passthrough: true }) res: Response, @Body() input: any) {
    return this.sensitive(req, res, input, "recovery");
  }
  @Post("password") changePassword(@Req() req: MongoAuthRequest,
    @Res({ passthrough: true }) res: Response, @Body() input: any) {
    return this.sensitive(req, res, input, "password");
  }
}

@Module({
  imports: [MongoAuthModule, MongoMfaCoreModule],
  controllers: [MongoMfaController], providers: [MongoMfaBoundary],
})
export class MongoMfaModule {}
