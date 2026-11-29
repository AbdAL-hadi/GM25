# Customer email codes

Approved 2026-11-29 on `mahmoud`. This supersedes historical customer verification/password
recovery email links. Existing NestJS/MySQL, SMTP/Mailtrap, CSRF, roles, staff invitations,
mandatory staff TOTP/recovery codes, routes and design remain in place. No deployment.

## Experience and API

Registration opens `/verify-email`; recovery opens `/reset-password` after requesting a code
at `/forgot-password`. One accessible text field supports paste, leading zeros and Arabic,
Persian and Western digits. Codes are always LTR. Masked recipients and neutral wording avoid
claiming that an account exists or mail was delivered. No code is returned by the API.
Keep the requesting browser page open: signing in rotates its session and requires another
code request, subject to the shared cooldown. Intended return destinations remain allowlisted.

All endpoints below use `/api/v1`, POST, JSON, current session cookie, exact Origin and
`X-CSRF-Token`. Responses are `no-store`; successful POST returns 201.

| Endpoint | Body | Result |
| --- | --- | --- |
| `/auth/register` | Existing profile, email/password, lang/returnTo | Customer registration and neutral challenge |
| `/auth/verification/resend` | email, optional lang/returnTo | Neutral verification challenge |
| `/auth/password/forgot` | email, optional lang/returnTo | Neutral recovery challenge |
| `/auth/email-code/status` | challengeId | Metadata, bound to original session |
| `/auth/email-code/resend` | challengeId | New challenge, same account/IP budget |
| `/auth/verification/confirm` | challengeId, code | `{ok:true,returnTo}`; sets verification timestamp |
| `/auth/password/code` | challengeId, code | `{ok:true,expiresIn:300}` and scoped HttpOnly cookie |
| `/auth/password/reset` | password | `{ok:true}`; requires reset cookie and revokes account sessions |

Challenge metadata is `{accepted:true,challengeId,recipient,purpose,expiresAt,resendAt,lang,returnTo}`.
Its random identifier in the URL is not an authorization. Duplicate registrations preserve the
account and share its quotas. Unknown/suspended/already-verified identities have the same shape.
Reloading after recovery-code redemption returns to code entry; request a replacement if needed.
The password remains 15–128 characters, with confirmation in the form and no automatic sign-in.

## Security and concurrency

- Eight digits from Node `crypto.randomInt`, ten-minute lifetime, single use. An independent
  private 32-byte base64 `EMAIL_CODE_HMAC_KEY` keys HMAC-SHA256, domain separated and bound
  to challenge, account and purpose. Comparison is constant time. No plaintext code or short-code
  unkeyed hash is stored. Limiter buckets use a separate domain and keyed email/purpose identity.
- MySQL row locks enforce five failures per challenge and five cumulatively per account/purpose
  per fixed 15-minute window. Resending cannot reset the cumulative budget. At least 60 seconds
  between reservations and at most three sends per account/purpose/window, including failures.
- IP limits: ten sends, thirty code checks, ten password reset attempts per 15 minutes, in addition
  to existing boundary limits. Established IP counters are shared MySQL counters in production
  and process-local in development/test. Account/challenge budgets persist in every environment.
- SMTP runs outside database locks. Pending generation IDs fence late completions. Successful
  replacement submission supersedes the old active code; failed submission leaves it valid until
  expiry in its original challenge/session. The new failed handle cannot redeem. If needed, return
  to the previous page to use its still-valid code. Public acceptance does not disclose delivery.
- Atomic redemption allows one concurrent winner. Recovery creates a random 256-bit grant,
  stored as SHA256 digest; its raw value is only an HttpOnly, SameSite=Strict cookie scoped to
  `/api/v1/auth/password` (Secure in production). It lasts five minutes and is one-use, session,
  account and security-version bound. New recovery activation revokes earlier grants. Reset
  increments security version, revokes all account sessions, grants and pending codes, and
  retains staff MFA factors. Email address alone never authorizes reset.
- Logs contain neither codes, reset cookies, SMTP secrets nor full mail bodies. Existing ignored
  private capture is for opted-in development/test only; automated suites never use real SMTP.

Safe actionable errors are `EMAIL_CODE_INVALID`, `EMAIL_CODE_EXPIRED`, `EMAIL_CODE_USED`,
`EMAIL_CODE_SUPERSEDED`, `EMAIL_CODE_EXHAUSTED`, `EMAIL_CODE_COOLDOWN`,
`EMAIL_CODE_SEND_LIMIT`, `RESET_AUTH_INVALID`. Cooldown Retry-After is 60; other limits use 900.

## Additive transition and local commands (Git Bash)

Migration eight, `EmailCodes1795942800000`, adds `auth_email_code_limits`, `auth_email_codes`
and `auth_password_reset_grants` (InnoDB). Existing data and history are retained. Outstanding
`auth_action_tokens` are marked consumed, and old token bodies/issuers/redemption are removed.
Old auth URL fragments are discarded and the customer requests a new code. Staff invitation
links are separate. Down refuses populated code tables and never revives retired links.
MySQL DDL implicitly commits: inspect partial state after a failure; never reset development.

```bash
cd /d/voic_website/VOIC/backend
node scripts/init-email-code-key.mjs
pnpm.cmd build --outDir .tmp/email-code-build
winpty node scripts/setup-native-mysql.mjs --email-code-test
```

Key initialization adds only the new ignored `.env` field, preserves other values, refuses an
invalid existing key, and never prints or rotates the MFA key. Administrator credentials are
entered only in the local hidden prompt. The operator owns a new random disposable `voic_test_*`
schema/user. Its ignored command file accepts `run-email-codes` (focused security), `run`
(existing auth/inquiry/staff/CMS/browser suite), `apply-email-codes`, and `finish`.

Apply requires fresh passing focused evidence matching the current source digest, validates
history, applies only migration eight and grants CRUD only on its three new VOIC tables.
Existing table fingerprints must match, allowing only intentional legacy-token retirement.
Exact migration names are checked. Table-level grants use literal schema identifiers; wildcard
escaping is confined to the existing database-level grants used for disposable provisioning.
There is no seeding/reimport/reset or change to previous grants. Finish removes only the
test resources created by that operator. No credentials/runtime evidence are committed.

After migration and final checks, restart the **existing VOIC backend yourself**: Ctrl+C in
its terminal, then:

```bash
cd /d/voic_website/VOIC/backend
pnpm.cmd start:dev
```

Do not start a second development API. MySQL/frontend need no restart. Until the backend
restart, the old running process has its previous implementation/configuration. Work and test
builds use ignored `.tmp`; no user server is started/stopped/restarted by this change.

An optional explicit sample, outside automated suites:

```bash
node scripts/check-email-code-mailtrap.mjs --send-one-test
```

It requires existing development `sandbox.smtp.mailtrap.io:2525`, STARTTLS and verified
certificates, checks authentication and sends exactly one identified synthetic HTML/text sample.
It never modifies credentials, Fitmind, Live Sending, forwarding or notification queues.
SMTP acceptance is recorded separately from observed inbox receipt.

## Manual acceptance

1. Register a new customer at `http://127.0.0.1:8443/register?lang=ar`; keep its verification
   page open. Verify inquiry submission is blocked until email confirmation.
2. In Mailtrap **Email Sandbox → fitmind**, locate the matching recipient and latest
   **VOIC: تأكيد البريد الإلكتروني** / **VOIC: Verify your email**. Copy the eight digits
   into VOIC and choose «تأكيد البريد الإلكتروني». Continue/sign in to the intended inquiry.
3. Resend only when needed, after 60 seconds. Use the corresponding page and newest successfully
   submitted code. Codes expire after ten minutes; old, exhausted and used codes cannot authorize.
4. Choose «نسيت كلمة المرور؟», request recovery, find **VOIC: استعادة كلمة المرور** /
   **VOIC: Reset your password**, enter its separate code, and save/confirm a new password within
   five minutes. Check old-password rejection, session revocation and no automatic sign-in.
5. Repeat with `?lang=en` and mobile. Use separate browser profiles for customer, sales and
   administrator. Staff still require their own authenticator MFA. Password recovery never removes
   MFA. Do not replay old inquiries/queues or send bulk/external messages.

## Internal decisions and verification limits

Retention/cleanup periods for code/limit/grant records and production email-provider approval
remain internal operational decisions. No retention, certification or production approval is
invented. Retained expired records do not revive authority.

The focused disposable checker covers data-preserving migration/legacy retirement, CSRF,
session/account/purpose isolation, digit normalization, valid/invalid/expired/replayed/superseded
codes, atomic cumulative exhaustion, cooldown/send quotas, concurrent issuance/redemption,
mocked delivery failure, reset grant theft/expiry/replay, policy/session revocation and shared
production IP counters. Browser checks use the real isolated API and capture. Synthetic Chrome
HTML rendering is not proof of an email client's rendering or inbox receipt. Completed local
results are recorded in `current-state.md` after verification.
