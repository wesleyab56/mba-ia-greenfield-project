---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-28T16:16:36-03:00"
  docs/phases/phase-03-videos/validation.md: "2026-12-28T16:16:36-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-28T16:10:37-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the whole video-upload pipeline: an authenticated user pre-registers a video as a draft, transfers up to 10GB directly to object storage through presigned multipart URLs, and the API enqueues a background job that a separate FFmpeg worker consumes to extract real metadata, generate a thumbnail, and drive the video to `ready` — after which the video can be streamed with byte-range requests and downloaded. The result is the persistence, storage, queue and worker foundation that Fases 04 (video management) and 05 (viewer) build on.

---

## Step Implementations

### SI-03.1 — Test-Harness Corrections for the Definition of Done

**Description:** Make the two documented Definition-of-Done commands actually usable before adding a single new test: `npm test` currently finishes its run and then hangs forever, and the migrations suite fails on any database that has already been migrated. Both are pre-existing defects in the inherited suite, recorded as IC-1 and IC-2 in `validation.md`; neither is caused by this phase's code and both must be fixed for the phase's Definition of Done to be claimable.

**Technical actions:**

- Add `--forceExit` to the `test` and `test:e2e` scripts in `nestjs-project/package.json`. The open handle keeping Jest alive is a `CustomGC` handle from the native `@css-inline/css-inline` module, reached through `@nestjs-modules/mailer`'s Handlebars adapter — third-party native code, so no project-side change removes it
- Add a `DROP TYPE IF EXISTS "verification_tokens_type_enum" CASCADE` statement to the `beforeAll` of `src/database/migrations.integration-spec.ts`, next to the existing table drops. PostgreSQL enum types outlive `DROP TABLE ... CASCADE`, so re-applying `CreateAuthTokens` on a migrated database fails with `type ... already exists`. Do **not** touch the migration files themselves — executed migrations are immutable
- Record both reasons in `nestjs-project/CLAUDE.md` (Jest Configuration section) so a later reader does not mistake `--forceExit` for masking a leak introduced by this phase

**Tests:**

_(empty — harness-only change; the acceptance criteria are the inherited suites themselves, run twice to prove order independence)_

**Dependencies:** None

**Acceptance criteria:**

- `docker compose exec nestjs-api npm test` exits with code 0 and the process terminates on its own — 23 suites, 144 tests, all passing
- `docker compose exec nestjs-api npm run test:e2e` exits with code 0 and terminates on its own — 3 suites, 52 tests, all passing
- Running the full suite twice in a row passes both times, proving the migrations suite no longer depends on running before the `synchronize: true` suites
- `npx tsc --noEmit` exits with code 0 and `npm run lint` passes after the changes
- `nestjs-project/CLAUDE.md` explains why `--forceExit` is configured, naming the offending dependency

---

### SI-03.2 — Phase Dependencies, Configuration Namespaces and Environment Schema

**Description:** Install the four library families this phase was decided on, and expose every new setting through the project's established `registerAs` namespaces and its Joi schema, so no new code reads `process.env` directly. Also fixes the inherited `.env.example` defect that makes Compose refuse to parse the file.

**Technical actions:**

- Install in `nestjs-project`: `@nestjs/bullmq@^12.1.0`, `bullmq@^6.9.3`, `ioredis@^6.2.0`, `@aws-sdk/client-s3@^3.1197.0`, `@aws-sdk/s3-request-presigner@^3.1197.0`, `@paralleldrive/cuid2@^2.3.1` — versions and the CommonJS pin rationale are in `library-refs.md`
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `STORAGE_ENDPOINT` (default `http://storage:9000`, the Compose service name per the Docker networking rule), `STORAGE_REGION` (default `us-east-1`), `STORAGE_BUCKET` (default `streamtube`), `STORAGE_ACCESS_KEY` and `STORAGE_SECRET_KEY` (required), `STORAGE_FORCE_PATH_STYLE` (default `true`), `STORAGE_PRESIGN_EXPIRATION_SECONDS` (default `3600`)
- Create `src/config/videos.config.ts` — `registerAs('videos', ...)` reading `VIDEO_MAX_SIZE_BYTES` (default `10737418240`, the 10GB ceiling), `VIDEO_UPLOAD_PART_SIZE_BYTES` (default `67108864`, 64MiB), `VIDEO_ALLOWED_CONTENT_TYPES` (CSV, default the video container allowlist from the Error Catalog), `VIDEO_THUMBNAIL_WIDTH` (default `1280`), `VIDEO_THUMBNAIL_QUALITY` (default `2`), `VIDEO_PROCESSING_MAX_ATTEMPTS` (default `3`)
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST` (default `redis`), `REDIS_PORT` (default `6379`), `REDIS_PASSWORD` (optional), `VIDEO_QUEUE_NAME` (default `video-processing`)
- Extend `src/config/env.validation.ts` (Joi) with every key above (required where the code requires, defaults elsewhere), register the three namespaces in `AppModule`'s `ConfigModule.load`, and update `.env.example` with the same keys — **including repairing the inherited `MAIL_FROM` line**, whose current form (`MAIL_FROM="StreamTube" <noreply@streamtube.com>`) closes its quotes before the address and makes both `docker compose` and `dotenv` reject the file; the target form is documented in `nestjs-project/CLAUDE.md` (`MAIL_FROM="StreamTube <noreply@streamtube.com>"`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/videos.config.spec.ts` | Unit | videos namespace applies its defaults and honours overrides for the size cap, part size and attempts |
| `src/config/env.validation.integration-spec.ts` | Integration | Joi accepts the new keys with their defaults, rejects a non-numeric `VIDEO_MAX_SIZE_BYTES`, and fails bootstrap when `STORAGE_ACCESS_KEY` is absent |

**Dependencies:** None

**Acceptance criteria:**

- The application starts with only the defaults plus storage credentials present — no new required variable beyond the two storage keys
- Bootstrap fails with a Joi validation error when `STORAGE_ACCESS_KEY` is missing — the app does not start
- Config is injected through `ConfigType<typeof storageConfig>` / `videosConfig` / `queueConfig` with `@Inject(<x>Config.KEY)`; no new module reads `process.env` directly
- `docker compose config` parses `.env.example` without error (the inherited quoting defect is gone)
- `.env.example` documents every new variable with its default, and the three namespaces are loaded by `AppModule`

---

### SI-03.3 — Docker Compose Infrastructure: Object Storage and Queue

**Description:** Bring the two new stateful dependencies up in Compose so they exist before any code depends on them: an S3-compatible object storage service (TD-10) and a Redis broker configured for a BullMQ queue (TD-01).

**Technical actions:**

- Add a `storage` service to `nestjs-project/compose.yaml` using `rustfs/rustfs:latest` — the empirically validated substitute for MinIO in TD-10 — with API on `9000`, console on `9001`, `RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY` from the environment, `RUSTFS_BOOTSTRAP_ENDPOINT=http://storage:9000`, a `storage-data` volume on `/data`, and a healthcheck against `GET /health/ready`
- Add the bucket bootstrap files to the repository (`nestjs-project/docker/rustfs/buckets.json` containing `streamtube`, and `public-access-block.json` with the four required boolean keys) and mount them at `/etc/rustfs/bootstrap` from a **repository path** — a bind of `/tmp` is not shared on this host and silently appears empty, which makes the entrypoint exit 1
- Add a `redis` service (image `redis:7-alpine`) whose command pins `--maxmemory-policy noeviction` — with any eviction policy Redis can silently evict job keys — plus a `redis-cli ping` healthcheck and a `redis-data` volume
- Make `nestjs-api` depend on `storage` and `redis` with `condition: service_healthy` alongside its existing dependencies

**Tests:**

_(empty — infrastructure only; exercised for real by the storage and queue integration suites in SI-03.5, SI-03.7 and SI-03.10)_

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d` brings `db`, `mailpit`, `storage`, `redis` and `nestjs-api` up, and `docker compose ps` reports every service running, with the healthchecked ones healthy
- The object storage answers its readiness endpoint, and the `streamtube` bucket exists after the service boots — without any manual `mc` step and without an init container
- Redis reports `maxmemory-policy` as `noeviction` (`docker compose exec redis redis-cli CONFIG GET maxmemory-policy`)
- The stack comes up on a machine that has never logged in to a container registry — no image requires credentials
- Neither service publishes a port that collides with an existing host service, and the API reaches both by Compose service name, never `localhost`

---

### SI-03.4 — Video Entity, Migration and Channel Ownership Lookup

**Description:** Create the `videos` table and the entity that owns it, and close the dependency gap (DG-1) that currently makes the owning channel unresolvable: the request identity carries only `user.id`, and `ChannelsService` has no lookup by owner.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')`, UUID primary key, `channel_id` FK to `channels`, `public_id` (unique, the TD-06 identifier), `title`, `status` enum over the TD-09 vocabulary, the storage columns (`storage_key`, `multipart_upload_id`, `upload_part_size`, `size_bytes`, `content_type`), the derived columns (`thumbnail_key`, `duration_seconds`, `metadata` jsonb, `error_message`, `processed_at`) and the standard timestamps, with indexes on `status` and `channel_id`
- Generate `src/database/migrations/<timestamp>-CreateVideos.ts` with the TypeORM CLI (`npm run migration:generate -- src/database/migrations/CreateVideos`) — never hand-written — and verify the generated SQL creates the PostgreSQL enum type, the table, the FK and the indexes
- Extend `ChannelsService` with `findByUserId(userId: string): Promise<Channel>` using `findOne` plus a domain exception when the channel is absent; leave the `Channel` entity registered only in `ChannelsModule`, so ownership logic stays in its own domain
- Create `src/videos/videos.module.ts` (`imports: [TypeOrmModule.forFeature([Video]), ChannelsModule]`, then controllers, providers, exports in that order) and register `VideosModule` in `AppModule` after `AuthModule`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | each of the four statuses round-trips, an unknown status is rejected by the enum, `public_id` uniqueness is enforced, the `channel_id` foreign key is enforced, and the jsonb metadata survives a write/read |
| `src/channels/channels.service.integration-spec.ts` | Integration | `findByUserId` returns the owning channel and throws the domain exception when the user has none |
| `src/videos/videos.module.spec.ts` | Unit | the module compiles with its declared providers and resolves the `Video` repository |

**Dependencies:** SI-03.2

**Acceptance criteria:**

- The migration applies and reverts cleanly against a fresh database and again against an already-migrated one
- The `videos` table exists with the enum type, both indexes and the FK to `channels`
- Inserting two videos with the same `public_id` is rejected by the database; inserting one with a non-existent `channel_id` is rejected
- `ChannelsService.findByUserId` returns the channel for a registered user and throws a domain exception for a user without one
- `VideosModule` boots inside `AppModule` and the application still starts — the existing e2e suite stays green

---

### SI-03.5 — Object Storage Adapter

**Description:** Encapsulate every object-storage interaction behind one service so no other layer knows the S3 API, and make the multipart upload the phase depends on work against the Compose storage using presigned URLs only.

**Technical actions:**

- Create `src/videos/storage/storage.service.ts` (`StorageService`) with an `S3Client` built from `storageConfig`, exposing `createMultipartUpload`, `presignUploadPart`, `listParts`, `completeMultipartUpload`, `abortMultipartUpload`, `headObject`, `getObjectRange` and `presignGetObject`
- Build the client with `forcePathStyle: true` plus `requestChecksumCalculation: 'WHEN_REQUIRED'` and `responseChecksumValidation: 'WHEN_REQUIRED'` — without both flags, presigned part uploads are rejected with `BadDigest` because the SDK signs a CRC32 over an empty body (verified in `library-refs.md`)
- Add `src/videos/storage/storage.keys.ts` — deterministic per-video key builders for the original object and the thumbnail (TD-11's one-bucket, per-video-prefix scheme), so the worker and the API never disagree on a key
- Ensure the bucket exists idempotently on module initialisation with `CreateBucketCommand` (the verified alternative to the entrypoint bootstrap), so a missing bucket is never a runtime surprise
- Translate storage failures into domain exceptions, keeping credentials and raw SDK payloads out of the error surface: `StorageException` carrying `STORAGE_ERROR` and a 503 for a genuine failure, and `StorageObjectNotFoundException` carrying `STORAGE_OBJECT_NOT_FOUND` and a 404 when the SDK reports a missing upload or object (`NoSuchUpload` / `NoSuchKey` / `NotFound`, or an HTTP 404) — so SI-03.6 can answer an obsolete completion as a client error instead of a server outage

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/storage/storage.service.integration-spec.ts` | Integration | against the real Compose storage: create → presign parts → HTTP PUT the parts by URL → `listParts` returns matching ETags → `completeMultipartUpload` → `headObject` reports the total size; a ranged `getObjectRange` returns exactly the requested window; `abortMultipartUpload` then `listParts` fails; `presignGetObject` is honoured with a client-supplied range |
| `src/videos/storage/storage.keys.spec.ts` | Unit | the key scheme is deterministic, per-video prefixed, and cannot collide between two videos |
| `src/videos/storage/storage.service.spec.ts` | Unit | an SDK failure is mapped to `StorageException` / `STORAGE_ERROR`, and the client is constructed with the two checksum flags |

**Dependencies:** SI-03.2, SI-03.3

**Acceptance criteria:**

- The complete multipart round trip succeeds against the Compose storage with the client uploading each part through a presigned URL — no part is ever uploaded by the API
- A ranged read returns exactly the requested byte window, and a full read returns 200 semantics with the object's total length
- Aborting an upload makes a subsequent `listParts` fail with the dedicated not-found error (`STORAGE_OBJECT_NOT_FOUND`, 404) rather than the generic `STORAGE_ERROR`, proving the parts were released and that a missing upload is classified as a client error
- A genuine storage failure surfaces as `STORAGE_ERROR` / 503 rather than as a leaked SDK error, while a missing upload/object surfaces as `STORAGE_OBJECT_NOT_FOUND` / 404 — and no credential or raw SDK payload appears in a log or response
- Storage fixtures created by the suite are removed per-suite so repeated runs start clean (the isolation helper lands in SI-03.10, which this suite adopts)

---

### SI-03.6 — Video Draft Lifecycle and Upload Handshake API

**Description:** Implement the five endpoints that turn an upload into a tracked draft: pre-register the video, hand out presigned part URLs, accept the collected ETags, complete the multipart upload, or abandon it. This is where AMB-1 (the accepted-type allowlist and its rejection) and AMB-2 (what happens to an abandoned transfer) become concrete.

**Technical actions:**

- Create `src/videos/dto/` — `create-video.dto.ts` (`title`, `filename`, `content_type`, `size_bytes` validated by `class-validator`), `sign-parts.dto.ts` (`part_numbers`, at least one, at most the remaining part count) and `complete-upload.dto.ts` (`parts` as `{ part_number, etag }`, non-empty)
- Create `src/videos/videos.service.ts` — `createDraft(channelId, dto)` rejects a `content_type` outside the configured allowlist with `UNSUPPORTED_MEDIA_TYPE` (415) and a `size_bytes` above the configured cap with `VIDEO_TOO_LARGE` (413) **before** any storage call, derives the `public_id` with `cuid2` retrying on the unique-constraint violation, creates the multipart upload and persists the draft; `signParts(id, dto)` and `completeUpload(id, dto)` and `abortUpload(id)` enforce the current-status guard so no step is repeated or reordered
- Add the phase's domain exceptions to `src/common/exceptions/` — `VideoTooLargeException` (413), `UnsupportedMediaTypeException` (415), `VideoNotFoundException` (404), `VideoUploadStateConflictException` (409), `VideoUploadIncompleteException` (409), `StorageException` (503) — each carrying its code from the Error Catalog
- Create `src/videos/videos.controller.ts` (`@Controller('videos')`) with `POST /videos`, `POST /videos/:id/upload/parts`, `POST /videos/:id/upload/complete`, `DELETE /videos/:id/upload` and `GET /videos/:id`; `@ApiTags('videos')`, `@ApiBearerAuth('access-token')`, `@ApiOperation` and an `@ApiResponse` per predictable error referencing `getSchemaPath(ApiErrorEnvelope)`, `ParseUUIDPipe` on `:id`, and the caller's channel resolved through `ChannelsService.findByUserId` (DG-1) before any ownership check
- Persist `status: draft` on creation and keep it `draft` through the handshake; the completion transition is wired to the queue in SI-03.7 rather than performed here

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | size and content-type validation happens before any storage call; the status guard rejects parts and completion on a non-draft video; the `public_id` is retried on a unique violation |
| `src/videos/videos.service.integration-spec.ts` | Integration | the draft row carries the caller's channel FK, public id and multipart upload id; a completed upload finalises the multipart upload with the submitted parts, clears the upload id, and leaves the object readable at its final size; aborting clears the upload id |
| `test/videos.e2e-spec.ts` | E2E | `POST /videos` returns 201 for a valid payload, 415 for a disallowed content type, 413 above the cap, 400 for a malformed body and 401 unauthenticated; parts/completion return 409 on an out-of-order call and 404 for an unknown id; `DELETE` returns 204 |

**Dependencies:** SI-03.4, SI-03.5

**Acceptance criteria:**

- `POST /videos` returns 201 with the draft's id, public id, status and the upload descriptor (upload id, key, part size, part count) — and creates the draft row and the multipart upload before responding
- A declared size above `VIDEO_MAX_SIZE_BYTES` returns 413 `VIDEO_TOO_LARGE` without contacting the storage at all; a size at or below the cap is accepted, which is how the 10GB requirement is enforced without moving 10GB
- A content type outside the allowlist returns 415 `UNSUPPORTED_MEDIA_TYPE`, and the allowlist is the single configured source rather than a hardcoded list
- `POST /videos/:id/upload/parts` returns presigned URLs valid for the configured expiry, one per requested part number, and refuses a part number beyond the video's part count
- `POST /videos/:id/upload/complete` returns 202 and rejects a completion whose part list does not match what the storage holds with 409 `VIDEO_UPLOAD_INCOMPLETE`
- `DELETE /videos/:id/upload` aborts the multipart upload at the storage and returns 204, so an abandoned transfer leaves no billable parts behind (AMB-2)
- Calling a handshake step on a video that is no longer `draft` returns 409 `VIDEO_UPLOAD_STATE_CONFLICT`
- Every endpoint requires a valid access token and resolves ownership through the caller's channel; a video owned by another channel is reported as not found
- `GET /videos/:id` returns the draft's status and metadata for its owner, and is the polling surface for the processing lifecycle

---

### SI-03.7 — Queue Producer: The Processing Job

**Description:** Publish the processing job (TD-01) when — and only when — an upload is genuinely complete, with the payload the worker needs and the retry policy TD-09 requires.

**Technical actions:**

- Register `BullModule.forRootAsync` in `AppModule` with `inject: [queueConfig.KEY]` and a connection built from the namespace, plus `defaultJobOptions` carrying the retry policy, and `BullModule.registerQueue({ name: <VIDEO_QUEUE_NAME> })` in `VideosModule`
- Create `src/videos/videos-queue.service.ts` (`VideosQueueService`) with `enqueueProcessing(video)` adding the `process-video` job and the payload shape defined in the Events/Messages spec
- Apply `attempts` from `VIDEO_PROCESSING_MAX_ATTEMPTS` with exponential backoff, and set `removeOnComplete` / `removeOnFail` to bounded counts so a busy queue does not grow without limit
- Call `enqueueProcessing` from the completion path **after** the database write commits, so a failed commit never leaves a job pointing at a row that does not exist — the mitigation for BullMQ/PostgreSQL being two systems (TD-01)
- Call `app.enableShutdownHooks()` in `src/main.ts` — without it SIGTERM does not drain in-flight jobs, which is a verified BullMQ requirement

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos-queue.service.spec.ts` | Unit | the job name and payload shape, and that the retry count and backoff come from the filesystem config |
| `src/videos/videos-queue.integration-spec.ts` | Integration | against the real Redis: a job appears in the `video-processing` queue with the expected data and options; the queue is drained and obliterated between tests |

**Dependencies:** SI-03.6

**Acceptance criteria:**

- Completing an upload enqueues exactly one `process-video` job carrying the video's ids, storage key and content type
- No job is enqueued when the database write fails — the failure surfaces to the caller and the queue stays empty
- The job is configured with the configured attempt count and exponential backoff, and with bounded completion/failure retention
- `app.enableShutdownHooks()` is in place, so a SIGTERM lets an in-flight job finish before the process exits
- The queue integration suite leaves the queue empty, so it can run repeatedly without cross-contamination

---

### SI-03.8 — Video Worker Runtime and Processing Pipeline

**Description:** Build the second application root TD-03 requires (DG-2) and the processing pipeline itself: probe the real video with `ffprobe`, extract a thumbnail frame with `ffmpeg`, upload the thumbnail, persist the metadata, and drive the status through TD-09's lifecycle — including a bounded, terminal failure path.

**Technical actions:**

- Create `src/worker/main.ts` — `NestFactory.createApplicationContext(WorkerModule)` followed by `enableShutdownHooks()`, with no HTTP server, and a `src/worker/worker.module.ts` importing the same config and `TypeOrmModule` wiring as `AppModule` plus the videos feature module, so the worker shares the API's entities, repositories and conventions instead of forking them
- Create `src/videos/processing/metadata-extractor.ts` (`spawn('ffprobe', ['-v','quiet','-print_format','json','-show_format','-show_streams', file])`) parsing the string-typed JSON with `format.duration` as the authoritative duration and `streams[].width/height/codec_name` for the video stream, tolerating `N/A` and the `0/0` frame-rate rational
- Create `src/videos/processing/thumbnail-generator.ts` — `spawn('ffmpeg', ['-y','-ss', t, '-i', file, '-frames:v','1','-vf','scale=1280:-2','-q:v', q, '-update','1', out])` with the TD-05 target (`clamp(duration * 0.1, 1s, 10s)` then clamped to `duration - 0.1`), a `-ss 0` retry, and a zero-byte check — seeking past the end otherwise yields an empty file that ffmpeg still reports as success
- Create `src/videos/processing/video-processing.processor.ts` — `@Processor(<VIDEO_QUEUE_NAME>)` extending `WorkerHost`, dispatching on `job.name`: verify the row is still `draft`, flip to `processing`, download the original to a temporary file, extract metadata, generate and upload the thumbnail, then flip to `ready` with `processed_at`; on a thrown error let BullMQ retry, and when the attempt budget is exhausted set `error` with a redacted failure reason
- Add `nestjs-project/Dockerfile.worker` (the same `node:25.6.0-slim` base plus `apt-get install --no-install-recommends ffmpeg`, measured at +603MB), a `start:worker` npm script, and the `video-worker` service in `compose.yaml` — a real long-running consumer (`command: npm run start:worker`, the repo bind-mounted, depending on `db`, `redis` and `storage` being healthy, with a restart policy), not a `tail -f` placeholder
- Add the same `ffmpeg` install to `nestjs-project/Dockerfile.dev`. Reason: the phase's integration tests exercise the **real** ffmpeg path (probing a real fixture and extracting a real thumbnail), and the project's documented test command runs every suite in the `nestjs-api` container — which today ships without ffmpeg. Without it, the only ways to test the pipeline would be mocking the binaries (forbidden by the testing guide) or running the tests in a container the Definition of Done command does not cover. The cost is a heavier dev image; the gain is that `npm test` exercises the same code path the worker runs in production

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/processing/metadata-extractor.integration-spec.ts` | Integration | `ffprobe` against a real fixture returns duration, width, height and the video codec; string values are parsed and `N/A`-style values are handled |
| `src/videos/processing/thumbnail-generator.integration-spec.ts` | Integration | a non-zero JPEG is produced from a real fixture; a target beyond the duration is clamped instead of producing an empty file; the `-ss 0` fallback is exercised |
| `src/videos/processing/video-processing.integration-spec.ts` | Integration | a submitted job flips the row `draft → processing → ready`, persists metadata, writes the thumbnail object to the real storage, and sets `thumbnail_key`; a fixture that is not decodable video ends in `error` with a redacted message after the configured attempts; a re-delivered job for a `ready` video is a no-op |
| `src/worker/worker.module.spec.ts` | Unit | the worker module compiles and resolves its providers without booting HTTP |

**Dependencies:** SI-03.3, SI-03.5, SI-03.7

**Acceptance criteria:**

- `docker compose up -d` starts the worker container alongside the API, and the worker consumes from the same queue the API publishes to
- A real video fixture submitted as a job ends with `status: ready`, a populated `duration_seconds`, a populated `metadata` (width, height, codec, size) and a `thumbnail_key` that resolves to a real object in storage
- Processing is never done in the API process — the API only writes the draft and enqueues
- A file that is not decodable video ends with `status: error` and a redacted failure message, after exactly the configured number of attempts, and a stored `error_message` never leaks a filesystem path or raw stderr
- A job redelivered for an already-`ready` video does not corrupt the row or duplicate the thumbnail
- SIGTERM during a job lets it finish (shutdown hooks are enabled in both roots)
- `npx tsc --noEmit` exits with code 0 and `npm run lint` passes with the worker sources included

---

### SI-03.9 — Streaming, Download and Thumbnail Delivery

**Description:** Serve the stored media: byte-range streaming (TD-07), a download that delegates the transfer while keeping authorization (TD-08), and the thumbnail, which lives in the same private bucket (TD-11).

**Technical actions:**

- `GET /videos/:id/stream` — reads the caller's `Range` header, forwards it to `getObjectRange`, copies `Content-Range`, `Content-Length`, `Accept-Ranges` and `Content-Type` onto the response and returns a `StreamableFile`; headers are set before the body starts and the storage stream is destroyed when the client disconnects, since a failure after the first byte cannot reach the exception filters
- `GET /videos/:id/download` — authorizes the caller, then answers `302` to a short-lived presigned URL carrying `response-content-disposition=attachment` with the video's title as the filename
- `GET /videos/:id/thumbnail` — serves the generated thumbnail from storage through a short presigned URL, since thumbnails are objects in the same private bucket
- Encode the authorization rule from the Authorization Matrix: a video in `ready` is readable anonymously, a video in any other status requires ownership and is reported as not found to everyone else — so drafts stay private while finished videos are watchable, which is what Fase 05's viewer will build on
- Apply the same ownership resolution the handshake uses, so the streaming path cannot bypass the channel check

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/video-streaming.e2e-spec.ts` | E2E | a ranged request answers 206 with a correct `Content-Range` and exactly the requested byte count; a request without a range answers 200 with the full length; `Accept-Ranges: bytes` is present; an anonymous caller can stream a `ready` video; an anonymous caller receives 404 for a draft; download answers 302 with a `Location` carrying the attachment disposition; the thumbnail route serves an image for a `ready` video |

**Dependencies:** SI-03.6, SI-03.8

**Acceptance criteria:**

- `GET /videos/:id/stream` with a `Range` header returns `206` and the requested byte window, and the client can seek without downloading the whole file — the phase's streaming requirement
- The same route without a `Range` header returns `200` with the object's full length, and `Accept-Ranges: bytes` is advertised
- `GET /videos/:id/download` returns `302` to a presigned location whose filename is the video's title, and the caller's authorization is checked before the redirect is issued
- `GET /videos/:id/thumbnail` returns the generated thumbnail for a `ready` video
- A video that is not `ready` is never served anonymously: an unauthenticated request receives 404 rather than the file or a 403 that confirms existence
- A request for a video owned by another channel is reported as not found
- A client disconnecting mid-stream does not leave the storage connection open — the suite asserts the process still terminates cleanly

---

### SI-03.10 — Suite Isolation for the Shared Queue and Storage State

**Description:** Close DG-3: the integration and e2e suites share one database and clean only their own tables, and this phase adds two more pieces of shared state — a Redis queue and an object bucket. Without explicit isolation, a leftover job or object makes repeated runs order-dependent.

**Technical actions:**

- Add `src/test/queue-isolation.ts` exposing `drainVideoQueue()` / `obliterateVideoQueue()` over the `video-processing` queue, and `enqueueTestJob(payload, jobId?)` that stamps a namespaced job id so a suite can assert on its own job and never consumes another suite's work
- Add `src/test/storage-isolation.ts` exposing a per-suite key prefix and `cleanupSuiteObjects(prefix)` that deletes only objects under that prefix, plus `ensureBucket()`
- Adopt both helpers in the suites that touch the queue or the storage — the storage adapter, queue producer and worker suites — calling cleanup in `beforeEach` / `afterAll` alongside the existing database cleanup
- Document the isolation contract in `nestjs-project/CLAUDE.md`'s testing section so later phases extend it rather than invent a parallel mechanism

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/test/queue-isolation.integration-spec.ts` | Integration | the helper leaves the queue empty, and a namespaced job id is retrievable without touching another suite's jobs |
| `src/test/storage-isolation.integration-spec.ts` | Integration | cleanup removes objects under the given prefix and leaves other prefixes untouched |

**Dependencies:** SI-03.5, SI-03.7

**Acceptance criteria:**

- The full suite passes twice in a row with no cross-suite contamination from a leftover job or object
- A suite that enqueues a job can assert on exactly that job, and no suite ever processes another suite's job
- Storage cleanup removes only the suite's own prefix, proving a real video object is not deleted by a test run
- The isolation helpers are the single documented mechanism — no suite invents its own drain or cleanup

---

### SI-03.11 — OpenAPI Artifact Regeneration and Mirroring

**Description:** Close DG-4: this phase adds endpoints, but `src/metadata.ts` is generated by the Swagger CLI plugin and `nestjs-project/openapi.json` is a committed artifact that a repo-root script mirrors into the frontend, where a CI freshness check asserts no drift.

**Technical actions:**

- Rebuild the project and confirm the new DTOs reach the exported document. Note (verified during implementation): `src/metadata.ts` is a **deliberate stub** in this project and the build does not rewrite it — the `@nestjs/swagger` plugin runs through its tsc AST transformer and injects `_OPENAPI_METADATA_FACTORY` into the compiled DTO classes instead of emitting a separate file. The check is therefore that the exported document carries the new schemas, not that a file changed
- Run `npm run openapi:export` inside the container to rewrite `nestjs-project/openapi.json` from the live document
- Run the repo-root `scripts/sync-openapi.sh` on the host so `next-frontend/openapi.json` matches, keeping the frontend's freshness check satisfiable
- Extend `src/openapi-export.integration-spec.ts` with assertions over the new `/videos` operations so the artifact cannot silently regress in a later phase

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/openapi-export.integration-spec.ts` | Integration | the exported document contains the videos paths, each operation has a non-empty summary, the protected ones require the access-token scheme, and every documented error response references the shared error envelope |

**Dependencies:** SI-03.6, SI-03.9

**Acceptance criteria:**

- The exported document carries the phase's DTO schemas (`CreateVideoDto`, `SignPartsDto`, `CompleteUploadDto`) and no new operation is missing from it — the metadata travels with the compiled DTO classes, not through `src/metadata.ts`
- `nestjs-project/openapi.json` contains all five-plus video operations with summaries, tags and documented error responses
- `next-frontend/openapi.json` is byte-identical to the backend artifact after the sync script runs
- The export integration suite fails if a videos operation loses its summary or its security requirement, so drift is caught by the suite rather than by the frontend pipeline

---

### SI-03.12 — Documentation for the Videos Capability

**Description:** Reflect the real post-phase state in the two agent instruction files, so no document describes a file or behaviour that does not exist.

**Technical actions:**

- Update `nestjs-project/CLAUDE.md` — the service list (adds object storage, Redis and the video worker), a videos section covering the module layout, the endpoints and the queue/worker split, the worker commands (`start:worker`, worker container), the test-isolation contract from SI-03.10, and the `--forceExit` rationale from SI-03.1
- Update the repository-root `CLAUDE.md` — replace the `Message Queue (TBD)` and planned-object-storage entries with the decided components, and describe the `videos` module, its endpoints and the status lifecycle
- Update `nestjs-project/README.md` — how to bring the phase's infrastructure up, the upload → process → stream flow end to end, and the new endpoints with example calls

**Tests:**

_(empty — documentation only; the acceptance criteria are coherence with the code)_

**Dependencies:** SI-03.11

**Acceptance criteria:**

- Every file path, endpoint, environment variable and command named in `nestjs-project/CLAUDE.md` exists
- The root `CLAUDE.md` no longer labels the queue or the object storage as `TBD`, and its container list matches `compose.yaml`
- `nestjs-project/README.md` documents how to exercise the phase end to end, and the described flow matches what the tests exercise
- No document claims a capability this phase did not deliver (video editing, visibility, viewer page — all deferred to Fases 04 and 05)

---

### SI-03.13 — Throttling Policy for the Media Delivery Routes

**Description:** Identified during implementation, not planned. `ThrottlerGuard` is registered as a global `APP_GUARD` from `AuthModule` with a ten-requests-per-sixty-seconds default, and the only exemption in the codebase is `@SkipThrottle()` on `AppController` — the root route. That policy was written for auth endpoints, but as a global guard it applies to every route, and this phase adds media-delivery routes where a video player (and a list of thumbnails, which Fase 04 will render) legitimately issues far more than ten requests per minute. Left as-is, playback and thumbnail grids get throttled in production. The e2e suites pass only because they clear the throttler storage between tests, so a green suite does **not** prove the policy is right — that is exactly why this needs its own step and its own proof.

**Technical actions:**

- Exempt the media delivery routes (`GET /videos/:id/stream`, `GET /videos/:id/download`, `GET /videos/:id/thumbnail`) from the global throttle, with a comment recording why: high-volume, repeatable, read-only delivery against an auth-oriented limit
- Leave every other route under the global default — including the upload handshake and the auth endpoints — so the change is deliberately narrow rather than a global disable
- Extend `test/video-streaming.e2e-spec.ts` with a case that issues more than the default limit of range requests to the stream route **without clearing the throttler storage**, asserting none is answered 429, and a companion assertion that an auth endpoint under the same storage still throttles

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/video-streaming.e2e-spec.ts` | E2E | more than ten rapid range requests to the stream route all succeed with the throttler storage intentionally untouched, while an auth endpoint still returns 429 under the same conditions |

**Dependencies:** SI-03.9

**Acceptance criteria:**

- More than the default limit (ten) of range requests to `GET /videos/:id/stream` within one minute, with the throttler storage deliberately not cleared, are all answered 200/206 — no 429
- The thumbnail route behaves the same way under the same conditions
- An auth endpoint still returns 429 after its limit with the same storage state, proving the exemption is scoped and not a global disable
- No other route's behaviour changes: the upload handshake keeps the global default
- The reason for the exemption is recorded in the artifacts, so a later reader does not read it as an accidental policy hole

---


## Technical Specifications

### Data Model

#### Video

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | Surrogate key, never exposed in a URL |
| channel_id | uuid | FK → channels.id, not null | Owning channel; the video's `user` is resolved through it |
| public_id | varchar(24) | unique, not null | TD-06 identifier; URL-safe, generated with `cuid2` and retried on a unique violation |
| title | varchar(200) | not null | Set at draft creation from the request body; the API contract requires it (1-200 chars), so it is never derived from the filename |
| status | enum | not null, default `draft` | Values: `draft`, `processing`, `ready`, `error` (TD-09) |
| storage_key | varchar(255) | nullable | Key of the original object; null only before the multipart upload is created |
| multipart_upload_id | varchar(255) | nullable | Storage upload id; cleared once the upload completes or aborts |
| upload_part_size | integer | nullable | Bytes per part, echoed to the client so it can chunk consistently |
| size_bytes | bigint | nullable | Declared total size; validated against the 10GB cap at draft creation |
| content_type | varchar(100) | nullable | Declared and allowlist-validated content type |
| thumbnail_key | varchar(255) | nullable | Key of the generated thumbnail; set by the worker |
| duration_seconds | numeric(10,3) | nullable | From `format.duration`; null until processed |
| metadata | jsonb | nullable | `{ width, height, codec_name, bit_rate, size, format_name, nb_streams }` |
| error_message | text | nullable | Redacted terminal failure reason; only set together with `status = error` |
| processed_at | timestamptz | nullable | Set when the worker finishes successfully |
| created_at | timestamp | not null, auto-generated | `@CreateDateColumn` |
| updated_at | timestamp | not null, auto-generated | `@UpdateDateColumn` |

**Relations:** Video → Channel (many-to-one, owning side via `channel_id`)
**Indexes:** `(public_id)` — unique; `(channel_id)`; `(status)`

**Status transitions** (TD-09): `draft → processing` on job pickup, `processing → ready` on success, `processing → error` when the attempt budget is exhausted. No transition leaves `ready` or `error` — re-processing a `ready` video is a no-op, and a video in `error` is terminal for this phase.

**Storage keys** (TD-11): both media types live in one private bucket, under a per-video prefix derived from the public id — the original at `videos/{public_id}/original` and the thumbnail at `videos/{public_id}/thumbnail.jpg`.

### API Contracts

#### POST /videos (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- title: string, required — 1 to 200 characters
- filename: string, required — the client's original filename, used to derive a title when one is not supplied
- content_type: string, required — must be one of the configured allowlist
- size_bytes: integer, required — the file's total size; rejected above the configured cap

**Response 201:**
- id: string (uuid)
- public_id: string
- status: string (`draft`)
- upload: object — `{ upload_id, bucket, key, part_size, part_count, expires_at }`

**Error responses:**
- 401: when the access token is missing or invalid
- 413 VIDEO_TOO_LARGE: when `size_bytes` exceeds the configured maximum
- 415 UNSUPPORTED_MEDIA_TYPE: when `content_type` is outside the configured allowlist
- 404 CHANNEL_NOT_FOUND: when the caller has no channel to own the video
- 400 validation error: when the request body fails schema validation

---

#### POST /videos/:id/upload/parts (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- part_numbers: integer[], required — at least one, each within the video's part count

**Response 200:**
- parts: array of `{ part_number: integer, url: string, expires_at: string (ISO-8601) }` — one presigned URL per requested part

**Error responses:**
- 401: when the access token is missing or invalid
- 404 VIDEO_NOT_FOUND: when the id is unknown or owned by another channel
- 409 VIDEO_UPLOAD_STATE_CONFLICT: when the video is no longer `draft` (the upload completed, aborted, or is already processing)
- 400 validation error: when `part_numbers` is empty, the wrong shape, or beyond the part count

---

#### POST /videos/:id/upload/complete (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- parts: array of `{ part_number: integer, etag: string }`, required — the ETags the client collected from the part uploads

**Response 202:**
- id: string (uuid)
- public_id: string
- status: string (`draft` — the worker is the only writer that moves it to `processing`)

**Error responses:**
- 401: when the access token is missing or invalid
- 404 VIDEO_NOT_FOUND: when the id is unknown or owned by another channel
- 409 VIDEO_UPLOAD_STATE_CONFLICT: when the video is no longer `draft`
- 409 VIDEO_UPLOAD_INCOMPLETE: when the submitted part list does not match the parts the storage holds
- 400 validation error: when `parts` is empty or malformed

---

#### DELETE /videos/:id/upload (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>

**Response 204:** No content.

**Error responses:**
- 401: when the access token is missing or invalid
- 404 VIDEO_NOT_FOUND: when the id is unknown or owned by another channel
- 409 VIDEO_UPLOAD_STATE_CONFLICT: when the video is no longer `draft`

---

#### GET /videos/:id (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- id: string (uuid)
- public_id: string
- title: string
- status: string (`draft` | `processing` | `ready` | `error`)
- duration_seconds: number | null
- metadata: object | null
- thumbnail_key_present: boolean
- error_message: string | null — redacted, and only present when `status` is `error`
- created_at: string (ISO-8601)

**Error responses:**
- 401: when the access token is missing or invalid
- 404 VIDEO_NOT_FOUND: when the id is unknown or owned by another channel

---

#### GET /videos/:id/stream (SI-03.9)

**Request headers:**
- Range: bytes=<start>-<end>, optional — the byte window to return

**Response 200:** the full object, with `Accept-Ranges: bytes`, `Content-Type` and `Content-Length`.

**Response 206:** the requested byte window, with `Content-Range: bytes <start>-<end>/<total>` and `Content-Length` matching the window.

**Error responses:**
- 404 VIDEO_NOT_FOUND: when the id is unknown, owned by another channel, or the video is not `ready` and the caller is anonymous

---

#### GET /videos/:id/download (SI-03.9)

**Request headers:**
- Authorization: Bearer <access_token>

**Response 302:** `Location` set to a short-lived presigned URL carrying `response-content-disposition=attachment` with the video's title as the filename.

**Error responses:**
- 401: when the access token is missing or invalid
- 404 VIDEO_NOT_FOUND: when the id is unknown, owned by another channel, or the video is not `ready`

---

#### GET /videos/:id/thumbnail (SI-03.9)

**Response 302:** `Location` set to a short-lived presigned URL for the thumbnail object.

**Error responses:**
- 404 VIDEO_NOT_FOUND: when the id is unknown, the thumbnail does not exist yet, or the video is not `ready` and the caller is anonymous

---

#### Validation Rules — Video Creation

| Field | Rule | Error message |
|-------|------|---------------|
| title | 1 to 200 characters, non-empty | title must be longer than or equal to 1 character |
| filename | 1 to 255 characters, non-empty | filename must be a string |
| content_type | must be present in `VIDEO_ALLOWED_CONTENT_TYPES` | unsupported media type |
| size_bytes | integer, 1 ≤ value ≤ `VIDEO_MAX_SIZE_BYTES` | video exceeds the maximum allowed size |
| part_numbers | array of integers, ≥1, each ≤ part count | each part number must be a positive integer |
| parts | non-empty array of `{ part_number, etag }` | parts must not be empty |

The configured allowlist ships as the common video container types (`video/mp4`, `video/quicktime`, `video/x-matroska`, `video/webm`, `video/x-msvideo`, `video/mpeg`), and it is a single configured value rather than a list duplicated in code.

### Authorization Matrix

| Endpoint | Anonymous | Authenticated | Owner |
|----------|-----------|---------------|-------|
| POST /videos | ✗ | ✗ | ✓ |
| POST /videos/:id/upload/parts | ✗ | ✗ | ✓ |
| POST /videos/:id/upload/complete | ✗ | ✗ | ✓ |
| DELETE /videos/:id/upload | ✗ | ✗ | ✓ |
| GET /videos/:id | ✗ | ✗ | ✓ |
| GET /videos/:id/stream | ✓ (status = `ready`) | ✓ (status = `ready`) | ✓ |
| GET /videos/:id/download | ✗ | ✗ | ✓ (status = `ready`) |
| GET /videos/:id/thumbnail | ✓ (status = `ready`) | ✓ (status = `ready`) | ✓ |

Notes:
- Ownership means the video's `channel_id` equals the channel resolved from the caller's identity; a non-owner is answered with `VIDEO_NOT_FOUND` (404) rather than a 403, so the endpoint does not confirm the existence of another channel's video.
- Streaming and thumbnail delivery are readable anonymously **only** for a video in `ready`. A `draft`, `processing` or `error` video is never readable by an anonymous caller, which keeps in-flight uploads private before Fase 04 introduces explicit visibility.
- Anonymous playback of finished videos is deliberate: the project's stated behaviour is that anyone can watch without an account, and `docs/project-plan.md` delivers the viewer page in Fase 05. Fase 04 refines this with unlisted visibility.
- Download requires authentication in this phase, because "download do vídeo pelo usuário" is a user-facing action; extending it to anonymous callers is a Fase 05 decision.

### Error Catalog

**Error response format:** (inherited from Fase 02 and unchanged)
```
{ statusCode: number, error: string, message: string }
```
The `error` field carries the domain error code. For validation errors, `error` is `"VALIDATION_ERROR"` and `message` is an array of field-level strings.

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| VIDEO_TOO_LARGE | 413 | Video exceeds the maximum allowed size | POST /videos where `size_bytes` exceeds `VIDEO_MAX_SIZE_BYTES` |
| UNSUPPORTED_MEDIA_TYPE | 415 | Unsupported media type | POST /videos where `content_type` is outside `VIDEO_ALLOWED_CONTENT_TYPES` |
| CHANNEL_NOT_FOUND | 404 | Channel not found | A video endpoint called by a user who has no channel to own the video (every user gets one at registration, so this is an edge case) |
| VIDEO_NOT_FOUND | 404 | Video not found | Any video endpoint with an unknown id, a video owned by another channel, or — for anonymous callers on stream/thumbnail — a video that is not `ready` |
| VIDEO_UPLOAD_STATE_CONFLICT | 409 | Upload is no longer in progress | A handshake step called on a video whose status is not `draft` |
| VIDEO_UPLOAD_INCOMPLETE | 409 | Upload is incomplete | POST /videos/:id/upload/complete where the submitted parts do not match what the storage holds |
| STORAGE_OBJECT_NOT_FOUND | 404 | Storage object not found | A storage operation referenced an upload or object that does not exist — an aborted or expired multipart upload, or an unknown upload id; distinct from STORAGE_ERROR so an obsolete client call is not answered as a server outage |
| STORAGE_ERROR | 503 | Object storage is unavailable | A storage operation fails or is rejected; the raw SDK error and credentials are never surfaced |
| (no code) | — | — | Processing failures are **not** HTTP errors: they surface as `status: error` plus a redacted `error_message` on the video row, and are read through GET /videos/:id |

### Events/Messages

#### process-video

**Payload:**

```json
{
  "videoId": "uuid",
  "publicId": "string",
  "channelId": "uuid",
  "storageKey": "videos/{publicId}/original",
  "contentType": "video/mp4",
  "sizeBytes": 1073741824
}
```

**Producer:** `VideosQueueService` — `enqueueProcessing` (per `phase-03-videos/TD-01`, called from the upload-completion path in SI-03.7)
**Consumer:** `VideoProcessingProcessor` — `@Processor('video-processing')` extending `WorkerHost` (per `phase-03-videos/TD-03`, SI-03.8)
**Trigger:** the upload completion succeeds and the draft row is committed; no job is published if the database write fails
**Delivery semantics:** at-least-once, with the configured attempt count and exponential backoff; a job that exhausts its attempts drives the row to `error` (per `phase-03-videos/TD-09`)

The attempt count is deliberately **not** in the payload: BullMQ tracks it on the job itself (`attemptsMade`), and copying it into the message would create a second, drifting source of the same fact.

**Queue name:** `video-processing` (configured through `VIDEO_QUEUE_NAME`). **Job name:** `process-video`. The payload carries only identifiers and the storage key — the worker reads the row for everything else, so the message never becomes a second, drifting copy of the data model.

## Dependency Map

```
SI-03.1 (no deps — inherited-suite corrections, independent of the phase chain)

SI-03.2 (no deps)
└── SI-03.4
    └── SI-03.6
        ├── SI-03.7
        │   └── SI-03.8
        └── SI-03.9

SI-03.3 (no deps — Compose infrastructure)
├── SI-03.5
│   └── SI-03.6
└── SI-03.8

SI-03.7 + SI-03.5
└── SI-03.10

SI-03.6 + SI-03.9
└── SI-03.11
    └── SI-03.12

SI-03.9 (correction, discovered during implementation)
└── SI-03.13
```

Linearized implementation order: SI-03.1 → SI-03.2, SI-03.3 (parallel) → SI-03.4 → SI-03.5 → SI-03.6 → SI-03.7 → SI-03.8 → SI-03.9 → SI-03.10 → SI-03.11 → SI-03.12 → SI-03.13 (correction, independent of the doc step)

SI-03.1 is independent of the chain: it fixes the inherited suite before any new code lands, so every later SI runs against a harness that actually terminates. SI-03.12 is last because it documents the state the other SIs produced.

## Deliverables

- [ ] Presigned S3 multipart upload for files up to 10GB — no payload bytes ever traverse the API
- [ ] Automatic pre-registration of the video as a draft when the upload starts, with the multipart upload id and the declared size/cap validation
- [ ] Object storage service in Docker Compose, exercised for real by the integration suites
- [ ] Redis-backed job queue in Docker Compose, configured with `maxmemory-policy noeviction`
- [ ] Separate video worker container consuming the queue, sharing the API's entities and conventions
- [ ] Automatic metadata extraction (duration, dimensions, codec, size) from the uploaded file via `ffprobe`
- [ ] Automatic thumbnail generation from a frame of the video via `ffmpeg`, uploaded to storage
- [ ] Unique, conflict-free short public identifier per video, distinct from the internal UUID
- [ ] Streaming with byte-range requests answering `206 Partial Content`, without requiring a full download
- [ ] Video download by the user, delegated to a presigned URL with an attachment filename
- [ ] Thumbnail delivery for `ready` videos
- [ ] Video status lifecycle `draft → processing → ready | error` reflected in the database, with bounded retries and a redacted failure reason
- [ ] Migration creating the `videos` table with the channel foreign key, the status enum and the indexes
- [ ] `nestjs-project/compose.yaml` brings up `db`, `mailpit`, `storage`, `redis`, `nestjs-api` and `video-worker`
- [ ] Unit, integration and e2e tests green, including the real storage and real queue paths
- [ ] The full suite terminates on its own (`npm test` and `npm run test:e2e` both exit 0, 144 + 52 inherited tests plus this phase's)
- [ ] `npx tsc --noEmit` exits with code 0 and `npm run lint` passes
- [ ] `nestjs-project/openapi.json` regenerated and mirrored into `next-frontend/` by the repo-root sync script
- [ ] `nestjs-project/CLAUDE.md`, the root `CLAUDE.md` and `nestjs-project/README.md` describe the videos capability, the queue/worker split and the storage layout as they actually are
