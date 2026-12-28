# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000`
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (always with --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Suite Isolation for Shared Queue and Storage State (DG-3)

Integration and e2e suites share more than the database: they share the Redis queue and the
object bucket, and **both have a live consumer/producer in the evaluator's flow** — the
`video-worker` container started by `docker compose up -d` consumes the production queue, and
the application writes real objects to the shared bucket. A test that depends on a job
remaining in the queue, or that wipes storage broadly, is therefore racing the live stack.
The Definition of Done has to hold with the whole stack up, so isolation is deterministic, not
ordering luck.

Two helpers own the only sanctioned mechanism; a suite must not invent its own drain or
cleanup:

- **`src/test/queue-isolation.ts` — the queue.** It defines a **test queue**,
  `<VIDEO_QUEUE_NAME>-spec` (`VIDEO_TEST_QUEUE_NAME`), that **the container never consumes**;
  only a suite attaches a consumer to it, deliberately. Never assert on the production queue —
  a live consumer drains it, so the result is a race. `createTestQueue(suite)` returns a
  suite-scoped handle: `enqueueTestJob(payload, jobId?, options?)`, `drainTestQueue`,
  `obliterateTestQueue`, `close`, plus `jobId()` which stamps a suite-namespaced job id so a
  suite addresses exactly its own job (the id is not overridable by `options`). There are two
  shapes, by what the suite needs:

  **No consumer — queue assertions.** A suite that asserts "one job is waiting, with these
  data and options" puts the job on the test queue and reads it back there. A suite that
  exercises the **service** (which injects the queue by token) keeps production behaviour by
  binding the production token to a raw `Queue` on the test queue:

  ```ts
  const testQueue = createTestQueue('some-suite');
  module = await Test.createTestingModule({ /* ... */ })
    .overrideProvider(getQueueToken(VIDEO_QUEUE_NAME)).useValue(testQueue.queue)
    .compile();
  ```

  `BullModule.registerQueue` must still be in `imports` so the token exists, and the raw
  `Queue` is the suite's own object — Nest does not close it, so the suite calls
  `testQueue.close()` in `afterAll`.

  **The suite's own worker, and only that one — processing tests.** A suite exercising the
  **processing pipeline** needs a real consumer, but it must be its own, or the container's
  worker can take the job and the suite stops being deterministic (this is what made the
  intermediate `processing` state a race). `@Processor` bakes the queue name at
  class-definition time, so declare a subclass decorated with the test queue and provide
  **only** the subclass — never the production-decorated parent, which would host a production
  worker inside the suite:

  ```ts
  @Processor(VIDEO_TEST_QUEUE_NAME)
  class SuiteVideoProcessingProcessor extends VideoProcessingProcessor {}
  // imports:   BullModule.registerQueue({ name: VIDEO_TEST_QUEUE_NAME })
  // providers: [SuiteVideoProcessingProcessor]      // NOT VideoProcessingProcessor
  ```

  `BullExplorer` scans the app's providers and builds one `Worker` per `@Processor` metadata,
  so the provided processor classes are exactly the workers the suite hosts. Verified: with
  the container up, a job on the test queue stays `waiting` indefinitely.

  `drainProductionQueue()` drains the **production** queue in `afterAll`, so a leftover job
  does not sit there failing on the live worker. There is **no official BullMQ test helper**
  (verified 2026-12-28): raw `Queue`/`QueueEvents` are the only tool, and every one of them
  must be closed or Jest never terminates.

- **`src/test/storage-isolation.ts` — the bucket.** `suitePrefix(suite)` builds the suite's own
  key prefix (`videos/test-<suite>-`, reusing `storage.keys.ts`) and
  `cleanupSuiteObjects(prefix)` deletes **only** under it — a real video's objects are out of
  reach by construction. `cleanupObjects(keys)` is the escape hatch for a suite whose fixtures
  do not share a prefix (e.g. the videos-service suite, where the service generates the
  `public_id`), and `ensureBucket()` is the idempotent bootstrap. It owns the one raw S3 client
  (`storageIsolationClient()`) every storage suite uses; the `StorageService` deliberately
  exposes no delete, so cleanup lives here and not in the adapter. Call
  `closeStorageIsolation()` in `afterAll`.

Both helpers are adopted in the suites that touch the queue or storage; clean up in
`beforeEach` / `afterAll` alongside the existing database cleanup (`cleanAllTables`). Later
phases extend **these** helpers rather than adding a parallel mechanism.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.
- `--forceExit` on the `test` and `test:e2e` scripts — Jest finishes the run but cannot exit on its own because a native dependency (`@css-inline/css-inline`, reached through `@nestjs-modules/mailer`'s Handlebars adapter) registers a `CustomGC` handle that is never released. The handle is third-party native code, not project code, so forcing exit is what makes the documented Definition of Done commands terminate. Before adding it, this was verified with `--detectOpenHandles`: exactly one open handle, from that module. Do not read `--forceExit` as permission to ignore a *new* leak — if you add a DataSource, BullMQ worker or S3 client, close or destroy it in `afterAll`.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
