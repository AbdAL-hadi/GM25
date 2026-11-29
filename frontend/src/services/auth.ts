import { apiRequest } from "./api";
export type User = {
  id: string;
  email: string;
  name: string;
  kind: "individual" | "company";
  company: string | null;
  country: string;
  phone: string | null;
  role: "customer" | "administrator" | "sales" | "content_editor";
  emailVerified: boolean;
};
export type Session = {
  user: User | null;
  csrfToken: string;
  sessionExpired: boolean;
  staffAuth?: "none" | "suspended" | "verify_email" | "complete" | "challenge" | "enroll";
  permissions?: string[];
};
export type ProfileInput = Pick<User, "name" | "kind" | "country"> & {
  company?: string;
  phone?: string;
};
export type MailInput = { email: string; lang: "ar" | "en"; returnTo: string };
export type EmailChallenge = {
  accepted: true;
  challengeId: string;
  recipient: string;
  purpose: "verify" | "reset";
  expiresAt: string;
  resendAt: string;
  lang: "ar" | "en";
  returnTo: string;
};
const base = () => import.meta.env.VITE_API_BASE_URL || window.location.origin;
export const readSession = (signal?: AbortSignal) =>
  apiRequest<Session>(base(), "/api/v1/auth/session", { signal });
export function authWrite<T>(
  path: string,
  body: unknown,
  csrf: string,
  method = "POST",
  signal?: AbortSignal,
) {
  return apiRequest<T>(base(), `/api/v1/${path}`, {
    method,
    body,
    headers: { "X-CSRF-Token": csrf },
    signal,
  });
}
export const signIn = (body: { email: string; password: string }, csrf: string) =>
  authWrite<Session>("auth/login", body, csrf);
export const signOut = (csrf: string) => authWrite<{ ok: boolean }>("auth/logout", {}, csrf);
export const register = (body: ProfileInput & MailInput & { password: string }, csrf: string) =>
  authWrite<EmailChallenge>("auth/register", body, csrf);
export const resendVerification = (body: MailInput, csrf: string) =>
  authWrite<EmailChallenge>("auth/verification/resend", body, csrf);
export const confirmVerification = (body: { challengeId: string; code: string }, csrf: string) =>
  authWrite<{ ok: boolean; returnTo: string }>("auth/verification/confirm", body, csrf);
export const forgotPassword = (body: MailInput, csrf: string) =>
  authWrite<EmailChallenge>("auth/password/forgot", body, csrf);
export const confirmRecoveryCode = (body: { challengeId: string; code: string }, csrf: string) =>
  authWrite<{ ok: boolean; expiresIn: number }>("auth/password/code", body, csrf);
export const resendEmailCode = (body: { challengeId: string }, csrf: string) =>
  authWrite<EmailChallenge>("auth/email-code/resend", body, csrf);
export const readEmailChallenge = (challengeId: string, csrf: string, signal?: AbortSignal) =>
  authWrite<EmailChallenge>("auth/email-code/status", { challengeId }, csrf, "POST", signal);
export const resetPassword = (body: { password: string }, csrf: string) =>
  authWrite<{ ok: boolean }>("auth/password/reset", body, csrf);
export const readProfile = (signal?: AbortSignal) =>
  apiRequest<User>(base(), "/api/v1/account/profile", { signal });
export const saveProfile = (body: ProfileInput, csrf: string) =>
  authWrite<User>("account/profile", body, csrf, "PATCH");
export const changePassword = (body: { currentPassword: string; password: string }, csrf: string) =>
  authWrite<{ ok: boolean }>("account/password", body, csrf);
export const readStaffAccess = (signal?: AbortSignal) =>
  apiRequest<{ role: User["role"]; permissions: string[] }>(base(), "/api/v1/staff/access", {
    signal,
  });
