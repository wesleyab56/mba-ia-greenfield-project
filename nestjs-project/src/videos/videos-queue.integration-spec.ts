import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import queueConfig from '../config/queue.config';
import videosConfig from '../config/videos.config';
import {
  createTestQueue,
  drainProductionQueue,
  testQueueConnection,
  type SuiteTestQueue,
} from '../test/queue-isolation';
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

const SUITE = 'videos-queue';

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

// Exercises the real Redis brought up by Compose, but through the **test queue** and
// not the production one. The suite asserts a job is still `waiting`, and a live
// `video-worker` container consumes the production queue — asserting there would be
// a race the worker usually wins. So the service's production token is overridden to
// a raw `Queue` on the un-consumed test queue: the service still runs exactly as in
// production (same job name, payload and options), but nothing it enqueues is drained
// by a live consumer, and the assertion is deterministic. The recipe lives in
// `src/test/queue-isolation.ts`; production leftovers are drained in `afterAll`.
describe('VideosQueueService (integration)', () => {
  let module: TestingModule;
  let service: VideosQueueService;
  let config: ConfigType<typeof videosConfig>;
  let testQueue: SuiteTestQueue;

  beforeAll(async () => {
    testQueue = createTestQueue(SUITE);

    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [queueConfig, videosConfig],
        }),
        BullModule.forRoot({ connection: testQueueConnection() }),
        BullModule.registerQueue({ name: VIDEO_QUEUE_NAME }),
      ],
      providers: [VideosQueueService],
    })
      // Bind the production queue token to a Queue on the test queue. The token has
      // to exist (hence `registerQueue` above), and the raw `Queue` is ours, so this
      // suite closes it (Nest will not).
      .overrideProvider(getQueueToken(VIDEO_QUEUE_NAME))
      .useValue(testQueue.queue)
      .compile();

    service = module.get(VideosQueueService);
    config = module.get<ConfigType<typeof videosConfig>>(videosConfig.KEY);
  }, 30000);

  beforeEach(async () => {
    // Start every test from an empty test queue so a leftover job cannot leak in.
    await testQueue.obliterateTestQueue();
  });

  afterAll(async () => {
    await testQueue.close();
    // If a job from this suite reached the production queue, do not leave it failing
    // on the live worker.
    await drainProductionQueue();
    await module.close();
  });

  it('puts one process-video job on the queue with the contract data and options', async () => {
    const video = makeVideo();

    await service.enqueueProcessing(video);

    const jobs = await testQueue.queue.getJobs(['waiting']);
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

  it('leaves the test queue empty after drain and obliterate, so the suite can rerun', async () => {
    await service.enqueueProcessing(makeVideo());
    expect(await testQueue.queue.getJobs(['waiting'])).toHaveLength(1);

    await testQueue.drainTestQueue();
    await testQueue.obliterateTestQueue();

    expect(await testQueue.queue.getJobs(['waiting'])).toHaveLength(0);
  });
});
