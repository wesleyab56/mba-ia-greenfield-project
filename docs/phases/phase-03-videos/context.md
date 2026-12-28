---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-28T15:35:00-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-28T16:09:43-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-28T15:50:38-03:00"
  docs/decisions/technical-decisions-next-frontend-openapi-typing.md: "2026-12-28T15:50:38-03:00"
  docs/phases/phase-01-configuracao-base/context.md: "2026-12-28T15:50:38-03:00"
  docs/phases/phase-02-auth/context.md: "2026-12-28T15:50:38-03:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-12-28T15:35:00-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities** (literal, `docs/project-plan.md`):

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** editing a video's title/description/category/thumbnail and its public/unlisted
visibility (Fase 04); the channel management dashboard and public channel page (Fase 04); the video
watch page, player controls and view counting (Fase 05); comments, likes and subscriptions
(Fase 06); the home feed and search (Fase 07). Any video-facing screen is out of scope —
`docs/project-plan.md` places the player in Fase 05 and the management UI in Fase 04, and the
phase brief states the interface is not part of this phase.

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming
funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/` — the whole phase (module, migration, storage adapter,
queue producer/consumer, worker entrypoint, Compose services, tests).

**Deferred subprojects:** `next-frontend/` — receives no work in this phase. Three decisions are
still marked `Cross-layer` (`phase-03-videos/TD-02`, `TD-06`, `TD-07`) because they fix the upload
handshake and the public URL/streaming contract the future frontend consumes; per the cross-layer
rule they are decided once, here, rather than being re-opened later.

**Sequencing notes:** depends on Fase 01 (config, DB, Compose) and Fase 02 (users, channels, global
JWT guard, error contract). Fase 04 depends on this phase for the video entity it will edit, and
Fase 05 for the playback URL.

**Neighbors (for boundary detection only):**

- **Phase 02:** auth/users/channels — supplies the identity (`JwtPayload`) and the channel a video
  belongs to, plus the global guard, the domain-exception filter and the error envelope this phase
  inherits.
- **Phase 04:** video management and channel dashboard — edits the `videos` rows and the status
  transitions this phase defines, and converts drafts into published videos.

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | phase | Backend | Background job queue technology | decided | A (BullMQ on Redis) | `@nestjs/bullmq@^12.1.0`, `bullmq@^6.9.3`, `ioredis@^6.2.0` |
| phase-03-videos/TD-02 | phase | Cross-layer | 10GB upload strategy | decided | A (Presigned S3 multipart upload) | `@aws-sdk/client-s3@^3.1197.0`, `@aws-sdk/s3-request-presigner@^3.1197.0` |
| phase-03-videos/TD-03 | phase | Backend | Video worker runtime | decided | A (Standalone NestJS application context) | — |
| phase-03-videos/TD-04 | phase | Backend | Video metadata extraction | decided | A (ffprobe via spawn, distro-installed) | — |
| phase-03-videos/TD-05 | phase | Backend | Thumbnail generation policy | decided | A (Single proportional frame, clamped, with fallback) | — |
| phase-03-videos/TD-06 | phase | Cross-layer | Unique video identifier and URL shape | decided | A (Separate short public id) | `@paralleldrive/cuid2@^2.3.1` |
| phase-03-videos/TD-07 | phase | Cross-layer | Video streaming strategy | decided | A (API range proxy) | `@aws-sdk/client-s3@^3.1197.0` |
| phase-03-videos/TD-08 | phase | Backend | Video download | decided | A (Redirect to presigned URL with attachment disposition) | `@aws-sdk/s3-request-presigner@^3.1197.0` |
| phase-03-videos/TD-09 | phase | Backend | Video status lifecycle and failure handling | decided | A (Four states with terminal error) | — |
| phase-03-videos/TD-10 | phase | Repo-wide | S3-compatible storage for local development | decided | B (Maintained S3-compatible server — RustFS, empirically validated) | — |
| phase-03-videos/TD-11 | phase | Backend | Storage layout, key scheme and access policy | decided | A (One private bucket with per-video prefixes) | — |

_Source files:_

- phase-03-videos — `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase)
- openapi-docs-nestjs — `docs/decisions/technical-decisions-openapi-docs-nestjs.md` (ad-hoc, correlated: the new endpoints must appear in the exported OpenAPI artifact)
- next-frontend-openapi-typing — `docs/decisions/technical-decisions-next-frontend-openapi-typing.md` (ad-hoc, correlated: a committed `openapi.json` with a CI freshness check makes this phase's regeneration step mandatory)

## Capability Coverage

| Capability (from project-plan.md) | Covered by |
|-----------------------------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-02, TD-10, TD-11 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, TD-03 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-02, TD-09 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-03, TD-04, TD-09 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-05, TD-09 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-06 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-07 |
| Download do vídeo pelo usuário | phase-03-videos/TD-08 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** The phase needs retries with backoff, concurrency control and a worker that can be scaled independently, and `@nestjs/bullmq` delivers all three with first-party NestJS wiring (verified: `12.1.0` supports `@nestjs/common: ^11.0.0` and `bullmq: ^6.0.0`). The dual-write downside is real but manageable: the draft row is committed first and the job is enqueued only after commit, and the consumer treats "row not found" as a terminal job error rather than a silent success. Option C (pg-boss) is the honest runner-up — it wins on infrastructure simplicity.
**Libraries:** `@nestjs/bullmq@^12.1.0`, `bullmq@^6.9.3`, `ioredis@^6.2.0`

### phase-03-videos/TD-02

**Recommendation:** It is the only option that satisfies all three hard constraints at once: no bytes through the API (performance), resumability after a connection failure (an explicit attention point), and the 10GB ceiling (multipart is required above 5GB). Presigning happens per part with the API calling `CreateMultipartUpload` and `CompleteMultipartUpload` server-side, which keeps the storage credentials server-only and means the browser never has to parse the upload-id XML. A verified constraint comes with it: the SDK must be configured with `requestChecksumCalculation: 'WHEN_REQUIRED'` and `responseChecksumValidation: 'WHEN_REQUIRED'`, or presigned part uploads are rejected with `BadDigest`.
**Libraries:** `@aws-sdk/client-s3@^3.1197.0`, `@aws-sdk/s3-request-presigner@^3.1197.0`

### phase-03-videos/TD-03

**Recommendation:** The worker must write to the same `videos` table through the same repository and config conventions the API uses, and the only way to keep those shared without duplicating them is to bootstrap the same modules. The heavier image is the cost of carrying ffmpeg, and it is paid once, in a container whose whole job is CPU-bound media work.
**Libraries:** —

### phase-03-videos/TD-04

**Recommendation:** The project's own rules require following official, current documentation, and the only Node wrapper for this area is archived; calling the tool the distro maintains is the pattern that stays valid longest. The project documents the exact invocation (`-v quiet -print_format json -show_format -show_streams`) and treats every numeric field as a string that must be parsed and defaulted, including the `format.duration` fallback when `streams[].duration` is absent.
**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** It delivers the required capability with exactly one decode per video and closes the known empty-output trap deterministically. Option B is real quality upside but the extra cost is paid on every video to compensate for a case the clamp already handles, and Fase 04 lets the user replace the thumbnail anyway.
**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** It satisfies the "curta e única" wording in one move, keeps the internal key private and rotatable, and costs one column plus one unique index. The generator must be CommonJS-compatible: the project runs Jest with `ts-jest` under `jest-environment-node` and `nanoid`, `uuid` and `@paralleldrive/cuid2` are all ESM-only in their current majors, so the pinned CommonJS release is what keeps the toolchain unchanged.
**Libraries:** `@paralleldrive/cuid2@^2.3.1`

### phase-03-videos/TD-07

**Recommendation:** The requirement is playback that starts without a full download, and a proxy that forwards `Range` and answers `206` delivers exactly that while keeping one stable, non-expiring, per-request-authorized URL. The bandwidth cost is the price of keeping access control in the API, which Fase 04's draft/unlisted visibility makes non-negotiable; Option B is the right optimization once a CDN or public-read policy exists.
**Libraries:** `@aws-sdk/client-s3@^3.1197.0`

### phase-03-videos/TD-08

**Recommendation:** The download case has none of the per-request authorization pressure that makes proxying worthwhile on the streaming path, so delegating the bytes is the best capacity choice, and the redirect still keeps authorization in the API. Consistency with TD-07 is preserved at the level that matters — the API is still the only authorization authority — while the transfer path differs for a reason.
**Libraries:** `@aws-sdk/s3-request-presigner@^3.1197.0`

### phase-03-videos/TD-09

**Recommendation:** It matches the plan's own vocabulary, keeps exactly one source of truth for "where is this video", and gives failure a first-class terminal state with a persisted reason and bounded retries so a bad file cannot wedge a worker. Redacting the stored failure message before it reaches an API response is a deliberate follow-up detail, not a reason to hide the state.
**Libraries:** —

### phase-03-videos/TD-10

**Recommendation:** The store choice is not about the API, which stays S3 either way, but about whether the delivered Compose file comes up on a machine that has not logged in to a registry, and only Option B satisfies that. `rustfs/rustfs` passed all eleven probed operations (multipart create, per-part presigned upload, `ListParts`, complete, range read, presigned range read, abort, and the basic CRUD around them) and bootstraps its buckets itself, so Compose needs no init container. Option A (MinIO) stays documented as the fallback if a reachable image reappears, since the application code needs no change for it.
**Libraries:** —

### phase-03-videos/TD-11

**Recommendation:** The API already has to be the authorization authority for streaming and download (TD-07/TD-08), so keeping objects private leaves exactly one access implementation instead of two, and a public thumbnail bucket would leak previews of videos whose own visibility rules are still to come. A prefix-scoped lifecycle rule covers the abandoned-multipart-upload case that was the strongest argument for splitting.
**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem.
**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** First-class integration with `@nestjs/config` via `validationSchema`, zero custom wiring, native string-to-number coercion.
**Libraries:** `joi@^17.x`

### phase-01-configuracao-base/TD-03

**Recommendation:** Clear file boundaries per domain, typed injection via `ConfigType<typeof xxxConfig>`, natural scalability. The `registerAs()` factory is dual-purpose: DI token + plain importable function.
**Libraries:** —

### phase-01-configuracao-base/TD-04

**Recommendation:** `data-source.ts` imports the factory, calls `dotenv.config()`, then calls the factory. Zero duplication, minimal code, no extra abstraction.
**Libraries:** `dotenv` (transitive via `@nestjs/config`)

### phase-02-auth/TD-01

**Recommendation:** Argon2id — For a greenfield project in 2026, Argon2id is the OWASP-recommended choice. The native build dependency is a one-time Docker setup cost. OWASP minimum: 19MiB memory, 2 iterations.
**Libraries:** `argon2@^0.41.x`

### phase-02-auth/TD-02

**Recommendation:** The project plan includes only email/password auth for now, but the plugin architecture costs little and future phases may add social login. Aligns with official NestJS docs, making onboarding and maintenance easier.
**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-03

**Recommendation:** Provides the strongest security model with automatic theft detection. The DB write overhead is acceptable for a video platform (auth refresh is infrequent vs. video operations). PostgreSQL is already in the stack, so no new infrastructure needed.
**Libraries:** —

### phase-02-auth/TD-04

**Recommendation:** Revocability is important: when a user requests a new password reset, previous tokens should be invalidated. The DB table is trivial to implement, and the tokens table can also serve future needs (e.g., API keys). Keeps email tokens decoupled from the JWT auth system.
**Libraries:** —

### phase-02-auth/TD-05

**Recommendation:** Best NestJS integration with minimal boilerplate. Supports SMTP (matching the architecture diagram), works with MailHog/Mailpit for local development without external dependencies, and scales to any SMTP provider in production.
**Libraries:** `@nestjs-modules/mailer@^2.x`, `handlebars@^4.x`

### phase-02-auth/TD-06

**Recommendation:** This is a backend-only project (no shared schemas with frontend), so Zod's single-source-of-truth advantage is less impactful. class-validator is the documented NestJS approach, and the project already uses decorators extensively. Fewer integration surprises with NestJS 11.
**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Provides machine-readable error codes that the Next.js frontend can switch on, without the overhead of RFC 9457's URI-based type system. The project is single-consumer, so a simple `{ statusCode, error, message }` format with domain codes balances clarity and simplicity.
**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Native NestJS integration is decisive: the guard system allows scoping rate limiting to `AuthModule` only via module-level `APP_GUARD`, with `@SkipThrottle()` for exemptions. The project is single-instance with no distributed requirements, so in-memory storage is sufficient.
**Libraries:** `@nestjs/throttler@^6.x`

### phase-02-auth/TD-09

**Recommendation:** Since DB lookup is mandatory (TD-03), JWT signature adds no security value. Opaque tokens are shorter, leak no data, and are simpler to generate.
**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-10

**Recommendation:** The platform is a video sharing service with URL-based channel handles. A strict `[a-z0-9_]` allowlist is the simplest and most portable choice: no extra dependencies, no edge cases around hyphen positioning, and the `user_<random>` fallback provides a valid handle even for extreme email prefixes.
**Libraries:** —

### openapi-docs-nestjs/TD-01

**Recommendation:** `@nestjs/swagger` is the only option that preserves the earlier `class-validator` decision without re-platforming; the CLI plugin with `classValidatorShim: true` reuses existing `class-validator` decorators to infer schemas, keeping boilerplate low.
**Libraries:** `@nestjs/swagger@^11.4.2`

### openapi-docs-nestjs/TD-02

**Recommendation:** Both — the marginal cost over the interactive UI alone is one npm script, and the benefit is a correct foundation for future frontend integration (offline codegen) without losing the UI that dev/QA use. This is what produces the committed `openapi.json` this phase must regenerate.
**Libraries:** `@nestjs/swagger@^11.4.2`

### openapi-docs-nestjs/TD-03

**Recommendation:** Expose the docs in dev/staging only — it aligns with the defensive posture already established in phase 02 and does not compromise legitimate consumers (the committed `openapi.json` covers "spec readable outside the UI"). Re-opening as always-on is trivial later.
**Libraries:** —

### next-frontend-openapi-typing/TD-01

**Recommendation:** `openapi-typescript` + `openapi-fetch` — strict BFF makes a generated SDK valueless on the client, types-first matches the rest of the frontend foundation, and the `paths` symbol also types the MSW handlers. Serves as the consumer of this phase's regenerated spec.
**Libraries:** `openapi-typescript`, `openapi-fetch` (next-frontend)

### next-frontend-openapi-typing/TD-02

**Recommendation:** Committed local copy plus a repo-root sync script — preserves the compose-stack independence the frontend config phase called out, and the committed file is a real artifact in review. This is the reason Phase 03 must run `scripts/sync-openapi.sh`.
**Libraries:** —

### next-frontend-openapi-typing/TD-03

**Recommendation:** Committed artifact plus a CI freshness check — the only option that makes contract drift both visible in PR diffs and impossible to merge accidentally. Applied to any future generated artifact, which makes this phase's regeneration a pipeline obligation rather than a nicety.
**Libraries:** —

### next-frontend-openapi-typing/TD-04

**Recommendation:** A single `lib/api/contracts.ts` with explicit aliases — handles pass-through and reshape with one mechanism, gives a single grep target for the exposed shape, and decouples component imports from App Router file paths.
**Libraries:** —

### next-frontend-openapi-typing/TD-05

**Recommendation:** Hand-written MSW handlers typed via the `paths` symbol — determinism over auto-generation, one type chain from spec to handler to assertion, and the manual cost is negligible while the API is small.
**Libraries:** `msw` (next-frontend)

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`. _(from phase 01)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts`, passed to `ConfigModule.forRoot({ validationSchema, validationOptions: { allowUnknown: true, abortEarly: false } })`. _(from phase 01)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`; the same factory is importable as a plain function for non-DI contexts (e.g., TypeORM CLI). _(from phase 01)_
- `data-source.ts` loads `.env` via `import 'dotenv/config'` at the top, then imports `databaseConfig` and calls it as a plain function. _(from phase 01)_
- Database connection parameters (host, port, etc.) are sourced from a single `databaseConfig` factory — never duplicated between `AppModule` and `data-source.ts`. _(from phase 01)_
- `TypeOrmModule.forRootAsync` is used (not `forRoot`), with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `useFactory` returning options including `autoLoadEntities: true`, `synchronize: false`. _(from phase 01)_
- Every endpoint is protected by the global `JwtAuthGuard` **by default**. Public routes opt out
  with `@Public()`; routes that are served anonymously yet still need to identify a presenting caller
  use `@OptionalAuth()` — the third state (token absent is fine, but a token that is present must be
  valid, so a present-but-invalid token is still rejected with 401). Controllers carry `@ApiTags`,
  `@ApiOperation` and one `@ApiResponse` per predictable error, referencing `getSchemaPath(ApiErrorEnvelope)`. _(from phase 02; the third auth state added in phase 03)_
- Domain failures are thrown as `DomainException` subclasses carrying `(errorCode, httpStatus, message)`; the global `DomainExceptionFilter` renders `{ statusCode, error, message }` and validation errors render `error: 'VALIDATION_ERROR'` with an array `message`. _(from phase 02)_
- Services throw domain exceptions, never NestJS HTTP exceptions; `catch` blocks either rethrow or convert to a valid domain result. _(from phase 02)_
- `TypeOrmModule.forFeature([...])` lives in the owning domain module and the entity is registered there; `exports` carries only what other modules need. _(from phase 02)_
- Schema changes reach the database only through versioned, immutable migrations generated by the TypeORM CLI — `synchronize` is never enabled. _(from phase 02)_
- Test suffixes are load-bearing: `*.spec.ts` (unit, all collaborators mocked), `*.integration-spec.ts` (real DB/services), `*.e2e-spec.ts` (full HTTP via supertest in `test/`), all run inside the container and with `--runInBand` for the DB-sharing suites. _(from phase 02)_
- The `@nestjs/swagger` plugin runs through its tsc AST transformer and injects the OpenAPI metadata into the compiled DTO classes — `src/metadata.ts` is a deliberate stub here, not the generated artifact. The committed `nestjs-project/openapi.json` is the spec artifact, and the repo-root `scripts/sync-openapi.sh` mirrors it into `next-frontend/`. _(from the correlated openapi decisions)_

## Inherited Deferred Capabilities

_No inherited deferred capabilities._

## Non-UI / Deferred Capabilities

_None._

## Testing Requirements

### nestjs-project

| Artifact type | Required layers |
|---------------|-----------------|
| Entity (`video.entity.ts`) | Integration: constraints, defaults, nullability, enum column values |
| Service with branching + DB (video lifecycle, upload orchestration) | Unit: branch logic with mocked collaborators + Integration: real DB contract |
| Service with side-effect dependency (object storage) | Integration against the real storage service in Compose; unit mocks the storage boundary only |
| Configured library (queue producer, S3 client) | Real library with test config — never mocked |
| Queue consumer / processor (worker) | Unit for the branching decisions + Integration that submits a real job and asserts the persisted outcome |
| Module (`videos.module.ts`, worker module) | Unit: compilation test |
| Controller | E2E only — do not write unit tests for controllers |
| DTO | E2E: one validation-wiring test per endpoint |
| Guard (channel-ownership resolution) | E2E, plus unit if the internal logic is non-trivial |
| Migration | Integration: apply/revert against a real database, restoring schema state in `afterAll` |

Layer assignment for services and processors, as the guide states it:

| Scenario | Unit | Integration |
|----------|------|-------------|
| Branching logic only | ✅ mock owned services | — |
| DB access only | — | ✅ real DB |
| Branching + DB access | ✅ mock repository | ✅ real DB |
| Configured lib (queue/S3 client) | ✅ real lib with test config | — |
| Side-effect dep (storage) | — | ✅ real service |
| Processor with business logic | ✅ mock deps | ✅ real DB/storage |
| Processor with only external calls | — | ✅ real systems |

**Boundary the guide sets, and where this phase diverges (recorded in `validation.md`):** the
testing guide's external-systems page says object storage should be a *local filesystem adapter* in
tests with "S3 production-only", and names the queue as "real broker in Docker" with technology TBD.
Only the storage half conflicts with this phase — the phase brief requires the real storage service
to run in Compose and be exercised by the tests, and the architecture diagram already fixes S3.
The queue half of the guide is satisfied exactly: TD-01 chooses BullMQ on Redis and the guide's own
example already names `video-processing` as the queue.
