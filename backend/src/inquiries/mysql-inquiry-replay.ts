import type { EntityManager } from "typeorm";
import { CatalogPackage, CatalogProduct } from "../catalog/catalog.entities.js";
import { ContentMedia } from "../content/content.entities.js";
import { historyHash, snapshotMediaPaths } from "../content/history-data.js";
import { hasPermission } from "../security/permissions.js";
import type { Role } from "../auth/auth.entities.js";
import type { EditorialOperation } from "../content/editorial-journal.js";
import {
  CustomerInquiry,
  InquiryHistory,
  InquiryLine,
  InquiryNotification,
} from "./inquiry.entities.js";
import type { InquiryJournalChange, JournaledInquiry } from "./inquiry-journal-data.js";
import { workflowTransitions } from "./workflow.dto.js";
import { InquiryAction, InquiryAudit, InquiryMessage } from "./workflow.entities.js";

const children = {
  lines: InquiryLine,
  history: InquiryHistory,
  actions: InquiryAction,
  audits: InquiryAudit,
  messages: InquiryMessage,
  notifications: InquiryNotification,
} as const;
const keys = Object.keys(children) as (keyof typeof children)[];

export async function readReplayInquiry(
  manager: EntityManager,
  id: string,
): Promise<JournaledInquiry | null> {
  const record = await manager.findOne(CustomerInquiry, {
    where: { id },
    lock: { mode: "pessimistic_write" },
  });
  if (!record) return null;
  const data = { id, record } as JournaledInquiry;
  for (const key of keys)
    Object.assign(data, { [key]: await manager.findBy(children[key], { inquiryId: id }) });
  return data;
}

export function inquiryReplayHash(value: JournaledInquiry | null) {
  return historyHash(
    value && {
      ...value,
      ...Object.fromEntries(
        keys.map((key) => [key, [...value[key]].sort((a, b) => a.id.localeCompare(b.id))]),
      ),
    },
  );
}

export async function applyInquiryReplay(
  manager: EntityManager,
  change: InquiryJournalChange,
  operation: EditorialOperation,
) {
  const { before, after, type } = change;
  const { id, record } = after;
  if (
    id !== record.id ||
    (before && (before.id !== id || before.record.userId !== record.userId)) ||
    record.revision !== (before?.record.revision ?? 0) + 1
  )
    throw new Error("Invalid inquiry identity or revision transition");
  if (type === "create") {
    if (
      before ||
      record.status !== "draft" ||
      record.creationKey !== operation.requestKey ||
      keys.some((key) => after[key].length)
    )
      throw new Error("Invalid inquiry creation event");
  } else if (type === "status") {
    const action = after.actions.at(-1),
      audit = after.audits.at(-1);
    if (
      !before ||
      record.status === "draft" ||
      !workflowTransitions(before.record.status).includes(record.status) ||
      action?.type !== "status" ||
      action?.actorId !== operation.actorId ||
      action.key !== operation.requestKey ||
      action?.fingerprint !== operation.fingerprint ||
      audit?.actionId !== action.id ||
      audit.actorId !== operation.actorId ||
      !["administrator", "sales"].includes(audit.actorRole) ||
      !hasPermission(audit.actorRole as Role, "inquiries:manage")
    )
      throw new Error("Invalid inquiry status event");
  } else if (
    !before ||
    before.record.status !== "draft" ||
    record.userId !== operation.actorId ||
    (type === "save"
      ? record.status !== "draft"
      : type !== "submit" ||
        record.status !== "submitted" ||
        record.submissionKey !== operation.requestKey ||
        !record.submittedAt ||
        !after.lines.length)
  ) {
    throw new Error("Invalid inquiry customer event");
  }
  if (type === "create" && record.userId !== operation.actorId)
    throw new Error("Inquiry owner differs from creator");
  const current = await readReplayInquiry(manager, id);
  if (inquiryReplayHash(current) !== inquiryReplayHash(before))
    throw new Error("MySQL inquiry diverged from replay base");
  for (const line of after.lines) {
    if (
      !(await manager.existsBy(CatalogProduct, { id: line.productId })) ||
      (line.packageId &&
        !(await manager.existsBy(CatalogPackage, {
          id: line.packageId,
          productId: line.productId,
        })))
    )
      throw new Error("Inquiry catalog reference is invalid");
    for (const url of snapshotMediaPaths(line.snapshot)) {
      if (
        url.startsWith("/api/v1/media/") &&
        !(await manager.existsBy(ContentMedia, { url, archived: false }))
      )
        throw new Error("Inquiry media reference is invalid");
    }
  }
  if (before) await manager.update(CustomerInquiry, { id }, record);
  else await manager.insert(CustomerInquiry, record);
  for (const key of keys) {
    const table = children[key];
    if (after[key].some((row) => row.inquiryId !== id))
      throw new Error("Inquiry child has a different parent");
    if (key === "lines" && type === "save") {
      await manager.delete(InquiryLine, { inquiryId: id });
      if (after.lines.length) await manager.insert(InquiryLine, after.lines);
      continue;
    }
    const old = new Map(before?.[key].map((row) => [row.id, row]));
    for (const row of after[key]) {
      const previous = old.get(row.id);
      if (!previous) await manager.insert(table, row);
      else if (historyHash(previous) !== historyHash(row)) {
        if (key !== "lines" || type !== "submit") throw new Error("Inquiry history is append-only");
        await manager.update(table, { id: row.id }, row);
      }
      old.delete(row.id);
    }
    if (old.size) throw new Error("Inquiry history rows cannot be removed");
  }
  if (inquiryReplayHash(await readReplayInquiry(manager, id)) !== inquiryReplayHash(after))
    throw new Error("MySQL did not preserve the inquiry aggregate");
}
