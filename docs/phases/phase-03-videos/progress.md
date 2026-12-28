# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 1/12 completed

### SI-03.1 — Test-Harness Corrections for the Definition of Done
- **Status:** completed
- **Tests:** 23/23 suites, 144/144 tests — passing twice in a row and terminating on its own.
  e2e: 3/3 suites, 52/52 tests, terminating. `npx tsc --noEmit` exit 0. `npm run lint` exit 0
  (40 warnings, 0 errors). Verified with `docker compose exec nestjs-api npm test` and
  `npm run test:e2e`.
- **Observations:**
  - `npm test` never terminated because of a single `CustomGC` open handle from the native
    `@css-inline/css-inline`, reached through `@nestjs-modules/mailer`'s Handlebars adapter.
    Isolated with `--detectOpenHandles`; third-party native code, so `--forceExit` is the fix and
    the reason is recorded in `nestjs-project/CLAUDE.md` so a future leak is not ignored.
  - The migrations suite failed on any already-migrated database: its `beforeAll` dropped the
    four tables but PostgreSQL enum types outlive `DROP TABLE ... CASCADE`, so re-applying
    `CreateAuthTokens` hit `type "verification_tokens_type_enum" already exists`. The spec now
    drops the enum type too, which makes it order-independent. The migration files were not
    touched — executed migrations are immutable.
  - `npm run lint` was red on the delivered tree (151 errors). 144 were type-checked rules
    firing on test doubles; the 7 real ones were fixed in production code (`err as any` in
    `channels.service.ts` replaced by a typed `PgDriverError`; the helper's `Function`-typed
    parameter stays, because `Function` is TypeORM's own spelling for DataSourceOptions.entities
    and `EntityTarget` is not assignable to it). A scoped `files` override in
    `eslint.config.mjs` realigns the test-file posture with the convention the global CLAUDE.md
    already documents. Recorded as IC-3.
  - Found and fixed while reading the helper: `create-test-data-source.ts` read `DB_DATABASE`,
    a variable this project never defines (the key is `DB_NAME`). The `'streamtube'` fallback
    masked it, so a configured database name was silently ignored. Recorded as IC-4.

### SI-03.2 — Phase Dependencies, Configuration Namespaces and Environment Schema
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.3 — Docker Compose Infrastructure: Object Storage and Queue
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.4 — Video Entity, Migration and Channel Ownership Lookup
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.5 — Object Storage Adapter
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.6 — Video Draft Lifecycle and Upload Handshake API
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.7 — Queue Producer: The Processing Job
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.8 — Video Worker Runtime and Processing Pipeline
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.9 — Streaming, Download and Thumbnail Delivery
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.10 — Suite Isolation for the Shared Queue and Storage State
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.11 — OpenAPI Artifact Regeneration and Mirroring
- **Status:** pending
- **Tests:** —
- **Observations:** —

### SI-03.12 — Documentation for the Videos Capability
- **Status:** pending
- **Tests:** —
- **Observations:** —
