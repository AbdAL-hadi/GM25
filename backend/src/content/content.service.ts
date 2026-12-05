import { hasPermission } from "../security/permissions.js";
import {
  Inject,
  Injectable,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { DataSource, EntityManager } from "typeorm";
import { DATABASE_SOURCE, DatabaseService } from "../database/database.service.js";
import { ENVIRONMENT } from "../config/configuration.module.js";
import type { Environment } from "../config/environment.js";
import { AuthService, type AuthRequest } from "../auth/auth.service.js";
import { AuthRateLimit } from "../auth/rate-limit.js";
import { AUTH_CONFIG, type AuthConfig } from "../auth/auth.config.js";
import { workflowConfiguration } from "../inquiries/workflow.config.js";
import { CatalogTerm } from "../catalog/catalog.entities.js";
import {
  ContentDocument,
  ContentWriteLock,
  contentKinds,
  type ContentKind,
  type ContentBody,
} from "./content.entities.js";
import { bad, identifier } from "./content.validation.js";
import { mysqlEditorialUnit } from "./editorial-storage.js";
import {
  EditorialWorkflow,
  contentFilters,
  contentKey,
  publicEditorialDocs,
  validateEditorialAction,
  recordRevision as storeRevision,
  type EditorialActor,
} from "./editorial-workflow.js";
import { correlation } from "../security/audit.js";
export { contentKey };
export async function editorLock(m: EntityManager) {
  await m.findOneOrFail(ContentWriteLock, {
    where: { id: 1 },
    lock: { mode: "pessimistic_write" },
  });
}
export function recordRevision(
  m: EntityManager,
  d: ContentDocument,
  body: ContentBody,
  actorId: string | null,
) {
  return storeRevision(mysqlEditorialUnit(m), d, body, actorId);
}
@Injectable()
export class ContentService {
  readonly editorial = new EditorialWorkflow();
  constructor(
    @Inject(DATABASE_SOURCE) readonly source: DataSource,
    private readonly database: DatabaseService,
    readonly auth: AuthService,
    readonly limits: AuthRateLimit,
    @Inject(ENVIRONMENT) readonly env: Environment,
    @Inject(AUTH_CONFIG) readonly mail: AuthConfig,
  ) {}
  staff(req: AuthRequest) {
    return this.auth.permission(req, "content:edit");
  }
  async ready() {
    if (!(await this.database.isReady())) throw new ServiceUnavailableException();
  }
  kind(value: string): ContentKind {
    if (!(contentKinds as readonly string[]).includes(value)) throw new NotFoundException();
    return value as ContentKind;
  }
  permissions(req: AuthRequest) {
    const u = this.staff(req);
    return {
      canWrite:
        !!u.emailVerifiedAt &&
        workflowConfiguration(this.env, process.env, this.mail).writesEnabled,
      canPublish: hasPermission(u.role, "content:publish"),
      productionWrites: false,
    };
  }
  async write(
    req: AuthRequest,
    fn: (m: EntityManager, u: ReturnType<AuthService["require"]>) => Promise<any>,
  ) {
    const u = this.staff(req);
    if (!this.permissions(req).canWrite)
      throw new ForbiddenException({
        code: !u.emailVerifiedAt ? "EMAIL_UNVERIFIED" : "STAFF_WRITES_DISABLED",
      });
    await this.limits.take("content-write", u.id, 60);
    try {
      // Authentication reads precede the editorial lock. READ COMMITTED prevents their
      // earlier snapshot from hiding a concurrent commit after we acquire that lock.
      return await this.source.transaction("READ COMMITTED", async (m) => {
        const locked = await this.auth.lockCurrent(m, req, u.id);
        if (!hasPermission(locked.role, "content:edit") || !locked.emailVerifiedAt)
          throw new ForbiddenException({ code: "CONTENT_FORBIDDEN" });
        await editorLock(m);
        return fn(m, locked);
      });
    } catch (e: any) {
      if (e?.code === "ER_DUP_ENTRY") throw new ConflictException({ code: "CONTENT_UNIQUE" });
      throw e;
    }
  }
  async dto(m: EntityManager, d: ContentDocument, req: AuthRequest) {
    return {
      ...(await this.editorial.detail(mysqlEditorialUnit(m), d)),
      permissions: this.permissions(req),
    };
  }
  async detail(req: AuthRequest, kind: ContentKind, id: string) {
    this.staff(req);
    if (Object.keys(req.query).length) bad();
    if (!identifier(id)) throw new NotFoundException();
    return this.source.transaction("REPEATABLE READ", async (m) => {
      const d = await m.findOneBy(ContentDocument, { key: contentKey(kind, id) });
      if (!d) throw new NotFoundException();
      return this.dto(m, d, req);
    });
  }
  async list(req: AuthRequest, kind: ContentKind) {
    this.staff(req);
    if (Object.keys(req.query).some((k) => !["q", "status", "page", "pageSize"].includes(k))) bad();
    const { page, pageSize, q, status } = this.filters(req.query);
    const b = this.source
      .getRepository(ContentDocument)
      .createQueryBuilder("d")
      .where("d.kind=:kind", { kind });
    if (q)
      b.andWhere("(d.id LIKE :q ESCAPE '!' OR d.slug LIKE :q ESCAPE '!')", {
        q: `%${q.replace(/[!%_]/g, "!$&")}%`,
      });
    if (status === "archived") b.andWhere("d.archived=1");
    else if (status === "review") b.andWhere("d.reviewId IS NOT NULL");
    else if (status === "published") b.andWhere("d.publishedId IS NOT NULL");
    else if (status === "draft") b.andWhere("(d.publishedId IS NULL OR d.draftId<>d.publishedId)");
    const [rows, total] = await b
      .orderBy("d.updatedAt", "DESC")
      .addOrderBy("d.key", "ASC")
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getManyAndCount();
    return {
      items: rows.map((d) => ({
        id: d.id,
        slug: d.slug,
        version: d.version,
        archived: d.archived,
        published: !!d.publishedId,
        review: !!d.reviewId,
        changed: d.draftId !== d.publishedId,
        updatedAt: d.updatedAt,
      })),
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }
  filters = contentFilters;
  fingerprint(target: string, body: unknown) {
    return this.editorial.fingerprint(target, body);
  }
  receipt(m: EntityManager, actorId: string, key: string, fingerprint: string) {
    return this.editorial.receipt(mysqlEditorialUnit(m), actorId, key, fingerprint);
  }
  audit(
    m: EntityManager,
    u: EditorialActor,
    target: string,
    input: unknown,
    version: number,
    revisionId: string | null,
    requestId?: string,
  ) {
    return this.editorial.audit(
      mysqlEditorialUnit(m),
      u,
      target,
      input,
      version,
      revisionId,
      requestId,
    );
  }
  async mutate(req: AuthRequest, kind: ContentKind, id: string, input: unknown) {
    validateEditorialAction(id, input);
    return this.write(req, async (m, u) => ({
      ...(await this.editorial.apply(mysqlEditorialUnit(m), u, kind, id, input, correlation(req))),
      permissions: this.permissions(req),
    }));
  }
  async publicDocs(kind: "recipes" | "pages", query: unknown, id?: string) {
    await this.ready();
    return publicEditorialDocs(
      (read) => this.source.transaction("REPEATABLE READ", (m) => read(mysqlEditorialUnit(m))),
      this.env.nodeEnv === "production",
      kind,
      query,
      id,
    );
  }
  async metadata(req: AuthRequest) {
    this.staff(req);
    if (Object.keys(req.query).length) bad();
    return {
      brands: await this.source.getRepository(CatalogTerm).find({
        where: { kind: "brand", published: true },
        select: { id: true, ar: true, en: true },
      }),
      permissions: this.permissions(req),
    };
  }
}
