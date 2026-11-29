import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import {
  emailCodeKey,
  generateEmailCode,
  normalizeEmailCode,
  emailCodeMac,
  matchesEmailCode,
  maskEmail,
} from "../src/auth/email-code.crypto.js";
import { EmailCodeDto, ResetDto } from "../src/auth/auth.dto.js";

test("email code key is independent, private and fail closed; MAC binds identity purpose and challenge", () => {
  const key = emailCodeKey({ EMAIL_CODE_HMAC_KEY: randomBytes(32).toString("base64") });
  for (const invalid of [
    undefined,
    "",
    "private-invalid-value",
    randomBytes(16).toString("base64"),
  ])
    assert.throws(
      () => emailCodeKey({ EMAIL_CODE_HMAC_KEY: invalid }),
      (e) => e instanceof Error && !e.message.includes("private-invalid-value"),
    );
  const mac = emailCodeMac(key, "challenge", "account", "verify", "00123456");
  assert.equal(
    matchesEmailCode(mac, emailCodeMac(key, "challenge", "account", "verify", "00123456")),
    true,
  );
  for (const args of [
    ["other", "account", "verify", "00123456"],
    ["challenge", "other", "verify", "00123456"],
    ["challenge", "account", "reset", "00123456"],
    ["challenge", "account", "verify", "00123457"],
  ] as const)
    assert.equal(
      matchesEmailCode(mac, emailCodeMac(key, args[0], args[1], args[2], args[3])),
      false,
    );
  assert.equal(
    matchesEmailCode(
      mac,
      emailCodeMac(randomBytes(32), "challenge", "account", "verify", "00123456"),
    ),
    false,
  );
  for (let i = 0; i < 100; i++) assert.match(generateEmailCode(), /^[0-9]{8}$/);
  assert.equal(maskEmail("customer@example.test"), "c***@e***.test");
});
test("DTO accepts normalized leading zeros and rejects link tokens and numeric coercion", async () => {
  assert.equal(normalizeEmailCode("٠۰ ١۱ ٢۲ ٣۳"), "00112233");
  const valid = plainToInstance(EmailCodeDto, { challengeId: "a".repeat(64), code: "٠٠١٢ ٣٤٥٦" });
  assert.equal(valid.code, "00123456");
  assert.equal((await validate(valid)).length, 0);
  for (const code of [12345678, "1234567", "123456789", "abcdefgh", null])
    assert.ok(
      (await validate(plainToInstance(EmailCodeDto, { challengeId: "a".repeat(64), code }))).length,
    );
  const legacy = plainToInstance(ResetDto, {
    password: "Valid password 2026",
    token: "private-old-token",
  });
  assert.ok((await validate(legacy, { whitelist: true, forbidNonWhitelisted: true })).length);
});
