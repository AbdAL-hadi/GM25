# GM25 customer authentication — phase 1.1 preparation

This phase connects the existing MongoDB customer identity and email-code modules to an
**opt-in** variant of the one-service NestJS runtime. The deployed Render configuration and
public-only default are unchanged. `GM25_CUSTOMER_AUTH` defaults to false. Seven empty customer
collections and 15 indexes were explicitly created in GM25 on 2026-12-06. No private MySQL row
was copied, and no customer route is live yet.

## Existing contracts and implementation

The MongoDB controller retains the MySQL `/api/v1` routes and the same DTO validation,
`publicUser` projection, error filter, CSRF derivation, cookie names and response shapes:

| Route | Methods | Behavior |
| --- | --- | --- |
| `/auth/session` | GET | Anonymous or customer session, CSRF token and expiry flag |
| `/auth/register`, `/auth/login`, `/auth/logout` | POST | Register, rotate session on login, revoke on logout |
| `/auth/verification/resend`, `/auth/email-code/status`, `/auth/email-code/resend`, `/auth/verification/confirm` | POST | Challenge status, resend and single-use confirmation |
| `/auth/password/forgot`, `/auth/password/code`, `/auth/password/reset` | POST | Recovery challenge and short-lived HttpOnly reset authorization |
| `/account/profile` | GET, PATCH | Customer-only profile read and update |
| `/account/password` | POST | Change password and revoke all user sessions |

The MySQL service uses row locks and deletes expired sessions opportunistically. The MongoDB
service uses conditional writes and transactions, rejects expired sessions at resolution, and
keeps an indexed expiry field; physical removal of expired MongoDB session documents is not
immediate. Password change consumes reset authority rather than deleting its audit record.
Both implementations give the same public challenge shape for an existing and a new email,
and both reject invalid, expired, reused and superseded codes. The MongoDB resend now also
ensures a newly generated code differs from the active code. Argon2id options and the mail
sender remain shared. Staff sign-in is refused in customer-only mode; `/staff`,
`/staff-security`, inquiry and editorial write routes remain unavailable.

The customer runtime reuses the existing Mongoose connection and native catalog reader, with
no TypeORM/MySQL provider. MongoDB rate-limit counters persist across processes. The Render
entrypoint selects the customer module only when `GM25_CUSTOMER_AUTH=true`; it checks a
GM25-only `readWrite` Atlas role, exact validators and indexes, verified SMTP connectivity,
and an explicit, bounded proxy-trust acknowledgement before listening. The default path
continues to load the existing read-only public module. Neither path initializes schema on
startup.

## Explicit schema and test commands

From `backend/`:

```text
npm.cmd run mongodb:customer-schema -- plan-prod
npm.cmd run mongodb:customer-schema -- plan-test
npm.cmd run mongodb:customer-schema -- apply-test
npm.cmd run mongodb:customer-schema -- backup-prod <32-hex-run-id>
npm.cmd run mongodb:customer-schema -- apply-prod <same-run-id>
npm.cmd run test:mongodb:customer
```

`plan-prod` only reads GM25. `apply-test` refuses every database except `GM25_test`; it is
idempotent and does not seed rows. The seven required collections are `auth_users`,
`auth_sessions`, `auth_action_tokens`, `auth_email_code_limits`, `auth_email_codes`,
`auth_password_reset_grants` and `operational_rate_limits`, with 15 named indexes including
unique normalized email, unique session/token/challenge identities and hashed rate buckets.
Before the approved production change, `plan-prod` found all seven collections and 15 indexes
missing; `plan-test` found all seven definitions present in `GM25_test`. The phase 1.1 approval
authorized the additive `apply-prod` command. `backup-prod` captures every existing GM25
collection with metadata, indexes and documents in one snapshot session. The ignored local EJSON
backup has a SHA-256 sidecar. `apply-prod` checks that checksum and refuses to proceed if any
pre-existing collection, validator, index or document changed. It refuses existing customer
records, creates only missing definitions, verifies the resulting schema, and compares the
original collections again. An interrupted run can be resumed with the same run ID only while
the backed-up collections still match. Do not commit or share the backup: it may contain account
data on later runs. Protect and retain it as a sensitive local recovery artifact.

Actual run: `backup-prod 01a249e389977d968164491d9520f4b0` captured ten collections and
171 documents (170 public records plus the completion marker) under
`backend/.tmp/customer-auth-backup/01a249e389977d968164491d9520f4b0/`. The dry-run preceded
the write. `apply-prod` created seven collections and 15 indexes and reported all old collections
unchanged. A second `apply-prod` reported zero additions. The following `plan-prod` reported
zero missing collections and indexes. The public import plan still matched all 170 source
records, with zero conflicts, and retained its completion marker. No customer document was
inserted by this schema command.

The customer integration test creates validator- and index-matched collections with a unique
run suffix in `GM25_test`. It removes only those names after testing. The latest run passed
real HTTP registration, invalid and duplicate registration handling, single-use/expired/
superseded/wrong email codes, correct and incorrect login, session rotation, refresh and
server restart, session expiry, logout, profile update, password change and recovery,
CSRF rejection, 429 rate enforcement, staff and inquiry rejection, and Arabic/English React
registration, verification, login, refresh and logout. Test email was captured in memory;
this is **not** evidence of real delivery. A read-only post-test check found zero phase-one
collections left and the existing 11/23/14 catalog records intact in `GM25_test`.
The GM25 public import `plan` still found all 170 records matched, no conflicts, all public
indexes present and the completion marker intact. With customer auth off, the modified
production-mode entrypoint returned HTTP 200 for all eight public probes in both languages.

## Email and reverse proxy activation gates

The existing sender uses Nodemailer SMTP with required STARTTLS (or verified implicit TLS),
certificate validation and bounded timeouts. [Render Free documentation](https://render.com/docs/free)
states that Free Web Services block outbound SMTP ports 25, 465 and 587. An SMTP provider that
supports a different TLS-verified port may work, but the current local `MAIL_MODE=capture`
sends no real mail. The Mailtrap sandbox on 2525 captures test mail and does not prove delivery
to real customers. Render's actual mail settings were not accessible here; no real Render mail
was sent or verified. A possible free HTTPS option is [Resend](https://resend.com/pricing): its
published free tier is 3,000 transactional emails per month, capped at 100 per day. To use it,
the owner must create an account and verified sending domain with its requested DNS records,
issue a send-only API key, and choose `MAIL_FROM` on that domain. The application would then
need a reviewed `MAIL_MODE=resend` adapter and secret `RESEND_API_KEY`; the current code accepts
only `capture` or `smtp`, so those variables alone cannot activate Resend. No provider was
registered, purchased or added to code in this phase. A real mailbox must receive both
verification and recovery messages from Render before activation.

Render terminates HTTPS at its load balancer and forwards traffic to the app over HTTP;
[Render's Web Service documentation](https://render.com/docs/web-services) describes that
boundary. The current `TRUST_PROXY_CIDRS=127.0.0.1/32` was suitable for the read-only preview
but has **not** been proven to identify individual clients on Render. Customer rate limits
must use a verified nearest ingress hop, not an attacker-controlled leftmost forwarded
address. The customer start path rejects the preview CIDR, loopback and broad ranges and
requires `GM25_AUTH_PROXY_VERIFIED=true`. This flag records the operator's completed network
check; setting it alone does not establish correct proxy behavior. The live public endpoints
reveal neither the socket peer nor the trusted proxy hop, and no Render configuration or
runtime logs were available to prove that hop. An injected `X-Forwarded-For` value alone is
not evidence of a safe client IP. Before setting `GM25_AUTH_PROXY_VERIFIED`, measure the socket
peer and complete forwarding chain in the actual service without logging raw IPs long term,
test a forged leftmost header and two distinct clients, then trust only verified ingress CIDRs.
Persistent MongoDB rate limiting was exercised in GM25_test, not under actual Render ingress.

## Rollback and preservation of new accounts

Before live registrations, leave `GM25_CUSTOMER_AUTH=false` and keep the empty schema. After
registrations start, disable the flag on the same Render service and wait for the old instance
to stop accepting writes. Record the cutoff time and take a fresh checksummed `backup-prod` of
all GM25 collections. Verify that the seven customer collections, their indexes and the public
import marker remain present. The public runtime continues serving the site while account
endpoints return 503. Do **not** delete the auth collections or copy private accounts into
MySQL as part of this rollback. Retain users, sessions, email challenges, grants and rate-limit
state in GM25 for a corrected MongoDB deployment. Existing cookies do not grant account access
while the flag is off; on reactivation, expired and revoked sessions remain invalid. Before
reactivation, compare customer record counts and indexes to the cutoff backup and test login
and recovery using controlled accounts. If the application cannot safely resume, keep customer
auth disabled and design a separately reviewed repair or migration. This is a **feature rollback
with data preservation**, not a lossless transfer of new accounts to MySQL. Full cross-database
rollback remains unavailable.

## Activation sequence after review

1. The production schema backup, explicit additive creation and read-only verification are
   complete. Keep the ignored checksum-protected backup secure. Do not modify the 170 public
   records or marker.
2. Configure a real verified email sender, send a controlled end-to-end verification and
   recovery message on the intended Render plan, and confirm delivery. Do not use capture
   or the Mailtrap sandbox as production delivery.
3. Verify the actual Render proxy chain and safe client-IP derivation, including a forged
   `X-Forwarded-For` attempt and two distinct clients. Set only observed bounded ingress
   CIDRs in `TRUST_PROXY_CIDRS`, then set `GM25_AUTH_PROXY_VERIFIED=true`.
4. For an approved **real SMTP provider on an allowed TLS-verified port**, set
   `APP_URL=https://gm25.onrender.com`, `MAIL_MODE=smtp`, `MAIL_FROM`, `SMTP_HOST`,
   `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_CODE_HMAC_KEY` and
   `INQUIRY_COMPANY_EMAIL` in Render. `SMTP_PASSWORD`, `EMAIL_CODE_HMAC_KEY` and
   `MONGODB_URI` are secrets; `SMTP_USER` may also be sensitive. The last address is required
   by the shared mail configuration even though inquiry routes stay closed. Keep the
   existing `MONGODB_URI`, `MONGODB_RUNTIME_TARGET=GM25`, `GM25_RENDER_PREVIEW=true`,
   `HOST=0.0.0.0`, `PORT`, `CORS_ORIGINS` and frontend build/start commands.
5. After reviewing and deploying the code, set `GM25_CUSTOMER_AUTH=true` only when the
   previous gates pass. Exercise registration, real mail, login, refresh, recovery,
   logout, rate limits and public routes on the existing service. If any gate fails,
   leave `GM25_CUSTOMER_AUTH=false`; no dual-write or MySQL fallback is configured.

The phase does not prove cross-database rollback of **new production account writes** after
activation. The data-preserving feature rollback above is the supported immediate response.
