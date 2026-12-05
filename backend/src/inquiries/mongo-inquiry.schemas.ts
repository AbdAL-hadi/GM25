import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Schema } from "mongoose";
import { submittedStatuses } from "./workflow.status.js";

const options = (collection: string) => ({
  collection,
  strict: "throw" as const,
  versionKey: false as const,
  autoIndex: false,
  minimize: false,
});
const text = (maxlength: number) => ({ type: String, required: true, maxlength });
const optionalText = (maxlength: number) => ({ type: String, default: null, maxlength });
const date = { type: Date, required: true };
const status = { type: String, required: true, enum: ["draft", ...submittedStatuses] };

export const customerInquirySchema = new Schema(
  {
    id: text(36), userId: text(36), creationKey: text(36), reference: text(32),
    status, revision: { type: Number, required: true, min: 0 },
    lang: { type: String, required: true, enum: ["ar", "en"] },
    fields: { type: Schema.Types.Mixed, required: true },
    contactEmail: text(254), submissionKey: optionalText(36),
    submittedRevision: { type: Number, default: null, min: 0 },
    createdAt: date, updatedAt: date, submittedAt: { type: Date, default: null },
  },
  options("customer_inquiries"),
);
customerInquirySchema.index({ id: 1 }, { unique: true, name: "inquiry_id" });
customerInquirySchema.index({ reference: 1 }, { unique: true, name: "inquiry_reference" });
customerInquirySchema.index({ userId: 1, creationKey: 1 }, { unique: true, name: "inquiry_creation" });
customerInquirySchema.index(
  { userId: 1, submissionKey: 1 },
  { unique: true, name: "inquiry_submission", partialFilterExpression: { submissionKey: { $type: "string" } } },
);
customerInquirySchema.index({ userId: 1, createdAt: -1, id: 1 }, { name: "inquiry_owner_date" });

export const inquiryLineSchema = new Schema(
  {
    id: text(36), inquiryId: text(36),
    position: { type: Number, required: true, min: 0 },
    productId: text(64), packageId: optionalText(80),
    quantity: optionalText(32),
    unit: { type: String, default: null, enum: [null, "packages", "kg", "L"] },
    requirements: { type: String, required: true, maxlength: 1000 },
    snapshot: { type: Schema.Types.Mixed, default: null },
  },
  options("customer_inquiry_lines"),
);
inquiryLineSchema.index({ id: 1 }, { unique: true, name: "line_id" });
inquiryLineSchema.index({ inquiryId: 1, position: 1 }, { unique: true, name: "inquiry_position" });
inquiryLineSchema.index({ productId: 1 }, { name: "line_product" });
inquiryLineSchema.index({ packageId: 1 }, { name: "line_package" });

export const inquiryHistorySchema = new Schema(
  { id: text(36), inquiryId: text(36), status: { type: String, required: true, enum: submittedStatuses }, occurredAt: date },
  options("customer_inquiry_history"),
);
inquiryHistorySchema.index({ id: 1 }, { unique: true, name: "history_id" });
inquiryHistorySchema.index({ inquiryId: 1, occurredAt: 1, id: 1 }, { name: "inquiry_history_date" });

export const inquiryNotificationSchema = new Schema(
  {
    id: text(36), inquiryId: text(36),
    audience: { type: String, required: true, enum: ["customer", "company"] },
    eventId: text(36),
    kind: { type: String, required: true, enum: ["submission", "staff_update", "customer_reply"] },
    recipient: text(254),
    state: { type: String, required: true, enum: ["pending", "sending", "captured", "sent", "failed"] },
    attempts: { type: Number, required: true, min: 0 },
    nextAttemptAt: date,
  },
  options("inquiry_notifications"),
);
inquiryNotificationSchema.index({ id: 1 }, { unique: true, name: "notification_id" });
inquiryNotificationSchema.index({ inquiryId: 1, eventId: 1, audience: 1 }, { unique: true, name: "inquiry_event_audience" });
inquiryNotificationSchema.index({ state: 1, nextAttemptAt: 1 }, { name: "notification_due" });

export const inquiryActionSchema = new Schema(
  {
    id: text(36), inquiryId: text(36), actorId: text(36), key: text(36), fingerprint: text(64),
    type: { type: String, required: true, enum: ["status", "message", "note", "reply"] },
    revision: { type: Number, required: true, min: 0 }, createdAt: date,
  },
  options("inquiry_actions"),
);
inquiryActionSchema.index({ id: 1 }, { unique: true, name: "action_id" });
inquiryActionSchema.index({ actorId: 1, key: 1 }, { unique: true, name: "inquiry_actor_key" });
inquiryActionSchema.index({ inquiryId: 1 }, { name: "inquiry_action_parent" });

const conversationFields = {
  id: text(36), inquiryId: text(36), actionId: text(36), text: { type: String, required: true }, createdAt: date,
};
export const inquiryMessageSchema = new Schema(
  { ...conversationFields, sender: { type: String, required: true, enum: ["customer", "staff"] } },
  options("inquiry_messages"),
);
export const inquiryInternalNoteSchema = new Schema(conversationFields, options("inquiry_internal_notes"));
for (const schema of [inquiryMessageSchema, inquiryInternalNoteSchema]) {
  schema.index({ id: 1 }, { unique: true, name: "conversation_id" });
  schema.index({ actionId: 1 }, { unique: true, name: "action_once" });
  schema.index({ inquiryId: 1, createdAt: 1, id: 1 }, { name: "parent_date" });
}

export const inquiryAuditSchema = new Schema(
  {
    id: text(36), inquiryId: text(36), actionId: text(36), actorId: text(36),
    requestId: optionalText(36), actorRole: text(24), action: text(24),
    metadata: { type: Schema.Types.Mixed, required: true }, createdAt: date,
  },
  options("inquiry_audit_events"),
);
inquiryAuditSchema.index({ id: 1 }, { unique: true, name: "inquiry_audit_id" });
inquiryAuditSchema.index({ actionId: 1 }, { unique: true, name: "audit_action" });
inquiryAuditSchema.index({ inquiryId: 1, createdAt: 1, id: 1 }, { name: "audit_parent" });

export const inquiryModels = [
  { name: "CustomerInquiry", schema: customerInquirySchema },
  { name: "InquiryLine", schema: inquiryLineSchema },
  { name: "InquiryHistory", schema: inquiryHistorySchema },
  { name: "InquiryNotification", schema: inquiryNotificationSchema },
  { name: "InquiryAction", schema: inquiryActionSchema },
  { name: "InquiryMessage", schema: inquiryMessageSchema },
  { name: "InquiryInternalNote", schema: inquiryInternalNoteSchema },
  { name: "InquiryAudit", schema: inquiryAuditSchema },
];

@Module({ imports: [MongooseModule.forFeature(inquiryModels)], exports: [MongooseModule] })
export class MongoInquiryModelsModule {}
