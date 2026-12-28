---
libs:
  "@nestjs/bullmq":
    version: "^12.1.0"
    context7_id: null
    fetched_at: "2026-12-28T16:20:00-03:00"
  bullmq:
    version: "^6.9.3"
    context7_id: null
    fetched_at: "2026-12-28T16:20:00-03:00"
  ioredis:
    version: "^6.2.0"
    context7_id: null
    fetched_at: "2026-12-28T16:20:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.1197.0"
    context7_id: null
    fetched_at: "2026-12-28T16:20:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1197.0"
    context7_id: null
    fetched_at: "2026-12-28T16:20:00-03:00"
  "@paralleldrive/cuid2":
    version: "^2.3.1"
    context7_id: null
    fetched_at: "2026-12-28T16:20:00-03:00"
  "rustfs/rustfs":
    version: "latest (sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620)"
    context7_id: null
    fetched_at: "2026-12-28T16:20:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-28T16:01:55-03:00"
---

# phase-03-videos — Library References

Distilled API contracts for the libraries this phase fixes, pulled and cross-checked against their
official documentation and against live behavior in this project's stack. Re-fetch when the
underlying TD changes.

**Provenance note (read this before trusting the `context7_id: null` above).** The `context7` MCP
server is **not configured in this repository or in the environment this phase was planned in** —
`.mcp.json` registers only `postgres`. The pipeline's normal path (`resolve-library-id` +
`query-docs` via context7) was therefore unavailable. Every fact below was verified by one of three
means, chosen per claim and stated inline:

1. **Live registry metadata** — package versions, publish dates and `engines` read from the npm
   registry API (`https://registry.npmjs.org/<pkg>`), not from training data. Snapshot date:
   **2026-12-28**.
2. **Official sources** — upstream documentation sites, the libraries' own repositories (source
   files for signatures), and RFC/AWS docs. Cited inline per claim.
3. **Empirical spikes run in this environment** — a throwaway Node client exercised the S3
   operations against a real container, and ffmpeg was installed and run in the worker's target
   base image. Results are reproduced verbatim where they fix a behavior the implementation
   depends on.

Claims that could not be verified by any of the three means are marked **`[not verified]`** rather
than filled in from expectation.

---

## `@nestjs/bullmq` (^12.1.0)

**Source:** npm registry `@nestjs/bullmq` `12.1.0`, published 2026-12-22; repository source
`github.com/nestjs/bull` at `packages/bullmq/lib`. No context7 doc available.

**Compatibility (this is the load-bearing fact for TD-01).** `12.1.0` declares peer dependencies:

```json
{
  "@nestjs/common": "^10.0.0 || ^11.0.0 || ^12.0.0",
  "@nestjs/core":   "^10.0.0 || ^11.0.0 || ^12.0.0",
  "bullmq":         "^3.0.0 || ^4.0.0 || ^5.0.0 || ^6.0.0"
}
```

The project runs `@nestjs/common@^11.0.1`, so `^11.0.0` covers it, and `bullmq@^6.0.0` covers
`6.9.3`. Runtime dependency: `@nestjs/bull-shared@^12.1.0` (transitive, not installed by hand).

### Key contracts for Phase 03

- **Root registration** — `BullModule.forRoot(options)` (or the async `forRootAsync`) taking
  `connection`, `prefix` (default `'bull'`), `defaultJobOptions` and `defaultWorkerOptions`
  (`Omit<WorkerOptions, 'connection'>`).
- **Queue registration** — `BullModule.registerQueue({ name: 'video-processing' })` in the owning
  module's `imports`; `forFeature`-style entity registration is unrelated and still required for
  the `Video` entity.
- **Producer injection** — `@InjectQueue('video-processing') private readonly queue: Queue`
  (`InjectQueue` is `Inject(getQueueToken(name))`), then `queue.add(jobName, data, opts?)`.
- **Consumer** — the decorator is `@Processor(queueName, workerOptions?)` on a class extending
  `WorkerHost`, implementing `process(job, token?): Promise<any>`. There is **no** `@Process(name)`
  decorator in this package (that is the legacy `@nestjs/bull` API): dispatch on `job.name`
  inside `process`.
- **`@Processor` arguments are evaluated at class-definition time.** They cannot come from
  `ConfigService`; worker options that must vary by environment go in `defaultWorkerOptions` on the
  root registration. Priority on merge (last wins): shared queue options → `defaultWorkerOptions`
  → the `@Processor` / `processors` entry.
- **Graceful shutdown is automatic — but only if the app opts in.** `BullExplorer` implements
  `OnModuleDestroy` and closes every registered worker; the in-flight jobs drain there, and the
  queues disconnect in `onApplicationShutdown`. **`NestFactory.create...()...` does not enable the
  hooks**: both the API and the worker bootstrap must call `app.enableShutdownHooks()`, or SIGTERM
  never drains a running FFmpeg job.
- **Retry / backoff** — a job is retried only when `attempts > 1`, and `process` must throw a
  real `Error` (throwing a string does not retry). `backoff: { type: 'exponential', delay: 1000 }`
  gives `2^(attempts-1) * delay`; `type: 'fixed'` is constant. Auto-removal uses
  `removeOnComplete` / `removeOnFail` (boolean, count, or `{ age, count }` where `age` is in
  **seconds**).
- **Testing has no official helper.** `docs.bullmq.io/guide/testing` returns **404** (verified
  2026-12-28) and there is no `TestQueue`/`TestWorker`. Integration tests use the raw API:
  `new Queue(name, { connection })`, `new QueueEvents(name, { connection })` +
  `await events.waitUntilReady()`, `job.waitUntilFinished(events, ttl)`, `job.getState()`,
  `queue.drain(true)`, `queue.obliterate({ force: true })` — and must close both `events` and
  `queue` or the Jest process hangs.

---

**Verified during implementation (SI-03.7) — the package is ESM-only.** `12.1.0` declares
`"type": "module"`, and its `require` export condition also resolves to the ESM `dist/index.js`. Jest's
runtime cannot `require()` an ESM module, so every suite that loads `@nestjs/bullmq` — directly, or
indirectly through `AppModule`, which registers the Bull root — failed to resolve it. The fix is to let
`ts-jest` transpile the package rather than ignore it, in **both** Jest configs:

```json
"transformIgnorePatterns": ["node_modules/(?!(?:@nestjs/bullmq|@nestjs/bull-shared)/)"]
```

(added to the `jest` block in `package.json` and to `test/jest-e2e.json`). Also verified here:
`registerQueue`, `registerQueueAsync` and `@InjectQueue` all take the queue name as a plain `string`
evaluated at class-definition time, so the name **cannot** be injected from `ConfigService` — the
project therefore resolves `VIDEO_QUEUE_NAME` once through the config factory (`queueConfig().queueName`)
in `src/videos/videos.constants.ts`, keeping the literal's single home in `queue.config.ts`.

---

## `bullmq` (^6.9.3) and `ioredis` (^6.2.0)

**Source:** npm registry, published 2026-12-26 and 2026-12-14 respectively; `docs.bullmq.io`; bullmq
source `src/classes/redis-connection.ts`.

- `bullmq@6` loads its Redis driver lazily: passing a plain options object makes it
  `require('ioredis')` internally, so **`ioredis` is a direct dependency even though nothing in
  project code imports it**. Engines: `bullmq` needs `node >= 14.18.0`, `ioredis` needs
  `node >= 20.0.0`; the container runs Node 25.6.0, so both hold.
- Connection options are **ioredis** options passed through unchanged: `host`, `port`, `password`,
  `username`, `db`, `tls`, `family`. Do **not** set `keyPrefix` — bullmq owns its own `prefix`.
- **`maxRetriesPerRequest: null` is set by the library for blocking workers.** In
  `redis-connection.ts`'s `checkBlockingOptions`, when a plain options object is used for a worker,
  bullmq assigns `maxRetriesPerRequest = null` itself. It only *throws* when you pass your own
  `new IORedis(...)` instance that left the default (20):

  ```
  BullMQ: Your redis options maxRetriesPerRequest must be null.
  ```

  So the `@nestjs/bullmq` + `connection: { host, port }` path satisfies the requirement without
  extra configuration, and hand-constructing an `IORedis` client requires `maxRetriesPerRequest: null`.
- **`maxmemory-policy` must be `noeviction`.** With any eviction policy Redis can silently evict
  job keys. This is a Redis server setting, and it is applied in the Compose service for TD-01.
- Producers should keep `maxRetriesPerRequest` at its low default so a Redis outage fails fast;
  only blocking consumers need `null`.

---

## `@aws-sdk/client-s3` (^3.1197.0)

**Source:** npm registry, published 2026-12-23 (the `@aws-sdk/*` packages are versioned in lockstep);
`docs.aws.amazon.com` S3 + JS SDK v3 guides; `packages/lib/lib-storage/src` for part limits.

### `S3Client` for a non-AWS S3 endpoint (path-style)

```ts
import { S3Client } from '@aws-sdk/client-s3';

new S3Client({
  endpoint: 'http://storage:9000',   // in-network Compose service name, never localhost
  region: 'us-east-1',               // SigV4 requires a non-empty region; the store ignores the value
  forcePathStyle: true,              // required: without it the SDK tries bucket.<host> DNS
  credentials: { accessKeyId, secretAccessKey },
  requestChecksumCalculation: 'WHEN_REQUIRED',   // see below — mandatory here
  responseChecksumValidation: 'WHEN_REQUIRED',
});
```

### The checksum trap (verified empirically — this breaks presigned part uploads)

Since SDK **3.729.0** (Nov 2024) the JS SDK calculates an upload checksum by default
(`requestChecksumCalculation` defaults to `WHEN_SUPPORTED`). For a **presigned** request the
signature is computed before any body exists, so the CRC32 is signed over an empty body. The
storage then rejects the real payload:

```
<Error><Code>BadDigest</Code><Message>The CRC32 you specified did not match the calculated checksum.</Message></Error>
```

Raw evidence from the spike: the first run failed at the presigned `UploadPart` step with exactly
that error while the non-presigned `PutObject` step passed; after adding
`requestChecksumCalculation: 'WHEN_REQUIRED'` **and** `responseChecksumValidation: 'WHEN_REQUIRED'`
the same client went from 6/11 to **11/11** passing operations. Both flags are required in the
`S3Client` construction for TD-02.

### Multipart and range properties the implementation reads

- Part rules: **minimum 5 MiB** per part except the final one, **maximum 10,000 parts**, object
  ceiling 5 TiB. `lib-storage` defaults: `MIN_PART_SIZE = 5 MiB`, `queueSize = 4`, `MAX_PARTS = 10000`.
- `CreateMultipartUpload` returns the upload id **in the response body** (XML), which is why the API
  calls it server-side and presigns only the parts.
- `GetObjectOutput` field names (all optional, capitalized): `ContentRange` (string, format
  `bytes start-end/total`), `ContentLength` (**number**), `AcceptRanges`, `ContentType`, `ETag`, `Body`
  (`StreamingBlobTypes` → a Node `Readable`).
- Streaming to the client with NestJS's `StreamableFile` and `@Res({ passthrough: true })`:

```ts
const out = await s3.send(new GetObjectCommand({ Bucket, Key, Range: req.headers.range }));
if (out.ContentRange) res.setHeader('Content-Range', out.ContentRange);
res.setHeader('Accept-Ranges', 'bytes');
return new StreamableFile(out.Body as Readable, { type: out.ContentType, length: out.ContentLength });
```

  Set every header **before** returning; a failure after the first byte cannot be turned into a
  JSON error by the exception filters. Always destroy the body stream (client disconnect leaks
  sockets).

---

## `@aws-sdk/s3-request-presigner` (^3.1197.0)

**Source:** npm registry (2026-12-23); `docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html`;
source `packages/s3-request-presigner/src/getSignedUrl.ts`; `SignatureV4.ts` in `awslabs/smithy-typescript`.

- `getSignedUrl(client, command, { expiresIn })` works for any command mapping to a single REST call
  — which includes all five multipart operations plus `GetObject`:

```ts
const partUrl = await getSignedUrl(
  s3,
  new UploadPartCommand({ Bucket, Key, UploadId, PartNumber: n }),
  { expiresIn: 3600 },
);
```

- **Expiry ceiling: seven days.** AWS documents it ("If you use the AWS CLI or AWS SDKs, the
  expiration time can be set as high as 7 days"), and the JS SDK's `SignatureV4.presign` rejects
  longer values with *"Signature version 4 presigned URLs must have an expiration date less than
  one week in the future"*. The presigner's own default when `expiresIn` is omitted is **900 s**.
  Temporary/STS credentials cap the URL further (it dies with the credential).
- **`content-type` is added to the unsignable headers by default**, so a client setting its own
  Content-Type on a presigned PUT does **not** produce `SignatureDoesNotMatch`. The object's
  Content-Type is set at `CreateMultipartUpload` time, not per part.
- **A presigned `GetObject` accepts a client-supplied `Range`** — `Range` is not among the default
  signed headers, and the spike confirmed a presigned GET with `Range: bytes=100-199` returning
  `206` and 100 bytes. (Caveat from the AWS FAQ: if you *do* sign `Range` via
  `X-Amz-SignedHeaders`, `If-Range` must be signed too, or you get `HeadersNotSigned: if-range`.)
  Phase 03 deliberately does **not** presign GETs: the API proxies range reads itself (TD-07) so
  authorization stays per-request, and presigns only downloads (TD-08).
- `CompleteMultipartUpload`'s XML body is **not** covered by the signature — the caller must send
  the exact parts/ETags list it collected.

---

## `@paralleldrive/cuid2` (^2.3.1)

**Source:** npm registry; `github.com/paralleldrive/cuid2` README/CHANGELOG.

**Why the `2.x` pin is load-bearing (TD-06).** The current major is ESM-only — CHANGELOG 3.0.0
(2025-10-18) states *"Convert entire project from CommonJS to ES modules … For CommonJS
compatibility, use v2.3.1 instead"*. `uuid` is ESM-only from v12, and `nanoid` is ESM-only from v4
(its CJS support lives in the separately published `nanoid@3` line). The project compiles modules as
CommonJS and runs Jest through `ts-jest` under `jest-environment-node`, where ESM support is
explicitly experimental — so the phase pins the CommonJS release and changes no toolchain setting.

- CJS surface: `createId()`, `init({ length, fingerprint, random })`, `isCuid(str)`. Output is
  lowercase base36, always starting with a letter, default length 24; `length` must be ≤ 32.
- Generation mixes a timestamp, a session counter, a host fingerprint and a SHA3 hash, and the
  design tolerates short substrings, which is what makes a shortened slug acceptable for a public
  URL.
- The README's Jest caveat is about `TextEncoder`/`Uint8Array` mismatches under
  `jest-environment-jsdom`; the project's default is `jest-environment-node`, so it does not apply.
  **`[not verified]`** empirically — the spike did not run a Jest suite.

---

## ffmpeg / ffprobe (system package in the worker image, not an npm dependency)

**Source:** `ffmpeg.org/ffmpeg.html` and `ffmpeg.org/ffprobe.html`; `packages.debian.org/bookworm/ffmpeg`;
`raw.githubusercontent.com/FFmpeg/FFmpeg/master/fftools/ffmpeg.c`; plus an empirical run in the
worker's target base image.

**Why not a Node wrapper (TD-04):** `fluent-ffmpeg@2.1.3` (last publish 2024-05-19) has an
**archived** repository, and its README states the library *"is no longer maintained and no longer
works properly with recent ffmpeg versions"*. `ffprobe-static@3.1.0` last published 2022-06-17.
Neither is a defensible floor for a new phase.

**Install (verified working in the target base image):**

```dockerfile
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*
```

`node:25.6.0-slim` resolves to `node:25.6.0-bookworm-slim` — Debian 12 with glibc — so the Debian
package is the right one. Measured cost: base image 351 MB → **954 MB** committed, i.e. **+603 MB**;
the `ffmpeg` binary itself is only ~2 MB, the rest is ~184 shared-library packages. The binary is
**dynamically linked**, so copying `/usr/bin/ffmpeg` alone into a smaller image does not work.
Installed versions: `ffmpeg 5.1.9-0+deb12u1`, `ffprobe 5.1.9-0+deb12u1`.

**Metadata probe (exact command):**

```bash
ffprobe -v quiet -print_format json -show_format -show_streams <file>
```

Verified mapping of the fields the phase persists, from the real JSON of a synthetic 5 s 640×360
test video:

| Value | Where it comes from | Observed |
|---|---|---|
| duration | **`format.duration`** (authoritative) | `"5.000000"` (string, seconds) |
| width / height | `streams[].width` / `streams[].height` (video stream) | `640` / `360` |
| bit_rate | `format.bit_rate` (container) — `streams[].bit_rate` is the elementary stream and differs | `"55262"` vs `"50980"` |
| codec | `streams[].codec_name` / `codec_type` | `"h264"` / `"video"` |
| stream count | `format.nb_streams` | `1` |

Gotchas: every numeric value arrives as a **string** and may be `"N/A"`; `r_frame_rate` is a
rational (`"30/1"`, possibly `"0/0"`) and must not be `Number()`-ed directly;
`streams[].duration` is frequently absent (MKV/MPEG-TS), so `format.duration` is the fallback.

**Thumbnail (exact command, with the warning fix):**

```bash
ffmpeg -y -ss <t> -i <file> -frames:v 1 -vf "scale=1280:-2" -q:v 2 -update 1 <out>.jpg
```

`-ss` **before** `-i` is the fast path and remains frame-accurate for a single frame under the
default `-accurate_seek`; after `-i` it decodes from the start. `-update 1` avoids the
"Use a pattern such as %03d" warning while producing a byte-identical file (43,223 bytes,
1280×720 mjpeg, verified both ways). Seeking past the end of a short video produces an **empty
output that ffmpeg still reports as success** — hence TD-05's clamp plus a zero-byte check.

**Progress (machine-readable), exact command:**

```bash
ffmpeg -y -progress pipe:1 -nostats -i <file> ... <out>
```

Verified output is `key=value` lines terminated by `progress=end`; the keys are `frame`, `fps`,
`bitrate`, `total_size`, `out_time_us`, `out_time_ms`, `out_time`, `dup_frames`, `drop_frames`,
`speed`, `progress`. **`out_time_ms` is mislabelled upstream** — `fftools/ffmpeg.c` writes both
`out_time_us` and `out_time_ms` from the same microsecond value, so duration percentages must use
`out_time_us / 1_000_000`. `-progress -` is not documented; use `pipe:1`/`pipe:2`.

---

## `rustfs/rustfs` (container image — the S3-compatible store for local development)

**Source:** the image itself (`docker manifest inspect`, digest below) plus an empirical spike that
exercised the phase's operations against a running container. TD-10 records why the intended
MinIO images are no longer usable.

**Verified image:** `rustfs/rustfs:latest`, digest
`sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620`, `linux/arm64`, 1.05 GB.
API on **9000** (path-style), console on **9001**, health at `GET /health/ready`.

**Environment:** `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` (each also accepts a `_FILE` variant for
Docker secrets); both default to `rustfsadmin` if unset, which the entrypoint warns about.
`RUSTFS_ADDRESS` / `RUSTFS_CONSOLE_ADDRESS` optionally move the listeners. The image declares
`VOLUME /data` and runs as user `rustfs`.

**Spike result — 11/11 operations passed**, including every operation this phase depends on:

| Operation | Result |
|---|---|
| `CreateBucket` (idempotent) | PASS |
| `PutObject` + `HeadObject` | PASS |
| `CreateMultipartUpload` | PASS (upload id returned) |
| Per-part presigned `UploadPart` PUT (×2) | PASS (distinct ETags) |
| `ListParts` (resume) | PASS (ETags match) |
| `CompleteMultipartUpload` | PASS (multipart ETag) |
| `HeadObject` final size | PASS (10 MiB) |
| `GetObject` + `Range: bytes=0-1023` | PASS — **206**, `Content-Range: bytes 0-1023/10485760`, `Accept-Ranges: bytes` |
| Presigned `GetObject` + `Range: bytes=100-199` | PASS — **206**, 100 bytes |
| `AbortMultipartUpload` then `ListParts` | PASS (`NoSuchUpload` — correct) |
| `DeleteObject` + `DeleteBucket` | PASS |

**Two behavioral notes:**

- rustfs **accepts parts smaller than the S3 5 MiB minimum** (a 1 MiB part returned HTTP 200). This
  is compatibility laxness, not a feature: the implementation keeps the standard minimum so that
  production S3 behaves identically. Test fixtures must therefore use ≥5 MiB parts to be
  representative.
- The spike's first run failed with `BadDigest` until the SDK checksum flags above were added — the
  same failure is reproduced in the `@aws-sdk/client-s3` section.

**Bucket bootstrap is built into the entrypoint** (verified end-to-end: the log showed
`Ensuring bootstrap bucket: streamtube` and a subsequent `ListBuckets` returning the bucket). It
requires, all together:

- `buckets.json` — a JSON array of unique, lowercase, valid bucket names;
- `public-access-block.json` — an object with exactly the four boolean keys
  `block_public_acls`, `block_public_policy`, `ignore_public_acls`, `restrict_public_buckets`;
- `RUSTFS_BOOTSTRAP_ENDPOINT` — the S3 endpoint **as reachable from inside the container**
  (the Compose service name, e.g. `http://rustfs:9000` — never `localhost`);
- the credentials above. Optional `RUSTFS_BOOTSTRAP_TIMEOUT` (default 120 s).

If `buckets.json` is non-empty and any of these is missing, the entrypoint **exits 1**. The bootstrap
directory is `/etc/rustfs/bootstrap`, overridable with `RUSTFS_BOOTSTRAP_DIR`.

**Local-environment gotcha (verified):** on this machine **`/tmp` is not a shared bind-mount path**
— a bind of `/tmp/...` appears empty inside the container, which makes the entrypoint fail with
`must be a JSON array of unique, valid S3 bucket names`. Seed the bootstrap files into a **named
volume** instead (or a path under the user's home directory). Creating the bucket from the API with
an idempotent `CreateBucketCommand` is a verified alternative that needs no bootstrap files at all.
