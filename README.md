# Impulse 4.1 — App + BFF

The Impulse athlete management frontend (`web/src/App.jsx`, schema v4, **unmodified**) backed by a
Fastify + TypeScript + Zod + PostgreSQL Backend-for-Frontend. Data is stored per organisation and
isolated by row-level security. See [plan.md](plan.md) for the delivery plan.

## Run it

```bash
npm install
```

PostgreSQL and Mailpit (once; copy `deploy/env/*.env.example` to `*.env` and set passwords first):

```bash
docker compose -p impulse-infra -f deploy/compose.infra.yml --env-file deploy/env/infra.env up -d
```

Development (BFF on :3001 with hot reload, Vite on :5173 proxying `/api`). Copy
`server/.env.example` to `server/.env` and set the dev database password:

```bash
npm run dev
```

Deployed-style environments in Docker (dev 3101, UAT 3102, prod 3103):

```bash
docker compose -p impulse-dev -f deploy/compose.yml --env-file deploy/env/dev.env up -d --build
```

Tests need a throwaway PostgreSQL on port 5433:

```bash
npm run test:db -w server
```

```bash
npm test
```

Lint:

```bash
npm run lint
```

End-to-end browser tests (Playwright) run against a throwaway stack with its own in-memory
PostgreSQL and Mailpit on ports 3190 and 8125, separate from dev/UAT/prod:

```bash
npm run e2e:up
```

```bash
npm run e2e
```

```bash
npm run e2e:down
```

First time only, install the test browser with `npx -w e2e playwright install chromium`.

Import an old SQLite database (pre-PostgreSQL builds) into a new organisation:

```bash
npm run import:sqlite -w server -- path/to/impulse.db --name "My club"
```

| Env var | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | _(required)_ | PostgreSQL connection string. Use a non-superuser role: superusers bypass row-level security. |
| `PORT` | `3001` | BFF port |
| `HOST` | `127.0.0.1` | Bind address |
| `PUBLIC_URL` | `http://localhost:<PORT>` | Address users reach the app at. Used in emailed links; an `https://` value makes the session cookie HTTPS-only. |
| `SMTP_URL` | _(none)_ | Outgoing mail. Unset: emails are printed to the server log. |
| `MAIL_FROM` | `Impulse <no-reply@impulse.localhost>` | Sender address |
| `AUTH_RATE_LIMIT_MAX` | `10` | Attempts per minute per address on login, sign-up, reset and invitation routes |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy so rate limits see real client addresses |
| `APP_ENV` | `local` | Reported by `/healthz` |
| `CORS_ORIGIN` | _(none)_ | Comma-separated origins, only if the frontend is on a different origin |
| `STATIC_DIR` | `web/dist` | Built frontend to serve |
| `VITE_BFF_URL` | _(same origin)_ | Frontend build-time BFF URL when on a different origin |

## Data model

- `organisations` own all data. `kv_store (organisation_id, key, value, version, updated_at)` holds
  one row per collection per organisation; `value` is the JSON text exactly as the UI sent it.
- Schema migrations are SQL files in `server/migrations`, applied automatically at startup.
- Every data statement runs in a transaction scoped to one organisation; PostgreSQL row-level
  security enforces that scope independently of application code.
- Writes to one organisation are serialised, so multi-collection operations stay atomic.

## Releases and deployment

One image is built per commit on `main` and promoted unchanged through the environments.

| Step | How | Result |
|---|---|---|
| Merge to `main` | CI passes, then the **Build** workflow | Image built, scanned with Trivy (fixable high/critical fails the build), pushed to `ghcr.io/<owner>/impulse:sha-<commit>`, deployed to **dev** |
| Release candidate | `git tag v4.2.0-rc.1` and push the tag | **Promote** tags that image `v4.2.0-rc.1` and deploys it to **UAT** |
| Release | `git tag v4.2.0` on the same commit and push it | Image tagged `v4.2.0`; nothing deployed yet |
| Production | Actions → Promote → Run workflow, version `v4.2.0`, target `prod` | Prod backup, deploy, health check |

Each stage only accepts what passed the stage before it. A successful deploy stamps the image in
the registry (`sha-<commit>-dev`, `sha-<commit>-uat`, `sha-<commit>-prod`); Promote refuses to send a
commit to UAT without its `-dev` stamp, or to prod without its `-uat` stamp. A failed deploy
leaves no stamp, so a broken build cannot move forward. Prod only takes a final version, and
running the workflow by hand needs write access to the repository; that is the approval step.

Until the host exists (stage 8) deploy jobs skip, so a stamp means "built, scanned and
published". Once it exists, a stamp means "deployed and reported healthy".

On the host, `deploy/scripts/deploy.sh <env> <image>` does the work: pre-deploy backup (prod),
pull, start, wait for `/healthz` to report the expected build, and **roll back to the previous
release by itself** if it does not. `deploy/scripts/rollback.sh <env>` goes back one release by
hand. Releases are recorded in `deploy/state/`.

Deploy jobs reach the host over SSH using the repository secrets `DEPLOY_HOST`, `DEPLOY_USER`,
`DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS` and `DEPLOY_PATH`. Until they are set, deploy jobs log
what they would deploy and skip.

Because a rollback swaps only the image, database migrations must stay compatible with the
previous release: add tables and columns in one release, remove old ones in a later one.

## Backups and restore

The shared stack (`compose.infra.yml`) runs a `backup` service that dumps every environment's
database nightly at `BACKUP_HOUR` (UTC) into `deploy/backups/<env>/`, keeping nightly dumps for
`BACKUP_KEEP_DAYS`. Other backups (manual, pre-restore, pre-deploy) are kept until removed.
For an encrypted off-site copy see [deploy/backup-config/README.md](deploy/backup-config/README.md).

| Script (run from the repository root) | |
|---|---|
| `deploy/scripts/backup.sh <dev|uat|prod|all> [label]` | Back up now |
| `deploy/scripts/restore.sh <env> <file> [--yes] [--no-start]` | Replace an environment's database with a backup. Backs up the current data first; prod always asks you to type `prod`. |
| `deploy/scripts/rehearse-restore.sh [env] [file]` | Restore into a temporary database and compare every table with the live one. Run monthly against prod. |
| `deploy/scripts/seed-uat.sh` | Refresh UAT from a fresh prod backup with personal data removed. Set `SANITISE_TESTER_PASSWORD` so testers can sign in as `user-N@example.test`. |

Sanitising renames users, organisations and athletes, clears contact details and free-text notes,
coarsens dates of birth to 1 January, removes sessions, invitations, the audit log and recovery
snapshots, and keeps all training numbers. It refuses to run when `APP_ENV=prod`.

Dumps are taken as the `postgres` superuser: the app roles are subject to row-level security,
so a dump made through them would contain no application data.

Owners can delete their organisation (Members → Delete organisation, typing its name), which
removes all of its data. Any member can export it first via `GET /api/backup/export`.

## Stale-write protection

The UI saves whole collections, so two people (or two tabs) editing the same collection could
overwrite each other. Every stored key has a version, taken from one ever-increasing sequence.

- `GET /api/storage/:key` returns `version`. `PUT` accepts `baseVersion` (the version last read;
  `0` means the key was missing) and `DELETE` accepts `?baseVersion=`. If the key has changed
  since, the server answers `409` with `details.code = "stale_write"` and changes nothing.
- Omitting `baseVersion` overwrites unconditionally (scripts, API clients).
- Saving a value identical to what is stored is a no-op and keeps the version.
- Import, restore and the collection/execution routes bump only the keys they actually change,
  so open browser sessions become stale for exactly those keys.
- `storageBridge.js` tracks versions per key. After a `409` the tab stops saving altogether and
  shows a reload bar, so half of a multi-collection change can never be saved from stale data.

This prevents silent data loss; it is not live collaboration. Collections saved in the same
instant before the conflict was detected may already have been stored.

## Accounts and access

- Sign-up creates a user and an organisation they own. Owners invite others by email link.
- Roles: **owner** (members, import, restore), **coach** (read and write), **viewer** (read-only).
  A user can belong to several organisations and switch between them.
- Sessions are server-side; the browser holds only an `HttpOnly`, `SameSite=Lax` cookie. Passwords
  are hashed with scrypt; session, invitation and reset tokens are stored only as hashes.
- Every `/api` route except `/api/health` and `/api/auth/*` requires a session, and a data route's
  organisation always comes from that session, never from the request.
- Writes from another origin are refused, auth routes are rate limited per address, and
  sign-ins, member changes, imports and restores are written to `audit_log`.
- The browser never stores app data: `storageBridge.js` blocks App.jsx's localStorage fallback so
  one organisation's data cannot linger for the next person on the same browser.
- Auth screens and the account menu live in `web/src/auth`; `App.jsx` is still unmodified.

## How it fits the frontend

`App.jsx` already routes all persistence through `storageService`, which prefers `window.storage`.
`web/src/storageBridge.js` installs a `window.storage` that talks to the BFF, imported in
`main.jsx` before `App` — zero changes to the 24k-line component. If the BFF is unreachable,
`storageService` falls back to localStorage exactly as it did before.

The bridge **serializes writes per key**: the app fires `saveKey()` without awaiting, so without
this, two quick saves of the same collection could arrive out of order and an older array could
overwrite a newer one.

## API

### Phase 1 — key-value adapter (used by the UI)
| Method | Path | |
|---|---|---|
| GET | `/api/storage/:key` | `{ value: "<json string>", updatedAt }` or 404 when missing |
| PUT | `/api/storage/:key` | body `{ value: "<json string>" }` → `{ ok, durable, tier: "window-storage" }` |
| DELETE | `/api/storage/:key` | `{ ok: true, error: null }` |

Keys are allow-listed to the 19 `BACKUP_COLLECTION_KEYS` plus `recoverySnapshot:0..2`.
Values are stored byte-for-byte, so legacy records such as `category: "Rotational"` are never rewritten.

### Phase 2 — backup, migration, recovery snapshots
| Method | Path | |
|---|---|---|
| GET | `/api/backup/export` | Full v4 backup (same shape as the UI's export) |
| POST | `/api/backup/import` | Validate → migrate (pre-v4 → v4; rejects v>4) → re-validate → pre-import snapshot → full replacement, all in **one transaction**. `?allowCorruptOverwrite=true` only when current data is corrupt. |
| GET | `/api/snapshots` | Slot status: `valid` / `missing` / `corrupt` |
| POST | `/api/snapshots` | Snapshot current state into the first empty/corrupt slot, else the oldest |
| GET | `/api/snapshots/:slot` | Validated + migrated payload of slot `0`/`1`/`2` |
| POST | `/api/snapshots/:slot/restore` | Pre-restore snapshot + full replacement, atomically |
| DELETE | `/api/snapshots/:slot` | Remove one slot |

Snapshots use the same `recoverySnapshot:N` keys as the UI's Recovery Center, so both see the same slots.

### Phase 3 — granular & transactional domain routes
| Method | Path | |
|---|---|---|
| GET | `/api/collections/:collection[/:id]` | Read a collection or one record |
| POST | `/api/collections/:collection` | Create, or merge if `id` exists |
| PATCH | `/api/collections/:collection/:id` | Partial-form merge (`{...existing, ...incoming}`), `createdAt` preserved, `updatedAt` refreshed. For object collections (e.g. `testTypeOverrides`) merges into one entry. |
| DELETE | `/api/collections/:collection/:id` | Deleting a linked `logs` entry also clears the execution's `linkedLoadLogId` |
| POST | `/api/executions/upsert` | `executionType: "scheduled" \| "ad_hoc"`; enforces status gate, missed-reason, discomfort, ad-hoc date rules. Scheduled `prescriptionSnapshot` is frozen at creation. Converting to `missed` unlinks and deletes the linked load in the same transaction. |
| POST / DELETE | `/api/executions/:id/link-load` | Create/refresh or remove the linked load log + link, atomically |
| GET | `/api/executions/:id/delete-summary` | What a logical delete would affect |
| DELETE | `/api/executions/:id?deleteLinkedLoad=true` | Deletes every raw record sharing the logical key; linked loads deleted or unlinked |

`trainingExecutions` can't be written through the generic collection routes, only through `/api/executions`.

## Things to know

- **The running UI holds its own copy of state.** Server-side imports/restores and Phase 3
  writes don't push to an open browser tab, and the tab's next save of that collection overwrites
  them. After using those endpoints, reload the UI (responses include `reloadRequired: true`).
  Phase 3 is the foundation for moving views off full-array writes; the UI doesn't call it yet.
- **Scheduled execution creation needs the client's snapshot.** Building a `prescriptionSnapshot`
  requires the UI's program/1RM resolution engine, so the `create` block carries it from the
  client. The server validates the athlete and assignment, then freezes the snapshot and ignores
  any later attempt to change it.
- `linkedLoadLogId` can only change through the link-load endpoints, not through an upsert patch.
- On a fresh database the browser console shows a 404 per collection on first load. That's the
  "missing key" response the storage contract requires, not an error.
