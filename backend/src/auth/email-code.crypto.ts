import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { ConfigurationError } from "../config/environment.js";

export const EMAIL_CODE_KEY = Symbol("EMAIL_CODE_KEY");
export const emailCodePolicy = {
  lifetimeMs: 600_000,
  cooldownMs: 60_000,
  windowMs: 900_000,
  maxSends: 3,
  maxFailures: 5,
  resetLifetimeMs: 300_000,
} as const;
export function emailCodeKey(input = process.env) {
  const value = input.EMAIL_CODE_HMAC_KEY || "";
  const key = Buffer.from(value, "base64");
  if (key.length !== 32 || key.toString("base64") !== value)
    throw new ConfigurationError(
      "EMAIL_CODE_HMAC_KEY must be a private 32-byte base64 key; initialize it locally without changing MFA_ENCRYPTION_KEY.",
    );
  return key;
}
export const generateEmailCode = () => String(randomInt(0, 100_000_000)).padStart(8, "0");
export function normalizeEmailCode(value: unknown): unknown {
  return typeof value === "string"
    ? value
        .replace(/[٠-٩۰-۹]/g, (digit) =>
          String(digit.charCodeAt(0) - (digit >= "۰" ? 0x6f0 : 0x660)),
        )
        .replace(/\s/g, "")
    : value;
}
export const emailCodeMac = (
  key: Buffer,
  id: string,
  userId: string | null,
  purpose: string,
  code: string,
) =>
  createHmac("sha256", key)
    .update(JSON.stringify(["voic-email-code-v1", id, userId, purpose, code]))
    .digest("hex");
export const emailCodeBucket = (key: Buffer, email: string, purpose: string) =>
  createHmac("sha256", key)
    .update(JSON.stringify(["voic-email-code-limit-v1", email, purpose]))
    .digest("hex");
export function matchesEmailCode(expected: string, actual: string) {
  return (
    /^[a-f0-9]{64}$/.test(expected) &&
    /^[a-f0-9]{64}$/.test(actual) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"))
  );
}
export function maskEmail(email: string) {
  const [local = "", domain = ""] = email.split("@");
  const parts = domain.split(".");
  return `${local.slice(0, 1)}***@${parts[0]?.slice(0, 1) || "*"}***${parts.length > 1 ? `.${parts.at(-1)}` : ""}`;
}
