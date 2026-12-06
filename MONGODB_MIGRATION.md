# GM25 MongoDB migration status

Customer authentication phase 1.1 is prepared behind a disabled runtime flag. Its real
`GM25_test` customer HTTP/browser run passed. An approved, checksummed GM25 backup and dry-run
preceded the additive creation of seven empty auth collections and 15 indexes; the 170 public
records and completion marker remained unchanged. Render mail delivery, proxy trust and a
lossless cross-database rollback of new account writes remain activation gates. See
[docs/mongodb-customer-auth.md](docs/mongodb-customer-auth.md). No GM25 private data was written.

The requested target is a single NestJS service backed only by GM25 Atlas. This migration is in progress. The original full public API still uses MySQL. A separate, read-only MongoDB Render preview entrypoint now serves React and implemented public GET endpoints without loading MySQL. It explicitly rejects account, inquiry, staff and all write routes. See [DEPLOYMENT.md](DEPLOYMENT.md) for the exact existing-service commands and settings. It is not a full MongoDB cutover.

The approved public-data phase found GM25 initially empty despite a successful Atlas ping. A consistent MySQL snapshot, destination backup and conflict-free dry-run preceded the explicit creation of ten public collections and 25 indexes. The public-only importer transferred 170 actual records, preserved all identifiers, relationships, timestamps and approval flags, and a second run inserted zero. Record/relationship checks, 26 file hashes, 530 catalog comparisons and 80 editorial public cases matched. A completion marker now gates readiness; no GM25_test fixture or private account record was copied. The read-only preview displays development-scope **published** records without changing production approval. See [DEPLOYMENT.md](DEPLOYMENT.md) for commands and online status.

## Latest executable runtime slice

The isolated `GM25_test` NestJS graph uses one Mongoose-owned connection shared with the native MongoDB reader. It has no SQL provider or `DB_*` environment requirement. Its public routes serve catalog, search and filters, recipes, pages, media reads and health. The MongoDB customer authentication module implements the existing account route shapes for session, registration, login, logout, profile, verification, resend, password recovery and password change; it is now wired into an **opt-in** single-service runtime variant, disabled in the live public preview pending the documented activation gates. A MongoDB MFA route module implements enrollment, confirmation, challenge, reauthentication, recovery-code rotation and staff password change. A run-scoped inquiry HTTP module implements authenticated customer list, counts, detail, create, save and submit with owner checks, filters and pagination. It reuses the rollback-tested journal writer and is restricted to a separately initialized `GM25_test` rehearsal scope. Neither staff/MFA nor inquiry modules are imported into the customer-only runtime.

MongoDB account, email-code and MFA writes use conditional state changes, unique indexes and transactions. One HTTP integration run on `GM25_test` passed registration, code resend/supersession, verification, login, profile update, logout, recovery/reset, CSRF rejection, staff enrollment, MFA authorization and customer inquiry create/save/submit/read. Two competing saves at one revision produced exactly one success and one conflict; repeating identical create/save/submit calls preserved the same record/revision. The journal ended at sequence three. Freezing it rejected a later create with HTTP 503. The same isolated test served the built React frontend and passed browser registration, email-code confirmation, login and logout in Arabic and English, empty customer inquiry lists in both languages, plus staff login and MFA recovery challenge. Mail was captured by an in-memory test sender; real production SMTP delivery was not tested. Each HTTP run created explicitly named collections and removed exactly those names. A failed first run left seven owned collections; their matching unique fixture identity was checked before they were removed. A fresh read found the original 48 catalog documents intact and zero orphan authentication test collections; the retained rehearsal scope is still present.

Additional commands:

```powershell
cd backend
npm.cmd run test:mongodb:catalog-api
npm.cmd run test:mongodb:public-api
npm.cmd run test:mongodb:single-service
npm.cmd run test:mongodb:auth-core
npm.cmd run test:mongodb:email-code
npm.cmd run test:mongodb:mfa
npm.cmd run test:mongodb:auth-api
npm.cmd run test:mongodb:inquiry-read
npm.cmd run test:mongodb:browser-all
```

The test-only preview command `npm.cmd run test:mongodb:browser-all` starts NestJS from an environment with SQL variables stripped and requires `MONGODB_TEST_URI` and `MONGODB_RUNTIME_TARGET=GM25_test`. The completed Playwright catalog suite passed 9 of 9 on this process. The separate `test:mongodb:auth-api` test passes bilingual account and customer inquiry list journeys plus an English staff MFA challenge with captured mail. Inquiry creation/workflow and editorial browser workflows still require coverage. The MongoDB-only preview cannot be used as a production start command.

## Verified starting point

- The public catalog and existing authentication, staff, inquiry, security, email-code and operational-limit services use TypeORM/MySQL. The production readiness check also queries MySQL migrations.
- A separate MongoDB Node Driver connection, catalog reader, editorial store, content revision/operation journal, media metadata, inquiry writer and rollback rehearsal already exist. They are not the public runtime source of truth.
- GM15 is a reference for Node 24.14.1, NestJS 12.6, Mongoose, npm and one Render web service. GM15's application logic, collections and credentials are not shared with GM25.
- An opt-in `STATIC_FRONTEND_DIR` can now serve Vite output from NestJS in production; API paths are excluded from SPA fallback. This does not activate MongoDB or change the live API.
- npm lockfiles were generated from the existing GM25 manifests. Clean `npm ci` passed in isolated directories (225 backend and 52 frontend packages), and both npm audits reported zero advisories. CI now uses npm on Node 24.14.1. Its release journey still provisions MySQL because the public runtime has not switched.

## Required conversion before switching routes

| Area | Current live store | MongoDB work remaining |
| --- | --- | --- |
| Catalog | MySQL | Wire the existing reader to public routes after full migration and data parity. |
| Content, revisions, media metadata | MySQL | Promote the existing isolated MongoDB editorial workflow, retain production/legal approval rules, and test routes. |
| Inquiries and workflow | MySQL | Run-scoped customer read/create/save/submit routes now pass real Atlas HTTP checks, including concurrency, idempotence and freeze. Staff read/workflow, notification dispatch and operational collection integration remain. The source has no inquiries, so data parity remains fixture-only. |
| Accounts, sessions, email codes | MySQL in the original app; disabled in the deployed MongoDB preview | MongoDB customer routes are connected behind `GM25_CUSTOMER_AUTH=false` by default and passed isolated Atlas HTTP/browser tests. Production schema, real mail, proxy verification and account-write recovery are still activation gates. |
| MFA, employees, audit, limits | MySQL | MongoDB MFA core and HTTP routes pass isolated Atlas tests for enrollment, replay rejection, recovery codes and sensitive actions. Staff administration, last-administrator protection, notification workers and complete audit routing remain. |
| Media bytes | Local disk for uploads; original `/assets` files in frontend build | A GridFS storage adapter and isolated byte/fingerprint test exist. Wire it to authenticated upload and public media routes only with the MongoDB runtime. |

Strict Mongoose schemas cover users, sessions, email tokens, MFA, staff, audit, limits and inquiries. The explicit operational schema command defined 20 collections and 52 indexes in `GM25_test`; it never runs during application startup. The native driver remains for verified editorial/catalog tools. Mongoose customer models are registered only by the disabled-by-default customer runtime variant, sharing its underlying MongoDB client; the public preview does not instantiate them. Do not copy GM15's simplified auth or browser-local features into GM25.

## Data and cutover gates

1. Take a consistent MySQL backup and inventory all records and media bytes. Record counts, stable IDs, unique keys, relationships, history order, publication state and hashes. Never delete/reset either database automatically.
2. Import into a dedicated test database with dry-run, deterministic IDs and conflict refusal. Repeat the import to prove idempotence. Verify bytes separately from metadata.
3. Run authenticated HTTP, concurrency, MFA, inquiry, editorial, media, Arabic/English and API-contract tests against the MongoDB-only runtime. Test startup without any MySQL settings or server.
4. Stop all writers, reconcile journal sequence and media files, verify no late write, then switch routes. A code rollback after MongoDB writes needs the tested replay path and file restoration; changing a connection variable alone is insufficient.

No actual `GM25` production records have been moved by this work. The local `backend/.env` is ignored and must never be committed or copied to GM15. The isolated Atlas test connection works, but production deployment acceptance remains unverified.

## Current read-only evidence

On this workstation, a repeatable-read, read-only MySQL transaction could inspect 22 tables. It found 11 products, 22 translations, 14 packages, 23 terms, 35 content documents, 35 revisions, 26 media metadata records and 26 media-usage records. Customer inquiries, users and editorial receipts were empty in this local source; six anonymous, unexpired session records existed. The source has the first five migrations through `ContentWorkspace1795532400000`. The three remaining code migrations (`StaffSecurity1795608000000`, `OperationalLimits1795611600000`, and `EmailCodes1795942800000`) are not applied; their tables and added columns are absent. The prior eight-migration/32-table check belongs to an isolated rollback test schema, not evidence that this source was upgraded. No MySQL migration was run and no row was changed.

The existing history exporter captured a consistent, ignored snapshot of 170 source records: 35 documents, 35 revisions, 26 media metadata rows, 26 usage links, 11 catalog products, 23 terms and 14 packages. It found zero broken relationships, zero editorial events/inquiries, zero production approvals, and 26 readable original media files; no uploaded media record exists. It also recorded the missing `staff_editorial_events.requestId` column. Empty collections must be defined from the current code without manufacturing rows. The source snapshot and run ID remain under ignored `backend/.tmp/mongodb-history/` and `backend/.tmp/current-history-run.txt`; do not commit or print their contents.

`migration:snapshot` now captures every current MySQL table in one read-only, consistent transaction, including six anonymous sessions, 22 catalog translations, five migration records and the content coordination row that the earlier editorial subset omits. It writes the 204-row EJSON snapshot only under ignored `backend/.tmp/mysql-full-snapshot/`. `migration:verify-source` checks saved digests, primary-key uniqueness and cross-table references; the real 22-table snapshot passed. These commands make no MySQL or MongoDB writes. The snapshot is source evidence, not an Atlas import or a production backup.

A fresh snapshot in this continuation again found 22 tables, 204 rows and five migrations. Its fingerprint was `22ff0418389deb39e5d10cf5b1d066d72f947507d6db19422188ffd2a2b6cddc`; digest and relationship verification passed. It remains an ignored local artifact. It does not bridge the missing three SQL migrations or add absent users/inquiries/email/MFA data.

```powershell
cd backend
npm.cmd run migration:snapshot
npm.cmd run migration:verify-source -- .tmp/mysql-full-snapshot/<generated-file>.ejson
```

The locally configured `MONGODB_TEST_URI` names `GM25_test`. The first TLS attempts failed before authentication, but after the operator updated Atlas Network Access both the `GM25` and `GM25_test` read-only pings succeeded with certificate verification. The previous failure was at network access, not a reason to disable TLS.

The source verifier now validates the snapshot path and narrows its type before `readFile`, resolving the reported TS2769 under strict TypeScript settings. `npm.cmd run mongodb:ping` compiled and returned `MongoDB ping OK (GM25)` after this fix; no production collection was written.

The 170-row editorial/catalog subset was imported into twelve run-owned `GM25_test` collections. A first batch inserted 20 documents; `apply` resumed and inserted the remaining 150. The next attempt timed out while reading the protected baseline at the default 8-second deadline. A read-only `plan` with the supported 15-second deadline showed all 170 records matched, zero missing and zero conflicts. Repeated `apply` then inserted zero. `verify` matched all record kinds and relationships and compared 80 Arabic/English public outcomes with no differences. The pre-existing 48 catalog documents remained in their three collections. A real catalog integration test passed unique indexes, validators, rollback and idempotent schema reapply; a real editorial integration test passed concurrency, transaction rollback, media references and 84 MySQL parity checks. Each test removed only its owned fixtures. The imported rehearsal subset remains in its run-owned collections for review.

Mongoose `9.12.3` and `@nestjs/mongoose` `12.0.1` are locked alongside the existing native driver. A GM25_test identity integration test proved unique email/token indexes, server validation, hidden password-hash projection and owned-collection cleanup. The five-migration source has only four `auth_sessions` columns; all six saved sessions have `userId=null` and security version zero. An explicit mapper preserves their token hashes and expiration and marks them anonymous with null authentication times and zero attempts. It rejects any user-bound or otherwise changed legacy session. A dry-run found six missing; the test import inserted six in an isolated collection; rerun inserted zero and verification matched all six. No live MySQL session or `GM25` record was changed.

```powershell
cd backend
npm.cmd run mongodb:operational -- dry-run
npm.cmd run mongodb:operational -- apply-test
npm.cmd run test:mongodb:identity
npm.cmd run test:mongodb:media
npm.cmd run test:mongodb:limits
npm.cmd run migration:sessions -- dry-run .tmp/mysql-full-snapshot/<generated-file>.ejson
npm.cmd run migration:sessions -- apply-test .tmp/mysql-full-snapshot/<generated-file>.ejson
npm.cmd run migration:sessions -- verify .tmp/mysql-full-snapshot/<generated-file>.ejson
```

`mongodb:operational apply-test` created 20 empty operational collections and 52 indexes in `GM25_test`; a repeat verified them and created nothing. The GridFS test stored a processed WebP in two uniquely named test collections, verified its SHA-256 and exact bytes, accepted an identical retry and rejected different bytes under the same filename, then removed only its own collections. The 26 source media records are original frontend assets, and all 26 files were readable in the history scan. No source uploaded file exists to transfer, so production upload recovery has not been demonstrated.

An isolated MongoDB rate-counter test used the same validator and indexes as the operational schema: 20 simultaneous attempts at a limit of ten yielded exactly ten successes and ten HTTP 429 results. The stored bucket was hashed and capped at 11; expiring its test window reset the next hit to one. The adapter now guards the opt-in customer runtime, including a real HTTP 429 test on `GM25_test`; staff services remain outside this phase.

The first direct `npm ci` in the active backend directory could not remove a Windows-locked Argon2 binary from its existing pnpm layout. Clean `npm ci` then passed in isolated ignored backend and frontend directories after the latest lockfile update (225 and 52 packages). The original backend pnpm installation was restored using a separate ignored virtual store. Current npm checks passed: 50 backend unit tests, 19 frontend unit tests, both typechecks/builds, both zero-advisory audits, MongoDB identity and media integration, and editorial integration with 84 public parity checks. These checks do not substitute for MongoDB-only workflow acceptance.

## Remaining cutover blockers

- The current public `AppModule` still requires MySQL. Separate MongoDB modules cover public browsing plus account and MFA HTTP slices, but staff administration, inquiry workflows/notifications, editorial write controllers, media upload/replacement/deletion and production write/freeze controls remain unported. SQL fallback and TypeORM cannot safely be removed yet.
- The current source has five migrations while the checked-in code expects eight. Missing fields and tables need explicit mapping; do not run source migrations solely to make a transfer pass. `staff_editorial_events.requestId` is absent, though that table is empty.
- Six legacy sessions have been rehearsed only in `GM25_test`. The separately approved **public-only** transfer imported 170 catalog/editorial/media metadata records into `GM25` after a consistent MySQL snapshot, destination backup and conflict-free dry-run. This does not include private accounts, sessions, inquiries or operational collections. A final quiesced source capture and migration of those remaining domains are still required for full cutover.
- GridFS has been tested in isolation, but public authorization, upload journal and rollback-byte retrieval are not wired. Render's ephemeral disk cannot be used for new production uploads.
- Do not enable protected routes or MongoDB production writes until MySQL-free startup and authenticated, bilingual, concurrent production-mode HTTP journeys pass on isolated Atlas. The existing single-service Render entrypoint is a read-only public preview. Rollback replay currently covers only its documented editorial/inquiry scope; full operational rollback after other MongoDB writes is not proven.
- The current MongoDB editorial writer remains deliberately restricted to run-owned `GM25_test` collections. Turning it into a production writer requires a final data cutover and a proven rollback for new identity, MFA, inquiry and media writes. The separately approved public import does not activate editorial writes.

## Production migration and rollback decision gate

No command in this section is authorization to write `GM25`. Before the approved production run, take an independently restorable MySQL backup and enumerate source rows, schema/migration versions, media paths, file hashes and all active writers. Verify backup restore in a separate environment. Repeat a fresh consistent read-only export and validation; compare its fingerprint with a reviewed dry-run that maps all 22 actual tables, including the five-migration shape, into the final operational collections. Refuse any missing relationship, conflicting stable identifier or unavailable upload byte. Preserve all production/legal approval flags exactly; transfer never grants approval.

At the cutover window, freeze every source writer across app instances, workers and commands; wait for in-flight operations and establish the final source sequence. Import only with a separately approved production command and least-privilege `GM25` credentials. Repeat the import to prove zero new rows, verify record-level hashes, relationship and byte parity, and run Arabic/English authenticated and public smoke tests. Switch traffic only after the complete MongoDB-only runtime, mail transport and backup/restore path pass. A failed validation must leave traffic on MySQL and keep the source backup and test evidence.

After MongoDB accepts writes, a code/configuration rollback is insufficient. Stop all Mongo writers, reconcile the durable journal and file bytes, replay changes transactionally into a separately provisioned MySQL rollback target, verify end-state hashes and references, then direct traffic to that verified target. The current journal/replay proof covers editorial and inquiry rehearsal scope; identity, MFA, staff, notification and complete operational media writes are not covered. A post-cutover rollback must therefore be considered **blocked** until those streams and a real rollback destination pass an end-to-end rehearsal. No production switch or `render.yaml` should be approved on current evidence.
