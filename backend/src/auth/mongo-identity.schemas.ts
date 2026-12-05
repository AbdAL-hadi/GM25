import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Schema } from "mongoose";

// These models are registered only by the future MongoDB application module.
// Explicit index creation and data transfer precede switching any public route.
const options = (collection: string) => ({
  collection,
  strict: "throw" as const,
  versionKey: false as const,
  autoIndex: false,
  minimize: false,
});
const text = (maxlength: number) => ({ type: String, required: true, maxlength });
const optionalText = (maxlength: number) => ({ type: String, default: null, maxlength });

export const authUserSchema = new Schema(
  {
    id: text(36),
    email: text(254),
    passwordHash: { ...text(255), select: false },
    role: { type: String, required: true, enum: ["customer", "administrator", "sales", "content_editor"] },
    kind: { type: String, required: true, enum: ["individual", "company"] },
    name: text(100),
    company: optionalText(150),
    country: text(100),
    phone: optionalText(40),
    emailVerifiedAt: { type: Date, default: null },
    securityVersion: { type: Number, required: true, min: 0, select: false },
    createdAt: { type: Date, required: true },
    suspendedAt: { type: Date, default: null },
    staffRevision: { type: Number, required: true, min: 0 },
  },
  options("auth_users"),
);
authUserSchema.index({ id: 1 }, { unique: true, name: "user_id" });
authUserSchema.index({ email: 1 }, { unique: true, name: "user_email" });

export const authSessionSchema = new Schema(
  {
    tokenHash: text(64),
    userId: optionalText(36),
    securityVersion: { type: Number, required: true, min: 0 },
    expiresAt: { type: Date, required: true },
    assurance: { type: String, required: true, enum: ["anonymous", "password", "mfa"] },
    authenticatedAt: { type: Date, default: null },
    mfaAt: { type: Date, default: null },
    attempts: { type: Number, required: true, min: 0 },
  },
  options("auth_sessions"),
);
authSessionSchema.index({ tokenHash: 1 }, { unique: true, name: "session_token" });
authSessionSchema.index({ userId: 1, expiresAt: 1 }, { name: "session_user_expiry" });
authSessionSchema.index({ expiresAt: 1 }, { name: "session_expiry" });

export const authActionTokenSchema = new Schema(
  {
    tokenHash: text(64),
    userId: text(36),
    purpose: { type: String, required: true, enum: ["verify", "reset"] },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
  },
  options("auth_action_tokens"),
);
authActionTokenSchema.index({ tokenHash: 1 }, { unique: true, name: "action_token" });
authActionTokenSchema.index({ userId: 1, purpose: 1 }, { name: "action_user_purpose" });

export const emailCodeLimitSchema = new Schema(
  {
    bucket: text(64),
    windowStartedAt: { type: Date, required: true },
    sends: { type: Number, required: true, min: 0 },
    failures: { type: Number, required: true, min: 0 },
    nextSendAt: { type: Date, required: true },
    pendingId: optionalText(64),
    activeId: optionalText(64),
  },
  options("auth_email_code_limits"),
);
emailCodeLimitSchema.index({ bucket: 1 }, { unique: true, name: "email_code_bucket" });

export const emailCodeChallengeSchema = new Schema(
  {
    id: text(64),
    bucket: text(64),
    userId: optionalText(36),
    purpose: { type: String, required: true, enum: ["verify", "reset"] },
    sessionHash: text(64),
    securityVersion: { type: Number, required: true, min: 0 },
    verifier: { ...text(64), select: false },
    state: { type: String, required: true, enum: ["pending", "active", "failed", "superseded", "used"] },
    failures: { type: Number, required: true, min: 0 },
    expiresAt: { type: Date, required: true },
    recipient: text(254),
    lang: { type: String, required: true, enum: ["ar", "en"] },
    returnTo: text(2000),
  },
  options("auth_email_codes"),
);
emailCodeChallengeSchema.index({ id: 1 }, { unique: true, name: "email_code_id" });
emailCodeChallengeSchema.index({ userId: 1, purpose: 1 }, { name: "email_code_user" });
emailCodeChallengeSchema.index({ expiresAt: 1 }, { name: "email_code_expiry" });

export const passwordResetGrantSchema = new Schema(
  {
    tokenHash: text(64),
    userId: text(36),
    sessionHash: text(64),
    securityVersion: { type: Number, required: true, min: 0 },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
  },
  options("auth_password_reset_grants"),
);
passwordResetGrantSchema.index({ tokenHash: 1 }, { unique: true, name: "reset_grant_token" });
passwordResetGrantSchema.index({ userId: 1 }, { name: "reset_grant_user" });

export const identityModels = [
  { name: "AuthUser", schema: authUserSchema },
  { name: "AuthSession", schema: authSessionSchema },
  { name: "AuthActionToken", schema: authActionTokenSchema },
  { name: "EmailCodeLimit", schema: emailCodeLimitSchema },
  { name: "EmailCodeChallenge", schema: emailCodeChallengeSchema },
  { name: "PasswordResetGrant", schema: passwordResetGrantSchema },
];

@Module({ imports: [MongooseModule.forFeature(identityModels)], exports: [MongooseModule] })
export class MongoIdentityModelsModule {}
