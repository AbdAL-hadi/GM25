import fs from "node:fs";
import { createHash } from "node:crypto";
export function emailCodeSourceDigest() {
  const paths = [
    "src/auth/auth.service.ts",
    "src/auth/auth.module.ts",
    "src/auth/auth.dto.ts",
    "src/auth/email-code.service.ts",
    "src/auth/email-code.crypto.ts",
    "src/auth/email-code.entities.ts",
    "src/auth/email-code.template.ts",
    "src/auth/mail.service.ts",
    "src/auth/local-staff.ts",
    "src/database/options.ts",
    "src/http/error.filter.ts",
    "src/database/migrations/1795942800000-EmailCodes.ts",
    "scripts/check-email-codes.mjs",
    "scripts/check-email-code-admin.mjs",
    "scripts/native-email-code-administration.mjs",
    "scripts/setup-native-mysql.mjs",
    "scripts/email-code-source-digest.mjs",
  ];
  const hash = createHash("sha256");
  for (const p of paths) hash.update(p).update(fs.readFileSync(p));
  return hash.digest("hex");
}
