import { Inject, Injectable } from "@nestjs/common";
import nodemailer from "nodemailer";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { AUTH_CONFIG, safeReturnPath, type AuthConfig } from "./auth.config.js";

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
  async send(
    to: string,
    purpose: "verify" | "reset",
    token: string,
    lang = "ar",
    returnTo?: string,
  ) {
    const link = new URL(
      purpose === "verify" ? "/verify-email" : "/reset-password",
      this.config.appUrl,
    );
    link.searchParams.set("lang", lang === "en" ? "en" : "ar");
    link.searchParams.set("returnTo", safeReturnPath(returnTo));
    link.hash = new URLSearchParams({ token }).toString();
    const ar = lang !== "en";
    const subject =
      purpose === "verify"
        ? ar
          ? "VOIC: تأكيد البريد الإلكتروني"
          : "VOIC: verify your email"
        : ar
          ? "VOIC: استعادة كلمة المرور"
          : "VOIC: reset your password";
    const message = {
      from: this.config.from,
      to,
      subject,
      text: `${subject}\n${link.href}\n${ar ? "إذا لم تطلب هذه الرسالة فتجاهلها." : "If you did not request this message, ignore it."}`,
    };
    try {
      await this.deliver(message);
    } catch {
      process.stderr.write('{"event":"auth_mail_failed"}\n');
    }
  }
  async deliver(message: {
    to: string;
    subject: string;
    text: string;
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
