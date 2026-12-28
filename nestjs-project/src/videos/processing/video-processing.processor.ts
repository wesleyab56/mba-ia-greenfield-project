import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Job } from 'bullmq';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from 'typeorm';
import videosConfig from '../../config/videos.config';
import { DomainException } from '../../common/exceptions/domain.exception';
import { Video, VideoStatus } from '../entities/video.entity';
import { StorageService } from '../storage/storage.service';
import { thumbnailStorageKey } from '../storage/storage.keys';
import type { ProcessVideoPayload } from '../videos-queue.service';
import { PROCESS_VIDEO_JOB_NAME, VIDEO_QUEUE_NAME } from '../videos.constants';
import {
  MetadataExtractionException,
  MetadataExtractor,
  type VideoMetadata,
} from './metadata-extractor';
import {
  ThumbnailGenerationException,
  ThumbnailGenerator,
} from './thumbnail-generator';

// The three failure messages that are safe to persist: a domain exception raised
// by the storage adapter already carries a fixed, redacted message, and the two
// processing exceptions do too. Anything else is collapsed to a generic string, so
// no filesystem path, raw stderr, or infrastructure detail can reach the row.
const GENERIC_FAILURE_MESSAGE = 'Video processing failed';

// MIME type of the generated thumbnail (TD-11: `videos/{public_id}/thumbnail.jpg`).
const THUMBNAIL_CONTENT_TYPE = 'image/jpeg';

// Temporary file names inside a per-job scratch directory.
const ORIGINAL_FILE_NAME = 'original';
const THUMBNAIL_FILE_NAME = 'thumbnail.jpg';

/**
 * The worker's single job handler (TD-03). It consumes the `process-video` job the
 * API publishes to the shared queue, drives a video through TD-09's lifecycle
 * (`draft → processing → ready`, or `processing → error` once the attempt budget is
 * spent), and never runs in the API process.
 *
 * `@nestjs/bullmq` has no `@Process(name)` decorator, so jobs are dispatched on
 * `job.name` inside `process`. A redelivered job for a terminal (`ready` or `error`)
 * video is a no-op; a retry re-enters the still-`processing` row and overwrites its
 * own outputs, so processing is idempotent rather than once-only.
 */
@Processor(VIDEO_QUEUE_NAME)
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    private readonly metadataExtractor: MetadataExtractor,
    private readonly thumbnailGenerator: ThumbnailGenerator,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {
    super();
  }

  async process(job: Job<ProcessVideoPayload, void, string>): Promise<void> {
    if (job.name !== PROCESS_VIDEO_JOB_NAME) {
      this.logger.warn(`Ignoring job with unknown name "${job.name}"`);
      return;
    }

    const payload = job.data;
    const video = await this.videoRepository.findOne({
      where: { id: payload.videoId },
    });

    if (!video) {
      // The producer enqueues only after the row is committed (TD-01), so a missing
      // row means it was deleted afterwards. Retrying cannot conjure it back.
      this.logger.warn(
        `Skipping processing: video ${payload.videoId} no longer exists`,
      );
      return;
    }

    // TD-09: `ready` and `error` are terminal for this phase. A redelivered job
    // therefore leaves the row and its thumbnail untouched instead of rewriting them.
    if (
      video.status === VideoStatus.Ready ||
      video.status === VideoStatus.Error
    ) {
      this.logger.log(`No-op: video ${video.id} is already "${video.status}"`);
      return;
    }

    try {
      await this.runProcessing(video, payload);
    } catch (err) {
      const attempts = this.attemptBudget(job);
      const finalAttempt = job.attemptsMade + 1 >= attempts;
      this.logger.error(
        `Processing failed for video ${video.id} (attempt ${job.attemptsMade + 1}/${attempts})` +
          (finalAttempt ? ' — attempt budget exhausted' : ''),
      );

      if (finalAttempt) {
        await this.markError(video, err);
      }

      // A thrown Error is what makes BullMQ retry, or — on the final attempt —
      // record the failure. Throwing a string would not retry (library-refs).
      throw err instanceof Error ? err : new Error('Video processing failed');
    }
  }

  private async runProcessing(
    video: Video,
    payload: ProcessVideoPayload,
  ): Promise<void> {
    // draft → processing on pickup. On a retry the row is already `processing`, so
    // this transition is skipped and the reprocessing continues from where it is.
    if (video.status === VideoStatus.Draft) {
      video.status = VideoStatus.Processing;
      await this.videoRepository.save(video);
    }

    // A per-job scratch directory, removed in `finally` even on failure.
    const workDir = await mkdtemp(join(tmpdir(), 'streamtube-video-'));
    try {
      const originalPath = join(workDir, ORIGINAL_FILE_NAME);
      const thumbnailPath = join(workDir, THUMBNAIL_FILE_NAME);

      // Download the original to a local file, streaming to disk rather than into
      // memory (a video can be gigabytes). TRADE-OFF: the cheaper alternative is to
      // hand ffprobe/ffmpeg a presigned URL and skip the full download entirely, at
      // the cost of coupling the media tools to a short-lived signed URL and losing
      // the local-file guarantee the temp-file path gives; this phase keeps the
      // download-and-process-locally path on purpose.
      await this.storage.getObjectToFile(payload.storageKey, originalPath);

      const metadata = await this.metadataExtractor.extract(originalPath);

      await this.thumbnailGenerator.generate(
        originalPath,
        metadata.durationSeconds ?? 0,
        thumbnailPath,
      );

      const thumbnailKey = thumbnailStorageKey(payload.publicId);
      await this.storage.putObject(
        thumbnailKey,
        createReadStream(thumbnailPath),
        THUMBNAIL_CONTENT_TYPE,
      );

      // processing → ready, persisting everything the phase expects (TD-09).
      video.status = VideoStatus.Ready;
      video.processed_at = new Date();
      video.duration_seconds = metadata.durationSeconds;
      video.metadata = this.buildMetadata(metadata);
      video.thumbnail_key = thumbnailKey;
      video.error_message = null;
      await this.videoRepository.save(video);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  // Persist the terminal `error` state with a redacted reason. Guarded against a
  // concurrent writer having already reached a terminal state.
  private async markError(video: Video, err: unknown): Promise<void> {
    if (
      video.status === VideoStatus.Ready ||
      video.status === VideoStatus.Error
    ) {
      return;
    }
    video.status = VideoStatus.Error;
    video.error_message = redactFailure(err);
    await this.videoRepository.save(video);
  }

  private attemptBudget(job: Job<ProcessVideoPayload, void, string>): number {
    // The producer sets `attempts` from the config, so it is normally present on the
    // job; the configured value is the fallback when a job was enqueued without it.
    return job.opts.attempts ?? this.config.processingMaxAttempts;
  }

  private buildMetadata(metadata: VideoMetadata): Record<string, unknown> {
    return {
      width: metadata.width,
      height: metadata.height,
      codec: metadata.videoCodec,
      bit_rate: metadata.bitRate,
      size_bytes: metadata.sizeBytes,
      container_format: metadata.containerFormat,
      stream_count: metadata.streamCount,
    };
  }
}

// Only messages known to be safe are persisted; every other error becomes the
// generic string. A `DomainException` (the storage adapter's failures) and the two
// processing exceptions all carry fixed messages by construction.
function redactFailure(err: unknown): string {
  if (
    err instanceof DomainException ||
    err instanceof MetadataExtractionException ||
    err instanceof ThumbnailGenerationException
  ) {
    return err.message;
  }
  return GENERIC_FAILURE_MESSAGE;
}
