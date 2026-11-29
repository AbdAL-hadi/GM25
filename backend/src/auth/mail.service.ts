import { Inject, Injectable } from "@nestjs/common";
import nodemailer from "nodemailer";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { AUTH_CONFIG, type AuthConfig } from "./auth.config.js";
import { emailCodeMessage } from "./email-code.template.js";

@Injectable()
export class MailService {
  constructor(@Inject(AUTH_CONFIG) private readonly config: AuthConfig) {}
  private smtpTransport() {
    return nodemailer.createTransport({
      host: this.config.smtpHost,
      port: this.config.smtpPort,
      secure: this.config.smtpSecure,
      requireTLS: !this.config.smtpSecure,
      tls: { rejectUnauthorized: true },
      auth: this.config.smtpUser
        ? { user: this.config.smtpUser, pass: this.config.smtpPassword }
        : undefined,
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 10000,
      logger: false,
      debug: false,
    });
  }
  async verifySmtp() {
    if (this.config.mode !== "smtp") throw new Error("SMTP mode required for verification.");
    const transport = this.smtpTransport();
    try {
      await transport.verify();
    } finally {
      transport.close();
    }
  }
  async sendCode(to: string, purpose: "verify" | "reset", code: string, lang = "ar") {
    return this.deliver({ to, ...emailCodeMessage(purpose, code, lang) });
  }
  async deliver(message: {
    to: string;
    subject: string;
    text: string;
    html?: string;
    messageId?: string;
    from?: string;
  }) {
    const outgoing = { ...message, from: this.config.from };
    if (this.config.mode === "capture") {
      const result = await nodemailer.createTransport({ jsonTransport: true }).sendMail(outgoing);
      await mkdir(this.config.captureDir, { recursive: true });
      await writeFile(`${this.config.captureDir}/${randomUUID()}.json`, result.message, {
        mode: 0o600,
        flag: "wx",
      });
    } else {
      const transport = this.smtpTransport();
      try {
        await transport.sendMail(outgoing);
      } finally {
        transport.close();
      }
    }
    return this.config.mode === "capture" ? ("captured" as const) : ("sent" as const);
  }
}
