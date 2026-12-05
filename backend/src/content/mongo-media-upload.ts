import { ForbiddenException } from "@nestjs/common";
import { hasPermission } from "../security/permissions.js";
import { ContentMedia } from "./content.entities.js";
import { EditorialWorkflow, type EditorialActor } from "./editorial-workflow.js";
import { editorialOperationId, journalObjectId } from "./editorial-journal.js";
import type { LocalMediaStorage } from "./media.service.js";
import type { MongoEditorialStore } from "./mongo-editorial.store.js";
import { storeRollbackBytes } from "./rollback-files.js";

type UploadInput = { key: string; filename: string; data: string; altAr: string; altEn: string };

export async function uploadJournaledMedia(
  store: MongoEditorialStore,
  storage: LocalMediaStorage,
  actor: EditorialActor,
  input: UploadInput,
  requestId?: string,
) {
  if (!actor.emailVerifiedAt || !hasPermission(actor.role, "content:edit"))
    throw new ForbiddenException();
  const workflow = new EditorialWorkflow();
  const target = "media:upload",
    body = { ...input, action: "upload" };
  const operation = {
    actorId: actor.id,
    requestKey: input.key,
    fingerprint: workflow.fingerprint(target, body),
  };
  const id = journalObjectId(
    "media-upload",
    `${editorialOperationId(operation)}:${operation.fingerprint}`,
  );
  const filename = `${id}.webp`;
  // Write bytes outside the retryable callback. A failed or frozen operation can leave only an unreferenced file.
  await store.assertJournalOpen();
  const evidence = await storeRollbackBytes(
    await storage.rootReady(),
    filename,
    await storage.process(input),
  );
  return store.write(
    async (unit) => {
      const previous = await workflow.receipt(unit, actor.id, input.key, operation.fingerprint);
      if (previous) return unit.findOneByOrFail(ContentMedia, { id: previous.revisionId! });
      const media: ContentMedia = {
        id,
        filename,
        url: `/api/v1/media/${filename}`,
        source: "upload",
        altAr: input.altAr.trim(),
        altEn: input.altEn.trim(),
        version: 1,
        archived: false,
        createdAt: new Date(),
      };
      await unit.insert(ContentMedia, media);
      await workflow.audit(unit, actor, target, body, 1, id, requestId);
      return media;
    },
    { ...operation, files: [evidence] },
  );
}
