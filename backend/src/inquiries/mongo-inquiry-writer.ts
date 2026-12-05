import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { AuthUser } from "../auth/auth.entities.js";
import { historyHash } from "../content/history-data.js";
import { journalObjectId } from "../content/editorial-journal.js";
import type { MongoEditorialStore } from "../content/mongo-editorial.store.js";
import { hasPermission } from "../security/permissions.js";
import type { CreateInquiryDto, SaveInquiryDto, SubmitInquiryDto } from "./inquiry.dto.js";
import type { CustomerInquiry, InquiryNotification } from "./inquiry.entities.js";
import type { JournaledInquiry } from "./inquiry-journal-data.js";
import { validateInquiryLines } from "./inquiry-lines.js";
import { workflowTransitions } from "./workflow.dto.js";
import type { SubmittedStatus } from "./workflow.entities.js";

type Actor = Pick<
  AuthUser,
  "id" | "role" | "kind" | "name" | "country" | "company" | "phone" | "email" | "emailVerifiedAt"
>;
type Command =
  | { type: "create"; input: CreateInquiryDto }
  | { type: "save"; id: string; key: string; input: SaveInquiryDto }
  | { type: "submit"; id: string; input: SubmitInquiryDto }
  | {
      type: "status";
      id: string;
      input: { key: string; revision: number; status: SubmittedStatus; text?: string };
      requestId?: string;
    };

const fieldsError = () => new BadRequestException({ code: "INQUIRY_FIELDS" });

/** Internal command interface. A future HTTP adapter must authenticate the current customer/staff and validate its DTO first. */
export class MongoInquiryWriter {
  constructor(
    private readonly store: MongoEditorialStore,
    private readonly config: { production: boolean; staffWrites: boolean; inbox: string },
  ) {}

  apply(actor: Actor, command: Command) {
    const { input, type } = command;
    if (type === "status") {
      if (!this.config.staffWrites || !hasPermission(actor.role, "inquiries:manage"))
        throw new ForbiddenException();
    } else if (actor.role !== "customer") throw new ForbiddenException();
    if ((type === "status" || type === "submit") && !actor.emailVerifiedAt)
      throw new ForbiddenException({ code: "EMAIL_UNVERIFIED" });
    const key =
      command.type === "create"
        ? command.input.creationKey
        : command.type === "save"
          ? command.key
          : command.input.key;
    const id =
      command.type === "create" ? journalObjectId("inquiry", `${actor.id}:${key}`) : command.id;
    const fingerprint = historyHash({ id, type, input });
    return this.store.writeInquiry(
      { actorId: actor.id, requestKey: key, fingerprint },
      id,
      type,
      async (before, catalog) => {
        const now = new Date();
        if (command.type === "create") {
          if (before) throw new ConflictException({ code: "IDEMPOTENCY_CONFLICT" });
          const record: CustomerInquiry = {
            id,
            userId: actor.id,
            creationKey: key,
            lang: command.input.lang,
            reference: `VOIC-${id.replaceAll("-", "").slice(0, 20).toUpperCase()}`,
            revision: 1,
            status: "draft",
            fields: {
              kind: actor.kind,
              name: actor.name,
              destination: actor.country,
              company: actor.company || "",
              phone: actor.phone || "",
              notes: "",
            },
            contactEmail: actor.email,
            submissionKey: null,
            submittedRevision: null,
            createdAt: now,
            updatedAt: now,
            submittedAt: null,
          };
          return {
            id,
            record,
            lines: [],
            history: [],
            actions: [],
            audits: [],
            messages: [],
            notifications: [],
          };
        }
        if (!before || (type !== "status" && before.record.userId !== actor.id))
          throw new NotFoundException();
        const after: JournaledInquiry = structuredClone(before);
        const record = after.record;
        if (
          record.revision !== command.input.revision ||
          (type !== "status" && record.status !== "draft")
        )
          throw new ConflictException({ code: "INQUIRY_CONFLICT" });
        const read = catalog.findOneBy.bind(catalog);
        record.revision++;
        record.updatedAt = now;
        const enqueue = (
          audience: InquiryNotification["audience"],
          recipient: string,
          kind: InquiryNotification["kind"],
          eventId: string,
        ) =>
          after.notifications.push({
            id: randomUUID(),
            inquiryId: id,
            audience,
            recipient,
            kind,
            eventId,
            state: "pending",
            attempts: 0,
            nextAttemptAt: now,
          });
        switch (command.type) {
          case "save": {
            const { items, fields, lang } = command.input;
            if (
              items.length > 30 ||
              new Set(items.map((line) => line.productId)).size !== items.length
            )
              throw fieldsError();
            await validateInquiryLines(read, this.config.production, items, lang, false);
            record.lang = lang;
            record.fields = Object.fromEntries(
              Object.entries(fields).map(([key, value]) => [key, value.trim()]),
            ) as CustomerInquiry["fields"];
            if (record.fields.kind === "individual") record.fields.company = "";
            after.lines = items.map((line, position) => ({
              ...line,
              id: randomUUID(),
              inquiryId: id,
              position,
              packageId: line.packageId ?? null,
              quantity: line.quantity == null ? null : line.quantity.toFixed(3),
              unit: line.unit ?? null,
              requirements: line.requirements.trim(),
              snapshot: null,
            }));
            break;
          }
          case "submit": {
            const fields = record.fields;
            if (
              !after.lines.length ||
              !fields.name ||
              !fields.destination ||
              (fields.kind === "company" && !fields.company)
            )
              throw fieldsError();
            const snapshots = await validateInquiryLines(
              read,
              this.config.production,
              after.lines.map((line) => ({
                ...line,
                quantity: line.quantity == null ? null : Number(line.quantity),
              })),
              record.lang,
              true,
            );
            for (const line of after.lines)
              line.snapshot = snapshots.find(
                (snapshot) => snapshot.productId === line.productId,
              )!.value;
            Object.assign(record, {
              status: "submitted",
              submissionKey: key,
              submittedRevision: command.input.revision,
              submittedAt: now,
              contactEmail: actor.email,
            });
            after.history.push({
              id: randomUUID(),
              inquiryId: id,
              status: "submitted",
              occurredAt: now,
            });
            enqueue("customer", actor.email, "submission", "submission");
            enqueue("company", this.config.inbox, "submission", "submission");
            break;
          }
          case "status": {
            if (record.status === "draft" || !record.submittedAt) throw new NotFoundException();
            if (["closed", "cancelled"].includes(record.status))
              throw new ConflictException({ code: "WORKFLOW_CLOSED" });
            const from = record.status,
              to = command.input.status,
              text = command.input.text?.trim() || "";
            if (!workflowTransitions(from).includes(to))
              throw new BadRequestException({ code: "WORKFLOW_TRANSITION" });
            if (
              text.length > 4000 ||
              /\x00/.test(text) ||
              (["awaiting_customer", "responded", "closed"].includes(to) && !text)
            )
              throw new BadRequestException({ code: "WORKFLOW_FIELDS" });
            const actionId = randomUUID();
            record.status = to;
            after.actions.push({
              id: actionId,
              inquiryId: id,
              actorId: actor.id,
              key,
              fingerprint,
              type: "status",
              revision: record.revision,
              createdAt: now,
            });
            after.audits.push({
              id: randomUUID(),
              inquiryId: id,
              actionId,
              actorId: actor.id,
              actorRole: actor.role,
              action: type,
              metadata: { from, to, revision: record.revision },
              requestId: command.requestId ?? null,
              createdAt: now,
            });
            if (text)
              after.messages.push({
                id: randomUUID(),
                inquiryId: id,
                actionId,
                sender: "staff",
                text,
                createdAt: now,
              });
            after.history.push({ id: randomUUID(), inquiryId: id, status: to, occurredAt: now });
            enqueue("customer", record.contactEmail, "staff_update", actionId);
            break;
          }
        }
        return after;
      },
    );
  }
}
