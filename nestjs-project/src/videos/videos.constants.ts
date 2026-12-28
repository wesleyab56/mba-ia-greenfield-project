import queueConfig from '../config/queue.config';

/**
 * The queue name is structural: `BullModule.registerQueue` and `@InjectQueue` take it
 * at class-definition time, so it cannot be injected through the `ConfigService`. It is
 * read here, once, from the same queue config namespace the rest of the app uses
 * (`VIDEO_QUEUE_NAME`), so the literal lives only in `queue.config.ts` and never has to
 * be copied — and a change of the env var moves the producer with it.
 */
export const VIDEO_QUEUE_NAME: string = queueConfig().queueName;

/** Job name; the worker dispatches on `job.name` (BullMQ has no `@Process(name)`). */
export const PROCESS_VIDEO_JOB_NAME = 'process-video';

/**
 * Retry policy for the processing job (TD-09): exponential backoff and bounded
 * retention, so a busy queue cannot grow without limit. The one configurable part —
 * the attempt budget — is `VIDEO_PROCESSING_MAX_ATTEMPTS` and is applied by the
 * producer, which owns the per-job options.
 */
export const PROCESSING_JOB_BACKOFF = {
  type: 'exponential',
  delay: 1000,
} as const;

/** Completed jobs kept for inspection; older ones are auto-removed. */
export const PROCESSING_JOBS_KEPT_ON_COMPLETE = 100;

/** Failed jobs kept for inspection; older ones are auto-removed. */
export const PROCESSING_JOBS_KEPT_ON_FAIL = 100;
