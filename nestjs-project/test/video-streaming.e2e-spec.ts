import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { ChannelsService } from '../src/channels/channels.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import storageConfig from '../src/config/storage.config';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import {
  originalStorageKey,
  thumbnailStorageKey,
  testPublicId,
} from '../src/videos/storage/storage.keys';
import { StorageService } from '../src/videos/storage/storage.service';
import { User } from '../src/users/entities/user.entity';
import { cleanAllTables } from '../src/test/create-test-data-source';

const UNKNOWN_UUID = '00000000-0000-0000-0000-000000000000';

// 1 KiB deterministic payload, so a ranged read can be asserted byte-for-byte,
// not just by length.
const VIDEO_BYTES = Buffer.from(
  Array.from({ length: 1024 }, (_unused, index) => index % 256),
);

// Minimal, non-empty JPEG (SOI + APP0/JFIF + EOI). The bytes are not decoded by any
// assertion; the suite checks the object is served with an image content type.
const THUMBNAIL_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff,
  0xd9,
]);

// Raw binary parser: without it superagent does not buffer a `video/*` body, and the
// "exactly the requested byte count" assertion would have nothing to measure.
function binaryParser(
  res: any,
  callback: (error: Error | null, body: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

interface Fixture {
  id: string;
  publicId: string;
  storageKey: string;
  thumbnailKey: string | null;
}

describe('Video streaming, download and thumbnail (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storage: StorageService;
  let channelsService: ChannelsService;
  let throttlerStorage: ThrottlerStorageService;
  let storageConfiguration: ConfigType<typeof storageConfig>;
  let s3: S3Client;
  // Storage objects this suite created; released in `afterAll` so a repeated run
  // starts from the same state.
  const createdObjectKeys: string[] = [];
  let fixtureCounter = 0;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    storage = moduleFixture.get(StorageService);
    channelsService = moduleFixture.get(ChannelsService);
    storageConfiguration = moduleFixture.get<ConfigType<typeof storageConfig>>(
      storageConfig.KEY,
    );
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);

    // A second client, used only to delete this suite's fixture objects — the
    // delivery surface has no delete of its own. It is destroyed in `afterAll` so the
    // process can terminate.
    s3 = new S3Client({
      endpoint: storageConfiguration.endpoint,
      region: storageConfiguration.region,
      credentials: {
        accessKeyId: storageConfiguration.accessKey,
        secretAccessKey: storageConfiguration.secretKey,
      },
      forcePathStyle: storageConfiguration.forcePathStyle,
    });
  }, 30000);

  afterAll(async () => {
    for (const key of createdObjectKeys) {
      await s3
        .send(
          new DeleteObjectCommand({
            Bucket: storageConfiguration.bucket,
            Key: key,
          }),
        )
        .catch(() => undefined);
    }
    s3.destroy();
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  async function captureConfirmationToken(
    email: string,
    password = 'password123',
  ): Promise<string> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (authService as any).mailService;
    let capturedToken = '';
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementationOnce(async (_e: string, _n: string, t: string) => {
        capturedToken = t;
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password });
    return capturedToken;
  }

  async function registerConfirmedOwner(
    email: string,
  ): Promise<{ token: string; channelId: string }> {
    const confirmationToken = await captureConfirmationToken(email);
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: confirmationToken });
    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password: 'password123' });

    const user = await dataSource
      .getRepository(User)
      .findOneByOrFail({ email });
    const channel = await channelsService.findByUserId(user.id);

    return { token: login.body.access_token as string, channelId: channel.id };
  }

  // The worker is not running in the e2e, so a processed video is created directly:
  // the row is written with its final keys and the matching objects are put into the
  // real storage. This mirrors the state SI-03.8 produces; what is under test here is
  // the delivery, not the processing.
  async function createFixtureVideo(params: {
    channelId: string;
    title: string;
    status: VideoStatus;
    withThumbnail: boolean;
  }): Promise<Fixture> {
    fixtureCounter += 1;
    const publicId = testPublicId('streaming', fixtureCounter);
    const storageKey = originalStorageKey(publicId);
    const thumbnailKey = params.withThumbnail
      ? thumbnailStorageKey(publicId)
      : null;

    await storage.putObject(storageKey, VIDEO_BYTES, 'video/mp4');
    createdObjectKeys.push(storageKey);
    if (thumbnailKey !== null) {
      await storage.putObject(thumbnailKey, THUMBNAIL_BYTES, 'image/jpeg');
      createdObjectKeys.push(thumbnailKey);
    }

    const video = await dataSource.getRepository(Video).save(
      dataSource.getRepository(Video).create({
        channel_id: params.channelId,
        public_id: publicId,
        title: params.title,
        status: params.status,
        storage_key: storageKey,
        multipart_upload_id: null,
        upload_part_size: null,
        size_bytes: VIDEO_BYTES.length,
        content_type: 'video/mp4',
        thumbnail_key: thumbnailKey,
        duration_seconds: 5,
        metadata: { width: 640, height: 360, codec_name: 'h264' },
        processed_at: params.status === VideoStatus.Ready ? new Date() : null,
      }),
    );

    return { id: video.id, publicId, storageKey, thumbnailKey };
  }

  describe('GET /videos/:id/stream', () => {
    it('answers 206 with a correct Content-Range and exactly the requested bytes', async () => {
      const owner = await registerConfirmedOwner('stream-range@example.com');
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Range video',
        status: VideoStatus.Ready,
        withThumbnail: true,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.id}/stream`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Range', 'bytes=0-99')
        .buffer(true)
        .parse(binaryParser)
        .expect(206);

      const body = res.body as Buffer;
      expect(res.headers['content-range']).toBe(
        `bytes 0-99/${VIDEO_BYTES.length}`,
      );
      expect(res.headers['content-length']).toBe('100');
      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.headers['content-type']).toBe('video/mp4');
      expect(body.length).toBe(100);
      expect(body.equals(VIDEO_BYTES.subarray(0, 100))).toBe(true);
    });

    it('answers 200 with the full object and Accept-Ranges when no Range is sent', async () => {
      const owner = await registerConfirmedOwner('stream-full@example.com');
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Full video',
        status: VideoStatus.Ready,
        withThumbnail: false,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.id}/stream`)
        .set('Authorization', `Bearer ${owner.token}`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);

      const body = res.body as Buffer;
      expect(res.headers['content-length']).toBe(String(VIDEO_BYTES.length));
      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.headers['content-range']).toBeUndefined();
      expect(body.length).toBe(VIDEO_BYTES.length);
      expect(body.equals(VIDEO_BYTES)).toBe(true);
    });

    it('serves a ready video to an anonymous caller', async () => {
      const owner = await registerConfirmedOwner('stream-anon@example.com');
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Public video',
        status: VideoStatus.Ready,
        withThumbnail: false,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.id}/stream`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);

      expect((res.body as Buffer).length).toBe(VIDEO_BYTES.length);
    });

    it('serves a drafted video to its owner but reports it as not found to an anonymous caller', async () => {
      const owner = await registerConfirmedOwner('stream-draft@example.com');
      const draft = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Draft video',
        status: VideoStatus.Draft,
        withThumbnail: false,
      });

      // The owner may preview the draft — the reason the route needs optional auth
      // rather than `@Public()`.
      await request(app.getHttpServer())
        .get(`/videos/${draft.id}/stream`)
        .set('Authorization', `Bearer ${owner.token}`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);

      // An anonymous caller gets a 404, never a 403 that would confirm existence.
      const anonymous = await request(app.getHttpServer())
        .get(`/videos/${draft.id}/stream`)
        .expect(404);
      expect(anonymous.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it("reports another channel's non-ready video as not found to a non-owner", async () => {
      const owner = await registerConfirmedOwner('stream-owner@example.com');
      const stranger = await registerConfirmedOwner(
        'stream-stranger@example.com',
      );
      // A draft is owner-only, so a stranger — authenticated but not the owner —
      // gets a 404, never a 403 that would confirm the video exists. (A `ready` video
      // would instead be world-readable, which is the matrix's anonymous case.)
      const draft = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Someone else draft',
        status: VideoStatus.Draft,
        withThumbnail: false,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${draft.id}/stream`)
        .set('Authorization', `Bearer ${stranger.token}`)
        .expect(404);
      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it('rejects a present but invalid token instead of downgrading to anonymous', async () => {
      const owner = await registerConfirmedOwner('stream-badtoken@example.com');
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Bad token video',
        status: VideoStatus.Ready,
        withThumbnail: false,
      });

      await request(app.getHttpServer())
        .get(`/videos/${video.id}/stream`)
        .set('Authorization', 'Bearer not-a-real-token')
        .expect(401);
    });

    it('returns 404 for an unknown id', async () => {
      await request(app.getHttpServer())
        .get(`/videos/${UNKNOWN_UUID}/stream`)
        .expect(404);
    });
  });

  describe('GET /videos/:id/download', () => {
    it('answers 302 to a presigned URL carrying the attachment disposition', async () => {
      const owner = await registerConfirmedOwner('download@example.com');
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Download me',
        status: VideoStatus.Ready,
        withThumbnail: false,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.id}/download`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(302);

      const location = res.headers.location;
      expect(location).toEqual(expect.any(String));
      const query = new URL(location).searchParams;
      const disposition = query.get('response-content-disposition');
      expect(disposition).toContain('attachment');
      expect(disposition).toContain('Download me');
    });

    it('returns 401 without an access token', async () => {
      const owner = await registerConfirmedOwner('download-anon@example.com');
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Private download',
        status: VideoStatus.Ready,
        withThumbnail: false,
      });

      await request(app.getHttpServer())
        .get(`/videos/${video.id}/download`)
        .expect(401);
    });

    it('reports a video owned by another channel as not found', async () => {
      const owner = await registerConfirmedOwner('download-owner@example.com');
      const stranger = await registerConfirmedOwner(
        'download-stranger@example.com',
      );
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Not yours',
        status: VideoStatus.Ready,
        withThumbnail: false,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.id}/download`)
        .set('Authorization', `Bearer ${stranger.token}`)
        .expect(404);
      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it('returns 404 for an owned video that is not ready', async () => {
      const owner = await registerConfirmedOwner('download-draft@example.com');
      const draft = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Draft download',
        status: VideoStatus.Draft,
        withThumbnail: false,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${draft.id}/download`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(404);
      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });
  });

  describe('GET /videos/:id/thumbnail', () => {
    it('answers 302 to a presigned URL that serves the image', async () => {
      const owner = await registerConfirmedOwner('thumbnail@example.com');
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Thumbnail video',
        status: VideoStatus.Ready,
        withThumbnail: true,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.id}/thumbnail`)
        .expect(302);

      const location = res.headers.location;
      expect(location).toContain(video.thumbnailKey as string);

      const image = await fetch(location);
      expect(image.status).toBe(200);
      expect(image.headers.get('content-type')).toBe('image/jpeg');
      const bytes = Buffer.from(await image.arrayBuffer());
      expect(bytes.length).toBe(THUMBNAIL_BYTES.length);
      expect(bytes.equals(THUMBNAIL_BYTES)).toBe(true);
    });

    it('serves a ready video thumbnail to an anonymous caller', async () => {
      const owner = await registerConfirmedOwner('thumbnail-anon@example.com');
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Public thumbnail',
        status: VideoStatus.Ready,
        withThumbnail: true,
      });

      await request(app.getHttpServer())
        .get(`/videos/${video.id}/thumbnail`)
        .expect(302);
    });

    it('returns 404 for an anonymous caller when the video is not ready', async () => {
      const owner = await registerConfirmedOwner('thumbnail-draft@example.com');
      const draft = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'Draft thumbnail',
        status: VideoStatus.Draft,
        withThumbnail: true,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${draft.id}/thumbnail`)
        .expect(404);
      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it('returns 404 when the thumbnail has not been generated yet', async () => {
      const owner = await registerConfirmedOwner(
        'thumbnail-missing@example.com',
      );
      const video = await createFixtureVideo({
        channelId: owner.channelId,
        title: 'No thumbnail',
        status: VideoStatus.Ready,
        withThumbnail: false,
      });

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.id}/thumbnail`)
        .expect(404);
      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });
  });

  // SI-03.13 — the throttling policy. The global `ThrottlerGuard` defaults to 10
  // requests / 60s per IP and was written for the auth endpoints, but a player issues
  // far more than that. The three media delivery routes are exempt; this test proves the
  // exemption is *scoped*, not a global disable: it issues more than the default limit to
  // the media routes and to an auth endpoint under the same, deliberately-uncleared
  // throttler storage. The `beforeEach` clears the storage before each test, so the counts
  // here are this test's own; the `finally` restores the empty state so no count leaks out.
  describe('Throttling policy for the media delivery routes (SI-03.13)', () => {
    const OVER_LIMIT = 12; // one more than the default limit of ten

    it('exempts media delivery while an auth endpoint under the same storage still throttles', async () => {
      try {
        const owner = await registerConfirmedOwner(
          'throttle-media@example.com',
        );
        const video = await createFixtureVideo({
          channelId: owner.channelId,
          title: 'Throttle video',
          status: VideoStatus.Ready,
          withThumbnail: true,
        });

        // 1. More than the default limit of ranged stream requests, no throttle cleared.
        const streamStatuses: number[] = [];
        for (let i = 0; i < OVER_LIMIT; i++) {
          const res = await request(app.getHttpServer())
            .get(`/videos/${video.id}/stream`)
            .set('Authorization', `Bearer ${owner.token}`)
            .set('Range', 'bytes=0-99')
            .buffer(true)
            .parse(binaryParser);
          streamStatuses.push(res.status);
        }
        console.log(
          `SI-03.13 stream: ${OVER_LIMIT} range requests → ${JSON.stringify(streamStatuses)}`,
        );
        expect(streamStatuses).not.toContain(429);
        expect(streamStatuses.every((status) => status === 206)).toBe(true);

        // 2. The thumbnail route behaves the same: high-volume, never 429.
        const thumbnailStatuses: number[] = [];
        for (let i = 0; i < OVER_LIMIT; i++) {
          const res = await request(app.getHttpServer())
            .get(`/videos/${video.id}/thumbnail`)
            .set('Authorization', `Bearer ${owner.token}`);
          thumbnailStatuses.push(res.status);
        }
        console.log(
          `SI-03.13 thumbnail: ${OVER_LIMIT} requests → ${JSON.stringify(thumbnailStatuses)}`,
        );
        expect(thumbnailStatuses).not.toContain(429);
        expect(thumbnailStatuses.every((status) => status === 302)).toBe(true);

        // 3. A public auth endpoint shares the same, still-uncleared storage and must
        //    still throttle — the proof that the media exemption is scoped, not global.
        const authStatuses: number[] = [];
        for (let i = 0; i < OVER_LIMIT; i++) {
          const res = await request(app.getHttpServer())
            .post('/auth/login')
            .send({ email: 'nobody@example.com', password: 'password123' });
          authStatuses.push(res.status);
        }
        console.log(
          `SI-03.13 auth: ${OVER_LIMIT} login requests → ${JSON.stringify(authStatuses)}`,
        );
        expect(authStatuses).toContain(429);
        expect(authStatuses[authStatuses.length - 1]).toBe(429);
      } finally {
        // Restore the throttler state so this test does not break the rest of the suite.
        throttlerStorage.storage.clear();
      }
    });
  });
});
