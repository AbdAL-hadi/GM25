# GM25 deployment status

The GM15 single-service pattern is the target, not the current GM25 deployment. Do not apply a Render Blueprint or point production traffic at this branch yet. The current public `AppModule` still requires MySQL. An isolated MongoDB-only Nest process now serves the public catalog, content, media reads, health and static frontend on `GM25_test`; nine Playwright catalog tests passed. A separate real HTTP test passed MongoDB account, MFA and run-scoped customer inquiry routes plus React browser registration, email verification, login, logout, inquiry lists and staff MFA challenge. Staff inquiry workflow, staff administration, editorial writes and media uploads remain unverified on a complete MongoDB-only application.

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

## Required acceptance before deployment

- Complete the module and data migration in [MONGODB_MIGRATION.md](MONGODB_MIGRATION.md). Verify the MySQL snapshot against its intended source and Atlas test database.
- Prove a fresh `npm ci`, test, typecheck, build and security audit for both packages, followed by MongoDB-only authentication, MFA, inquiry, editorial and media journeys.
- Prove direct route refresh, static access during a database outage, and JSON 404 responses under `/api/v1` in production mode.
- Verify GridFS or another persistent media backend with byte hashes and public/private access rules. Local Render filesystem uploads are insufficient.
- Rehearse the freeze, journal reconciliation, media restore and rollback sequence. A code rollback alone cannot reverse newer MongoDB writes.

No `render.yaml` is supplied while the public API still depends on MySQL. This prevents an accidental Blueprint deployment that appears to satisfy the single-service requirement while failing real routes.

## Render Free and Atlas Free sizing checks

Render's [Free web service documentation](https://render.com/docs/free) states that the service spins down after 15 minutes idle, has an ephemeral filesystem, and blocks outbound SMTP ports 25, 465 and 587. [Render's compute plan table](https://render.com/docs/compute-plans) lists 0.1 CPU and 512 MB RAM for Free. The [Atlas Free limits](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) cap documents plus indexes at 0.5 GB; GridFS file chunks also consume database storage. These are plan limits, not proof that GM25's peak memory or media growth fits. The complete production process has not been assembled or measured yet. The existing SMTP configuration must be checked against an allowed provider port or an approved HTTPS delivery API before a Free deployment; capture mode cannot deliver production mail.
