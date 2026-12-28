import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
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

// A distinctive attempt budget: asserting on this value (rather than a literal 3) is
// what proves the producer reads it from the config instead of carrying a constant.
const CONFIGURED_ATTEMPTS = 7;
const OTHER_CONFIGURED_ATTEMPTS = 2;

const VIDEOS_CONFIG = {
  maxSizeBytes: 10 * 1024 * 1024,
  uploadPartSizeBytes: 5 * 1024 * 1024,
  allowedContentTypes: ['video/mp4', 'video/webm'],
  thumbnailWidth: 1280,
  thumbnailQuality: 2,
  processingMaxAttempts: CONFIGURED_ATTEMPTS,
};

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

describe('VideosQueueService', () => {
  let module: TestingModule | undefined;
  let service: VideosQueueService;
  let queue: { add: jest.Mock };

  async function createService(config: typeof VIDEOS_CONFIG): Promise<void> {
    queue = { add: jest.fn().mockResolvedValue(undefined) };

    module = await Test.createTestingModule({
      providers: [
        VideosQueueService,
        { provide: getQueueToken(VIDEO_QUEUE_NAME), useValue: queue },
        { provide: videosConfig.KEY, useValue: config },
      ],
    }).compile();

    service = module.get(VideosQueueService);
  }

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('enqueues a process-video job with the contract payload', async () => {
    await createService(VIDEOS_CONFIG);
    const video = makeVideo();

    await service.enqueueProcessing(video);

    expect(queue.add).toHaveBeenCalledTimes(1);
    const [jobName, payload] = queue.add.mock.calls[0];

    expect(jobName).toBe(PROCESS_VIDEO_JOB_NAME);
    // Field-by-field against the Events/Messages contract.
    expect(payload).toEqual({
      videoId: video.id,
      publicId: video.public_id,
      channelId: video.channel_id,
      storageKey: originalStorageKey(video.public_id),
      contentType: 'video/mp4',
      sizeBytes: 1073741824,
    });
    // The attempt count lives on the BullMQ job (`attemptsMade`), never in the message.
    expect(payload).not.toHaveProperty('attempt');
  });

  it('configures the job with exponential backoff and bounded retention', async () => {
    await createService(VIDEOS_CONFIG);

    await service.enqueueProcessing(makeVideo());

    const options = queue.add.mock.calls[0][2];
    expect(options.backoff).toEqual(PROCESSING_JOB_BACKOFF);
    expect(options.backoff.type).toBe('exponential');
    expect(options.removeOnComplete).toBe(PROCESSING_JOBS_KEPT_ON_COMPLETE);
    expect(options.removeOnFail).toBe(PROCESSING_JOBS_KEPT_ON_FAIL);
  });

  it('takes the attempt budget from the injected config, not a literal', async () => {
    await createService(VIDEOS_CONFIG);
    expect(queue.add.mock.calls).toHaveLength(0);

    await service.enqueueProcessing(makeVideo());
    expect(queue.add.mock.calls[0][2].attempts).toBe(CONFIGURED_ATTEMPTS);

    // Rebuild with a different configured value: the enqueued attempts must follow it.
    await module?.close();
    await createService({
      ...VIDEOS_CONFIG,
      processingMaxAttempts: OTHER_CONFIGURED_ATTEMPTS,
    });

    await service.enqueueProcessing(makeVideo());
    expect(queue.add.mock.calls[0][2].attempts).toBe(OTHER_CONFIGURED_ATTEMPTS);
    expect(OTHER_CONFIGURED_ATTEMPTS).not.toBe(CONFIGURED_ATTEMPTS);
  });
});
