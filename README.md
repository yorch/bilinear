# Bilinear

A Linear-style issue tracker built with Next.js 16, GraphQL, and PostgreSQL. See `docs/IMPLEMENTATION_PLAN.md` for the full roadmap and `docs/PATTERNS.md` for established code patterns.

## Tech Stack

- **Next.js 16** (App Router) — framework, routing, API routes
- **Apollo Server** + GraphQL — server-only API layer (`/api/graphql`); frontend uses raw `fetch` — no Apollo Client
- **Prisma 7** + `@prisma/adapter-pg` — type-safe ORM (PostgreSQL driver adapter)
- **jose** — edge-compatible JWT (access tokens 24h, refresh tokens 30d)
- **ioredis** — Redis client (pub/sub for sync broadcast; required from Sprint 7-8 onwards)
- **MobX** + **mobx-react-lite** — observable state management (client-side entity pools)
- **Dexie.js** — IndexedDB wrapper for offline-first local cache
- **ws** — standalone WebSocket server process (port 3001) for real-time sync
- **next-themes** — dark/light/system theme switching (`ThemeProvider`, `.dark` class on `<html>`)
- **sonner** — toast notification library (wrapped via `src/lib/toast.ts`)
- **pino** + **pino-pretty** — structured JSON logging (server-side, pretty-printed in dev)
- **TipTap** — rich-text editor for issue descriptions, comments, and documents (mentions, slash commands, Mermaid, embeds, file uploads)
- **@sentry/nextjs** — error tracking (`sentry.{client,edge,server}.config.ts`)
- **TailwindCSS v4** + shadcn/ui — styling
- **Playwright** — E2E browser testing (`tests/e2e/`, `yarn test:e2e`)
- **Biome** — linting and formatting (replaces ESLint + Prettier)
- **Yarn v4** — package manager

## Prerequisites

- Node.js 26+
- Docker & Docker Compose (for local infrastructure via `yarn docker:infra:up`; both PostgreSQL and Redis are required)
- [Just](https://just.systems/) (optional task runner for the Docker workflows below)

## Getting Started

### 1. Install dependencies

```bash
yarn install
```

### 2. Start local infrastructure (PostgreSQL + Redis)

```bash
yarn docker:infra:up
```

This starts PostgreSQL on port `5432`, Redis on port `6379`, and Mailpit using
`docker-compose.infra.yml`. Mailpit catches all outbound mail in development —
SMTP on `1025`, inbox at [http://localhost:8025](http://localhost:8025). All
three are bound to `127.0.0.1` only.

Mailpit sits behind the `mailpit` Compose profile, because
`docker-compose.infra.yml` is layered under the production stack as well. The
`infra-*` and `dev-*` recipes (and `yarn docker:infra:*`) enable it; no `prod-*`
recipe does.

### 3. Configure environment

```bash
cp .env.example .env
```

Edit `.env` and set at minimum:

```text
DATABASE_URL=postgresql://user:pass@localhost:5432/bilinear
REDIS_URL=redis://localhost:6379
JWT_SECRET=<random 256-bit hex>
JWT_REFRESH_SECRET=<different random 256-bit hex>
APP_URL=http://localhost:3000
```

Generate secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 4. Generate the Prisma client

`src/generated/` is gitignored. Run this after every fresh checkout and after any schema change:

```bash
yarn prisma generate
```

### 5. Run database migrations

```bash
yarn prisma migrate dev
```

### 6. Start the development servers

In three separate terminals:

```bash
yarn dev         # Next.js app on port 3000
yarn ws:server   # Standalone WebSocket sync server on port 3001
yarn yjs:server  # Yjs collaborative-editing server on port 1234
```

The app boots without `yarn yjs:server`, but every rich-text editor (issue
descriptions, documents, comments) silently stops syncing between clients.

Open [http://localhost:3000](http://localhost:3000). Unauthenticated visits redirect to `/login`.

In development, magic link codes are printed to the server console instead of being emailed — look for `[Email] Magic link for ...` in the terminal output.

---

## Scripts

| Command                      | Description                                            |
| ---------------------------- | ------------------------------------------------------ |
| `yarn dev`                   | Start the Next.js development server (port 3000)       |
| `yarn ws:server`             | Start the standalone WebSocket sync server (port 3001) |
| `yarn yjs:server`            | Start the Yjs collaborative-editing server (port 1234) |
| `yarn build`                 | Build for production                                   |
| `yarn start`                 | Start the production server                            |
| `yarn lint`                  | Run Biome checks                                       |
| `yarn lint:fix`              | Run Biome checks and apply fixes                       |
| `yarn lint:tokens`           | Design-token check — bans raw colours (CI gate)        |
| `yarn lint:tokens:update`    | Re-baseline the design-token allowance after a sweep   |
| `yarn typecheck`             | TypeScript check (CI gate)                             |
| `yarn test`                  | Run all tests                                          |
| `yarn test:watch`            | Run tests in watch mode                                |
| `yarn test:coverage`         | Run tests with coverage report                         |
| `yarn format`                | Format code with Biome                                 |
| `yarn docker:infra`          | Start local infra (foreground)                         |
| `yarn docker:infra:up`       | Start local infra in background                        |
| `yarn docker:infra:down`     | Stop local infra                                       |
| `yarn db:generate`           | Regenerate Prisma client after schema changes          |
| `yarn db:migrate`            | Apply pending migrations (dev)                         |
| `yarn db:deploy`             | Apply pending migrations (production)                  |
| `yarn db:push`               | Push schema to the database without a migration        |
| `yarn db:reset`              | Drop, re-migrate and re-seed the database              |
| `yarn db:studio`             | Open Prisma Studio (database browser)                  |
| `yarn db:seed`               | Seed the database with demo data and E2E test fixtures |
| `yarn db:verify:fence`       | Prove the xid8 delta fence never skips (live Postgres) |
| `yarn db:verify:indexes`     | EXPLAIN-benchmark the hot paths (live Postgres)        |
| `yarn db:verify:schema`      | Assert the custom migration applied (live Postgres)    |
| `yarn admin:grant`           | Grant a user the platform-admin flag                   |
| `yarn test:e2e`              | Run Playwright E2E tests (starts dev + ws servers itself; needs Postgres + Redis) |
| `yarn test:e2e:ui`           | Open Playwright UI for interactive E2E debugging       |
| `yarn analyze`               | Build with bundle analyzer (`ANALYZE=true`)            |
| `node scripts/generate-pwa-icons.mjs` | Regenerate the committed PWA icons in `public/icons` |

`db:seed` creates accounts with known credentials, so it refuses to run with
`NODE_ENV=production` unless `ALLOW_PRODUCTION_SEED=1` is set.

CI runs `lint`, `lint:tokens`, `typecheck`, `test` and `build` on every PR
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) — run all five locally
before pushing.

### Docker commands via Just

The root `Justfile` provides one interface for native-development infrastructure,
the complete local Docker stack, and production deployments. Run `just` to list
every recipe. Common commands:

| Command                   | Description                                      |
| ------------------------- | ------------------------------------------------ |
| `just infra-up`           | Start PostgreSQL, Redis, and Mailpit             |
| `just infra-down`         | Stop native-development infrastructure           |
| `just dev-up`             | Build and start the complete local Docker stack  |
| `just dev-logs [service]` | Follow all local logs or one service             |
| `just dev-down`           | Stop the complete local Docker stack             |
| `just prod-up`            | Pull and start production with published ports   |
| `just prod-traefik-up`    | Pull and start production behind Traefik         |
| `just prod-watchtower-up` | Start production with Watchtower updates         |
| `just prod-full-up`       | Start production with Traefik and Watchtower     |
| `just prod-down`          | Stop production, whichever overlays started it   |

There is one `prod-down` rather than one per overlay. The Traefik overlay
carries a `${DOMAIN_APP:?}` guard, so a teardown built from it would demand the
deploy variables that started the stack; `prod-down` uses the base files with
`--remove-orphans` and names both profiles, so it also removes Watchtower,
`yjs`, and any Mailpit container left over from before it was profile-gated.

Set `COMPOSE_PROFILES=collab` together with `COLLAB_ENABLED=true` and the
appropriate `YJS_PUBLIC_URL` to include the optional YJS service in any recipe.

---

## Project Structure

```text
src/
├── app/                      # Next.js App Router pages
│   ├── (auth)/               # Login + verify pages (centered, no sidebar)
│   ├── (workspace)/          # Authenticated pages (sidebar layout)
│   │   └── [workspace]/
│   │       ├── team/[key]/   # Team issues list view (reads from MobX stores)
│   │       └── issue/[id]/   # Standalone issue detail page
│   ├── api/graphql/          # GraphQL endpoint — Apollo Server
│   ├── api/auth/session/     # GET/POST/DELETE httpOnly cookie + session token
│   ├── api/sync/bootstrap/   # GET — full data snapshot (line-delimited stream)
│   └── api/sync/delta/       # GET — SyncActions since lastSyncId
├── server/                   # Backend-only code (never imported by client)
│   ├── graphql/              # schema.ts, context.ts, resolvers/, types/
│   ├── services/             # auth, user, organization, team, workflow-state, label, issue,
│   │                         # issue-activity, issue-relation, issue-template,
│   │                         # project, cycle, custom-view, custom-field,
│   │                         # comment, notification, document, file, roadmap,
│   │                         # triage, initiative, webhook,
│   │                         # search, sync (one class per domain)
│   ├── lib/                  # prisma, redis, jwt, email, logger (pino), tiptap-schema
│   ├── middleware/           # JWT extraction, requireAuth, requireOrgRole, requireTeamMember, rate limiter
│   └── ws/                   # Standalone WebSocket server (yarn ws:server)
│       ├── index.ts          # WS server entry point, Redis PubSub relay
│       └── connection-manager.ts  # Track connected clients per org
├── stores/                   # MobX observable stores
│   ├── root-store.ts         # RootStore aggregating all entity stores
│   ├── sync-store.ts         # lastSyncId, connection status
│   ├── ui-store.ts           # Sidebar collapsed, active team, selection
│   ├── issue-store.ts        # Issue pool + optimistic updates
│   ├── team-store.ts
│   ├── user-store.ts
│   ├── label-store.ts
│   ├── workflow-state-store.ts
│   ├── project-store.ts
│   ├── cycle-store.ts
│   ├── custom-view-store.ts
│   ├── custom-field-store.ts
│   ├── notification-store.ts
│   ├── issue-relation-store.ts
│   ├── issue-template-store.ts
│   ├── document-store.ts
│   ├── initiative-store.ts
│   └── triage-store.ts
├── providers/
│   ├── store-provider.tsx    # React context for MobX RootStore
│   └── sync-provider.tsx     # Bootstrap + WebSocket lifecycle
├── components/
│   ├── auth/                 # LoginForm, VerifyCodeForm
│   ├── layouts/              # AppShell, Sidebar, WorkspaceClient
│   ├── command-palette/      # Cmd+K modal (lazy-loaded)
│   ├── issues/               # IssueListView, IssueRow, IssueDetailPanel, CreateIssueModal, GroupSection, comments, file attachments
│   ├── views/                # Custom view pages, filter builder, column picker, CSV export
│   ├── properties/           # StatusSelect, PrioritySelect, AssigneeSelect, LabelSelect, ProjectSelect, CycleSelect, DueDatePicker
│   ├── cycles/               # Cycle list/detail, BurndownChart SVG, rollover action
│   ├── projects/             # Project list/detail, milestones, updates
│   ├── custom-fields/        # Team settings UI + detail panel value editors
│   ├── notifications/        # Notification bell + inbox list
│   ├── editor/               # TipTap extension set (mention, slash, mermaid, embed, details)
│   ├── documents/            # Document tree + editor
│   ├── roadmap/              # Public roadmap page + Workspace Settings config
│   ├── teams/                # Team member management, team settings
│   ├── ui/                   # shadcn/ui primitives + Skeleton components
│   ├── error-boundary.tsx    # ErrorBoundary class component + SectionError
│   └── theme-toggle.tsx      # Three-way light/dark/system toggle
├── hooks/                    # useAuth, useHotkeys, useChord, useRecentItems, useTheme
├── lib/
│   ├── db.ts                 # Dexie.js AppDatabase (IndexedDB schema + DB interfaces)
│   ├── sync-manager.ts       # Sync lifecycle: bootstrap → IndexedDB → MobX → WebSocket
│   ├── transaction-queue.ts  # Serial GraphQL mutation queue with retry/rollback
│   ├── ws-client.ts          # WebSocket client with exponential backoff reconnect
│   ├── csv-export.ts         # Flat-row exporter for the filtered issue list
│   ├── fuzzy-search.ts       # Local fuzzy match for store search
│   ├── toast.ts              # sonner wrapper (do not import sonner directly)
│   ├── graphql.ts            # Shared fetch helper for GraphQL mutations
│   ├── utils.ts
│   └── issue-utils.ts
└── types/                    # Shared frontend types (issues.ts, filter-composition.ts, ...)
```

See `docs/PATTERNS.md` for conventions used throughout the codebase.

---

## Deployment

This repo follows the workspace's standard docker-compose overlay set —
`docker-compose.{infra,app,prod,traefik,watchtower}.yml` at the repo root, built
and published via `.github/workflows/docker.yml` (GHCR + optional custom
registry). The image runs `prisma migrate deploy` on boot via
`docker-entrypoint.sh`, so a fresh container catches up on schema before serving
traffic.

```bash
# Local full-stack build (builds from source)
just dev-up

# Production (pulls the published image)
cp .env.example .env
just prod-up

# Behind Traefik (TLS, custom domain — set DOMAIN_APP first)
just prod-traefik-up

# Behind Traefik with Watchtower updates enabled
just prod-full-up
```

The underlying `docker compose -f …` commands remain valid when Just is not
installed; the recipes are a task-oriented interface over the existing overlay
files, not a second deployment implementation.

Required environment variables (in addition to defaults): `JWT_SECRET`, `JWT_REFRESH_SECRET`, `APP_URL`, and optionally `POSTGRES_PASSWORD`, `WS_PORT` (default 3001), SMTP / Google OAuth / GitHub OAuth settings. See `.env.example` for the full list.

Inside the compose stacks, `DATABASE_URL` and `REDIS_URL` point at the bundled
`postgres` and `redis` services whatever `.env` says. To use managed services,
set `DATABASE_URL_OVERRIDE` and `REDIS_URL_OVERRIDE`.

The `traefik` overlay sets `TRUST_PROXY_HEADERS=1`, so per-IP rate limits and
audit-log IPs work behind it.

#### Data and backups

| Data        | Where                                             |
| ----------- | ------------------------------------------------- |
| Database    | `./data/postgres`                                 |
| Redis       | `./data/redis`                                    |
| Attachments | the `uploads` named volume (`/app/uploads` in `app`) |

Back up the database and the attachments together:

```bash
P="docker compose -f docker-compose.prod.yml -f docker-compose.infra.yml"
$P exec -T postgres pg_dump -U user bilinear > bilinear.sql   # your POSTGRES_USER / POSTGRES_DB
$P cp app:/app/uploads ./uploads-backup
```

`down` keeps the volume; `down -v` deletes it.

#### Upgrade notes

- **Managed Redis:** `REDIS_URL` in `.env` is no longer passed to the containers.
  Move the value to `REDIS_URL_OVERRIDE` before upgrading.
- **Attachments:** stacks created before the `uploads` volume kept files inside
  the `app` container, which recreating it deletes. Before upgrading, run
  `$P cp app:/app/uploads ./uploads-backup`, then after `up` restore with
  `$P cp ./uploads-backup/. app:/app/uploads` and
  `$P exec -u root app chown -R node:node /app/uploads`.
  Watchtower does not re-read compose files, so it alone never adds the volume.

### Production process requirements

Two long-running processes are required in production alongside the Next.js app:

| Process                     | Command           | Wired into compose?  | Responsibilities                                                                                                 |
| --------------------------- | ----------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **WebSocket server**        | `yarn ws:server`  | Yes — the `ws` service | Real-time sync fan-out (Redis Pub/Sub → connected clients), webhook retry sweep (every 30s), cycle auto-rollover, issue auto-close / auto-archive, restoring editor text that was never saved |
| **YJS server** *(optional)* | `yarn yjs:server` | Yes — the `yjs` service, under the `collab` profile | Multi-cursor collaborative editing; saves what is typed there and sends its webhooks and mention notifications, so it needs the same `.env` (Redis, SMTP, `APP_URL`) as the app |

Both run from the same image as the app (which ships the TypeScript source and
runs it via `tsx`), with the migrating entrypoint overridden so only the app
container runs `prisma migrate deploy`.

> **Warning:** The webhook retry sweep, cycle auto-rollover and issue auto-close / auto-archive run exclusively inside the WS server process. If it is not running, scheduled webhooks will not be retried, cycles will not roll over automatically and stale issues will not be closed or archived.

#### Pointing the browser at the WS server

Set **`WS_PUBLIC_URL`**. It is read at request time and handed to the client by
`/api/auth/ws-ticket`, so it works with a prebuilt image — unlike the
`NEXT_PUBLIC_*` fallbacks, which `next build` inlines and which therefore cannot
be changed at deploy time.

| Deployment                          | Value                    | Result                        |
| ----------------------------------- | ------------------------ | ----------------------------- |
| `just prod-up` over plain http      | unset                    | `ws://<page-host>:3001`       |
| Behind a TLS reverse proxy          | `/ws`                    | `wss://your-domain/ws`        |
| Direct, no proxy                    | `ws://your-host:3001`    | used verbatim                 |
| Separate WS hostname with its own cert | `wss://rt.example.com` | used verbatim                 |

The `traefik` overlay routes `Host(DOMAIN_APP) && PathPrefix('/ws')` to the `ws`
service on the existing `websecure` entrypoint, so the WebSocket shares the app's
:443 listener and certificate. **Publishing the WS server on its own port and
connecting to `wss://host:3001` does not work** unless that port has its own TLS
listener and certificate — a browser on an `https://` page cannot open a plain
`ws://` socket, and a raw port behind a proxy that only terminates TLS on :443
has no certificate to present. That mismatch surfaces as
`WebSocket connection to 'wss://host:3001/?token=…' failed`.

#### Enabling collaborative editing

Off by default. Three settings turn it on, and they must move together —
enabling the feature without running the server (or the reverse) is the one way
to get a broken editor:

```bash
# .env
COLLAB_ENABLED=true       # activates the feature in the UI
YJS_PUBLIC_URL=/collab    # where the browser reaches the YJS server
COMPOSE_PROFILES=collab   # actually starts the `yjs` container
```

`YJS_PUBLIC_URL` takes the same shapes as `WS_PUBLIC_URL`, and both are read at
request time — so, again, no rebuild. The `traefik` overlay routes
`Host(DOMAIN_APP) && PathPrefix('/collab')` to the `yjs` service on the same
`websecure` entrypoint.

**A proxy routing that path must not strip the prefix.** Hocuspocus sends the
document name in-band rather than in the URL, and the server reads the path only
as a peer-grouping namespace — so every client inherits `/collab` identically
and the document name is unaffected. Stripping it would be harmless but is not
needed; adding a rewrite that changes the path *per client* would not be.
### Installable app (PWA)

The app ships a web app manifest (`/manifest.webmanifest`) and a service worker
(`/sw.js`), so Chrome and other Chromium browsers offer to install it from the
omnibox, and Safari can add it to the Dock. **Installation requires HTTPS** —
`localhost` is the only exception — so deploy behind Traefik (or any TLS
terminator) for the install affordance to appear.

The service worker is registered only in production builds; `yarn dev`
unregisters it instead, so it never intercepts navigations against the dev
server. It caches nothing but the offline fallback page — see PATTERNS.md §81.

---

## Adding shadcn/ui Components

```bash
npx shadcn@latest add <component>
```

---

## Documentation

[`docs/README.md`](docs/README.md) is the full index, including which documents
are living and which are frozen point-in-time snapshots.

| Document                        | Description                                       |
| ------------------------------- | ------------------------------------------------- |
| `docs/PATTERNS.md`              | Code patterns and conventions (read this first)   |
| `docs/ARCHITECTURE.md`          | System architecture                               |
| `docs/DATABASE_SCHEMA.md`       | Full PostgreSQL schema and migration policy       |
| `docs/API_DESIGN.md`            | GraphQL API contracts                             |
| `docs/PRD.md`                   | Product requirements                              |
| `docs/IMPLEMENTATION_PLAN.md`   | Phase-by-phase roadmap and canonical status       |
| `docs/REVIEW_BACKLOG.md`        | Open review findings — the active work queue      |
| `docs/CHANGELOG.md`             | What shipped when, and why it was done that way   |
| `docs/UI_UX_ASSESSMENT.md`      | UI/UX audit and the design-system rationale       |
| `docs/LINEAR_FEATURE_GAPS.md`   | Feature parity gaps against Linear                |
| `docs/LINEAR_RESEARCH.md`       | Competitive research (frozen, April 2026)         |
| `docs/LINEAR_RESEARCH_2.md`     | Competitive research, round 2 (frozen)            |
| `docs/E2E_TEST_GAP_ANALYSIS.md` | E2E coverage analysis (frozen, May 2026)          |
| `docs/sprints/`                 | Per-sprint implementation specs (frozen)          |
