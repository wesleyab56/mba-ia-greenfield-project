import { BullModule } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { Queue, QueueEvents } from 'bullmq';
import queueConfig from '../config/queue.config';
import videosConfig from '../config/videos.config';
import { Video, VideoStatus } from './entities/video.entity';
import { originalStorageKey } from './storage/storage.keys';
import {
  PROCESS_VIDEO_JOB_NAME,
  PROCESSING_JOB_BACKOFF,
  PROCESSING_JOBS_KEPT_ON_COMPLETE,
  PROCESSING_JOBS_KEPT_ON_FAIL,
  VIDEO_QUEUE_NAME,
} from './videos.constants';
import { VideosQueueService } from './videos-queue.service';

// The raw BullMQ connection, read from the environment the same way the app's queue
// config does (there is no official test helper for BullMQ — library-refs).
function redisConnection() {
  return {
    host: process.env.REDIS_HOST ?? 'redis',
    port: Number(process.env.REDIS_PORT ?? 6379),
    ...(process.env.REDIS_PASSWORD
      ? { password: process.env.REDIS_PASSWORD }
      : {}),
  };
}

function makeVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    channel_id: '22222222-2222-2222-2222-222222222222',
    public_id: 'public-1',
    title: 'A video',
    status: VideoStatus.Draft,
    storage_key: 'videos/public-1/original',
    multipart_upload_id: null,
    upload_part_size: null,
    size_bytes: 1073741824,
    content_type: 'video/mp4',
    thumbnail_key: null,
    duration_seconds: null,
    metadata: null,
    error_message: null,
    processed_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    channel: undefined as never,
    ...overrides,
  };
}

// Exercises the real Redis brought up by Compose: the producer puts a job on the same
// queue the worker consumes from, and the suite drains and obliterates it so repeated
// runs start clean (the shared isolation helper lands in SI-03.10).
describe('VideosQueueService (integration)', () => {
  let module: TestingModule;
  let service: VideosQueueService;
  let config: ConfigType<typeof videosConfig>;
  // Raw handles over the real queue, used only to inspect and clean it up.
  let queue: Queue;
  let events: QueueEvents;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [queueConfig, videosConfig],
        }),
        BullModule.forRoot({ connection: redisConnection() }),
        BullModule.registerQueue({ name: VIDEO_QUEUE_NAME }),
      ],
      providers: [VideosQueueService],
    }).compile();

    service = module.get(VideosQueueService);
    config = module.get<ConfigType<typeof videosConfig>>(videosConfig.KEY);

    queue = new Queue(VIDEO_QUEUE_NAME, { connection: redisConnection() });
    events = new QueueEvents(VIDEO_QUEUE_NAME, {
      connection: redisConnection(),
    });
    await events.waitUntilReady();
  }, 30000);

  beforeEach(async () => {
    // Start every test from an empty queue so a leftover job cannot leak in.
    await queue.obliterate({ force: true });
  });

  afterAll(async () => {
    // Leave the real queue empty so a rerun (or a neighbouring suite) starts clean.
    await queue.drain(true);
    await queue.obliterate({ force: true });
    await events.close();
    await queue.close();
    await module.close();
  });

  it('puts one process-video job on the real queue with the contract data and options', async () => {
    const video = makeVideo();

    await service.enqueueProcessing(video);

    const jobs = await queue.getJobs(['waiting']);
    expect(jobs).toHaveLength(1);
    const [job] = jobs;

    expect(job.name).toBe(PROCESS_VIDEO_JOB_NAME);
    expect(job.data).toEqual({
      videoId: video.id,
      publicId: video.public_id,
      channelId: video.channel_id,
      storageKey: originalStorageKey(video.public_id),
      contentType: 'video/mp4',
      sizeBytes: 1073741824,
    });
    expect(job.data).not.toHaveProperty('attempt');

    expect(job.opts.attempts).toBe(config.processingMaxAttempts);
    expect(job.opts.backoff).toEqual(PROCESSING_JOB_BACKOFF);
    expect(job.opts.removeOnComplete).toBe(PROCESSING_JOBS_KEPT_ON_COMPLETE);
    expect(job.opts.removeOnFail).toBe(PROCESSING_JOBS_KEPT_ON_FAIL);
  });

  it('leaves the queue empty after drain and obliterate, so the suite can rerun', async () => {
    await service.enqueueProcessing(makeVideo());
    expect(await queue.getJobs(['waiting'])).toHaveLength(1);

    await queue.drain(true);
    await queue.obliterate({ force: true });

    expect(await queue.getJobs(['waiting'])).toHaveLength(0);
  });
});
