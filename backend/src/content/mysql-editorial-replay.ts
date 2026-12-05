import { Decimal128, type Document } from "mongodb";
import { applyInquiryReplay } from "../inquiries/mysql-inquiry-replay.js";
import { In, type DataSource, type EntityManager, type EntityTarget } from "typeorm";
import {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "../catalog/catalog.entities.js";
import {
  ContentDocument,
  ContentMedia,
  ContentMediaUsage,
  ContentRevision,
  EditorialEvent,
} from "./content.entities.js";
import { editorLock } from "./content.service.js";
import { editorialOperationId, type EditorialJournalEvent } from "./editorial-journal.js";
import { mysqlEditorialUnit } from "./editorial-storage.js";
import { historyHash, historyKey } from "./history-data.js";
import type { HistoryChange } from "./history-rollback.js";
import { restoreRollbackFile, verifyRollbackFile, type RollbackFile } from "./rollback-files.js";
import {
  isApprovedRollbackDestination,
  verifyRollbackSchema,
  type RollbackDestination,
} from "./rollback-target.js";

const order = [
  "terms",
  "products",
  "packages",
  "documents",
  "media",
  "revisions",
  "usage",
  "events",
] as const;
type ReplayedKind = (typeof order)[number];
const entities: Record<ReplayedKind, EntityTarget<any>> = {
  terms: CatalogTerm,
  products: CatalogProduct,
  packages: CatalogPackage,
  documents: ContentDocument,
  media: ContentMedia,
  revisions: ContentRevision,
  usage: ContentMediaUsage,
  events: EditorialEvent,
};

export class EditorialReplayConflict extends Error {}

function where(kind: ReplayedKind, row: Document) {
  if (kind === "documents") return { key: row.key };
  if (kind === "terms") return { kind: row.kind, id: row.id };
  if (kind === "usage") return { mediaId: row.mediaId, revisionId: row.revisionId };
  return { id: row.id };
}

async function actual(manager: EntityManager, kind: ReplayedKind, row: Document) {
  const entity = entities[kind];
  if (kind === "products") {
    const product = await manager
      .getRepository(CatalogProduct)
      .createQueryBuilder("p")
      .addSelect("p.privateNotes")
      .where("p.id = :id", { id: row.id })
      .setLock("pessimistic_write")
      .getOne();
    if (!product) return null;
    const translations = await manager.findBy(CatalogTranslation, { productId: product.id });
    return {
      ...product,
      translations: Object.fromEntries(
        translations.map(({ locale, published, fields }) => [locale, { published, fields }]),
      ),
    };
  }
  const current: Document | null = await manager.findOne(entity, {
    where: where(kind, row),
    lock: { mode: "pessimistic_write" },
  });
  if (!current) return null;
  if (kind === "packages" && current.amount !== null)
    return { ...current, amount: Decimal128.fromString(current.amount) };
  return { ...current };
}

async function put(manager: EntityManager, kind: ReplayedKind, change: HistoryChange) {
  const entity = entities[kind];
  const after = change.after;
  if (
    kind === "media" &&
    change.before &&
    (!after || (after.archived && !change.before.archived))
  ) {
    if (
      (!after && change.before.source !== "upload") ||
      (await manager.existsBy(ContentMediaUsage, { mediaId: change.before.id })) ||
      (await mysqlEditorialUnit(manager).hasInquiryMediaReference(change.before.url))
    ) {
      throw new EditorialReplayConflict("Cannot archive or delete referenced media");
    }
  }
  if (!after) {
    // The editorial API only deletes eligible media; linked rows and catalog identities remain retained.
    if (kind !== "media" || !change.before)
      throw new EditorialReplayConflict("Unsupported editorial deletion");
    await manager.delete(entity, where(kind, change.before));
    return;
  }
  if (kind === "products") {
    const { translations, ...product } = after;
    if (change.before) await manager.update(CatalogProduct, where(kind, after), product);
    else await manager.insert(CatalogProduct, product);
    const retained = Object.keys(translations ?? {});
    const old = Object.keys(change.before?.translations ?? {});
    const removed = old.filter((locale) => !retained.includes(locale));
    if (removed.length)
      await manager.delete(CatalogTranslation, { productId: product.id, locale: In(removed) });
    for (const locale of ["ar", "en"] as const) {
      const translation = translations?.[locale];
      if (!translation) continue;
      const key = { productId: product.id, locale };
      if (old.includes(locale)) await manager.update(CatalogTranslation, key, translation);
      else await manager.insert(CatalogTranslation, { ...key, ...translation });
    }
    return;
  }
  const value =
    kind === "packages" && after.amount !== null
      ? { ...after, amount: after.amount.toString() }
      : after;
  if (change.before) await manager.update(entity, where(kind, after), value);
  else await manager.insert(entity, value);
}

function validateEvent(event: EditorialJournalEvent) {
  if (
    event.id !== editorialOperationId(event) ||
    !Number.isSafeInteger(event.sequence) ||
    event.sequence < 1 ||
    !(event.recordedAt instanceof Date) ||
    !Number.isFinite(event.recordedAt.getTime())
  )
    throw new EditorialReplayConflict("Invalid editorial journal event");
  if (event.inquiry) {
    if (event.changes.length || event.approval || event.files)
      throw new EditorialReplayConflict("Inquiry event cannot mix unrelated writes");
    return;
  }
  const uploads = event.changes.filter(
    (change) => change.kind === "media" && !change.before && change.after?.source === "upload",
  );
  if (
    uploads.length !== (event.files?.length ?? 0) ||
    uploads.some((change, index) => {
      const proof = event.files?.[index];
      return (
        !proof ||
        change.after?.filename !== proof.filename ||
        change.after?.url !== `/api/v1/media/${proof.filename}` ||
        !/^[a-f0-9]{64}$/.test(proof.sha256) ||
        !Number.isSafeInteger(proof.bytes) ||
        proof.bytes < 1
      );
    })
  )
    throw new EditorialReplayConflict("New upload is missing matching byte evidence");
  const keys = new Set<string>();
  const receipts = event.changes.filter((change) => change.kind === "events");
  const receipt = receipts[0]?.after;
  if (
    receipts.length !== 1 ||
    !receipt ||
    receipt.actorId !== event.actorId ||
    receipt.requestKey !== event.requestKey ||
    receipt.fingerprint !== event.fingerprint
  )
    throw new EditorialReplayConflict("Missing or mismatched journal receipt");
  for (const change of event.changes) {
    const address = `${change.kind}:${change.key}`;
    if (
      typeof change.key !== "string" ||
      !change.key ||
      keys.has(address) ||
      !order.includes(change.kind as ReplayedKind) ||
      (!change.before && !change.after) ||
      (change.before && historyKey(change.kind, change.before) !== change.key) ||
      (change.after && historyKey(change.kind, change.after) !== change.key)
    )
      throw new EditorialReplayConflict("Unsupported or ambiguous editorial journal change");
    keys.add(address);
    if (["revisions", "events", "usage"].includes(change.kind) && change.before)
      throw new EditorialReplayConflict("Retained history and receipts are append-only");
    if (change.kind !== "documents") continue;
    if (!change.after || change.key !== receipt.target)
      throw new EditorialReplayConflict("Unexpected editorial document target");
    if (!change.before) {
      if (
        receipt.action !== "create" ||
        change.after.version !== 1 ||
        change.after.publishedId !== null ||
        change.after.reviewId !== null ||
        change.after.approvalScope !== "development"
      )
        throw new EditorialReplayConflict("New editorial content must start as a draft");
    } else {
      if (change.after.version !== change.before.version + 1)
        throw new EditorialReplayConflict("Invalid editorial version transition");
      if (receipt.action === "publish") {
        if (
          change.before.archived ||
          change.before.reviewId !== change.before.draftId ||
          change.after.publishedId !== change.before.draftId ||
          change.after.reviewId !== null
        )
          throw new EditorialReplayConflict("Publication requires the reviewed draft revision");
        if (
          change.after.approvalScope === "approved" &&
          (!event.approval?.bothLocales ||
            (change.key === "pages:privacy" && !event.approval?.legal))
        )
          throw new EditorialReplayConflict(
            "Production publication requires bilingual and applicable legal approval evidence",
          );
      } else {
        const removesPublication = receipt.action === "unpublish" || receipt.action === "archive";
        const expectedPublished = removesPublication ? null : change.before.publishedId;
        if (
          change.after.publishedId !== expectedPublished ||
          change.after.approvalScope !== change.before.approvalScope
        )
          throw new EditorialReplayConflict(
            "Editorial action cannot change publication or approval in this way",
          );
      }
    }
  }
}

export class MysqlEditorialReplay {
  static forDestination(destination: RollbackDestination, runId: string, sourceMedia: string) {
    return new MysqlEditorialReplay(
      destination.source,
      runId,
      { source: sourceMedia, target: destination.mediaRoot },
      destination,
    );
  }

  constructor(
    private readonly source: DataSource,
    private readonly runId: string,
    private readonly files?: { source: string; target: string },
    private readonly destination?: RollbackDestination,
  ) {
    if (
      !/^[a-f0-9]{32}$/.test(runId) ||
      source.options.type !== "mysql" ||
      (destination
        ? !isApprovedRollbackDestination(destination, source)
        : source.options.host !== "127.0.0.1" ||
          source.options.database !== `voic_rollback_test_${runId}`)
    )
      throw new Error("MySQL rollback writes require the isolated loopback rehearsal database");
  }

  async initialize() {
    if (this.destination) {
      await verifyRollbackSchema(
        this.source,
        this.destination.database,
        this.destination.serverUuid,
      );
    } else {
      await this.initializeRehearsalSchema();
    }
    await this.source.transaction(async (manager) => {
      await editorLock(manager);
      const checkpoints: { runId: string }[] = await manager.query(
        "SELECT runId FROM rollback_editorial_checkpoint",
      );
      if (checkpoints.some((row) => row.runId !== this.runId))
        throw new EditorialReplayConflict("MySQL destination belongs to a different rollback run");
      await manager.query(
        `INSERT INTO rollback_editorial_checkpoint (runId, appliedSequence, frozenSequence)
        VALUES (?,0,NULL) ON DUPLICATE KEY UPDATE runId=VALUES(runId)`,
        [this.runId],
      );
    });
  }

  private async initializeRehearsalSchema() {
    const [database] = await this.source.query("SELECT DATABASE() AS name");
    if (database?.name !== `voic_rollback_test_${this.runId}`)
      throw new Error("Unexpected MySQL rehearsal database");
    const [trace] = await this.source
      .query(`SELECT IS_NULLABLE AS nullable FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='staff_editorial_events' AND COLUMN_NAME='requestId'`);
    if (trace?.nullable !== "YES")
      throw new Error(
        "Apply the existing StaffSecurity migration to the isolated target before replaying editorial request IDs",
      );
    const audit = await this.source
      .query(`SELECT IS_NULLABLE AS nullable FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='inquiry_audit_events' AND COLUMN_NAME='requestId'`);
    if (audit[0]?.nullable !== "YES")
      throw new Error("Missing nullable requestId in inquiry audit schema");
    await this.source
      .query(`CREATE TABLE IF NOT EXISTS rollback_editorial_checkpoint (runId CHAR(32) PRIMARY KEY,
      appliedSequence INT NOT NULL, frozenSequence INT NULL) ENGINE=InnoDB`);
    await this.source
      .query(`CREATE TABLE IF NOT EXISTS rollback_editorial_applied (sequence INT PRIMARY KEY,
      operationId VARCHAR(73) NOT NULL UNIQUE, eventHash CHAR(64) NOT NULL) ENGINE=InnoDB`);
  }

  private async lock(manager: EntityManager) {
    const [row] = await manager.query(
      "SELECT appliedSequence, frozenSequence FROM rollback_editorial_checkpoint WHERE runId=? FOR UPDATE",
      [this.runId],
    );
    if (!row) throw new Error("MySQL rollback checkpoint is missing");
    return row as { appliedSequence: number; frozenSequence: number | null };
  }

  freezeAt(sequence: number) {
    if (!Number.isSafeInteger(sequence) || sequence < 0)
      throw new Error("Invalid frozen editorial sequence");
    return this.source.transaction(async (manager) => {
      const state = await this.lock(manager);
      if (state.frozenSequence !== null && state.frozenSequence !== sequence)
        throw new EditorialReplayConflict("MongoDB freeze boundary changed during replay");
      await manager.query(
        "UPDATE rollback_editorial_checkpoint SET frozenSequence=? WHERE runId=?",
        [sequence, this.runId],
      );
    });
  }

  async replay(event: EditorialJournalEvent) {
    validateEvent(event);
    const hash = historyHash(event);
    return this.source.transaction("READ COMMITTED", async (manager) => {
      await editorLock(manager);
      const state = await this.lock(manager);
      if (state.frozenSequence === null || event.sequence > state.frozenSequence)
        throw new EditorialReplayConflict("Journal replay requires the frozen MongoDB sequence");
      if (event.sequence <= state.appliedSequence) {
        const [old] = await manager.query(
          "SELECT operationId, eventHash FROM rollback_editorial_applied WHERE sequence=?",
          [event.sequence],
        );
        if (old?.operationId === event.id && old.eventHash === hash) {
          const retained: RollbackFile[] = [];
          for (const file of event.files ?? []) {
            if (await manager.existsBy(ContentMedia, { filename: file.filename }))
              retained.push(file);
          }
          await this.restoreFiles(retained);
          return "already-applied" as const;
        }
        throw new EditorialReplayConflict("Previously applied journal event differs");
      }
      if (event.sequence !== state.appliedSequence + 1)
        throw new EditorialReplayConflict("Journal sequence has a gap");
      await this.restoreFiles(event.files);
      if (event.inquiry) await applyInquiryReplay(manager, event.inquiry, event);
      const changes = [...event.changes].sort(
        (a, b) => order.indexOf(a.kind as ReplayedKind) - order.indexOf(b.kind as ReplayedKind),
      );
      for (const change of changes) {
        const current = await actual(
          manager,
          change.kind as ReplayedKind,
          (change.before ?? change.after)!,
        );
        if (historyHash(current) !== historyHash(change.before))
          throw new EditorialReplayConflict(`MySQL diverged at ${change.kind}:${change.key}`);
      }
      for (const change of changes) await put(manager, change.kind as ReplayedKind, change);
      for (const change of changes) {
        const after = change.after;
        if (change.kind === "documents" && after) {
          const pointers = new Set(
            [after.draftId, after.reviewId, after.publishedId].filter(Boolean),
          );
          for (const id of pointers) {
            if (!(await manager.existsBy(ContentRevision, { id, documentKey: after.key })))
              throw new EditorialReplayConflict(
                "Editorial revision pointer does not belong to its document",
              );
          }
        }
        if (
          change.kind === "usage" &&
          after &&
          !(await manager.existsBy(ContentRevision, {
            id: after.revisionId,
            documentKey: after.documentKey,
          }))
        )
          throw new EditorialReplayConflict("Media usage points to a different document revision");
        const current = await actual(
          manager,
          change.kind as ReplayedKind,
          (change.after ?? change.before)!,
        );
        if (historyHash(current) !== historyHash(change.after))
          throw new EditorialReplayConflict("MySQL did not preserve the journal row");
      }
      await manager.query(
        "INSERT INTO rollback_editorial_applied (sequence, operationId, eventHash) VALUES (?,?,?)",
        [event.sequence, event.id, hash],
      );
      await manager.query(
        "UPDATE rollback_editorial_checkpoint SET appliedSequence=? WHERE runId=?",
        [event.sequence, this.runId],
      );
      return "applied" as const;
    });
  }

  private async restoreFiles(files: RollbackFile[] | undefined) {
    for (const file of files ?? []) {
      if (!this.files || this.files.source === this.files.target)
        throw new EditorialReplayConflict(
          "Rollback requires separate explicit source and target media roots",
        );
      try {
        await verifyRollbackFile(this.files.target, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await restoreRollbackFile(this.files.source, this.files.target, file);
      }
    }
  }

  async verifyFiles(manifest: RollbackFile[]) {
    const root = this.files?.target;
    if (!root) throw new EditorialReplayConflict("Rollback requires an explicit target media root");
    const proofs = new Map(manifest.map((file) => [file.filename, file]));
    if (proofs.size !== manifest.length)
      throw new EditorialReplayConflict("Duplicate rollback file evidence");
    return this.source.transaction(async (manager) => {
      await editorLock(manager);
      const state = await this.lock(manager);
      if (state.appliedSequence !== state.frozenSequence)
        throw new EditorialReplayConflict("The journal is not fully applied");
      const uploads = await manager.findBy(ContentMedia, { source: "upload" });
      for (const upload of uploads) {
        const proof = upload.filename && proofs.get(upload.filename);
        if (!proof || upload.url !== `/api/v1/media/${proof.filename}`)
          throw new EditorialReplayConflict("Missing byte evidence for a retained upload");
        await verifyRollbackFile(root, proof);
      }
      return uploads.length;
    });
  }
}
