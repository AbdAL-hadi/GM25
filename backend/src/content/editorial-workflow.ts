import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { Role } from "../auth/auth.entities.js";
import { hasPermission } from "../security/permissions.js";
import {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "../catalog/catalog.entities.js";
import {
  ContentDocument,
  ContentRevision,
  ContentMedia,
  ContentMediaUsage,
  EditorialEvent,
  type ContentBody,
  type ContentKind,
} from "./content.entities.js";
import { bad, exact, identifier, validateContent, mediaUrls, text } from "./content.validation.js";
import type { EditorialUnit } from "./editorial-storage.js";
export type EditorialActor = { id: string; role: Role; emailVerifiedAt: Date | null };
export const contentKey = (kind: string, id: string) => kind + ":" + id;

export function validateMediaAction(input: any) {
  exact(input, ["key", "version", "action", "altAr", "altEn"]);
  if (!["save", "archive", "delete"].includes(input.action) || !Number.isInteger(input.version))
    bad();
}
export async function recordRevision(
  m: EditorialUnit,
  d: ContentDocument,
  body: ContentBody,
  actorId: string | null,
) {
  const r: ContentRevision = {
    id: randomUUID(),
    documentKey: d.key,
    number: d.version,
    body,
    actorId,
    createdAt: new Date(),
  };
  await m.insert(ContentRevision, r);
  for (const url of mediaUrls(body)) {
    const media = await m.findOneBy(ContentMedia, { url });
    if (!media || media.archived) throw new BadRequestException({ code: "CONTENT_MEDIA" });
    await m.insert(ContentMediaUsage, { mediaId: media.id, revisionId: r.id, documentKey: d.key });
  }
  return r;
}

export function validateEditorialAction(id: string, input: any, restore = false) {
  exact(input, [
    "key",
    "version",
    "action",
    "body",
    "approveForProduction",
    "legalApproval",
    "confirmation",
    ...(restore ? ["revisionId"] : []),
  ]);
  if (
    !identifier(id) ||
    !Number.isInteger(input.version) ||
    input.version < 0 ||
    input.version > 1000000 ||
    ![
      "create",
      "save",
      "review",
      "publish",
      "unpublish",
      "archive",
      ...(restore ? ["restore"] : []),
    ].includes(input.action)
  )
    bad();
}

export class EditorialWorkflow {
  async changeMedia(
    m: EditorialUnit,
    u: EditorialActor,
    id: string,
    input: any,
    requestId?: string,
  ): Promise<string | null> {
    if (!hasPermission(u.role, "content:edit") || !u.emailVerifiedAt)
      throw new ForbiddenException({ code: "CONTENT_FORBIDDEN" });
    validateMediaAction(input);
    const target = `media:${id}`;
    if (await this.receipt(m, u.id, input.key, this.fingerprint(target, input))) return null;
    const media = await m.findOneBy(ContentMedia, { id });
    if (!media) throw new NotFoundException();
    if (media.version !== input.version) throw new ConflictException({ code: "CONTENT_CONFLICT" });
    const expected = { ...media };
    let removed: string | null = null;
    if (input.action === "save") {
      text(input.altAr, 300);
      text(input.altEn, 300);
      media.altAr = input.altAr.trim();
      media.altEn = input.altEn.trim();
      media.version++;
      await m.saveMedia(media, expected);
    } else {
      if (
        (await m.findOneBy(ContentMediaUsage, { mediaId: id })) ||
        (await m.hasInquiryMediaReference(media.url))
      )
        throw new ConflictException({ code: "CONTENT_REFERENCE" });
      if (input.action === "delete") {
        if (media.source !== "upload") throw new ConflictException({ code: "CONTENT_REFERENCE" });
        removed = media.filename;
        await m.deleteMedia(expected);
      } else {
        media.archived = true;
        media.version++;
        await m.saveMedia(media, expected);
      }
    }
    await this.audit(m, u, target, input, media.version, null, requestId);
    return removed;
  }

  async detail(m: EditorialUnit, d: ContentDocument) {
    const draft = await m.findOneByOrFail(ContentRevision, { id: d.draftId });
    const published = d.publishedId
      ? await m.findOneByOrFail(ContentRevision, { id: d.publishedId })
      : null;
    return {
      ...d,
      draft: { id: draft.id, number: draft.number, body: draft.body },
      published: published
        ? { id: published.id, number: published.number, body: published.body }
        : null,
    };
  }
  fingerprint(target: string, body: any) {
    return createHash("sha256").update(JSON.stringify({ target, body })).digest("hex");
  }
  async receipt(m: EditorialUnit, actorId: string, key: string, fingerprint: string) {
    if (
      typeof key !== "string" ||
      !/^([a-f0-9]{8})-([a-f0-9]{4})-4([a-f0-9]{3})-[89ab]([a-f0-9]{3})-([a-f0-9]{12})$/.test(key)
    )
      bad();
    const old = await m.findOneBy(EditorialEvent, { actorId, requestKey: key });
    if (old && old.fingerprint !== fingerprint)
      throw new ConflictException({ code: "IDEMPOTENCY_CONFLICT" });
    return old;
  }
  async audit(
    m: EditorialUnit,
    u: EditorialActor,
    target: string,
    input: any,
    version: number,
    revisionId: string | null,
    requestId?: string,
  ) {
    await m.insert(EditorialEvent, {
      id: randomUUID(),
      actorId: u.id,
      actorRole: u.role,
      requestKey: input.key,
      fingerprint: this.fingerprint(target, input),
      target,
      action: input.action,
      version,
      revisionId,
      createdAt: new Date(),
      requestId: requestId || null,
    });
  }
  async apply(
    m: EditorialUnit,
    u: EditorialActor,
    kind: ContentKind,
    id: string,
    input: any,
    requestId?: string,
  ) {
    if (!hasPermission(u.role, "content:edit") || !u.emailVerifiedAt)
      throw new ForbiddenException({ code: "CONTENT_FORBIDDEN" });
    validateEditorialAction(id, input, true);
    const target = contentKey(kind, id),
      fingerprint = this.fingerprint(target, input);
    let d = await m.findOneBy(ContentDocument, { key: target });
    let expected: ContentDocument;
    const old = await this.receipt(m, u.id, input.key, fingerprint);
    if (old) {
      if (!d) throw new NotFoundException();
      return this.detail(m, d);
    }
    if (input.action === "create") {
      if (d || input.version !== 0) throw new ConflictException({ code: "CONTENT_UNIQUE" });
      if (kind === "pages") bad();
      validateContent(kind, input.body);
      if (input.body.id !== id) bad();
      d = {
        key: target,
        kind,
        id,
        slug: input.body.slug,
        version: 1,
        draftId: randomUUID(),
        publishedId: null,
        reviewId: null,
        approvedBy: null,
        approvalScope: "development",
        archived: false,
        updatedAt: new Date(),
      };
      expected = { ...d };
      await m.insert(ContentDocument, d);
      await this.relationships(m, d, input.body, false);
      const r = await recordRevision(m, d, input.body, u.id);
      d.draftId = r.id;
    } else {
      if (!d) throw new NotFoundException();
      if (input.version !== d.version) throw new ConflictException({ code: "CONTENT_CONFLICT" });
      expected = { ...d };
      const previous = await m.findOneByOrFail(ContentRevision, { id: d.draftId });
      if (input.action === "save" || input.action === "restore") {
        let body = input.body;
        if (input.action === "restore") {
          if (typeof input.revisionId !== "string" || input.revisionId.length !== 36) bad();
          const revision = await m.findOneBy(ContentRevision, {
            id: input.revisionId,
            documentKey: d.key,
          });
          if (!revision) throw new NotFoundException();
          body = structuredClone(revision.body);
        }
        validateContent(kind, body);
        if (body.id !== d.id || body.slug !== d.slug) bad();
        if (
          kind === "pages" &&
          (JSON.stringify(Object.keys(body.texts).sort()) !==
            JSON.stringify(Object.keys(previous.body.texts).sort()) ||
            JSON.stringify(Object.keys(body.links).sort()) !==
              JSON.stringify(Object.keys(previous.body.links).sort()) ||
            JSON.stringify(Object.keys(body.images).sort()) !==
              JSON.stringify(Object.keys(previous.body.images).sort()) ||
            body.rows.length !== previous.body.rows.length)
        )
          bad();
        await this.relationships(m, d, body, false);
        d.version++;
        const r = await recordRevision(m, d, body, u.id);
        d.draftId = r.id;
        d.reviewId = null;
        d.archived = false;
      } else if (input.action === "review") {
        if (d.archived) bad();
        validateContent(kind, previous.body, true);
        await this.relationships(m, d, previous.body, true);
        d.reviewId = d.draftId;
        d.version++;
      } else {
        if (!hasPermission(u.role, "content:publish"))
          throw new ForbiddenException({ code: "CONTENT_FORBIDDEN" });
        if (input.action === "publish") {
          if (d.archived || d.reviewId !== d.draftId)
            throw new ConflictException({ code: "CONTENT_REVIEW" });
          validateContent(kind, previous.body, true);
          await this.relationships(m, d, previous.body, true);
          if (
            input.approveForProduction !== undefined &&
            typeof input.approveForProduction !== "boolean"
          )
            bad();
          if (
            input.approveForProduction &&
            (input.confirmation !== "APPROVE BOTH LOCALES" ||
              (kind === "pages" &&
                id === "privacy" &&
                input.legalApproval !== "LEGAL REVIEW COMPLETE"))
          )
            throw new BadRequestException({ code: "CONTENT_APPROVAL" });
          const scope = input.approveForProduction ? "approved" : "development";
          await this.materialize(m, d, previous.body, true, scope);
          d.publishedId = d.draftId;
          d.reviewId = null;
          d.approvedBy = u.id;
          d.approvalScope = scope;
          d.archived = false;
          d.version++;
        } else {
          await this.assertUnpublishable(m, d);
          await this.materialize(m, d, previous.body, false, d.approvalScope);
          d.publishedId = null;
          d.reviewId = null;
          d.archived = input.action === "archive";
          d.version++;
        }
      }
    }
    d.updatedAt = new Date();
    await m.saveDocument(d, expected);
    await this.audit(m, u, target, input, d.version, d.draftId, requestId);
    return this.detail(m, d);
  }
  async relationships(m: EditorialUnit, d: ContentDocument, b: ContentBody, publish: boolean) {
    if (d.kind === "products") {
      for (const [kind, id] of [
        ["brand", b.brandKey],
        ["category", b.categoryKey],
        ...b.useKeys.map((id: string) => ["usage", id]),
        ...b.displayUseKeys.map((id: string) => ["usage", id]),
      ]) {
        const term = await m.findOneBy(CatalogTerm, { kind, id } as any);
        if (!term || (publish && !term.published))
          throw new BadRequestException({ code: "CONTENT_REFERENCE" });
      }
      const current = await m.find(CatalogPackage, { where: { productId: d.id } });
      for (const p of b.packages) {
        const existing = await m.findOneBy(CatalogPackage, { id: p.id });
        if (existing && existing.productId !== d.id)
          throw new ConflictException({ code: "CONTENT_UNIQUE" });
      }
      if (current.some((p) => !b.packages.some((x: any) => x.id === p.id)))
        throw new ConflictException({ code: "CONTENT_REFERENCE" });
      if (publish && b.featuredOrder !== null) {
        const other = await m.findOneBy(CatalogProduct, {
          featuredOrder: b.featuredOrder,
          published: true,
        });
        if (other && other.id !== d.id) throw new ConflictException({ code: "CONTENT_REFERENCE" });
      }
    }
    if (d.kind === "recipes" || (d.kind === "pages" && b.featuredProductIds.length))
      for (const id of d.kind === "recipes" ? b.productIds : b.featuredProductIds) {
        const p = await m.findOneBy(CatalogProduct, { id });
        if (!p || (publish && !p.published))
          throw new BadRequestException({ code: "CONTENT_REFERENCE" });
      }
    if (publish) for (const url of mediaUrls(b)) await this.approvedMedia(m, url);
  }
  async approvedMedia(m: EditorialUnit, url: string) {
    const r = await m.findOneBy(ContentMedia, { url });
    if (!r || r.archived || !r.altAr.trim() || !r.altEn.trim())
      throw new BadRequestException({ code: "CONTENT_MEDIA" });
  }
  async assertUnpublishable(m: EditorialUnit, d: ContentDocument) {
    if (d.kind === "products") await m.protectPublishedProductReferences(d.id);
    if (["categories", "uses"].includes(d.kind)) {
      const docs = await m.find(ContentRevision);
      const linked = docs.some(
        (r) =>
          r.documentKey !== d.key &&
          (d.kind === "categories"
            ? r.body.categoryKey === d.id
            : [...(r.body.useKeys || []), ...(r.body.displayUseKeys || [])].includes(d.id)),
      );
      const products = await m.find(CatalogProduct);
      if (
        linked ||
        products.some((p) =>
          d.kind === "categories"
            ? p.categoryKey === d.id
            : [...p.useKeys, ...p.displayUseKeys].includes(d.id),
        )
      )
        throw new ConflictException({ code: "CONTENT_REFERENCE" });
    }
  }
  async materialize(
    m: EditorialUnit,
    d: ContentDocument,
    b: ContentBody,
    published: boolean,
    scope: ContentDocument["approvalScope"],
  ) {
    if (d.kind === "products") {
      if (!published) {
        await m.update(CatalogProduct, { id: d.id }, { published: false });
        return;
      }
      const old = await m.findOneBy(CatalogProduct, { id: d.id });
      const p = {
        id: d.id,
        slug: d.slug,
        brandKey: b.brandKey,
        categoryKey: b.categoryKey,
        useKeys: b.useKeys,
        displayUseKeys: b.displayUseKeys,
        referenceOrder: b.referenceOrder,
        featuredOrder: b.featuredOrder,
        published: true,
        approvalScope: scope,
        image: b.image || null,
        imagePublished: !!b.image,
      };
      if (old) await m.update(CatalogProduct, { id: d.id }, p);
      else await m.insert(CatalogProduct, { ...p, privateNotes: null });
      for (const locale of ["ar", "en"] as const) {
        const ar = locale === "ar";
        const f = (value: string | null, enabled = true) => ({
          value: value || null,
          published: !!value && enabled,
        });
        const prior = await m.findOneBy(CatalogTranslation, { productId: d.id, locale });
        const fields = {
          name: f(ar ? b.nameAr : b.nameEn),
          description: f(ar ? b.descriptionAr : b.descriptionEn),
          ingredients: f(ar ? b.ingredientsAr : b.ingredientsEn, b.ingredientsApproved),
          aliases: prior?.fields.aliases || { value: [], published: false },
        };
        const tr = { productId: d.id, locale, published: true, fields };
        if (prior) await m.update(CatalogTranslation, { productId: d.id, locale }, tr);
        else await m.insert(CatalogTranslation, tr);
      }
      for (const pack of b.packages) {
        const exists = await m.findOneBy(CatalogPackage, { id: pack.id });
        if (exists) await m.update(CatalogPackage, { id: pack.id }, { ...pack, productId: d.id });
        else await m.insert(CatalogPackage, { ...pack, productId: d.id });
      }
    } else if (d.kind === "categories" || d.kind === "uses") {
      const kind = d.kind === "categories" ? "category" : "usage";
      const r = { kind, id: d.id, ar: b.ar, en: b.en, published } as CatalogTerm;
      if (await m.findOneBy(CatalogTerm, { kind, id: d.id }))
        await m.update(CatalogTerm, { kind, id: d.id }, r);
      else await m.insert(CatalogTerm, r);
    } else if (d.kind === "pages" && d.id === "home" && published) {
      await m.clearFeatured();
      for (const [order, id] of b.featuredProductIds.entries())
        await m.update(CatalogProduct, { id }, { featuredOrder: order });
    }
  }
}

export function contentFilters(query: any) {
  if (
    Object.keys(query).some(
      (k) => !["q", "page", "pageSize", "status", "lang", "category", "productId"].includes(k),
    ) ||
    Object.values(query).some((v) => typeof v !== "string")
  )
    bad();
  const page = Number(query.page || 1),
    pageSize = Number(query.pageSize || 10),
    q = String(query.q || "").trim(),
    status = String(query.status || "");
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    page > 10000 ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 50 ||
    q.length > 100 ||
    !["", "draft", "review", "published", "archived"].includes(status)
  )
    bad();
  return { page, pageSize, q, status };
}

export async function publicEditorialDocs(
  read: <T>(work: (unit: EditorialUnit) => Promise<T>) => Promise<T>,
  production: boolean,
  kind: "recipes" | "pages",
  query: any,
  id?: string,
) {
  if (id && Object.keys(query).some((k) => k !== "lang")) bad();
  const f = contentFilters(query);
  const lang = query.lang === "en" ? "en" : "ar";
  if (query.category && !["sweets-baking", "main-dishes"].includes(query.category)) bad();
  if (query.productId && !identifier(query.productId)) bad();
  if (query.status) bad();
  return read(async (m) => {
    const docs = await m.find(ContentDocument, {
      where: { kind, archived: false },
      order: { id: "ASC" },
    });
    const visible = docs.filter(
      (d) => d.publishedId && (!production || d.approvalScope === "approved"),
    );
    const revisions = await m.revisions(visible.map((d) => d.publishedId!));
    const records: ContentBody[] = visible.flatMap((d) => {
      const r = revisions.find((r) => r.id === d.publishedId);
      if (!r) return [];
      const body = structuredClone(r.body);
      if (kind === "recipes") {
        if (
          !body[lang === "ar" ? "titleAr" : "titleEn"]?.trim() ||
          !body[lang === "ar" ? "descriptionAr" : "descriptionEn"]?.trim()
        )
          return [];
        delete body.id;
        for (const ingredient of body.ingredients)
          for (const k of ["amount", "unitAr", "unitEn"])
            if (ingredient[k] === null) delete ingredient[k];
        for (const k of ["temperatureC", "knownTimeAr", "knownTimeEn"])
          if (body[k] === null) delete body[k];
      }
      return [{ ...body, publishedRevision: r.id }];
    });
    if (id) {
      const r = records.find((r) => r.id === id || r.slug === id);
      if (!r) throw new NotFoundException();
      return r;
    }
    const q = f.q.toLocaleLowerCase();
    const matching = records.filter(
      (r) =>
        (!q ||
          [r.titleAr, r.titleEn, r.descriptionAr, r.descriptionEn]
            .join(" ")
            .toLocaleLowerCase()
            .includes(q)) &&
        (!query.category || r.category === query.category) &&
        (!query.productId || r.productIds?.includes(query.productId)),
    );
    return {
      items: matching.slice((f.page - 1) * f.pageSize, f.page * f.pageSize),
      page: f.page,
      pageSize: f.pageSize,
      total: matching.length,
      totalPages: Math.max(1, Math.ceil(matching.length / f.pageSize)),
    };
  });
}
