import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Queue } from 'bullmq';
import videosConfig from '../config/videos.config';
import { Video } from './entities/video.entity';
import { originalStorageKey } from './storage/storage.keys';
import {
  PROCESS_VIDEO_JOB_NAME,
  PROCESSING_JOB_BACKOFF,
  PROCESSING_JOBS_KEPT_ON_COMPLETE,
  PROCESSING_JOBS_KEPT_ON_FAIL,
  VIDEO_QUEUE_NAME,
} from './videos.constants';

/**
 * Payload of the `process-video` job (phase-03-videos Events/Messages). It carries only
 * identifiers, the storage key and the declared media facts — the worker reads the row
 * for everything else, so the message never becomes a second copy of the data model.
 * The attempt count is deliberately absent: BullMQ tracks it on the job (`attemptsMade`).
 */
export interface ProcessVideoPayload {
  videoId: string;
  publicId: string;
  channelId: string;
  storageKey: string;
  contentType: string;
  sizeBytes: number;
}

/**
 * Publishes the video processing job (TD-01). This is the only producer of the
 * `process-video` job; the worker (SI-03.8) is its only consumer. It is called from the
 * upload completion path, **after** the draft row has been committed, so a failed
 * commit never leaves a job pointing at a row that does not exist (TD-01's dual-write
 * mitigation).
 */
@Injectable()
export class VideosQueueService {
  constructor(
    @InjectQueue(VIDEO_QUEUE_NAME)
    private readonly queue: Queue,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  async enqueueProcessing(video: Video): Promise<void> {
    await this.queue.add(PROCESS_VIDEO_JOB_NAME, this.buildPayload(video), {
      // The attempt budget is the configured one, paired with exponential backoff and
      // bounded retention so the queue cannot grow without limit (TD-09).
      attempts: this.config.processingMaxAttempts,
      backoff: PROCESSING_JOB_BACKOFF,
      removeOnComplete: PROCESSING_JOBS_KEPT_ON_COMPLETE,
      removeOnFail: PROCESSING_JOBS_KEPT_ON_FAIL,
    });
  }

  private buildPayload(video: Video): ProcessVideoPayload {
    const { content_type: contentType, size_bytes: sizeBytes } = video;
    // A video reaching the completion path always carries these; a null here is an
    // invariant violation, so it is surfaced rather than sent as a broken message.
    if (contentType === null || sizeBytes === null) {
      throw new Error(
        `Cannot enqueue processing for video ${video.id}: media facts are unknown`,
      );
    }

    return {
      videoId: video.id,
      publicId: video.public_id,
      channelId: video.channel_id,
      // The key is derived through the shared builder rather than assembled by hand,
      // so the producer and the worker can never disagree on where the media lives.
      storageKey: originalStorageKey(video.public_id),
      contentType,
      sizeBytes,
    };
  }
}
