export const publicImportStateCollection = "public_import_state";
export const publicImportStateValidator = {
  $jsonSchema: {
    bsonType: "object",
    additionalProperties: false,
    required: ["_id", "sourceHash", "recordCount", "completedAt"],
    properties: {
      _id: { enum: ["current"] },
      sourceHash: { bsonType: "string", pattern: "^[a-f0-9]{64}$" },
      recordCount: { bsonType: "int", minimum: 1 },
      completedAt: { bsonType: "date" },
    },
  },
} as const;
