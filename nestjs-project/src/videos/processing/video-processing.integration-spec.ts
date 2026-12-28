import { BullModule } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import type { ConfigType } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import {
  DeleteObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Queue, QueueEvents } from 'bullmq';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import storageConfig from '../../config/storage.config';
import videosConfig from '../../config/videos.config';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { MetadataExtractor } from './metadata-extractor';
import { ThumbnailGenerator } from './thumbnail-generator';
import { VideoProcessingProcessor } from './video-processing.processor';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from '../entities/video.entity';
import {
  originalStorageKey,
  suiteStoragePrefix,
  testPublicId,
  thumbnailStorageKey,
} from '../storage/storage.keys';
import { StorageService } from '../storage/storage.service';
import { VideosModule } from '../videos.module';
import type { ProcessVideoPayload } from '../videos-queue.service';
import {
  PROCESS_VIDEO_JOB_NAME,
  PROCESSING_JOB_BACKOFF,
  PROCESSING_JOBS_KEPT_ON_COMPLETE,
  PROCESSING_JOBS_KEPT_ON_FAIL,
  VIDEO_QUEUE_NAME,
} from '../videos.constants';

// Integration: the real database, the real object storage and the real Redis brought
// up by Compose. A job is submitted to the real queue and consumed by the real worker
// the module wires; nothing here is mocked. The suite's fixtures live under its own
// storage prefix and are deleted in `afterAll`, along with the queue and the rows.
// The `public_id` column is `varchar(24)` (matching the cuid2 ids the API generates),
// so the suite's short name keeps `test-vproc-*` fixtures inside that bound.
const SUITE = 'vproc';
const ALL_ENTITIES = [User, Channel, Video];

// ffprobe's fixed, redacted message for an input it cannot decode (TD-04). A text
// file renamed to `.mp4` fails here; the raw stderr and its path never reach the row.
const EXPECTED_FAILURE_MESSAGE = 'Video metadata could not be extracted';

function redisConnection() {
  return {
    host: process.env.REDIS_HOST ?? 'redis',
    port: Number(process.env.REDIS_PORT ?? 6379),
    ...(process.env.REDIS_PASSWORD
      ? { password: process.env.REDIS_PASSWORD }
      : {}),
  };
}

describe('VideoProcessingProcessor (integration)', () => {
  let module: TestingModule;
  let app: INestApplication;
  let dataSource: DataSource;
  let repository: Repository<Video>;
  let storage: StorageService;
  let config: ConfigType<typeof videosConfig>;
  let storageConfiguration: ConfigType<typeof storageConfig>;

  // Raw handles over the real queue: the test publishes jobs here and watches them,
  // while the worker instantiated by the module consumes them.
  let queue: Queue;
  let events: QueueEvents;
  // A plain client, built from the same config, used only to clean the suite's objects.
  let cleanupClient: S3Client;

  let channelId: string;
  let workDir: string;
  let videoFixture: Buffer;
  let nonVideoFixture: Buffer;

  // Shared across the ordered tests: the ready video the redelivery test re-uses.
  let readyVideoId: string;
  let readyThumbnailKey: string;
  let readyPayload: ProcessVideoPayload;

  function jobOptions() {
    return {
      attempts: config.processingMaxAttempts,
      backoff: PROCESSING_JOB_BACKOFF,
      removeOnComplete: PROCESSING_JOBS_KEPT_ON_COMPLETE,
      removeOnFail: PROCESSING_JOBS_KEPT_ON_FAIL,
    };
  }

  function payloadFor(
    id: string,
    publicId: string,
    sizeBytes: number,
  ): ProcessVideoPayload {
    return {
      videoId: id,
      publicId,
      channelId,
      storageKey: originalStorageKey(publicId),
      contentType: 'video/mp4',
      sizeBytes,
    };
  }

  async function waitFor<T>(
    probe: () => Promise<T | undefined>,
    timeoutMs = 30000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await probe();
      if (value !== undefined) {
        return value;
      }
      if (Date.now() > deadline) {
        throw new Error('Timed out waiting for condition');
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        BullModule.forRoot({ connection: redisConnection() }),
        // The real worker module graph: the routed processor is provided here, so the
        // Bull explorer wires a real Worker against the queue VideosModule registers.
        TypeOrmModule.forFeature([Video]),
        VideosModule,
      ],
      providers: [
        MetadataExtractor,
        ThumbnailGenerator,
        VideoProcessingProcessor,
      ],
    }).compile();

    // The BullMQ workers a `@Processor` declares are created on application
    // bootstrap, so the context has to be initialized (not merely compiled) for the
    // real consumer to attach to the queue.
    app = module.createNestApplication();
    await app.init();

    dataSource = module.get(DataSource);
    repository = module.get(getRepositoryToken(Video));
    storage = module.get(StorageService);
    config = module.get<ConfigType<typeof videosConfig>>(videosConfig.KEY);
    storageConfiguration = module.get<ConfigType<typeof storageConfig>>(
      storageConfig.KEY,
    );

    cleanupClient = new S3Client({
      endpoint: storageConfiguration.endpoint,
      region: storageConfiguration.region,
      credentials: {
        accessKeyId: storageConfiguration.accessKey,
        secretAccessKey: storageConfiguration.secretKey,
      },
      forcePathStyle: storageConfiguration.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });

    queue = new Queue(VIDEO_QUEUE_NAME, { connection: redisConnection() });
    events = new QueueEvents(VIDEO_QUEUE_NAME, {
      connection: redisConnection(),
    });
    await events.waitUntilReady();
    await queue.obliterate({ force: true });

    channelId = await seedChannel();

    workDir = await mkdtemp(join(tmpdir(), 'video-processing-'));
    const videoPath = join(workDir, 'fixture.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=2:size=320x240:rate=15',
        '-pix_fmt',
        'yuv420p',
        '-c:v',
        'libx264',
        videoPath,
      ],
      { stdio: 'ignore' },
    );
    videoFixture = await readFile(videoPath);

    // A file that is not decodable video: plain text with an .mp4 name.
    const brokenPath = join(workDir, 'not-a-video.mp4');
    await writeFile(brokenPath, 'this is not a video file\n');
    nonVideoFixture = await readFile(brokenPath);
  }, 60000);

  afterAll(async () => {
    await queue.drain(true).catch(() => undefined);
    await queue.obliterate({ force: true }).catch(() => undefined);

    if (cleanupClient) {
      const listed = await cleanupClient
        .send(
          new ListObjectsV2Command({
            Bucket: storageConfiguration.bucket,
            Prefix: suiteStoragePrefix(SUITE),
          }),
        )
        .catch(() => ({ Contents: [] as { Key?: string }[] }));

      for (const object of listed.Contents ?? []) {
        if (object.Key) {
          await cleanupClient
            .send(
              new DeleteObjectCommand({
                Bucket: storageConfiguration.bucket,
                Key: object.Key,
              }),
            )
            .catch(() => undefined);
        }
      }
    }

    if (dataSource?.isInitialized) {
      await cleanAllTables(dataSource);
    }

    await events?.close();
    await queue?.close();
    cleanupClient?.destroy();
    await rm(workDir, { recursive: true, force: true });
    await app?.close();
  }, 30000);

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
        name: 'Video processing integration',
        nickname: `${SUITE}-${suffix}`,
        user_id: user.id,
      }),
    );
    return channel.id;
  }

  async function seedDraftVideo(publicId: string): Promise<Video> {
    return repository.save(
      repository.create({
        channel_id: channelId,
        public_id: publicId,
        title: 'Worker integration video',
        status: VideoStatus.Draft,
        storage_key: originalStorageKey(publicId),
        multipart_upload_id: null,
        upload_part_size: null,
        size_bytes: 1024,
        content_type: 'video/mp4',
      }),
    );
  }

  it('flips the row draft to processing to ready, persists the metadata and writes the thumbnail', async () => {
    const publicId = testPublicId(SUITE, 'success');
    const video = await seedDraftVideo(publicId);
    readyVideoId = video.id;
    readyThumbnailKey = thumbnailStorageKey(publicId);

    await storage.putObject(
      originalStorageKey(publicId),
      videoFixture,
      'video/mp4',
    );

    // Gate the download so the intermediate `processing` state can be observed
    // deterministically instead of raced against the (fast) real processing.
    const through = storage.getObjectToFile.bind(storage);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gateSpy = jest
      .spyOn(storage, 'getObjectToFile')
      .mockImplementation(async (key, filePath) => {
        await gate;
        return through(key, filePath);
      });

    readyPayload = payloadFor(video.id, publicId, videoFixture.length);
    const job = await queue.add(
      PROCESS_VIDEO_JOB_NAME,
      readyPayload,
      jobOptions(),
    );

    // draft → processing: observed while the download is still blocked.
    const processingRow = await waitFor(async () => {
      const row = await repository.findOneBy({ id: video.id });
      return row?.status === VideoStatus.Processing ? row : undefined;
    });
    console.log(
      '[worker] observed status while processing:',
      processingRow.status,
    );
    expect(processingRow.status).toBe(VideoStatus.Processing);

    release();

    // processing → ready.
    const readyRow = await waitFor(async () => {
      const row = await repository.findOneBy({ id: video.id });
      return row?.status === VideoStatus.Ready ? row : undefined;
    });
    console.log(
      '[worker] ready row:',
      JSON.stringify({
        status: readyRow.status,
        duration_seconds: readyRow.duration_seconds,
        metadata: readyRow.metadata,
        thumbnail_key: readyRow.thumbnail_key,
      }),
    );

    expect(readyRow.status).toBe(VideoStatus.Ready);
    expect(readyRow.thumbnail_key).toBe(readyThumbnailKey);
    expect(readyRow.processed_at).not.toBeNull();
    expect(readyRow.error_message).toBeNull();
    expect(readyRow.duration_seconds).toBeGreaterThan(1.5);
    expect(readyRow.duration_seconds).toBeLessThan(2.5);
    expect(readyRow.metadata).toMatchObject({
      width: 320,
      height: 240,
      codec: 'h264',
    });

    await job.waitUntilFinished(events, 30000);

    // The thumbnail is real bytes in the real storage, with the JPEG content type.
    const thumbnailHead = await storage.headObject(readyThumbnailKey);
    console.log('[worker] thumbnail head:', JSON.stringify(thumbnailHead));
    expect(thumbnailHead.contentLength).toBeGreaterThan(0);
    expect(thumbnailHead.contentType).toBe('image/jpeg');

    gateSpy.mockRestore();
  }, 60000);

  it('treats a redelivered job for a ready video as a no-op', async () => {
    const putSpy = jest.spyOn(storage, 'putObject');
    const row = await repository.findOneBy({ id: readyVideoId });

    const job = await queue.add(
      PROCESS_VIDEO_JOB_NAME,
      readyPayload,
      jobOptions(),
    );
    await job.waitUntilFinished(events, 30000);

    // The processor returned early: it neither rewrote the row nor re-uploaded the
    // thumbnail, so the object and the metadata survive untouched.
    expect(putSpy).not.toHaveBeenCalled();

    const after = await repository.findOneBy({ id: readyVideoId });
    expect(after?.status).toBe(VideoStatus.Ready);
    expect(after?.processed_at?.toISOString()).toBe(
      row?.processed_at?.toISOString(),
    );
    expect(after?.thumbnail_key).toBe(row?.thumbnail_key);
    expect(after?.duration_seconds).toBe(row?.duration_seconds);

    const thumbnailHead = await storage.headObject(readyThumbnailKey);
    expect(thumbnailHead.contentLength).toBeGreaterThan(0);

    putSpy.mockRestore();
  }, 30000);

  it('ends a non-decodable video in error with a redacted message after the configured attempts', async () => {
    const publicId = testPublicId(SUITE, 'broken');
    const video = await seedDraftVideo(publicId);

    // The stored object is the text file: ffprobe cannot decode it.
    await storage.putObject(
      originalStorageKey(publicId),
      nonVideoFixture,
      'video/mp4',
    );

    const payload = payloadFor(video.id, publicId, nonVideoFixture.length);
    const job = await queue.add(PROCESS_VIDEO_JOB_NAME, payload, jobOptions());

    // The attempt budget is exhausted only after the backoff between attempts, so
    // the row is `error` a few seconds in.
    const errorRow = await waitFor(async () => {
      const row = await repository.findOneBy({ id: video.id });
      return row?.status === VideoStatus.Error ? row : undefined;
    }, 40000);
    console.log(
      '[worker] error row:',
      JSON.stringify({
        status: errorRow.status,
        error_message: errorRow.error_message,
        attempts_made: (await queue.getJob(job.id as string))?.attemptsMade,
      }),
    );

    expect(errorRow.status).toBe(VideoStatus.Error);
    expect(errorRow.error_message).toBe(EXPECTED_FAILURE_MESSAGE);
    // Redaction: never a filesystem path or raw ffmpeg stderr.
    expect(errorRow.error_message).not.toContain(workDir);
    expect(errorRow.error_message).not.toContain('ffprobe');
    expect(errorRow.error_message).not.toContain('ffmpeg');
    expect(errorRow.error_message).not.toContain('/tmp');
    expect(errorRow.thumbnail_key).toBeNull();

    const finished = await queue.getJob(job.id as string);
    expect(finished?.attemptsMade).toBe(config.processingMaxAttempts);
    expect(await finished?.getState()).toBe('failed');
  }, 60000);
});
