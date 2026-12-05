import type { Document, IndexDescription } from "mongodb";
import type {
  CustomerInquiry,
  InquiryHistory,
  InquiryLine,
  InquiryNotification,
} from "./inquiry.entities.js";
import type { InquiryAction, InquiryAudit, InquiryMessage } from "./workflow.entities.js";

export type JournaledInquiry = {
  id: string;
  record: CustomerInquiry;
  lines: InquiryLine[];
  history: InquiryHistory[];
  actions: InquiryAction[];
  audits: InquiryAudit[];
  messages: InquiryMessage[];
  notifications: InquiryNotification[];
};

export type InquiryJournalChange = {
  type: "create" | "save" | "submit" | "status";
  before: JournaledInquiry | null;
  after: JournaledInquiry;
};

export function inquiryJournalCollection(runId: string) {
  if (!/^[a-f0-9]{32}$/.test(runId)) throw new Error("Invalid inquiry journal scope");
  return `inquiry_records_it_${runId}`;
}

export function inquiryJournalPlan(runId: string): {
  name: string;
  validator: Document;
  indexes: IndexDescription[];
} {
  const array = { bsonType: "array", items: { bsonType: "object" } };
  const fields = {
    id: { bsonType: "string" },
    record: { bsonType: "object" },
    lines: { ...array, maxItems: 30 },
    history: array,
    actions: array,
    audits: array,
    messages: array,
    notifications: array,
  };
  return {
    name: inquiryJournalCollection(runId),
    validator: {
      $jsonSchema: {
        bsonType: "object",
        additionalProperties: false,
        properties: { _id: { bsonType: "objectId" }, ...fields },
        required: Object.keys(fields),
      },
    },
    indexes: [
      { name: "inquiry_record_id", unique: true, key: { id: 1 } },
      { name: "inquiry_reference", unique: true, key: { "record.reference": 1 } },
      {
        name: "inquiry_creation",
        unique: true,
        key: { "record.userId": 1, "record.creationKey": 1 },
      },
      {
        name: "inquiry_submission",
        unique: true,
        key: { "record.userId": 1, "record.submissionKey": 1 },
        partialFilterExpression: { "record.submissionKey": { $type: "string" } },
      },
    ],
  };
}
