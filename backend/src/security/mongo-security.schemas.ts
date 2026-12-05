import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Schema } from "mongoose";

const options = (collection: string) => ({
  collection,
  strict: "throw" as const,
  versionKey: false as const,
  autoIndex: false,
  minimize: false,
});
const text = (maxlength: number) => ({ type: String, required: true, maxlength });
const optionalText = (maxlength: number) => ({ type: String, default: null, maxlength });

export const staffFactorSchema = new Schema(
  {
    userId: text(36),
    secret: { ...optionalText(4096), select: false },
    confirmedAt: { type: Date, default: null },
    lastStep: optionalText(20),
    pending: { ...optionalText(4096), select: false },
    pendingSession: { ...optionalText(64), select: false },
    pendingUntil: { type: Date, default: null },
    failures: { type: Number, required: true, min: 0 },
    windowStarted: { type: Date, default: null },
  },
  options("staff_mfa_factors"),
);
staffFactorSchema.index({ userId: 1 }, { unique: true, name: "factor_user" });

export const staffRecoverySchema = new Schema(
  { userId: text(36), hash: { ...text(64), select: false }, consumedAt: { type: Date, default: null } },
  options("staff_recovery_codes"),
);
staffRecoverySchema.index({ userId: 1, hash: 1 }, { unique: true, name: "recovery_identity" });

export const staffInvitationSchema = new Schema(
  {
    id: text(36),
    tokenHash: { ...text(64), select: false },
    email: text(254),
    role: { type: String, required: true, enum: ["administrator", "sales", "content_editor"] },
    createdBy: text(36),
    createdAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
  },
  options("staff_invitations"),
);
staffInvitationSchema.index({ id: 1 }, { unique: true, name: "invitation_id" });
staffInvitationSchema.index({ tokenHash: 1 }, { unique: true, name: "invitation_token" });
staffInvitationSchema.index({ email: 1 }, { name: "invitation_email" });

export const staffAuditSchema = new Schema(
  {
    id: text(36),
    actorId: optionalText(36),
    actorRole: text(24),
    action: text(80),
    target: text(120),
    requestId: text(36),
    requestKey: optionalText(36),
    fingerprint: { ...optionalText(64), select: false },
    changes: { type: Schema.Types.Mixed, required: true },
    createdAt: { type: Date, required: true },
  },
  options("staff_audit_events"),
);
staffAuditSchema.index({ id: 1 }, { unique: true, name: "staff_audit_id" });
staffAuditSchema.index(
  { actorId: 1, requestKey: 1 },
  { unique: true, name: "staff_audit_receipt", partialFilterExpression: { requestKey: { $type: "string" } } },
);
staffAuditSchema.index({ createdAt: -1, id: -1 }, { name: "staff_audit_date" });
staffAuditSchema.index({ actorId: 1, createdAt: -1 }, { name: "staff_audit_actor" });
staffAuditSchema.index({ target: 1, createdAt: -1 }, { name: "staff_audit_target" });

export const staffAdministrationLockSchema = new Schema(
  { id: { type: Number, required: true } },
  options("staff_administration_lock"),
);
staffAdministrationLockSchema.index({ id: 1 }, { unique: true, name: "administration_lock" });

export const operationalRateLimitSchema = new Schema(
  {
    bucket: text(64),
    hits: { type: Number, required: true, min: 0 },
    expiresAt: { type: Date, required: true },
  },
  options("operational_rate_limits"),
);
operationalRateLimitSchema.index({ bucket: 1 }, { unique: true, name: "limit_bucket" });
operationalRateLimitSchema.index({ expiresAt: 1 }, { name: "limit_expiry" });

export const securityModels = [
  { name: "StaffFactor", schema: staffFactorSchema },
  { name: "StaffRecovery", schema: staffRecoverySchema },
  { name: "StaffInvitation", schema: staffInvitationSchema },
  { name: "StaffAudit", schema: staffAuditSchema },
  { name: "StaffAdministrationLock", schema: staffAdministrationLockSchema },
  { name: "OperationalRateLimit", schema: operationalRateLimitSchema },
];

@Module({ imports: [MongooseModule.forFeature(securityModels)], exports: [MongooseModule] })
export class MongoSecurityModelsModule {}
