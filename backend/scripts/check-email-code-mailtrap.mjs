import "reflect-metadata";
import fs from "node:fs";
import { loadEnvironment } from "../.tmp/email-code-build/config/environment.js";
import { authConfiguration, isMailtrapSandbox } from "../.tmp/email-code-build/auth/auth.config.js";
import { MailService } from "../.tmp/email-code-build/auth/mail.service.js";
import { emailCodeMessage } from "../.tmp/email-code-build/auth/email-code.template.js";
// Explicitly invoked once, never from an automated suite or an outbox worker.
if (process.argv.slice(2).join(" ") !== "--send-one-test") {
  process.stderr.write("Use --send-one-test locally for exactly one sandbox sample.\n");
  process.exit(1);
}
let stage = "sandbox configuration";
try {
  const env = loadEnvironment(),
    config = authConfiguration(env);
  if (
    env.nodeEnv !== "development" ||
    config.appUrl !== "http://127.0.0.1:8443" ||
    !isMailtrapSandbox(config) ||
    !config.smtpUser ||
    !config.smtpPassword
  )
    throw Error("Sandbox settings required");
  const mail = new MailService(config);
  stage = "verified STARTTLS connection";
  await mail.verifySmtp();
  stage = "one sample SMTP submission";
  const sample = emailCodeMessage("verify", "00123456", "ar");
  const marker = "VOIC email-code layout TEST " + new Date().toISOString();
  await mail.deliver({
    to: "voic-code-test@voic.test",
    ...sample,
    subject: marker,
    text: marker + "\nSynthetic sample; this code cannot authorize an account.\n\n" + sample.text,
    html: sample.html.replace("<h1 ", `<p dir="ltr">${marker} — Synthetic sample only</p><h1 `),
  });
  fs.writeFileSync(
    ".tmp/email-code-smtp-result.json",
    JSON.stringify(
      {
        passed: true,
        checkedAt: new Date().toISOString(),
        smtpVerified: true,
        submitted: 1,
        subject: marker,
        inboxReceiptObserved: false,
      },
      null,
      2,
    ),
  );
  process.stdout.write(
    "PASS: verified STARTTLS/authentication; SMTP accepted one identified VOIC synthetic sample. Inbox receipt was not observed.\n",
  );
} catch {
  fs.writeFileSync(
    ".tmp/email-code-smtp-result.json",
    JSON.stringify({ passed: false, stage, checkedAt: new Date().toISOString() }),
  );
  process.stderr.write(`Sandbox sample stopped at ${stage}; no secret or mail body printed.\n`);
  process.exitCode = 1;
}
