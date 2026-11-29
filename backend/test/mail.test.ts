import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import nodemailer from "nodemailer";
import { MailService } from "../src/auth/mail.service.js";
import { authConfiguration } from "../src/auth/auth.config.js";
import { validateEnvironment } from "../src/config/environment.js";

const env = validateEnvironment({
  NODE_ENV: "test",
  HOST: "127.0.0.1",
  PORT: "3001",
  CORS_ORIGINS: "http://127.0.0.1:8443",
  DB_HOST: "127.0.0.1",
  DB_PORT: "3306",
  DB_DATABASE: "voic_test",
  DB_USERNAME: "voic_test",
  DB_PASSWORD: "test-only-not-real-password",
  DB_TIMEOUT_MS: "500",
});
const config = authConfiguration(env, {
  MAIL_MODE: "smtp",
  MAIL_FROM: "VOIC <no-reply@voic.test>",
  SMTP_HOST: "sandbox.smtp.mailtrap.io",
  SMTP_PORT: "2525",
  SMTP_SECURE: "false",
  SMTP_USER: "unit-test-user",
  SMTP_PASSWORD: "unit-test-password",
  INQUIRY_COMPANY_EMAIL: "inquiries@voic.test",
});

test("SMTP verification and delivery share required STARTTLS, verified certificates and bounded private transport", async (t) => {
  const options: unknown[] = [],
    messages: unknown[] = [];
  let verified = 0,
    closed = 0;
  t.mock.method(nodemailer, "createTransport", (input: unknown) => {
    options.push(input);
    return {
      async verify() {
        verified++;
      },
      async sendMail(message: unknown) {
        messages.push(message);
      },
      close() {
        closed++;
      },
    };
  });
  const mail = new MailService(config);
  await mail.verifySmtp();
  assert.equal(messages.length, 0);
  assert.equal(
    await mail.deliver({ to: "test@voic.test", subject: "VOIC test", text: "Test" }),
    "sent",
  );
  assert.equal(verified, 1);
  assert.equal(closed, 2);
  assert.equal(messages.length, 1);
  assert.deepEqual(options[0], options[1]);
  assert.deepEqual(options[0], {
    host: "sandbox.smtp.mailtrap.io",
    port: 2525,
    secure: false,
    requireTLS: true,
    tls: { rejectUnauthorized: true },
    auth: { user: "unit-test-user", pass: "unit-test-password" },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 10000,
    logger: false,
    debug: false,
  });
  const sent = messages[0] as { from: string };
  assert.equal(sent.from, "VOIC <no-reply@voic.test>");
});

test("SMTP check propagates failure and closes transport; capture cannot claim SMTP verification", async (t) => {
  let closed = 0;
  t.mock.method(nodemailer, "createTransport", () => ({
    async verify() {
      throw new Error("Synthetic SMTP failure");
    },
    close() {
      closed++;
    },
  }));
  await assert.rejects(new MailService(config).verifySmtp(), /Synthetic SMTP failure/);
  assert.equal(closed, 1);
  await assert.rejects(
    new MailService({ ...config, mode: "capture" }).verifySmtp(),
    /SMTP mode required/,
  );
  assert.equal(closed, 1);
});

test("verification/reset links retain the local frontend origin and fragment tokens with SMTP", async (t) => {
  const messages: { subject: string; text: string }[] = [];
  t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail(message: { subject: string; text: string }) {
      messages.push(message);
    },
    close() {},
  }));
  const mail = new MailService(config);
  await mail.send("test@voic.test", "verify", "unit-test-token", "ar");
  await mail.send("test@voic.test", "reset", "unit-test-token", "en");
  assert.equal(messages.length, 2);
  for (const [index, route] of ["/verify-email", "/reset-password"].entries()) {
    const link = new URL(messages[index]!.text.split("\n")[1]!);
    assert.equal(link.origin, "http://127.0.0.1:8443");
    assert.equal(link.pathname, route);
    assert.equal(link.searchParams.has("token"), false);
    assert.equal(link.hash, "#token=unit-test-token");
  }
});
