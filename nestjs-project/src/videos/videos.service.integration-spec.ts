import { ConfigModule } from '@nestjs/config';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { BullModule } from '@nestjs/bullmq';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import {
  StorageObjectNotFoundException,
  VideoUploadIncompleteException,
} from '../common/exceptions/domain.exception';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { originalStorageKey } from './storage/storage.keys';
import { StorageService } from './storage/storage.service';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

// Exercises the real database and the real object storage brought up by Compose.
// Fixtures live under the auto-generated per-video keys the service creates; the
// suite tracks every key it touches and deletes exactly those in `afterAll`.
const SUITE = 'videos-service';

// S3's minimum for a non-final part is 5 MiB; a single (final) part of that size
// keeps the fixture representative without moving a 64 MiB configured part.
const PART_SIZE = 5 * 1024 * 1024;

const ALL_ENTITIES = [User, Channel, Video];

function makeBody(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let index = 0; index < size; index++) {
    buffer[index] = index % 251;
  }
  return buffer;
}

const stripQuotes = (etag: string): string => etag.replace(/"/g, '');

describe('VideosService (integration)', () => {
  let module: TestingModule;
  let service: VideosService;
  let storage: StorageService;
  let dataSource: DataSource;
  let config: ConfigType<typeof storageConfig>;
  // A plain client, built from the same config, used only to clean up the suite's
  // fixtures by the keys it recorded.
  let cleanupClient: S3Client;

  let channelId: string;
  const createdKeys: string[] = [];
  // Multipart uploads the suite starts but deliberately (or incidentally) leaves
  // unfinished, released in `afterAll`.
  const leftoverUploads: { key: string; uploadId: string }[] = [];
  const body = makeBody(PART_SIZE);

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        // VideosModule registers the processing queue (SI-03.7) and the completion path
        // now enqueues a real job, so the suite needs the Bull root AppModule provides.
        BullModule.forRoot({
          connection: {
            host: process.env.REDIS_HOST ?? 'redis',
            port: Number(process.env.REDIS_PORT ?? 6379),
          },
        }),
        VideosModule,
      ],
    }).compile();

    service = module.get(VideosService);
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    config = module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY);

    cleanupClient = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      forcePathStyle: config.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });

    channelId = await seedChannel();
  }, 30000);

  afterAll(async () => {
    // Release any upload the suite started but never completed or aborted (e.g. the
    // tampered-ETag case, whose multipart is deliberately left unfinished).
    if (storage) {
      for (const { key, uploadId } of leftoverUploads) {
        await storage
          .abortMultipartUpload(key, uploadId)
          .catch(() => undefined);
      }
    }

    if (cleanupClient) {
      for (const key of createdKeys) {
        await cleanupClient
          .send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }))
          .catch(() => undefined);
      }
    }

    if (dataSource?.isInitialized) {
      await cleanAllTables(dataSource);
    }

    cleanupClient?.destroy();
    await module?.close();
  });

  async function seedChannel(): Promise<string> {
    const suffix = Date.now();
    const user = await dataSource.getRepository(User).save(
      dataSource.getRepository(User).create({
        email: `${SUITE}-${suffix}@example.com`,
        password: 'hashed',
        is_confirmed: true,
      }),
    );
    const channel = await dataSource.getRepository(Channel).save(
      dataSource.getRepository(Channel).create({
        name: 'Videos integration',
        nickname: `${SUITE}-${suffix}`,
        user_id: user.id,
      }),
    );
    return channel.id;
  }

  it('persists the draft with the caller’s channel, public id and multipart upload id', async () => {
    const draft = await service.createDraft(channelId, {
      title: 'Integration video',
      filename: 'integration.mp4',
      content_type: 'video/mp4',
      size_bytes: PART_SIZE,
    });

    // This upload is never completed or aborted; release it in `afterAll`.
    leftoverUploads.push({
      key: draft.upload.key,
      uploadId: draft.upload.upload_id,
    });

    const row = await dataSource
      .getRepository(Video)
      .findOneBy({ id: draft.id });

    expect(row).not.toBeNull();
    expect(row?.channel_id).toBe(channelId);
    expect(row?.public_id).toBe(draft.public_id);
    expect(row?.multipart_upload_id).not.toBeNull();
    expect(row?.storage_key).toBe(originalStorageKey(draft.public_id));
    expect(row?.upload_part_size).toBe(
      module.get<ConfigType<typeof videosConfig>>(videosConfig.KEY)
        .uploadPartSizeBytes,
    );
    expect(row?.size_bytes).toBe(PART_SIZE);
    expect(row?.status).toBe(VideoStatus.Draft);
  });

  it('completes the multipart upload, clears the upload id and leaves the object readable', async () => {
    const draft = await service.createDraft(channelId, {
      title: 'Completed video',
      filename: 'completed.mp4',
      content_type: 'video/mp4',
      size_bytes: PART_SIZE,
    });

    const key = originalStorageKey(draft.public_id);
    createdKeys.push(key);

    // The client uploads the single part through the presigned URL.
    const [signed] = await service.signParts(draft.id, channelId, [1]);
    const response = await fetch(signed.url, {
      method: 'PUT',
      body: new Uint8Array(body),
    });
    expect(response.status).toBe(200);
    const etag = stripQuotes(response.headers.get('etag') ?? '');
    expect(etag.length).toBeGreaterThan(0);
    await response.arrayBuffer();

    const completion = await service.completeUpload(draft.id, channelId, {
      parts: [{ part_number: 1, etag }],
    });
    expect(completion.status).toBe(VideoStatus.Draft);

    const row = await dataSource
      .getRepository(Video)
      .findOneBy({ id: draft.id });
    expect(row?.multipart_upload_id).toBeNull();

    const head = await storage.headObject(key);
    expect(head.contentLength).toBe(PART_SIZE);
  });

  it('aborts the multipart upload, releasing the parts and clearing the upload id', async () => {
    const draft = await service.createDraft(channelId, {
      title: 'Aborted video',
      filename: 'aborted.mp4',
      content_type: 'video/mp4',
      size_bytes: PART_SIZE,
    });

    const key = originalStorageKey(draft.public_id);
    const before = await dataSource
      .getRepository(Video)
      .findOneBy({ id: draft.id });
    const uploadId = before?.multipart_upload_id;
    expect(uploadId).not.toBeNull();

    await service.abortUpload(draft.id, channelId);

    const after = await dataSource
      .getRepository(Video)
      .findOneBy({ id: draft.id });
    expect(after?.multipart_upload_id).toBeNull();

    // The parts are released: the aborted upload is no longer known to the storage.
    await expect(
      storage.listParts(key, uploadId as string),
    ).rejects.toBeInstanceOf(StorageObjectNotFoundException);
  });

  it('rejects a tampered ETag, leaving the object unfinalised', async () => {
    const draft = await service.createDraft(channelId, {
      title: 'Tampered video',
      filename: 'tampered.mp4',
      content_type: 'video/mp4',
      size_bytes: PART_SIZE,
    });

    const key = originalStorageKey(draft.public_id);
    // The upload is deliberately left unfinished after the rejected completion.
    leftoverUploads.push({
      key: draft.upload.key,
      uploadId: draft.upload.upload_id,
    });

    // A real part is uploaded, then completed with a forged ETag.
    const [signed] = await service.signParts(draft.id, channelId, [1]);
    const response = await fetch(signed.url, {
      method: 'PUT',
      body: new Uint8Array(body),
    });
    expect(response.status).toBe(200);
    await response.arrayBuffer();

    await expect(
      service.completeUpload(draft.id, channelId, {
        parts: [{ part_number: 1, etag: 'forged-etag' }],
      }),
    ).rejects.toBeInstanceOf(VideoUploadIncompleteException);

    // The completion never ran: no object exists at the video's key.
    await expect(storage.headObject(key)).rejects.toBeInstanceOf(
      StorageObjectNotFoundException,
    );

    const row = await dataSource
      .getRepository(Video)
      .findOneBy({ id: draft.id });
    expect(row?.multipart_upload_id).not.toBeNull();
  });
});
