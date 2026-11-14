# Impulse 4.1 — End-to-End Delivery Plan

Frontend + backend for **many coaches and multiple users**, three environments
(dev / UAT / prod), CI/CD, backups and monitoring, using only free and open-source tooling.
Hosting is the last stage; everything before it runs on a local PC.

Revision 2 (2026-11-14): target changed from a single coach to a multi-tenant product. This moves
the database to PostgreSQL and adds organisations, user accounts, roles and write-conflict
protection.

---

## 1. Current state (audited 2026-11-14)

| Item | Status |
|---|---|
| Frontend `web/src/App.jsx` | Present. Byte-identical to `impulse-athlete-system-159-2.jsx`. `SCHEMA_VERSION = 4`, `APP_VERSION = "Impulse 4.1"`, 19 backup collections, 3 recovery snapshot slots. |
| Storage bridge `web/src/storageBridge.js` | Present. Installs `window.storage` against the BFF. |
| BFF `server/src` | Present. Fastify + TypeScript + Zod + better-sqlite3. Key-value routes, backup import/export, snapshots, collection CRUD, execution routes. |
| Tests | 12 API tests, all passing (`npm test`). |
| Git, Docker, environments, CI/CD | **Missing.** |
| Authentication, users, organisations | **Missing.** |
| Backups outside the app, monitoring | **Missing.** |

Gaps between the current build and the multi-coach target:

- **One dataset per deployment.** The key-value store has no owner column.
- **Last write wins.** The UI saves whole collections; with several users in one organisation this
  will lose data unless the server detects stale writes.
- **SQLite, synchronous data layer.** Fine for one coach, the wrong base for many.
- **Sensitive data.** Wellness, discomfort and injury records are health data; isolation between
  organisations must be tested, not assumed.

---

## 2. Multi-tenant design

### Tenancy model

```
Organisation (club, academy, or a solo coach)
 ├─ Users (members)  ── role: owner | coach | viewer
 └─ Data: the 19 collections + 3 recovery snapshot slots
```

- A user logs in, and every request is scoped to their organisation from the session. The client
  never sends an organisation id for data routes.
- A solo coach is an organisation with one member.
- **Roles:** `owner` manages members, billing-free settings, import/restore; `coach` reads and
  writes; `viewer` reads only. Athlete self-service logins are out of scope for now (stage 9).

### Why the frontend barely changes

The UI only knows `window.storage.get/set/delete(key)`. The BFF maps `key` to
`(organisation_id, key)` using the session. `App.jsx` stays unmodified; only
`storageBridge.js` and a new login/organisation shell around the app change.

### Database: PostgreSQL

```sql
organisations (id, name, created_at)
users         (id, email UNIQUE, password_hash, name, created_at)
memberships   (organisation_id, user_id, role, PRIMARY KEY (organisation_id, user_id))
invitations   (id, organisation_id, email, role, token_hash, expires_at)
sessions      (id, user_id, organisation_id, expires_at)
kv_store      (organisation_id, key, value TEXT, version BIGINT, updated_at, updated_by,
               PRIMARY KEY (organisation_id, key))
audit_log     (id, organisation_id, user_id, action, key, at)
```

- Every data query filters by `organisation_id`, and PostgreSQL **row-level security** enforces
  the same rule a second time in the database.
- `value` is TEXT rather than JSONB so legacy values are stored byte-for-byte without
  normalisation (`category: "Rotational"` is preserved).
- Recovery snapshots stay as `recoverySnapshot:0..2` keys, now per organisation.
- Import, restore and the execution/load-log routes keep their single-transaction guarantees.

### Write-conflict protection

Each `kv_store` row carries a `version`.

1. `GET` returns the value and its version; the bridge remembers it per key.
2. `PUT` sends the version it last read. The server writes only if it still matches, then
   increments it.
3. On mismatch the server returns `409`. The bridge reports a failed save, the UI's save indicator
   shows the error, and the user is prompted to reload to pick up the other person's changes.

This prevents silent data loss. It does not give live collaboration: two coaches editing the same
collection at the same moment will still see one of them asked to reload. Removing that friction
means moving UI views onto the granular record routes (stage 9).

### Authentication

Built into the BFF rather than a separate identity server, to stay inside a free VM's memory:

- Email + password (scrypt from Node's standard library, so no native module to build), server-side sessions in PostgreSQL, `HttpOnly`/`Secure`/`SameSite=Lax` cookie.
- Sign-up creates a user and an organisation. Owners invite members by email link.
- Password reset by emailed token. Needs an SMTP provider with a free tier; in dev and UAT, mail is
  captured by Mailpit (open source) instead of being sent.
- Rate limiting on auth routes, security headers, audit log of logins and destructive actions.

Add Keycloak or Authentik only if single sign-on with a club's existing identity provider becomes
a requirement.

---

## 3. Target architecture

```
Browser ──HTTPS──> Caddy (TLS, routing by hostname)
                     ├─ dev.<domain> ─> impulse-dev  ─┐
                     ├─ uat.<domain> ─> impulse-uat  ─┼─> PostgreSQL (one server, three databases)
                     └─ app.<domain> ─> impulse-prod ─┘        └─ nightly dump + WAL archive ─> bucket
```

- **One image** contains the BFF and the built frontend; same origin, so no CORS.
- **The app container is stateless**, so prod can run more than one replica later.
- **One PostgreSQL server** with databases `impulse_dev`, `impulse_uat`, `impulse_prod` and a
  separate role for each. On a larger budget, prod gets its own server.

### Stack

| Concern | Tool | Licence / cost |
|---|---|---|
| Frontend | React 18, Vite, Recharts, lucide-react, SheetJS | Open source |
| Backend | Node.js LTS, Fastify, TypeScript, Zod | Open source |
| Database | PostgreSQL 17, `pg` driver, plain SQL migration files | Open source |
| Packaging | Docker, Docker Compose | Open source |
| Proxy / TLS | Caddy + Let's Encrypt | Open source, free |
| Source control, CI/CD | GitHub, GitHub Actions, GHCR | Free tier |
| Tests | `node:test` against a throwaway PostgreSQL container, Playwright, ESLint, `tsc` | Open source |
| Security | gitleaks, `npm audit`, Trivy, Dependabot | Open source / free |
| Backups | `pg_dump` nightly + pgBackRest WAL archiving to an S3-compatible bucket | Open source; bucket on a free tier |
| Email | SMTP provider free tier in prod; Mailpit in dev/UAT | Free / open source |
| Monitoring | Pino logs, `/healthz`, Uptime Kuma | Open source |
| Host | One VM (free-tier cloud VM, or own PC + Cloudflare Tunnel) | Free tier |

Free-tier terms change; confirm them at sign-up.

**Not needed:** Kubernetes, Argo CD, Kargo, Terraform. See section 8.

---

## 4. Environments

| | dev | UAT | prod |
|---|---|---|---|
| Purpose | Integration of merged work | Acceptance testing of a release candidate | Real use |
| Deploy trigger | Merge to `main` (automatic) | Tag `vX.Y.Z-rc.N` (automatic) | Tag `vX.Y.Z` (manual approval) |
| Compose project | `impulse-dev` | `impulse-uat` | `impulse-prod` |
| Local port | 3101 | 3102 | 3103 |
| Hosted URL | `dev.<domain>` | `uat.<domain>` | `app.<domain>` |
| Database | `impulse_dev`, seed organisations | `impulse_uat`, sanitised copy of prod | `impulse_prod` |
| Extra access control | Basic auth at Caddy | Basic auth at Caddy | None (app login only) |
| Email | Mailpit | Mailpit | Real SMTP |
| Backups | None | None | Nightly dump + WAL archive |

### Environment variables

| Variable | Notes |
|---|---|
| `APP_ENV` | `dev` / `uat` / `prod` |
| `HOST`, `PORT` | `0.0.0.0`, `3001` inside the container |
| `DATABASE_URL` | Per environment; app role without superuser rights |
| `STATIC_DIR` | `/app/web/dist` |
| `SESSION_SECRET` | Per environment |
| `PUBLIC_URL` | Used in invitation and reset links |
| `SMTP_URL`, `MAIL_FROM` | Mailpit in dev/UAT |
| `LOG_LEVEL` | `debug` in dev, `info` elsewhere |

Day-to-day coding uses `npm run dev` (Vite on 5173, BFF on 3001) against a local PostgreSQL
container.

---

## 5. Repository layout (target)

```
Impulse/
├─ web/                     React app + login/organisation shell
├─ server/
│  ├─ src/                  Fastify BFF
│  └─ migrations/           SQL schema migrations
├─ e2e/                     Playwright tests
├─ deploy/
│  ├─ compose.yml           app + postgres (+ mailpit in dev/UAT)
│  ├─ env/*.env.example
│  ├─ Caddyfile
│  └─ scripts/              deploy.sh, rollback.sh, backup.sh, restore.sh, seed-uat.sh
├─ .github/workflows/       ci.yml, build.yml, promote.yml
├─ Dockerfile
├─ .nvmrc
└─ plan.md
```

---

## 6. Branching, versioning, promotion

- **Trunk-based.** `main` is protected and always deployable; work lands by pull request.
- **Versions** are semver git tags: `v4.2.0-rc.1` → UAT, `v4.2.0` → prod.
- **Build once, promote the same image.** UAT and prod re-tag the image built from the `main`
  commit; they never rebuild.

```
feature/* ──PR──> main ──auto──> dev
                    ├─ tag v4.2.0-rc.1 ──auto──> UAT ──(sign-off)
                    └─ tag v4.2.0 ──approval──> prod
```

---

## 7. CI/CD pipelines

### `ci.yml` — every pull request and push to `main`

1. `npm ci`, lint, typecheck.
2. API tests against a real PostgreSQL service container, **including tenant-isolation tests**.
3. Build.
4. Playwright tests.
5. gitleaks and `npm audit --audit-level=high`.

### `build.yml` — push to `main`, after CI passes

1. Build image, tag with commit SHA, Trivy scan, push to GHCR.
2. Deploy to **dev**: run database migrations, start the new container, poll `/healthz`.

### `promote.yml` — tag push

1. Resolve the image for the tagged commit.
2. `-rc` tag: deploy to **UAT**, migrate, health check, Playwright against UAT.
3. Release tag: approval → `pg_dump` of prod → migrate → deploy → health check → on failure
   redeploy the previous image.

### Database migrations

- Forward-only SQL files, applied by the app at startup under an advisory lock.
- **Expand, then contract:** a release may add tables or columns but must not remove anything the
  previous release still reads. Removal happens one release later. This keeps image rollback safe
  without restoring the database.

### Deploy mechanism

GitHub Actions connects to the host over SSH and runs `deploy/scripts/deploy.sh <env> <tag>`.
Until stage 8 the same script is run by hand on the local PC.

### Approval gate

GitHub "required reviewers" are free on public repositories only. On a free private repository,
prod is a manually started workflow.

---

## 8. Tools considered and not adopted

| Tool | Decision | Reason |
|---|---|---|
| Kubernetes | No | One stateless app container plus PostgreSQL fits Docker Compose on one VM and serves hundreds of organisations. |
| Argo CD, Kargo | No | Kubernetes-only. Tags and GitHub environments already give dev → UAT → prod promotion. |
| Terraform | No | Infrastructure is one VM, a firewall rule and DNS records. If reproducible provisioning is wanted, use OpenTofu (the open-source fork). |
| Keycloak / Authentik | Not yet | Heavy for a free VM; adopt only for single sign-on. |
| SQLite | Replaced | Single writer, one replica, tenant separation by hand. |

Revisit Kubernetes (k3s) with Argo CD and Kargo when the app splits into several services or one
VM is no longer enough. The image-promotion model in section 6 carries over unchanged.

---

## 9. Staged build order

Progress: stages 1 to 7 complete (2026-11-15). Deploy jobs skip until the host exists (stage 8).
Stages 1 to 6 complete (2026-11-15). Stage 6 uses nightly pg_dump with an optional
encrypted rclone off-site copy; continuous WAL archiving (point-in-time recovery) is deferred
until a storage provider is chosen in stage 8.

### Stage 1 — Foundation (local only)

- `git init`, push to GitHub, protect `main`; `.nvmrc`; `GET /healthz`.
- Multi-stage `Dockerfile`, non-root runtime.
- `deploy/compose.yml` with the app, PostgreSQL and Mailpit; three env files.
- `ci.yml` with install, typecheck, tests, build.

**Done when:** a PR shows a green check and the image starts locally.

### Stage 2 — PostgreSQL data layer

- Schema migrations for the tables in section 2.
- Port the data layer from better-sqlite3 to async PostgreSQL; every function takes an
  `organisationId`.
- Port all 12 existing tests to run against PostgreSQL; add row-level security policies.
- One-off importer: load an existing SQLite database or backup file as an organisation.

**Done when:** the existing 12 tests pass on PostgreSQL with a hard-coded test organisation.

### Stage 3 — Accounts, organisations, roles

- Sign-up, login, logout, password reset, invitations, member management.
- Session middleware scoping every `/api/*` request; role checks (`viewer` cannot write, only
  `owner` can import, restore or manage members).
- Login and organisation screens wrapped around the unmodified `App.jsx`.
- Storage bridge: on 401 go to login; never fall back to localStorage when signed in.
- Rate limiting, security headers, audit log.
- **Isolation tests:** for every route, a user from organisation A cannot read or write B.

**Done when:** two organisations with two users each work side by side with no data crossover.

### Stage 4 — Write-conflict protection

- `version` check on `PUT`, `409` on stale writes, bridge and reload prompt as in section 2.
- Tests for concurrent writers.

**Done when:** two browsers in one organisation can no longer silently overwrite each other.

### Stage 5 — Quality gates

- ESLint; Playwright flows (sign-up, invite, create athlete, persistence after reload, backup
  export/import, snapshot restore, conflict prompt).
- gitleaks, `npm audit`, Dependabot.

### Stage 6 — Data safety

- Nightly `pg_dump` and WAL archiving to a bucket; rehearsed restore into UAT.
- `seed-uat.sh`: copy prod, sanitise names, emails and notes.
- Per-organisation export so a coach can take their own data out.

**Done when:** prod's database has been dropped and fully restored once in rehearsal.

### Stage 7 — Delivery pipelines

- `build.yml`, `promote.yml`, migration step, `rollback.sh`, GitHub environments and secrets.

**Done when:** a tag moves a tested image through UAT to prod without a rebuild, and a forced
failure rolls back by itself.

### Stage 8 — Hosting

- One VM; Docker; deploy user with SSH-key login; firewall to 80 and 443; PostgreSQL not exposed
  publicly.
- Domain, three DNS records, Caddy, Uptime Kuma, SMTP provider.

**Done when:** all three URLs serve over HTTPS and an alert fires when a container stops.

### Stage 9 — Growth

- Move UI views from whole-collection saves to granular record routes, then live updates, so
  coaches in one organisation can work at the same time without reload prompts. This is the first
  stage that requires editing `App.jsx`.
- Athlete logins (wellness entry, viewing their own programme).
- Separate PostgreSQL server for prod, read replica, second app replica.
- Error tracking with GlitchTip.

---

## 10. Operating rules

- **Tenant isolation** is enforced in code and by row-level security, and covered by tests on
  every route. A route without an isolation test does not merge.
- **Schema changes.** App-data schema (`SCHEMA_VERSION`) changes in the frontend and server in one
  PR; database schema follows expand-then-contract.
- **Rollback.** Redeploy the previous image tag; restore the pre-deploy dump only if data was
  damaged.
- **Secrets** live only in GitHub environment secrets and env files on the host.
- **Data.** Real data never goes to dev; UAT only receives sanitised copies.
- **Privacy.** Health-related personal data: provide export and deletion per organisation, and
  check the data-protection rules for the countries you serve before onboarding real users.

---

## 11. Open decisions

1. Public or private GitHub repository.
2. Can one user belong to several organisations (plan assumes yes, with a switcher)?
3. Open sign-up, or organisations created by invitation only.
4. Hosting target for stage 8 and bucket provider for backups.
5. SMTP provider for prod email.
