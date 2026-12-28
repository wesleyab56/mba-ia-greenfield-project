import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import videosConfig from '../src/config/videos.config';
import { StorageService } from '../src/videos/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';

interface CreateVideoBody {
  id: string;
  public_id: string;
  status: string;
  upload: {
    upload_id: string;
    bucket: string;
    key: string;
    part_size: number;
    part_count: number;
    expires_at: string;
  };
}

const UNKNOWN_UUID = '00000000-0000-0000-0000-000000000000';

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let throttlerStorage: ThrottlerStorageService;
  let storage: StorageService;
  let videoConfig: ConfigType<typeof videosConfig>;
  // Uploads the suite starts but never completes/aborts, released in `afterAll`.
  const leftoverUploads: { key: string; uploadId: string }[] = [];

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
    videoConfig = moduleFixture.get<ConfigType<typeof videosConfig>>(
      videosConfig.KEY,
    );
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 30000);

  afterAll(async () => {
    for (const { key, uploadId } of leftoverUploads) {
      await storage.abortMultipartUpload(key, uploadId).catch(() => undefined);
    }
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

  async function registerConfirmAndLogin(email: string): Promise<string> {
    const token = await captureConfirmationToken(email);
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token });
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password: 'password123' });
    return res.body.access_token as string;
  }

  async function createVideo(
    accessToken: string,
    overrides: Record<string, unknown> = {},
  ): Promise<CreateVideoBody> {
    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        title: 'A video',
        filename: 'a.mp4',
        content_type: 'video/mp4',
        size_bytes: 1024,
        ...overrides,
      })
      .expect(201);

    const body = res.body as CreateVideoBody;
    leftoverUploads.push({
      key: body.upload.key,
      uploadId: body.upload.upload_id,
    });
    return body;
  }

  describe('POST /videos', () => {
    it('returns 201 with the draft id, public id, status and upload descriptor', async () => {
      const accessToken = await registerConfirmAndLogin('create@example.com');

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          title: 'My first video',
          filename: 'first.mp4',
          content_type: 'video/mp4',
          size_bytes: 1024,
        })
        .expect(201);

      const body = res.body as CreateVideoBody;
      leftoverUploads.push({
        key: body.upload.key,
        uploadId: body.upload.upload_id,
      });

      expect(body.id).toBeDefined();
      expect(body.public_id).toEqual(expect.any(String));
      expect(body.status).toBe('draft');
      expect(body.upload.upload_id).toEqual(expect.any(String));
      expect(body.upload.bucket).toEqual(expect.any(String));
      expect(body.upload.key).toBe(`videos/${body.public_id}/original`);
      expect(body.upload.part_size).toBe(videoConfig.uploadPartSizeBytes);
      expect(body.upload.part_count).toBe(1);
      expect(body.upload.expires_at).toEqual(expect.any(String));
    });

    it('returns 415 UNSUPPORTED_MEDIA_TYPE for a disallowed content type', async () => {
      const accessToken = await registerConfirmAndLogin('type@example.com');

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          title: 'A video',
          filename: 'doc.pdf',
          content_type: 'application/pdf',
          size_bytes: 1024,
        })
        .expect(415);

      expect(res.body.error).toBe('UNSUPPORTED_MEDIA_TYPE');
    });

    it('returns 413 VIDEO_TOO_LARGE above the configured cap', async () => {
      const accessToken = await registerConfirmAndLogin('large@example.com');

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          title: 'A video',
          filename: 'huge.mp4',
          content_type: 'video/mp4',
          size_bytes: videoConfig.maxSizeBytes + 1,
        })
        .expect(413);

      expect(res.body.error).toBe('VIDEO_TOO_LARGE');
    });

    it('returns 400 VALIDATION_ERROR on a malformed body', async () => {
      const accessToken = await registerConfirmAndLogin(
        'malformed@example.com',
      );

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ filename: 'a.mp4', content_type: 'video/mp4' })
        .expect(400);

      expect(res.body.error).toBe('VALIDATION_ERROR');
    });

    it('returns 401 without an access token', async () => {
      await request(app.getHttpServer())
        .post('/videos')
        .send({
          title: 'A video',
          filename: 'a.mp4',
          content_type: 'video/mp4',
          size_bytes: 1024,
        })
        .expect(401);
    });
  });

  describe('POST /videos/:id/upload/parts', () => {
    it('returns 200 with one presigned URL per requested part', async () => {
      const accessToken = await registerConfirmAndLogin('parts@example.com');
      const video = await createVideo(accessToken);

      const res = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ part_numbers: [1] })
        .expect(200);

      expect(res.body.parts).toHaveLength(1);
      expect(res.body.parts[0].part_number).toBe(1);
      expect(res.body.parts[0].url).toEqual(expect.any(String));
      expect(res.body.parts[0].expires_at).toEqual(expect.any(String));
    });

    it('returns 409 VIDEO_UPLOAD_STATE_CONFLICT on an out-of-order call', async () => {
      const accessToken = await registerConfirmAndLogin('parts409@example.com');
      const video = await createVideo(accessToken);

      // Abort the upload first: the handshake step is now out of order.
      await request(app.getHttpServer())
        .delete(`/videos/${video.id}/upload`)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(204);

      const res = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ part_numbers: [1] })
        .expect(409);

      expect(res.body.error).toBe('VIDEO_UPLOAD_STATE_CONFLICT');
    });

    it('returns 404 VIDEO_NOT_FOUND for an unknown id', async () => {
      const accessToken = await registerConfirmAndLogin('parts404@example.com');

      const res = await request(app.getHttpServer())
        .post(`/videos/${UNKNOWN_UUID}/upload/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ part_numbers: [1] })
        .expect(404);

      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });
  });

  describe('POST /videos/:id/upload/complete', () => {
    it('returns 409 VIDEO_UPLOAD_STATE_CONFLICT on an out-of-order call', async () => {
      const accessToken = await registerConfirmAndLogin(
        'complete409@example.com',
      );
      const video = await createVideo(accessToken);

      await request(app.getHttpServer())
        .delete(`/videos/${video.id}/upload`)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(204);

      const res = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ part_number: 1, etag: 'etag-1' }] })
        .expect(409);

      expect(res.body.error).toBe('VIDEO_UPLOAD_STATE_CONFLICT');
    });

    it('returns 404 VIDEO_NOT_FOUND for an unknown id', async () => {
      const accessToken = await registerConfirmAndLogin(
        'complete404@example.com',
      );

      const res = await request(app.getHttpServer())
        .post(`/videos/${UNKNOWN_UUID}/upload/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ part_number: 1, etag: 'etag-1' }] })
        .expect(404);

      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it('returns 409 VIDEO_UPLOAD_INCOMPLETE for a part list that does not match the storage', async () => {
      const accessToken = await registerConfirmAndLogin(
        'complete-incomplete@example.com',
      );
      const video = await createVideo(accessToken);

      // Nothing was uploaded to this draft, so the submitted part cannot match the
      // parts the storage holds. The 409 is a domain decision, not the store's code.
      const res = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ part_number: 1, etag: 'forged-etag' }] })
        .expect(409);

      expect(res.body.error).toBe('VIDEO_UPLOAD_INCOMPLETE');
    });
  });

  describe('DELETE /videos/:id/upload', () => {
    it('returns 204 and aborts the multipart upload', async () => {
      const accessToken = await registerConfirmAndLogin('delete@example.com');
      const video = await createVideo(accessToken);

      await request(app.getHttpServer())
        .delete(`/videos/${video.id}/upload`)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(204);
    });
  });

  describe('GET /videos/:id', () => {
    it('returns 200 with the draft status and metadata for its owner', async () => {
      const accessToken = await registerConfirmAndLogin('get@example.com');
      const video = await createVideo(accessToken, { title: 'Polled video' });

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.id}`)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      expect(res.body.id).toBe(video.id);
      expect(res.body.public_id).toBe(video.public_id);
      expect(res.body.title).toBe('Polled video');
      expect(res.body.status).toBe('draft');
      expect(res.body.thumbnail_key_present).toBe(false);
      expect(res.body.error_message).toBeNull();
    });

    it('returns 404 VIDEO_NOT_FOUND for an unknown id', async () => {
      const accessToken = await registerConfirmAndLogin('get404@example.com');

      const res = await request(app.getHttpServer())
        .get(`/videos/${UNKNOWN_UUID}`)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(404);

      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });
  });
});
