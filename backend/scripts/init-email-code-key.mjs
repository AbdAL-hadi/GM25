import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { parseEnv } from "node:util";
import { relative } from "node:path";
if (relative(fs.realpathSync(new URL("../", import.meta.url)), fs.realpathSync(".")) !== "")
  throw new Error("Run from backend/.");
const original = fs.readFileSync(".env", "utf8");
const env = parseEnv(original),
  existing = env.EMAIL_CODE_HMAC_KEY;
if (existing) {
  const key = Buffer.from(existing, "base64");
  if (key.length !== 32 || key.toString("base64") !== existing)
    throw new Error("Existing EMAIL_CODE_HMAC_KEY is invalid; no key changed. Review locally.");
  process.stdout.write("Existing email-code key retained. No secret displayed.\n");
} else {
  const line = `EMAIL_CODE_HMAC_KEY=${randomBytes(32).toString("base64")}`;
  const updated = /^EMAIL_CODE_HMAC_KEY=.*$/m.test(original)
    ? original.replace(/^EMAIL_CODE_HMAC_KEY=.*$/m, () => line)
    : `${original}${original.endsWith("\n") ? "" : "\n"}${line}\n`;
  if (fs.readFileSync(".env", "utf8") !== original)
    throw new Error("Local file changed; retry locally.");
  const parsed = parseEnv(updated);
  for (const [k, v] of Object.entries(env))
    if (k !== "EMAIL_CODE_HMAC_KEY" && parsed[k] !== v)
      throw new Error("Unrelated configuration change refused.");
  fs.writeFileSync(".env", updated, { mode: 0o600 });
  process.stdout.write(
    "Generated only EMAIL_CODE_HMAC_KEY in ignored backend/.env; all other keys and mail settings retained. Back it up privately; never rotate casually.\n",
  );
}
