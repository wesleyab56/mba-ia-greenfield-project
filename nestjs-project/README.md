<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

StreamTube backend — the NestJS API and the video-processing worker (Fase 03). It is built on the
[Nest](https://github.com/nestjs/nest) framework (TypeScript, Express).

Fase 03 delivers **upload (presigned S3 multipart, up to 10 GB), automatic processing (metadata +
thumbnail) and playback (streaming / download / thumbnail)**. Video editing, public/unlisted
visibility and the viewer page are **not** part of this phase — they belong to Fases 04 and 05.

## Bring the infrastructure up

Run everything inside Docker (from `nestjs-project/`):

```bash
docker compose up -d
docker compose exec nestjs-api npm install        # first time only
docker compose exec nestjs-api npm run migration:run
```

`docker compose up -d` brings up six services:

- `nestjs-api` — the HTTP API on `:3000` (the container stays alive without booting the server; start
  it with `npm run start:dev` when needed).
- `video-worker` — the processing consumer. It runs `npm run start:worker` and begins consuming the
  `video-processing` queue as soon as it is healthy.
- `db` — PostgreSQL 17.
- `redis` — Redis 7, the BullMQ queue backend.
- `storage` — RustFS, the S3-compatible object store (video objects and thumbnails).
- `mailpit` — SMTP capture; web UI at `http://localhost:8025`.

> On a host where port `5432` is already taken by another project, drop that publish with an
> external Compose override: `docker compose -f compose.yaml -f ../../local-compose-override.yaml up -d`.
> The `db` service stays reachable inside the network as `db:5432`.

The interactive API docs are served at `http://localhost:3000/api/docs` when `SWAGGER_ENABLED=true`.

## End-to-end flow: upload → process → stream

1. **Upload.** `POST /videos` validates the declared content type/size, creates the draft row and a
   presigned multipart upload, and returns the descriptor (`upload_id`, `part_size`, `part_count`,
   `expires_at`). The client then requests presigned part URLs from
   `POST /videos/:id/upload/parts` and PUTs each part **directly to the object storage** (no bytes
   pass through the API). `POST /videos/:id/upload/complete` finalises the multipart upload with the
   collected ETags — the row stays `draft` — and enqueues the `process-video` job. An abandoned
   transfer is released with `DELETE /videos/:id/upload`.
2. **Processing.** The `video-worker` — the only consumer — transitions the row `draft` →
   `processing`, reads the object's metadata with ffprobe, extracts one thumbnail frame with ffmpeg,
   and finishes `ready` (writing `duration_seconds`, metadata and `thumbnail_key`) or `error` (with a
   redacted message) once the attempt budget is exhausted. The client polls `GET /videos/:id`.
3. **Delivery.** Once `ready`, `GET /videos/:id/stream` range-proxies the stored object for playback
   (`206` with `Content-Range` on a `Range` request, `200` otherwise), `GET /videos/:id/download`
   redirects the owner to a short-lived presigned URL with an attachment disposition, and
   `GET /videos/:id/thumbnail` redirects to the thumbnail object.

The queue/worker split (TD-01/TD-03): the API publishes to the `video-processing` queue **after**
committing the draft; the worker is the only consumer, so FFmpeg work never competes with request
handling. Both share the same Postgres wiring, config namespaces and `VideosModule`.

## Endpoints

All under `/videos`. Protected routes require a Bearer `access-token` (global `JwtAuthGuard`) and use
`ParseUUIDPipe` on `:id`. `stream` and `thumbnail` are optional-auth: a `ready` video is readable
anonymously, and any other status requires ownership.

| Method | Path | Status | Auth |
|--------|------|--------|------|
| POST   | `/videos` | 201 | protected |
| POST   | `/videos/:id/upload/parts` | 200 | protected |
| POST   | `/videos/:id/upload/complete` | 202 | protected |
| DELETE | `/videos/:id/upload` | 204 | protected |
| GET    | `/videos/:id` | 200 | protected |
| GET    | `/videos/:id/stream` | 200 / 206 | optional |
| GET    | `/videos/:id/download` | 302 | protected |
| GET    | `/videos/:id/thumbnail` | 302 | optional |

### Example calls

```bash
API=http://localhost:3000
TOKEN=<access token from POST /auth/login>

# 1. Pre-register a draft (title 1-200 chars; size is validated against the 10 GB cap)
curl -s -X POST "$API/videos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"My clip","filename":"clip.mp4","content_type":"video/mp4","size_bytes":1048576}'
# → 201 { id, public_id, status: "draft", upload: { upload_id, bucket, key, part_size, part_count, expires_at } }

# 2. Presign the part URLs (numbers must not exceed part_count)
curl -s -X POST "$API/videos/$VIDEO_ID/upload/parts" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"part_numbers":[1]}'
# → 200 { parts: [ { part_number, url, expires_at } ] }   # PUT each part to its url, collect the ETag

# 3. Complete the upload (status stays "draft"); this enqueues the processing job
curl -s -X POST "$API/videos/$VIDEO_ID/upload/complete" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"parts":[{"part_number":1,"etag":"\"<etag>\""}]}'
# → 202 { id, public_id, status: "draft" }

# 4. Poll the processing status (draft → processing → ready | error)
curl -s "$API/videos/$VIDEO_ID" -H "Authorization: Bearer $TOKEN"
# → 200 { id, public_id, title, status, duration_seconds, metadata, thumbnail_key_present, error_message, created_at }

# 5. Stream once ready — a Range request answers 206
curl -s -D - -o /dev/null -H 'Range: bytes=0-1023' "$API/videos/$VIDEO_ID/stream"
# → 206, Content-Range: bytes 0-1023/<size>, Accept-Ranges: bytes

# 6. Download (owner, ready) — a 302 to a presigned attachment URL
curl -s -D - -o /dev/null "$API/videos/$VIDEO_ID/download" -H "Authorization: Bearer $TOKEN"

# 7. Thumbnail (ready) — a 302 to the thumbnail object
curl -s -D - -o /dev/null "$API/videos/$VIDEO_ID/thumbnail"

# Abort an in-flight upload instead of completing it
curl -s -X DELETE "$API/videos/$VIDEO_ID/upload" -H "Authorization: Bearer $TOKEN"   # → 204
```

## Run tests

The suites run inside the container and share one database, so integration/e2e suites use
`--runInBand`:

```bash
# unit + integration
docker compose exec nestjs-api npm test

# e2e
docker compose exec nestjs-api npm run test:e2e

# coverage
docker compose exec nestjs-api npm run test:cov
```

## Project setup

```bash
$ npm install
```

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod

# processing worker
$ npm run start:worker
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
