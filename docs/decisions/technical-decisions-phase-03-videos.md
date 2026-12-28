---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-28
scope_description: "Backend of Phase 03 (upload and video processing): object storage (S3-compatible), background job queue, FFmpeg worker, 10GB presigned-multipart upload, unique video URL, range streaming, download, and the video status lifecycle."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that owns every decision here: the `videos` module, the object-storage adapter, the queue producer/consumer, the video worker, the migration, and the Docker Compose services (storage, queue, worker) that back the phase.
- `next-frontend/` — no open decision in this document. The video upload/viewer screens are explicitly out of scope for this phase (project-plan.md assigns the player to Fase 05 and the channel management UI to Fase 04). Two decisions below are nevertheless marked `Cross-layer` (TD-02, TD-06, TD-07) because they fix the *contract* the future frontend must consume (upload handshake and public URL shape); they are decided once, here, per the cross-layer rule.

**Note on Phase 03's own open question.** `docs/project-plan.md` deliberately leaves the queue technology unspecified, and `docs/diagrams/software-arch.mermaid` labels it `Message Queue (TBD)`. TD-01 resolves it. The object storage was *not* open — the diagram already fixes `Object Storage (S3 or MinIO)` — but TD-10 has to resolve a constraint that did not exist when the diagram was drawn: the MinIO images are no longer anonymously pullable and the MinIO repository is archived (see TD-10).

---

## TD-01: Background Job Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The phase needs an asynchronous hand-off between "upload finished" and "process the video" — a job queue that decouples the API's request/response cycle from a long FFmpeg process, with retries on failure. `docs/project-plan.md` leaves the technology open and the architecture diagram shows the queue as `TBD`. The chosen broker becomes a new long-lived service in `compose.yaml` and a new runtime dependency of both the API and the worker, so this is the phase's central stack decision.

**Options:**

### Option A: BullMQ on Redis (`@nestjs/bullmq` + `bullmq` + `ioredis`)
- Redis-backed job queue with a first-party NestJS integration (`@nestjs/bullmq`, currently `12.1.0`, which declares `@nestjs/common: ^11.0.0` support and `bullmq: ^6.0.0`). Producers `queue.add()`, consumers extend `WorkerHost` with `@Processor`.
- **Pros:** First-party NestJS module maintained by the Nest team, so DI, module wiring and graceful shutdown come built in. Native retries with fixed/exponential backoff and a dead-letter state — exactly what "processing can fail" needs. Supports delayed jobs, concurrency and job progress, which keeps a "retry this video" feature cheap later. BullMQ 6 auto-sets `maxRetriesPerRequest = null` for blocking workers, so the classic Redis-worker footgun is handled by the library.
- **Cons:** Adds a second stateful service (Redis) to Compose and to operations. Jobs live outside PostgreSQL, so enqueueing a job and committing the `videos` row cannot share one transaction (dual-write risk). The library's own docs have no testing page (docs.bullmq.io/guide/testing is a 404), so integration tests must use the raw `Queue`/`Worker`/`QueueEvents` API.

### Option B: RabbitMQ via `@nestjs/microservices`
- Use Nest's microservices transport with an AMQP broker: `ClientProxy.emit()` on the API side, `@MessagePattern` consumer on the worker side.
- **Pros:** Mature broker with real routing, exchanges and per-message acknowledgements. Nest-native `@nestjs/microservices` transport already exists (no new abstraction to learn). Durable queues survive broker restarts better than an in-memory-first Redis.
- **Cons:** Heaviest operational footprint of the three options for a single job type. AMQP ack/requeue semantics must be wired by hand; the Nest transport gives no retry/backoff policy out of the box (you re-implement what BullMQ ships). `@nestjs/microservices` is designed for service-to-service RPC, so using it for a single internal worker adds ceremony without benefit.

### Option C: pg-boss (PostgreSQL-backed queue)
- Queue tables inside the PostgreSQL database the project already runs; jobs are inserted with `boss.send()` and consumed by a polling worker. No new broker service at all.
- **Pros:** Zero new infrastructure — reuses `db`, so Compose gains no stateful service. Enqueue can join the same transaction that creates the video draft, removing the dual-write problem entirely. Operationally identical in dev and prod.
- **Cons:** Polling a relational table has lower throughput and higher write amplification than Redis; the project would be building its async backbone on its primary OLTP database. Much smaller ecosystem and no first-party NestJS module, so all provider/DI wiring is custom. Locks the job schema to this project's database across environments.

**Recommendation:** **Option A (BullMQ on Redis)** — the phase needs retries with backoff, concurrency control and a worker that can be scaled independently, and `@nestjs/bullmq` delivers all three with first-party NestJS wiring (verified: `12.1.0` supports `@nestjs/common: ^11.0.0` and `bullmq: ^6.0.0`). The dual-write downside is real but manageable: the draft row is committed first and the job is enqueued only after commit, and the consumer treats "row not found" as a terminal job error rather than a silent success. Option C is the honest runner-up — it wins on infrastructure simplicity, and if the only job type in the project ever stays "process one video", it would be the cheaper choice.

**Decision:** A (BullMQ on Redis)
**Libraries:** `@nestjs/bullmq@^12.1.0`, `bullmq@^6.9.3`, `ioredis@^6.2.0`

---

## TD-02: 10GB Upload Strategy

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Serviço de armazenamento de arquivos (vídeos e thumbnails)"

**Context:** `docs/project-plan.md` requires 10GB uploads "sem impacto na performance" and `## 4. Pontos de Atenção` adds that the upload must "permita retomar em caso de falha de conexão" — resumability is an explicit requirement, not a nicety. `technical-decisions-next-frontend-config-base.md` already flagged the direction: "For large payloads (videos, Phase 03+), object storage URLs will need a separate mechanism anyway (presigned URLs from object storage, NOT the backend URL)". This is Cross-layer because the browser of a future phase performs the same handshake — the contract is fixed here so the frontend never has to renegotiate it.

**Options:**

### Option A: S3 multipart upload with per-part presigned URLs
- The API creates the draft row, calls `CreateMultipartUpload` server-side, and returns presigned `UploadPart` URLs. The client PUTs parts directly to the object storage and reports back the `ETag` of each part; the API then calls `CompleteMultipartUpload`. Resuming an interrupted transfer = `ListParts` against the storage, which is the source of truth for what already landed.
- **Pros:** The 10GB never traverses the API — only small JSON control messages do, so the API's memory and sockets stay flat regardless of file size. Resumable by construction (S3 tracks parts server-side). Maps 1:1 onto real S3 in production, so the production switch is an endpoint/credential change. Multipart is also the only way to exceed S3's 5GB single-PUT ceiling.
- **Cons:** Most moving pieces for the client: it must chunk the file, upload parts, collect ETags and handle a 10,000-part ceiling (so part size matters — 5 MiB minimum, and 10GB at 5 MiB would need ~2048 parts). `CreateMultipartUpload` returns the `UploadId` in an XML body, so completing the upload must be a server-side call, not a presigned one. Abandoned uploads leave orphaned parts until aborted or expired by a lifecycle rule.

### Option B: Single presigned PUT per file
- One presigned `PutObject` URL per video; the client performs a single HTTP PUT of the whole file.
- **Pros:** Simplest possible client contract — one URL, one PUT, no chunk bookkeeping. Trivial to implement and test on the API side.
- **Cons:** S3 rejects single PUTs above 5GB, so a 10GB upload cannot work this way at all — it fails the phase's headline requirement. No resumability: a dropped connection restarts the whole transfer. The client must hold the file as one request body, which browsers handle poorly for multi-gigabyte blobs.

### Option C: Proxy the upload through the API (streaming `multipart/form-data`)
- The client POSTs the file to the API, which streams the request body straight into the object storage while the connection stays open.
- **Pros:** The client contract is a plain form POST — no presigning, no storage credentials, and the API sees every byte so validation and authorization are centralized.
- **Cons:** The API holds the connection and the bandwidth for the entire 10GB, which is precisely the "trave o sistema" failure the phase warns against, and it is listed as an automatic fail in the phase brief ("Passar o arquivo de 10GB pela API de forma que trave o sistema"). No resumability without a separate protocol on top. Horizontal scaling multiplies the bandwidth cost.

**Recommendation:** **Option A (presigned multipart)** — it is the only option that satisfies all three hard constraints at once: no bytes through the API (performance), resumability after a connection failure (an explicit attention point), and the 10GB ceiling (multipart is required above 5GB). Presigning happens per part with the API calling `CreateMultipartUpload` and `CompleteMultipartUpload` server-side, which keeps the storage credentials server-only and means the browser never has to parse the upload-id XML.

**Implementation constraint verified empirically (must be carried into the code, not discovered later):** AWS SDK v3 (`3.1197.0`) enables checksum calculation by default (`requestChecksumCalculation: WHEN_SUPPORTED`). For **presigned** requests the SDK computes the CRC32 over the body available at signing time — an empty body — and bakes it into the signed request, so the storage rejects the real payload with:

```
<Code>BadDigest</Code><Message>The CRC32 you specified did not match the calculated checksum.</Message>
```

This breaks presigned `UploadPart` PUTs specifically (non-presigned `PutObject` passes, because the body is known). The `S3Client` must therefore be constructed with `requestChecksumCalculation: 'WHEN_REQUIRED'` and `responseChecksumValidation: 'WHEN_REQUIRED'`; with that configuration the complete handshake was validated end-to-end against the store chosen in TD-10 (parts uploaded, listed, completed, then read back with `Range`).

**Decision:** A (Presigned S3 multipart upload)
**Libraries:** `@aws-sdk/client-s3@^3.1197.0`, `@aws-sdk/s3-request-presigner@^3.1197.0`

---

## TD-03: Video Worker Runtime

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `docs/diagrams/software-arch.mermaid` already commits to a separate `Video Worker (FFmpeg)` container that `Rel(queue, worker, "Delivers job")` and `Rel(worker, db, "Updates")`. The open question is how that container is built: as a second NestJS application sharing the project's modules, or as something lighter. This determines whether the worker reuses the project's entities, config and repository patterns (CLAUDE.md's single-responsibility and layer rules) or duplicates them.

**Options:**

### Option A: Standalone NestJS application context in its own container
- A second entrypoint (`src/worker/main.ts`) bootstraps `NestFactory.createApplicationContext(AppModuleWorker)` — no HTTP server — so the `@Processor` classes run with full DI: the same `TypeOrmModule`, the same config namespaces, the same entities and repositories as the API. Own Dockerfile with ffmpeg installed; own Compose service.
- **Pros:** Reuses the project's established module/repository/config patterns instead of forking them, so the worker's DB writes obey the same rules as the API's. CPU-bound FFmpeg runs in a separate container, so video processing can never starve the HTTP event loop, and the worker scales independently of the API. Matches the architecture diagram's separate container exactly.
- **Cons:** A second application root to bootstrap, build and test; the image is heavier because it carries ffmpeg (~260–300 MB, verified for `node:25.6.0-slim` + `apt-get install ffmpeg`). Compose gains a long-running service that must be healthchecked and given a restart policy.

### Option B: In-process consumer inside the API
- The API's own module registers the `@Processor`, so HTTP serving and job consumption share one process.
- **Pros:** No second entrypoint, no second image, no extra Compose service — the smallest possible diff and simplest local setup.
- **Cons:** FFmpeg transcoding and frame extraction are CPU- and I/O-heavy and would compete directly with request handling on the same event loop, which contradicts the phase's "sem bloquear o usuário" requirement. It contradicts the architecture diagram, which places the worker outside the API container. Scaling the API would silently scale workers too, making capacity planning impossible.

### Option C: Bare Node worker (no Nest container)
- A plain `bullmq` `Worker` script with no NestJS bootstrap, calling plain functions for storage and DB access.
- **Pros:** Smallest runtime surface and fastest container startup; only the code the worker actually needs is loaded.
- **Cons:** Loses DI, config namespaces and the `forFeature` entity registration, so the worker would either duplicate datasource setup or drift from the API's conventions (violating the project's module and layer rules). Testing it means rebuilding the wiring the project already standardised.

**Recommendation:** **Option A (standalone NestJS context)** — the worker must write to the same `videos` table through the same repository and config conventions the API uses, and the only way to keep those shared without duplicating them is to bootstrap the same modules. The heavier image is the cost of carrying ffmpeg, and it is paid once, in a container whose whole job is CPU-bound media work.

**Decision:** A (Standalone NestJS application context)
**Libraries:** —

---

## TD-04: Video Metadata Extraction

**Scope:** Backend

**Capability:** Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** After the upload completes the worker must derive the video's real properties — duration, dimensions, codecs, bitrate — and persist them. The extraction library choice interacts with how ffmpeg is provisioned in the worker image, and with how the metadata is stored (TD-09's status model and the plan's Data Model depend on the field set).

**Options:**

### Option A: `ffprobe` via `child_process.spawn`, installed by the distro
- The worker image runs `apt-get install --no-install-recommends ffmpeg` (verified: `node:25.6.0-slim` is bookworm/glibc, so the Debian package works) and the code shells out to `ffprobe -v quiet -print_format json -show_format -show_streams <file>`.
- **Pros:** Direct control over flags and exit codes; the JSON shape is documented and stable (`format.duration`, `streams[].width/height/codec_name`, all as strings). Debian ships a current ffmpeg (5.1.9 on bookworm) with `ffprobe` and `qt-faststart` included, and arch coverage is native — no per-platform binary pinning. No wrapper dependency to go stale.
- **Cons:** The image grows to roughly 260–300 MB (the ffmpeg binary itself is only ~2 MB; the weight is 184 transitive packages of shared libraries). The worker must parse and sanitise ffprobe's string-typed JSON, including `"N/A"` values and the `"0/0"` frame-rate rational.

### Option B: `fluent-ffmpeg` wrapper
- A fluent API (`ffmpeg(input).ffprobe(cb)`) over the same binaries, historically the most popular Node wrapper.
- **Pros:** Familiar chainable API; abstracts argument construction and offers progress callbacks.
- **Cons:** The project is abandoned — the repository is archived and the README states the library "is no longer maintained and no longer works properly with recent ffmpeg versions", last published 2024-05-19. Building a new phase on a dead dependency contradicts the project's own rule to follow official, current documentation. It also pulls in ancient transitive dependencies (`async@^0.2.9`, `which@^1.1.1`).

### Option C: `ffmpeg-static` / `ffprobe-static` npm binaries
- Ship prebuilt static binaries as npm packages so the image needs no `apt-get`, with `ffprobe-static` (or `ffmpeg-static` for the encode side) providing the path.
- **Pros:** No system packages and no `apt` layer, so the image stays smaller than Option A. Version of the binary is pinned by `package.json`, making builds more reproducible across environments.
- **Cons:** `ffprobe-static` last published 2022-06-17 and is effectively unmaintained. The binaries are glibc-linked, so the choice locks the worker base image to a glibc distro (no Alpine) — removing flexibility rather than adding it. Downloads happen at install time, so builds need network access and are arch-pinned, which is awkward under `buildx --platform`.

**Recommendation:** **Option A (`ffprobe` via `spawn`)** — the project's own rules require following official, current documentation, and the only Node wrapper for this area is archived; calling the tool the distro maintains is the pattern that stays valid longest. Project documents the exact invocation (`-v quiet -print_format json -show_format -show_streams`) and treats every numeric field as a string that must be parsed and defaulted, including the `format.duration` fallback when `streams[].duration` is absent.

**Decision:** A (ffprobe via spawn, distro-installed)
**Libraries:** —

---

## TD-05: Thumbnail Generation Policy

**Scope:** Backend

**Capability:** Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The phase requires a thumbnail generated from a frame of the video itself. This needs a frame-selection policy (which timestamp), an output format and size, and a defined behaviour for degenerate inputs — very short videos are the known trap, because seeking past the end produces an empty output that ffmpeg still reports as a success.

**Options:**

### Option A: Single frame at a proportional offset, with clamping and fallback
- Extract one frame with `ffmpeg -ss <t> -i <video> -frames:v 1 -vf "scale=1280:-2" -q:v 3 -f image2 <out>.jpg` where `t = clamp(duration * 0.1, 1s, 10s)`, clamped again to `max(0, duration - 0.1)`; if the output file is missing or zero bytes, retry at `-ss 0`.
- **Pros:** A proportional offset avoids the black first frame and the typical opening logo, while the clamp guarantees a seek that actually lands inside the media. Seek placed before `-i` is the fast path and is still frame-accurate for a single frame under the default `-accurate_seek`. The zero-byte check converts ffmpeg's "success with no output" trap into a detectable retry. One predictable artifact per video.
- **Cons:** For very short videos the clamped timestamp degenerates toward the first frame, so the thumbnail may still be a title card. A single frame gives no quality choice later — a re-generation is needed to change it. Fixed 1280px width means the storage cost is not tiny for a 16:9 frame.

### Option B: Multiple candidate frames, pick by heuristic
- Extract several frames (early, middle, late) and choose one by an image metric (variance/brightness) before uploading.
- **Pros:** Much better chance of a non-degenerate frame; the heuristic can reject black or blank frames explicitly.
- **Cons:** Multiplies ffmpeg work per video (three or more decodes instead of one), which lengthens the worker job and the phase's processing budget. Needs an image-analysis dependency to score frames, or a hand-rolled pixel heuristic. Adds decision surface for a field (custom thumbnails) that Fase 04 already plans to make user-editable.

### Option C: No generation — only a placeholder
- Serve a static placeholder image until the user uploads a custom thumbnail in Fase 04.
- **Pros:** Removes ffmpeg from the critical path of the phase entirely; the fastest and cheapest option.
- **Cons:** Directly fails the phase capability "Geração automática de thumbnail a partir de um frame do vídeo" and its deliverable list. Leaves the video list and player without a real preview, which is what the phase exists to provide.

**Recommendation:** **Option A (single proportional frame with clamp and fallback)** — it delivers the required capability with exactly one decode per video and closes the known empty-output trap deterministically. Option B is real quality upside but the extra cost is paid on every video to compensate for a case the clamp already handles, and Fase 04 lets the user replace the thumbnail anyway.

**Decision:** A (Single proportional frame, clamped, with fallback)
**Libraries:** —

---

## TD-06: Unique Video Identifier and Public URL Shape

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** `docs/project-plan.md`'s attention points require "uma URL curta e única que nunca conflite com outro vídeo". The identifier is also the storage-key component (TD-11) and the public route segment, so its shape is fixed once for the API, the storage layout and the future player. It is Cross-layer because Fase 05's frontend will construct and link these URLs.

**Options:**

### Option A: Short random public id, separate from the surrogate UUID key
- The table keeps a UUID primary key (the project's existing convention) and gains a distinct short, unique, URL-safe public identifier, generated by a collision-resistant generator and protected by a unique constraint plus a retry on constraint violation.
- **Pros:** A short opaque id keeps URLs tidy and avoids leaking row counts or creation order, unlike an incrementing integer. Separating the internal key from the public id means an id can be rotated later without touching foreign keys or storage keys. URL-safe alphabet and a fixed length make validation a simple regex.
- **Cons:** An extra column and a unique index, plus a generator dependency. Generation must handle the (astronomically unlikely, but real) collision path with a retry, which is a second code path to test. The public id is not human-readable, so nothing about the video is inferable from the link.

### Option B: Derive a slug from the video title
- Build a readable slug from the title (e.g. `my-first-video`) and disambiguate collisions with a suffix.
- **Pros:** Readable and shareable URLs, better for search engines eventually. Familiar pattern from other platforms.
- **Cons:** Titles are user-controlled, so the slug needs normalisation, transliteration and reserved-word handling. Titles are also editable in Fase 04, which forces either a redirect table or a mutable URL — the phase explicitly wants URLs that "nunca conflite", and a mutable slug works against a stable identifier. Collision handling becomes a hot path because generic titles are common.

### Option C: Use the UUID as the public identifier
- Expose the primary key directly in the URL.
- **Pros:** Zero new columns, zero new dependencies, and uniqueness is guaranteed by the primary key.
- **Cons:** A UUID is not "uma URL curta" — it is 36 characters of noise in every link, which is the readability the attention point is asking for. It also exposes the internal surrogate key as a public contract, so it can never be changed without breaking every existing link.

**Recommendation:** **Option A (separate short public id)** — it satisfies the "curta e única" wording in one move, keeps the internal key private and rotatable, and costs one column plus one unique index. The generator must be CommonJS-compatible: the project runs Jest with `ts-jest` under `jest-environment-node` and `nanoid`, `uuid` and `@paralleldrive/cuid2` are all ESM-only in their current majors, so the pinned CommonJS release is what keeps the toolchain unchanged.

**Decision:** A (Separate short public id)
**Libraries:** `@paralleldrive/cuid2@^2.3.1`

---

## TD-07: Video Streaming Strategy

**Scope:** Cross-layer

**Capability:** Reprodução via streaming (sem necessidade de download completo)

**Context:** The phase requires playback to start without downloading the whole file, which means HTTP range requests answered with `206 Partial Content`. `docs/diagrams/software-arch.mermaid` draws `Rel(frontend, storage, "Streams", "HTTPS")` — a direct browser-to-storage edge — but the API must also be able to authorize and serve media for videos that are drafts or unlisted (Fase 04 adds visibility). It is Cross-layer because the player in Fase 05 consumes whatever this decision produces.

**Options:**

### Option A: API proxies the bytes and honours `Range`
- The browser calls a stable public URL on the API; the API forwards the client's `Range` header to `GetObjectCommand`, copies `Content-Range`, `Content-Length`, `Accept-Ranges` and `Content-Type` onto the response, and pipes the object stream back.
- **Pros:** One stable, permanent, authorization-checked URL — the identifier from TD-06, not an expiring signed link. Access rules for drafts/unlisted (Fase 04) can be enforced per request, which is impossible with a URL that the storage validates on its own. Memory stays flat because the body is a stream, and the `206` semantics are exactly the ones the requirement asks for. Matches `Range` handling verified against the SDK: `ContentRange` comes back as `bytes start-end/total` and requests without a `Range` header correctly yield `200` with the full object.
- **Cons:** Every byte the player consumes is billed to the API's bandwidth and its network interface, which is the resource the diagram's direct edge was trying to avoid. Errors committed after the first byte cannot be turned into a JSON error response — the project's exception filters are out of reach once headers are sent, so existence checks must happen before streaming. The stream must always be destroyed on client disconnect or sockets leak.

### Option B: Redirect to a presigned storage URL
- The API answers with a `302` to a short-lived presigned `GetObject` URL, and the browser streams from the storage directly.
- **Pros:** Zero media bytes through the API, which removes the bandwidth objection above and is the cheapest way to serve large video. Ranges still work — `Range` is not among the default signed headers, so the client may send its own. It matches the `frontend → storage` edge already drawn in the architecture diagram.
- **Cons:** The URL expires (presigned SigV4 is capped at one week, with short expiries being the sane choice), so a long playback session or a shared link can fail mid-stream, and expiry is evaluated when the request is made rather than while an in-flight transfer runs. Storage credentials become reachable by the client, and per-request authorization collapses — the storage decides access, so draft/unlisted enforcement has to be baked in beforehand or given up. Every seek may re-hit the API for a fresh URL.

### Option C: Emit a presigned URL in the video detail response
- The `GET /videos/:id` payload carries the storage URL and the player uses it as the media source.
- **Pros:** No redirect hop on the playback path and no extra round trip per seek; the client caches the URL for the session.
- **Cons:** Inherits every expiry and authorization problem of Option B while making them worse — the URL is now stored and cached by the client, so revocation cannot be assumed. Coupling the detail contract to storage credentials means a storage change is a contract change.

**Recommendation:** **Option A (API range proxy)** — the requirement is playback that starts without a full download, and a proxy that forwards `Range` and answers `206` delivers exactly that while keeping one stable, non-expiring, per-request-authorized URL. The bandwidth cost is the price of keeping access control in the API, which Fase 04's draft/unlisted visibility makes non-negotiable; Option B is the right optimization once a CDN or public-read policy exists, and the phase notes it as the future path rather than adopting it now.

**Decision:** A (API range proxy)
**Libraries:** `@aws-sdk/client-s3@^3.1197.0`

---

## TD-08: Video Download

**Scope:** Backend

**Capability:** Download do vídeo pelo usuário

**Context:** The phase requires the user to be able to download the video file. Download differs from streaming in one decisive way: the client wants the entire object in one go with a filename, not a byte range it can seek in, so the trade-off that justified proxying in TD-07 (per-request authorization on a seekable stream) does not apply here.

**Options:**

### Option A: Dedicated endpoint that redirects to a presigned URL with `response-content-disposition`
- `GET /videos/:id/download` authorizes the caller, then answers `302` to a short-lived presigned URL carrying `response-content-disposition=attachment; filename="<title>"`.
- **Pros:** A full-file transfer is pure bandwidth, so keeping it out of the API is a direct capacity win. The browser still receives a proper `Content-Disposition` with a human filename, so the user experience is unaffected. Authorization still happens in the API on every request — only the transfer is delegated, which is a much narrower exposure than TD-07's Option B, because a download is a single non-resumable action rather than a seekable session.
- **Cons:** A second mechanism for media delivery, so the module has both a proxy path and a redirect path to document and test. The storage must be reachable from the client, which in a local Compose setup means the signed URL has to advertise a host the client can resolve — the same host-configuration concern the upload handshake introduces. Expiry applies, so a download started just before expiry and retried after it must re-request the endpoint.

### Option B: Same endpoint as streaming, toggled by `Content-Disposition`
- Reuse the TD-07 proxy endpoint and let a `?download=true` query switch the response to an attachment disposition.
- **Pros:** One endpoint, one code path, one set of headers to get right — the smallest surface in the module. Authorization semantics are identical to streaming, so there is nothing new to reason about.
- **Cons:** Sends entire 10GB files through the API, which is the most expensive version of the operation and the one most likely to be repeated by users. A full transfer through the proxy also holds a stream and a socket for the whole download, so the leak surface of TD-07 applies to the largest possible payload.

### Option C: Proxy the download through the API without a `Content-Disposition` header
- Serve the raw object through an API route with no attachment hint, letting the client decide what to do with it.
- **Pros:** Simplest of all — no query parameter, no presigning, no extra endpoint.
- **Cons:** Without `Content-Disposition: attachment` the browser may play or inline the file instead of downloading it, so it arguably fails the capability. It also inherits Option B's full API-bandwidth cost, making it the worst of both.

**Recommendation:** **Option A (redirect with attachment disposition)** — the download case has none of the per-request authorization pressure that makes proxying worthwhile on the streaming path, so delegating the bytes is the best capacity choice, and the redirect still keeps authorization in the API. Consistency with TD-07 is preserved at the level that matters — the API is still the only authorization authority — while the transfer path differs for a reason.

**Decision:** A (Redirect to presigned URL with attachment disposition)
**Libraries:** `@aws-sdk/s3-request-presigner@^3.1197.0`

---

## TD-09: Video Status Lifecycle and Failure Handling

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The phase requires the video to be pre-registered as a draft when the upload starts, and the plan's status example is `rascunho → processando → pronto/erro`. Because processing runs in a separate process that can fail — bad codec, corrupt file, ffmpeg missing a decoder — the lifecycle has to define both the states and what failure looks like, including how a retry interacts with a partially-written result. This fixes the semantics that TD-02 (upload), TD-03 (worker) and TD-11 (keys) all write against.

**Options:**

### Option A: Four states with a terminal error state, retries bounded, failure message persisted
- One `status` column over `draft | processing | ready | error`. A draft is created before the upload handshake begins, so `draft` covers both "upload in progress" and "upload finished but not yet picked up". The worker flips it to `processing` when it starts, and to `ready` on success. On a thrown error the job retries with exponential backoff up to a small bound (three attempts); when attempts are exhausted the worker sets `error` and persists the failure reason in a dedicated column.
- **Pros:** Exactly the states the plan describes, so nothing has to be explained away. `draft` as the pre-processing state means the upload-progress condition does not need its own enum value — it is `draft` plus an unfinished upload identifier, which TD-02 already tracks. A persisted failure reason is what makes a failed video debuggable without reading worker logs, and a bounded retry count stops a permanently broken file from occupying a worker forever. Idempotent-by-design transitions make a re-delivered job safe: the handler re-checks and overwrites its own outputs rather than assuming it ran once.
- **Cons:** Four states leave "uploading" and "uploaded, queued" indistinguishable in the API response, so a client polling the status cannot tell whether its own upload is still in flight — it must infer that from the upload-handshake fields instead. Persisting an internal error string risks leaking implementation detail (storage paths, ffmpeg stderr) into an API response unless it is deliberately redacted.

### Option B: Five states including an explicit `uploading`
- Add `uploading` between `draft` and `processing` so a poller can see the upload phase directly.
- **Pros:** The status endpoint alone answers "is my upload still going?", which simplifies future client polling and progress UI. The transition ladder reads exactly like the user-facing story.
- **Cons:** The new state is fully derivable from data the row already holds, so it duplicates information and creates a consistency obligation — the row can now be wrong in a way it otherwise could not (status says `uploading`, handshake says complete). It also needs a sweeper to move abandoned uploads out of `uploading`, which is a new background responsibility the phase does not otherwise need.

### Option C: Two states — `processing` and `ready`, treating failure as a distinct flag
- Keep a minimal status and push failure into a boolean plus a message, e.g. `processing | ready` with an `is_failed` marker.
- **Pros:** The smallest enum, so the state machine has the fewest states to test and reason about. Failure detail lives entirely in the error fields.
- **Cons:** A boolean orthogonal to the status admits four combinations, two of which are nonsense (`ready` + failed, `processing` + failed with no message), so validity has to be enforced by convention rather than by the type. It contradicts the plan's stated `pronto/erro` as sibling outcomes and makes the error case invisible to any consumer that only reads `status`. It also drops `draft`, which the phase explicitly requires as the pre-registration state.

**Recommendation:** **Option A (four states with a terminal error state)** — it matches the plan's own vocabulary, keeps exactly one source of truth for "where is this video", and gives failure a first-class terminal state with a persisted reason and bounded retries so a bad file cannot wedge a worker. Redacting the stored failure message before it reaches an API response is a deliberate follow-up detail, not a reason to hide the state.

**Decision:** A (Four states with terminal error)
**Libraries:** —

---

## TD-10: S3-Compatible Object Storage Implementation for Local Development

**Scope:** Repo-wide

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The store itself was never an open question — `docs/diagrams/software-arch.mermaid` fixes `Object Storage (S3 or MinIO)` and the phase brief states the local answer is MinIO on the same API as S3. That premise has expired. Verified on 2026-12-28: `minio/minio` on Docker Hub now answers `denied: requested access to the resource is denied / unauthorized: authentication required`; `quay.io/minio/minio:latest` has no manifest; `bitnami/minio` is gone. `github.com/minio/minio` is archived (last push 2026-04-24) and the community web console was deprecated in `RELEASE.2025-05-24T17-08-30Z`. The decision is therefore which container implements the S3 API locally, given that the code stays written against S3 regardless (Scope: Repo-wide because it selects a Compose service and the endpoint configuration that both the API and the worker consume).

**Options:**

### Option A: MinIO from a mirror, tag or registry that still serves it
- Keep the intended component by pulling a MinIO image from a third-party mirror or a specific release tag that is still reachable, or by authenticating to the registry that holds it.
- **Pros:** Matches the phase brief and the architecture diagram literally, so no explanation is needed. The S3 API surface is the one the project already assumed, including the community console for browsing buckets during development.
- **Cons:** Anonymous pulls are refused today, so the Compose file would require either registry credentials in the developer's environment or trust in an unofficial mirror — the first makes onboarding fragile and the second is a supply-chain risk for a graded deliverable. The upstream repository is archived and the console is deprecated, so pinning an old release means starting the phase on a sunset component with no upstream fixes. A grader with a clean machine and no registry login would fail to bring the stack up.

### Option B: A maintained S3-compatible server (Garage, RustFS, SeaweedFS, VersityGW)
- Swap the container for an actively maintained S3-compatible implementation that pulls anonymously, keeping the application code on the S3 API.
- **Pros:** Pulls anonymously, so `docker compose up` works on a clean machine with no registry login. All are real object stores with an S3 API rather than AWS emulators, so the local stack still exercises real multipart, range and presigning behaviour. The code's contract is unchanged: the AWS SDK with a custom endpoint and `forcePathStyle` works against any of them, so production remains a configuration swap to real S3 — which is what the phase brief asks for ("troca por S3 em produção").
- **Cons:** Departs from the component the brief names, so the substitution and its evidence must be documented rather than assumed. Each candidate has its own credential variables, bucket-bootstrap story and fidelity gaps, so the chosen one has to be validated empirically for the specific operations this phase depends on (multipart, per-part presigned PUT, `ListParts`, range reads). Support and documentation are thinner than the mainstream alternative would have been.

### Option C: LocalStack S3
- Run the AWS emulator with its S3 service enabled.
- **Pros:** Very widely used for local AWS testing, pulls anonymously, and emulates a broad set of AWS APIs if later phases ever need more than S3.
- **Cons:** It is an emulator rather than a real object store, so it does not exercise the same storage semantics the project will meet in production — the phase explicitly asks for real storage exercised by real tests. The footprint is large (a JVM/python stack) for a single service. Presigned-URL behaviour against a non-AWS host is a known friction point, which is the exact operation this phase leans on hardest.

**Recommendation:** **Option B (a maintained S3-compatible server)** — the store choice is not about the API, which stays S3 either way, but about whether the delivered Compose file comes up on a machine that has not logged in to a registry, and only Option B satisfies that. Option A stays documented as the fallback if a MinIO image becomes reachable again, since the application code needs no change for it.

**Candidate selection was empirical, not reputational.** `rustfs/rustfs:latest` (digest `sha256:2b7ab5b9…42620`, `linux/arm64`) was exercised against the eleven operations this phase actually depends on and passed all of them:

| # | Operation | Result |
|---|-----------|--------|
| a | `CreateBucket` (idempotent) | PASS |
| b | `PutObject` + `HeadObject` | PASS |
| c | `CreateMultipartUpload` | PASS (upload id returned) |
| d | Per-part presigned `UploadPart` PUT ×2 | PASS (distinct ETags) |
| e | `ListParts` (resume) | PASS (ETags match) |
| f | `CompleteMultipartUpload` | PASS (multipart ETag) |
| g | `HeadObject` final size | PASS (10 MiB) |
| h | `GetObject` + `Range: bytes=0-1023` | PASS (`206`, `Content-Range: bytes 0-1023/10485760`) |
| i | Presigned `GetObject` + `Range: bytes=100-199` | PASS (`206`, 100 bytes) |
| j | `AbortMultipartUpload` then `ListParts` | PASS (`NoSuchUpload` — correct) |
| k | `DeleteObject` + `DeleteBucket` | PASS |

Two properties make rustfs a drop-in for the intended component: it exposes the same path-style S3 API on port 9000 with a console on 9001 (`RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY`, health at `GET /health/ready`), and it **bootstraps buckets itself** from a JSON bucket list plus a public-access-block file declared under its bootstrap directory with `RUSTFS_BOOTSTRAP_ENDPOINT` pointing at the in-network endpoint — so the Compose file needs no init container and no `mc` sidecar. It does accept parts below the S3 5 MiB minimum, which is a compatibility laxness rather than a feature: the implementation keeps the standard minimum so production S3 behaves identically. The full raw command and bootstrap requirements are recorded in `docs/phases/phase-03-videos/library-refs.md`.

**Decision:** B (Maintained S3-compatible server — RustFS, empirically validated)
**Libraries:** —

---

## TD-11: Object Storage Layout, Key Scheme and Access Policy

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The phase brief notes that the storage choice is fixed but its *use* is the decision: bucket organisation, key scheme and access policy. These are load-bearing because the keys are written by the upload handshake (TD-02), rewritten by the worker (TD-03, TD-05) and read by streaming and download (TD-07, TD-08), and because the attention points warn that "vídeos grandes consomem muito espaço" so lifecycle policy matters from the start.

**Options:**

### Option A: One bucket, per-video prefixes, everything private
- A single bucket holds both media types under prefixes derived from the video's public identifier and surrogate key: the original object and the generated thumbnail live under the same per-video prefix. All objects are private; the API is the only reader, through presigned URLs or its own proxy (per TD-07/TD-08). A bucket lifecycle rule expires incomplete multipart uploads.
- **Pros:** One resource to provision, one credential set, one place to configure lifecycle rules — the smallest operational surface, and a prefix-scoped lifecycle rule is sufficient to expire orphaned multipart uploads from abandoned drafts. Private-by-default means access control has exactly one implementation (the API), so drafts, unlisted and future visibility rules never need a parallel storage policy. The per-video prefix makes deletion a single prefix operation and keeps a video's artifacts together.
- **Cons:** A single bucket concentrates all storage growth and its cost, so a runaway upload affects the same resource as thumbnails. Thumbnails are small and public-facing but still require an API hop or a presign, which is more work than serving them from a public location. Lifecycle and access policy must be rebuilt if the project later splits buckets by environment.

### Option B: Separate video and thumbnail buckets, public thumbnails
- One bucket for originals (private) and one for thumbnails (public-read), so thumbnail URLs are directly embeddable.
- **Pros:** Thumbnails become plain public URLs with no signing or proxying, which is the cheapest possible list/grid story. Per-type lifecycle and access policy are explicit and independent, so originals can be locked down without a prefix filter.
- **Cons:** Two buckets to provision, configure and clean up in every environment. Public thumbnails mean the thumbnail key is effectively a public capability URL — anyone who has it has the image, so a future "unlisted" or private video reveals its thumbnail regardless of its own visibility rules. A second access model to keep coherent with the API's authorization.

### Option C: Three buckets including a staging bucket for in-flight uploads
- A staging bucket receives multipart parts; on completion the object is promoted into the permanent bucket.
- **Pros:** In-progress uploads are physically isolated, so a lifecycle rule can wipe staging on a short schedule without any risk to completed media. The permanent buckets only ever hold complete, valid objects, which simplifies auditing and makes cost attribution clean.
- **Cons:** Promotion means copying a 10GB object between buckets, which doubles transfer and temporarily doubles storage cost — unacceptable for the exact payload size the phase is built around. Adds a copy step with its own failure mode between "upload complete" and "video exists". S3's server-side copy avoids the data transfer but is a storage-specific API surface that S3-compatible servers vary in supporting.

**Recommendation:** **Option A (one private bucket, per-video prefixes)** — the API already has to be the authorization authority for streaming and download (TD-07/TD-08), so keeping objects private leaves exactly one access implementation instead of two, and a public thumbnail bucket would leak previews of videos whose own visibility rules are still to come. A prefix-scoped lifecycle rule covers the abandoned-multipart-upload case that was the strongest argument for splitting, which removes the main reason to add buckets.

**Decision:** A (One private bucket with per-video prefixes)
**Libraries:** —

**Revisions:**
- 2026-12-28 — The abandoned-upload half of this decision is scoped down to the client-initiated path. Rationale: the phase delivers an explicit abort endpoint that releases a multipart upload's parts (SI-03.6), which is the mechanism a user actually triggers; a *storage-side* lifecycle rule for uploads that are never completed client-side depends on a storage API surface whose support is not verified for the local S3-compatible store, so it is recorded as a production-configuration follow-up instead of being claimed as delivered. The bucket/key layout and the private-by-default access policy are unchanged.

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Background job queue technology | BullMQ on Redis | A (BullMQ on Redis) |
| TD-02 | Cross-layer | 10GB upload strategy | Presigned S3 multipart upload | A (Presigned S3 multipart upload) |
| TD-03 | Backend | Video worker runtime | Standalone NestJS application context | A (Standalone NestJS application context) |
| TD-04 | Backend | Video metadata extraction | `ffprobe` via `spawn`, distro-installed | A (ffprobe via spawn, distro-installed) |
| TD-05 | Backend | Thumbnail generation policy | Single proportional frame, clamped, with fallback | A (Single proportional frame, clamped, with fallback) |
| TD-06 | Cross-layer | Unique video identifier and URL shape | Separate short public id | A (Separate short public id) |
| TD-07 | Cross-layer | Video streaming strategy | API range proxy (`206`) | A (API range proxy) |
| TD-08 | Backend | Video download | Redirect to presigned URL with attachment disposition | A (Redirect to presigned URL + attachment disposition) |
| TD-09 | Backend | Video status lifecycle and failure handling | Four states with terminal `error` | A (Four states with terminal error) |
| TD-10 | Repo-wide | S3-compatible storage for local development | Maintained S3-compatible server (validated empirically) | B (RustFS, empirically validated) |
| TD-11 | Backend | Storage layout, key scheme and access policy | One private bucket with per-video prefixes | A (One private bucket with per-video prefixes) |
