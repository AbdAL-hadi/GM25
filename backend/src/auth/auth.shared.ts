import { createHash, createHmac } from "node:crypto";
import * as argon2 from "argon2";
import type { AuthUser } from "./auth.entities.js";

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const csrfToken = (token: string) =>
  createHmac("sha256", token).update("voic-csrf-v1").digest("hex");
export const passwordOptions = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;
export const publicUser = <T extends Pick<AuthUser,
  "id" | "email" | "name" | "kind" | "company" | "country" | "phone" | "role" | "emailVerifiedAt">>(u: T) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  kind: u.kind,
  company: u.company,
  country: u.country,
  phone: u.phone,
  role: u.role,
  emailVerified: !!u.emailVerifiedAt,
});
