// Local-only fitmind sandbox setup. Never imports the application or connects to MySQL.
import "reflect-metadata";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { parseEnv } from "node:util";
import { Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import { validateEnvironment } from "../.tmp/mailtrap-build/config/environment.js";
import { authConfiguration, isMailtrapSandbox } from "../.tmp/mailtrap-build/auth/auth.config.js";
import { MailService } from "../.tmp/mailtrap-build/auth/mail.service.js";

const action = process.argv[2];
const evidenceFile = ".tmp/mailtrap-verification.json";
const defaults = {
  APP_URL: "http://127.0.0.1:8443",
  MAIL_FROM: "VOIC <no-reply@voic.test>",
  SMTP_HOST: "sandbox.smtp.mailtrap.io",
  SMTP_PORT: "2525",
  SMTP_SECURE: "false",
};
let stage = "configuration";
try {
  if (fs.realpathSync(".") !== fs.realpathSync(new URL("../", import.meta.url))) throw new Error();
  if (process.argv.length !== 3 || !["--prepare", "--configure", "--check"].includes(action))
    throw new Error();
  const original = fs.readFileSync(".env", "utf8");
  const local = parseEnv(original);
  if (local.NODE_ENV !== "development" || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
    throw new Error();
  if (action !== "--check") {
    const fields = { ...defaults };
    if (!local.INQUIRY_COMPANY_EMAIL) fields.INQUIRY_COMPANY_EMAIL = "inquiries@voic.test";
    if (action === "--prepare") {
      // Keep capture active until the operator supplies both sandbox credentials.
      if (!local.MAIL_MODE) fields.MAIL_MODE = "capture";
      if (!local.SMTP_USER) fields.SMTP_USER = "";
      if (!local.SMTP_PASSWORD) fields.SMTP_PASSWORD = "";
    } else {
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error();
      let muted = false;
      const output = new Writable({
        write(chunk, _encoding, callback) {
          if (!muted) process.stdout.write(chunk);
          callback();
        },
      });
      const prompt = createInterface({
        input: process.stdin,
        output,
        terminal: true,
        historySize: 0,
      });
      const hidden = async (label) => {
        process.stdout.write(label);
        muted = true;
        try {
          return await prompt.question("");
        } finally {
          muted = false;
          process.stdout.write("\n");
        }
      };
      try {
        process.stdout.write(
          "Use Email Sandbox > fitmind > Integration SMTP credentials. Both inputs are hidden.\n",
        );
        fields.SMTP_USER = await hidden("fitmind SMTP username (hidden): ");
        fields.SMTP_PASSWORD = await hidden("fitmind SMTP password (hidden): ");
        // SMTP credentials contain no whitespace/quotes; reject rather than corrupt dotenv syntax.
        if (
          ![fields.SMTP_USER, fields.SMTP_PASSWORD].every((v) =>
            /^[A-Za-z0-9_+/.=:@-]{1,512}$/.test(v),
          )
        )
          throw new Error();
        fields.MAIL_MODE = "smtp";
      } finally {
        prompt.close();
      }
    }
    let updated = original;
    const newline = original.includes("\r\n") ? "\r\n" : "\n";
    for (const [key, value] of Object.entries(fields)) {
      const pattern = new RegExp(`^(?:export[ \\t]+)?${key}[ \\t]*=.*$`, "gm");
      if (pattern.test(updated)) updated = updated.replace(pattern, () => `${key}=${value}`);
      else updated += `${updated.endsWith("\n") ? "" : newline}${key}=${value}${newline}`;
    }
    const parsed = parseEnv(updated);
    // Refuse any change to settings outside the precise mail fields above.
    for (const [key, value] of Object.entries(local))
      if (!(key in fields) && parsed[key] !== value) throw new Error();
    if (fs.readFileSync(".env", "utf8") !== original) throw new Error();
    fs.writeFileSync(".env", updated, { mode: 0o600 });
    process.stdout.write(
      "Mail settings saved only in backend/.env. All other settings retained. No secret displayed.\n",
    );
    if (action === "--prepare") {
      process.stdout.write(
        "Credentials still required. Run --configure locally; no SMTP message sent.\n",
      );
      process.exit(0);
    }
  }
  // Use exactly the saved file, avoiding stale exported SMTP/DB values for this isolated check.
  const saved = parseEnv(fs.readFileSync(".env", "utf8"));
  const config = authConfiguration(validateEnvironment(saved), saved);
  if (
    !isMailtrapSandbox(config) ||
    !config.smtpUser ||
    !config.smtpPassword ||
    config.appUrl !== defaults.APP_URL ||
    config.from !== defaults.MAIL_FROM
  )
    throw new Error();
  fs.mkdirSync(".tmp", { recursive: true });
  const proof = {
    checkedAt: new Date().toISOString(),
    smtpVerified: false,
    testAccepted: false,
    inboxReceiptVerified: false,
    sandboxNameVerified: false,
  };
  fs.writeFileSync(evidenceFile, JSON.stringify(proof, null, 2), { mode: 0o600 });
  const mail = new MailService(config);
  stage = "SMTP connectivity/STARTTLS/authentication";
  await mail.verifySmtp();
  proof.smtpVerified = true;
  fs.writeFileSync(evidenceFile, JSON.stringify(proof, null, 2), { mode: 0o600 });
  process.stdout.write(
    "SMTP verification passed with required STARTTLS and certificate verification.\n",
  );
  stage = "single sandbox test delivery";
  proof.testSubject = `VOIC sandbox test - fitmind - ${randomUUID()}`;
  proof.testAttempted = true;
  fs.writeFileSync(evidenceFile, JSON.stringify(proof, null, 2), { mode: 0o600 });
  await mail.deliver({
    to: "voic-sandbox-test@voic.test",
    subject: proof.testSubject,
    text: "VOIC development SMTP test only. Expected sandbox: fitmind. No account action or pending notification was triggered. Application: http://127.0.0.1:8443. This is not proof of inbox receipt.",
  });
  proof.testAccepted = true;
  proof.checkedAt = new Date().toISOString();
  fs.writeFileSync(evidenceFile, JSON.stringify(proof, null, 2), { mode: 0o600 });
  process.stdout.write(
    `One test message accepted by sandbox SMTP: ${proof.testSubject}\nCheck Email Sandbox > fitmind manually; SMTP cannot attest its display name or inbox receipt.\nRestart your own backend in its terminal to load .env; do not restart MySQL/frontend.\n`,
  );
} catch {
  // Do not print provider errors, supplied values, credentials or message content.
  process.stderr.write(
    `Mailtrap setup/check failed at ${stage}. Review backend/.env locally and the fitmind SMTP integration. No automatic retry or notification replay.\n`,
  );
  process.exitCode = 1;
}
