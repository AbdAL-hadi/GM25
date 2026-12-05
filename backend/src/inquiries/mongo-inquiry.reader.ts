import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { Filter } from "mongodb";
import { MongoConnection } from "../database/mongodb/connection.js";
import { requireCatalogTestDatabase } from "../catalog/mongo-catalog.schema.js";
import { inquiryJournalCollection, type JournaledInquiry } from "./inquiry-journal-data.js";
import { submittedStatuses } from "./workflow.status.js";

const uuid = /^[a-f0-9-]{36}$/;
const invalid = () => new BadRequestException();

export function mongoInquiryDetailPages(query: Record<string, unknown>, staff = false) {
  const keys = staff ? ["messagePage", "historyPage", "notePage"] : ["messagePage", "historyPage"];
  if (Object.keys(query).some((key) => !keys.includes(key)) ||
    Object.values(query).some((value) => typeof value !== "string")) throw invalid();
  const page = (key: string) => {
    const value = Number(query[key] || 1);
    if (!Number.isInteger(value) || value < 1 || value > 10_000) throw invalid();
    return value;
  };
  return { messagePage: page("messagePage"), historyPage: page("historyPage"), notePage: page("notePage") };
}

type Query = Record<string, unknown>;
const pagination = (query: Query) => {
  const page = Number(query.page || 1);
  const pageSize = Number(query.pageSize || 10);
  const sort = String(query.sort || "desc");
  if (!Number.isInteger(page) || page < 1 || page > 10_000 ||
    !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50 ||
    !["asc", "desc"].includes(sort)) throw invalid();
  return { page, pageSize, sort: sort === "asc" ? 1 as const : -1 as const };
};

/** Rehearsal inquiry reader; uses the same journaled records as the rollback-tested writer. */
export class MongoInquiryReader {
  private readonly collection: string;
  constructor(private readonly connection: MongoConnection, runId: string) {
    this.collection = inquiryJournalCollection(runId);
  }

  private async records<T>(work: (collection: import("mongodb").Collection<JournaledInquiry>,
    session: import("mongodb").ClientSession) => Promise<T>) {
    return this.connection.run(async (db, client) => {
      requireCatalogTestDatabase(db);
      return client.withSession({ snapshot: true }, (session) =>
        work(db.collection<JournaledInquiry>(this.collection), session));
    });
  }

  private project(item: JournaledInquiry, pages: ReturnType<typeof mongoInquiryDetailPages>) {
    const record = item.record;
    const history = [...item.history].sort((a, b) =>
      a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id));
    const messages = [...item.messages].sort((a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    const section = <T>(all: T[], page: number) => all.slice((page - 1) * 20, page * 20);
    const pageInfo = (total: number, page: number) =>
      ({ page, total, totalPages: Math.max(1, Math.ceil(total / 20)) });
    return {
      id: record.id, reference: record.reference, status: record.status,
      revision: record.revision, lang: record.lang, fields: record.fields,
      contactEmail: record.contactEmail, createdAt: record.createdAt,
      updatedAt: record.updatedAt, submittedAt: record.submittedAt,
      items: [...item.lines].sort((a, b) => a.position - b.position).map((line) => ({
        productId: line.productId, packageId: line.packageId,
        quantity: line.quantity == null ? null : Number(line.quantity),
        unit: line.unit, requirements: line.requirements, snapshot: line.snapshot,
      })),
      history: section(history, pages.historyPage).map(({ status, occurredAt }) =>
        ({ status, occurredAt })),
      historyPagination: pageInfo(history.length, pages.historyPage),
      messages: section(messages, pages.messagePage).map(({ id, sender, text, createdAt }) =>
        ({ id, sender, text, createdAt })),
      messagePagination: pageInfo(messages.length, pages.messagePage),
      notifications: item.notifications.filter((entry) => entry.kind === "submission")
        .map(({ audience, state }) => ({ audience, state })),
    };
  }

  async customerDetail(userId: string, id: string, query: Query = {}) {
    if (!uuid.test(id)) throw new NotFoundException();
    const pages = mongoInquiryDetailPages(query);
    return this.records(async (collection, session) => {
      const item = await collection.findOne({ id, "record.userId": userId }, { session });
      if (!item) throw new NotFoundException();
      return this.project(item, pages);
    });
  }

  async customerCounts(userId: string, query: Query = {}) {
    if (Object.keys(query).length) throw invalid();
    return this.records(async (collection, session) => {
      const [draft, total] = await Promise.all([
        collection.countDocuments({ "record.userId": userId, "record.status": "draft" }, { session }),
        collection.countDocuments({ "record.userId": userId }, { session }),
      ]);
      return { draft, submitted: total - draft, total };
    });
  }

  async customerList(userId: string, query: Query = {}) {
    if (Object.keys(query).some((key) => !["q", "status", "sort", "page", "pageSize"].includes(key)) ||
      Object.values(query).some((value) => typeof value !== "string")) throw invalid();
    const { page, pageSize, sort } = pagination(query);
    const q = String(query.q || "").trim();
    const status = String(query.status || "");
    if (!/^[A-Za-z0-9-]{0,32}$/.test(q) ||
      !["", "draft", ...submittedStatuses].includes(status)) throw invalid();
    const filter: Filter<JournaledInquiry> = { "record.userId": userId };
    if (q) filter["record.reference"] = { $regex: q, $options: "i" };
    if (status) filter["record.status"] = status;
    return this.records(async (collection, session) => {
      const [rows, total] = await Promise.all([
        collection.find(filter, { session }).sort({ "record.createdAt": sort, id: sort })
          .skip((page - 1) * pageSize).limit(pageSize).toArray(),
        collection.countDocuments(filter, { session }),
      ]);
      return { items: rows.map(({ record }) => ({ id: record.id, reference: record.reference,
        status: record.status, destination: record.fields.destination,
        createdAt: record.createdAt, submittedAt: record.submittedAt })),
        page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
    });
  }
}
