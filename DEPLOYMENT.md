# GM25 deployment status

## Existing Render Web Service: read-only MongoDB preview

The existing Render service can run React and NestJS in one process. Set its **Root Directory** to the repository root (blank), branch to `main`, and language to Node. This entrypoint serves `frontend/dist` directly, with `/api/v1` handled by NestJS. Vite Preview must not be the start command. Render requires binding the public process to `0.0.0.0` and its `PORT` variable; the new entrypoint does so. [Render's Web Service settings and port rules](https://render.com/docs/web-services).

| Render setting | Exact value |
| --- | --- |
| Build Command | `cd frontend && npm ci --include=dev && npm run build && cd ../backend && npm ci --include=dev && npm run build` |
| Start Command | `cd backend && STATIC_FRONTEND_DIR="$(pwd)/../frontend/dist" npm run start:mongo:render-preview` |
| Health Check Path | `/api/v1/health/live` |
| Node version | `24.14.1` (`NODE_VERSION` and `.node-version`) |

Set these **runtime** environment variables on that service. The `MONGODB_URI` value is a secret in Render, never a build argument or a `VITE_*` variable. It must include `/GM25` and use the existing Atlas user with only `read` or `readWrite` on `GM25`; startup checks the authenticated role. `MONGODB_TEST_URI` is not used by this entrypoint.
Atlas Network Access must allow the actual Render service egress addresses; use the service's Outbound IP information rather than a broad network rule. [Render outbound IP documentation](https://render.com/docs/outbound-ip-addresses).

```text
NODE_ENV=production
HOST=0.0.0.0
MONGODB_RUNTIME_TARGET=GM25
GM25_RENDER_PREVIEW=true
MONGODB_URI=<secret Atlas URI ending in /GM25>
CORS_ORIGINS=https://gm25.onrender.com
TRUST_PROXY_CIDRS=127.0.0.1/32
NODE_VERSION=24.14.1
VITE_PUBLIC_ORIGIN=https://gm25.onrender.com
VITE_PUBLIC_INDEXABLE=false
```

Use Render's supplied `PORT` (normally `10000`); do not point the browser to port 3000. Remove `VITE_API_BASE_URL` entirely from the Render environment. The preview build refuses a nonempty value so frontend requests use the same origin. `TRUST_PROXY_CIDRS=127.0.0.1/32` deliberately does not trust arbitrary forwarded client IP headers: the preview's bounded in-process rate limiter may group traffic by the Render proxy address. It is suitable only for this one-instance public, read-only preview; protected operations need the persistent MongoDB limit and a verified ingress policy before activation.

This entrypoint exposes **GET/HEAD** for catalog products, filters, search, related/lookup, public recipes/pages/media, and health. All write methods and `auth`, `account`, `staff`, and `staff-security` paths return JSON `503 PREVIEW_UNAVAILABLE`. Unknown public paths retain JSON 404. It imports no TypeORM/MySQL provider, account writer, email sender, MFA store, inquiry writer, or editorial writer. It never creates collections or seeds records at startup. The original MySQL `npm run start` and isolated `GM25_test` test process remain separate.

Customer account routes have a separate, disabled-by-default MongoDB runtime variant. The
deployed configuration remains read-only. Seven empty authentication collections and 15 indexes
were initialized explicitly in GM25 after a checksum-protected backup and dry-run; the 170
public records were unchanged. The schema plan, Atlas test results and activation gates are in
[the customer authentication guide](docs/mongodb-customer-auth.md).

**Public data gate:** the original readiness failure was caused by missing collections and data: local Atlas ping and a role check succeeded, but `GM25` had zero collections. The approved public import created ten validated collections and 25 indexes, imported 170 actual MySQL records, verified every record and relationship, then created a `public_import_state` completion marker. The marker is required for preview readiness; a partial import cannot make the public API ready. Startup never initializes collections or data automatically.

The imported catalog and editorial records retain `approvalScope=development`. This explicitly marked **read-only preview** displays their published revisions in Arabic and English; it does not change the approval flags or authorize production publication. The normal production reader still requires `approved`. No private accounts, sessions, MFA state, inquiries or `GM25_test` fixtures were imported. All 26 media records refer to original `/assets/...` files; their built bytes and SHA-256 values matched the MySQL source scan. No uploaded media file existed in this source.

The import used one consistent MySQL history snapshot and a separate full-source backup. The ignored local artifacts include a checksum-protected pre-write backup of the empty `GM25` destination, dry-run reports and record-level verification reports. The command is explicit, resumable and refuses divergent existing records. From `backend/`, the sequence is:

```text
npm run migration:snapshot
npm run migration:verify-source -- .tmp/mysql-full-snapshot/<file>.ejson
npm run mongodb:history -- export <32-hex-run-id>
npm run mongodb:public -- backup <32-hex-run-id>
npm run mongodb:public -- plan <32-hex-run-id>
npm run mongodb:public -- schema <32-hex-run-id>
npm run mongodb:public -- plan <32-hex-run-id>
npm run mongodb:public -- apply <32-hex-run-id>
npm run mongodb:public -- verify <32-hex-run-id>
npm run mongodb:public -- activate <32-hex-run-id>
```

Actual source counts were 11 products, 23 terms (10 brands, four categories and nine uses), 14 packages, 35 content documents, 35 revisions, 26 media records and 26 media usages. The second `apply` inserted zero. Verification found zero relationship or record differences, 26 matching local built media files, 478 development and 52 production catalog checks with zero differences, and 80 editorial public cases with zero differences. A second read-only full MySQL snapshot after the import retained the same 22-table, 204-row fingerprint. After activation, local production-mode Nest startup without any MySQL variables returned 200 for `/api/v1/health/ready`, products, featured products, `home`, `header`, `shared` and recipes in both languages. Product listing reported 11 total and recipes reported four.

After commit `aaf1769` deployed, direct requests to `https://gm25.onrender.com` returned HTTP 200 in both Arabic and English for liveness, readiness, products (11 total, six on page one), featured products (four), `home`, `header`, `shared` and recipes (four). A real Chrome browser loaded the homepage, product listing and recipes in both languages with the expected RTL/LTR direction, four featured cards, six listing cards, four recipe cards and no broken visible images. The frontend still probes `/api/v1/auth/session`; its HTTP 503 is the expected protected-route rejection in this read-only preview.

All 26 original media URLs returned HTTP 200 online. Twenty-four matched the Windows source snapshot byte-for-byte. The other two are SVG files whose Render bytes match the committed Git blobs exactly; Windows checkout line endings add five bytes to each local snapshot file. Their MIME types are `image/svg+xml`, and no image was unavailable.

## Full cutover after the migration gates

The current public `AppModule` still requires MySQL. An isolated MongoDB-only Nest process now serves public catalog, content, media reads, health and static frontend on `GM25` as a read-only preview. The corresponding test process passed nine Playwright catalog tests on `GM25_test`. A separate real HTTP test passed MongoDB account, MFA and run-scoped customer inquiry routes plus React browser registration, email verification, login, logout, inquiry lists and staff MFA challenge. Staff inquiry workflow, staff administration, editorial writes and media uploads remain unverified on a complete MongoDB-only application.

## Target service settings after the migration gates pass

| Render Dashboard setting | Intended value |
| --- | --- |
| Repository / branch | `AbdAL-hadi/GM25` / reviewed `main` |
| Service type / Root Directory | Node Web Service / repository root |
| Node version | `24.14.1` via `.node-version` and `NODE_VERSION` |
| Build Command | `cd frontend && npm ci --include=dev && npm run build && cd ../backend && npm ci --include=dev && npm run build` |
| Start Command | `cd backend && npm run start` **after** the production entrypoint is converted; this currently starts MySQL-backed `AppModule` |
| Health Check Path | `/api/v1/health/live` |

The final MongoDB runtime must bind `HOST=0.0.0.0` and the Render supplied `PORT`, use a dedicated GM25 Atlas URI and credentials, and serve `frontend/dist` from NestJS. `STATIC_FRONTEND_DIR` currently accepts an absolute built directory for a transitional preview. The final Render path and environment schema must be verified on the deployed service; the present `.env.example` still lists MySQL requirements because the live API has not migrated.

Never place secrets in `VITE_*` variables, `render.yaml`, build commands or Git. Use a separate Atlas database user scoped to GM25. Atlas network access should be restricted to the actual Render egress ranges once the service exists. The existing local `.env` is ignored and must not be copied into deployment settings wholesale.

## Required acceptance before enabling protected routes and production writes

- Complete the module and data migration in [MONGODB_MIGRATION.md](MONGODB_MIGRATION.md). Verify the MySQL snapshot against its intended source and Atlas test database.
- Prove a fresh `npm ci`, test, typecheck, build and security audit for both packages, followed by MongoDB-only authentication, MFA, inquiry, editorial and media journeys.
- Prove direct route refresh, static access during a database outage, and JSON 404 responses under `/api/v1` in production mode.
- Verify GridFS or another persistent media backend with byte hashes and public/private access rules. Local Render filesystem uploads are insufficient.
- Rehearse the freeze, journal reconciliation, media restore and rollback sequence. A code rollback alone cannot reverse newer MongoDB writes.

No `render.yaml` is supplied while the complete public API still depends on MySQL. The read-only preview is configured on the existing Render service through the settings above.

## Render Free and Atlas Free sizing checks

Render's [Free web service documentation](https://render.com/docs/free) states that the service spins down after 15 minutes idle, has an ephemeral filesystem, and blocks outbound SMTP ports 25, 465 and 587. [Render's compute plan table](https://render.com/docs/compute-plans) lists 0.1 CPU and 512 MB RAM for Free. The [Atlas Free limits](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) cap documents plus indexes at 0.5 GB; GridFS file chunks also consume database storage. These are plan limits, not proof that GM25's peak memory or media growth fits. The complete production process has not been assembled or measured yet. The existing SMTP configuration must be checked against an allowed provider port or an approved HTTPS delivery API before a Free deployment; capture mode cannot deliver production mail.
