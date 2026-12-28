import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import type { Job, JobsOptions } from 'bullmq';
import queueConfig from '../config/queue.config';
import {
  PROCESS_VIDEO_JOB_NAME,
  VIDEO_QUEUE_NAME,
} from '../videos/videos.constants';

/**
 * Queue isolation for the shared Redis state (SI-03.10, closes DG-3).
 *
 * Why a *separate* queue exists at all: the stack the evaluator runs is
 * `docker compose up -d && npm test`, and `up -d` starts the real `video-worker`
 * container — a live consumer of the production queue. A suite that enqueues a
 * real job and then asserts on `getJobs(['waiting'])` therefore races the worker:
 * the job is consumed before the assertion runs, and a leftover production job can
 * even mutate a video row in the middle of another suite's assertions. The fix is
 * not to stop the worker (the Definition of Done must hold with the whole stack up)
 * and not to hope for lucky ordering: it is to make the assertion depend on an
 * *absent* consumer rather than on timing.
 *
 * So this helper owns a second queue, `<production name>-spec`, that **the container
 * never consumes**: no worker in the stack subscribes to it, so a job put there is
 * drained only by whoever the *suite* attaches, on purpose. That is what makes a
 * suite deterministic in either of its two shapes:
 *
 * - **No consumer at all** — assertions on queue content. A suite that wants to
 *   assert "one job is waiting" puts the job on the test queue and reads it back
 *   there; nothing consumes it, so the assertion cannot lose a race. Suites that
 *   exercise the *service* (which injects the queue by token) keep the production
 *   token but bind it to a `Queue` on the test queue, so the service is still driven
 *   exactly as in production (same job name, payload and options) while nothing it
 *   enqueues is drained by a live consumer:
 *
 *   ```ts
 *   const testQueue = createTestQueue('some-suite');
 *   // in the testing module:
 *   .overrideProvider(getQueueToken(VIDEO_QUEUE_NAME)).useValue(testQueue.queue)
 *   ```
 *
 *   `BullModule.registerQueue` still has to be in the module's imports so the token
 *   exists, and the raw `Queue` we hand over is one *we* constructed — Nest will not
 *   close it, so the suite must (`testQueue.close()` in `afterAll`).
 *
 * - **The suite's own worker, and only that one** — a suite that exercises the
 *   *processing pipeline* needs a consumer running real ffmpeg, but it must be
 *   *its own* consumer, not the container's. `@Processor` bakes the queue name at
 *   class-definition time, so the recipe is to declare a subclass decorated with the
 *   test queue and provide only that subclass (never the production-decorated parent,
 *   or the suite would host a production worker again):
 *
 *   ```ts
 *   @Processor(VIDEO_TEST_QUEUE_NAME)
 *   class SuiteProcessor extends VideoProcessingProcessor {}
 *   // in the testing module:
 *   imports: [BullModule.registerQueue({ name: VIDEO_TEST_QUEUE_NAME }), ...],
 *   providers: [SuiteVideoProcessingProcessor],   // NOT VideoProcessingProcessor
 *   ```
 *
 *   `BullExplorer` scans the app's providers and builds one `Worker` per
 *   `@Processor` metadata, so whichever processor classes are provided are exactly
 *   the workers the suite hosts. With the parent withheld, the container's worker is
 *   the only consumer of the production queue and the suite's is the only consumer of
 *   the test queue — the two never cross, and "which worker gets the job" stops being
 *   a question.
 *
 * BullMQ has no official test helper (library-refs), so raw `Queue`/`QueueEvents` are
 * the only tool, and every one of them has to be closed or Jest never terminates —
 * `close()` here is likewise because an open `Queue` keeps its Redis socket alive.
 */

/** Suffix that turns the production queue name into the container-invisible test queue. */
export const TEST_QUEUE_SUFFIX = '-spec';

/**
 * The test queue: derived from the production name so a `VIDEO_QUEUE_NAME` change
 * moves both. Nothing in the application or in the Compose stack registers a worker
 * for it; only a test suite attaches a consumer, deliberately and explicitly.
 */
export const VIDEO_TEST_QUEUE_NAME = `${VIDEO_QUEUE_NAME}${TEST_QUEUE_SUFFIX}`;

/** Namespace prefix stamped on the job ids this helper produces. */
const JOB_ID_NAMESPACE = 'spec';

/** The Redis connection options a raw `Queue` needs, read from the queue config. */
export interface TestQueueConnection {
  host: string;
  port: number;
  password?: string;
}

/**
 * Connection options for a raw `Queue`, resolved from the same `queue.config.ts`
 * namespace the application uses, so host/port/password never diverge between the
 * app and a test's raw handle.
 */
export function testQueueConnection(): TestQueueConnection {
  const config = queueConfig();
  return {
    host: config.host,
    port: config.port,
    ...(config.password ? { password: config.password } : {}),
  };
}

/** A suite-scoped handle over the un-consumed test queue. */
export interface SuiteTestQueue {
  /** The test queue name (always `VIDEO_TEST_QUEUE_NAME`). */
  readonly name: string;
  /** The raw `Queue` — hand this to `overrideProvider(getQueueToken(...))`. */
  readonly queue: Queue;
  /** Builds the namespaced job id for `suffix`, the handle's own addressing key. */
  jobId(suffix?: string): string;
  /**
   * Enqueue a job on the test queue under this suite's namespace. `options` are the
   * BullMQ `JobsOptions` the caller would pass to `Queue.add` (attempts, backoff,
   * retention) — the job id is always the namespaced one, so a caller cannot lose
   * the isolation by supplying its own.
   */
  enqueueTestJob(
    payload: object,
    jobId?: string,
    options?: JobsOptions,
  ): Promise<Job>;
  /** Delete waiting and delayed jobs from the test queue (keeps failed/completed). */
  drainTestQueue(): Promise<void>;
  /** Remove every job from the test queue, whatever its state. */
  obliterateTestQueue(): Promise<void>;
  /** Close the raw queue so Jest terminates. */
  close(): Promise<void>;
}

/**
 * Creates a suite-scoped handle over the test queue. Every queued job gets an id
 * namespaced by `suite` (`spec-<suite>-<suffix>`), so a suite addresses exactly its
 * own job and never has to reason about another suite's rows in the same queue.
 * Call `close()` in `afterAll`.
 */
export function createTestQueue(suite: string): SuiteTestQueue {
  const name = VIDEO_TEST_QUEUE_NAME;
  const queue = new Queue(name, { connection: testQueueConnection() });
  const jobId = (suffix: string = randomUUID()): string =>
    `${JOB_ID_NAMESPACE}-${suite}-${suffix}`;

  return {
    name,
    queue,
    jobId,
    async enqueueTestJob(
      payload: object,
      suffixedJobId?: string,
      options?: JobsOptions,
    ): Promise<Job> {
      await queue.waitUntilReady();
      return queue.add(PROCESS_VIDEO_JOB_NAME, payload, {
        ...options,
        // Last: the namespaced id is not overridable, so isolation cannot be lost.
        jobId: jobId(suffixedJobId),
      });
    },
    async drainTestQueue(): Promise<void> {
      await queue.drain(true);
    },
    async obliterateTestQueue(): Promise<void> {
      await queue.obliterate({ force: true });
    },
    async close(): Promise<void> {
      await queue.close();
    },
  };
}

/**
 * Drains the **production** queue. A suite whose code path enqueues on the real
 * queue (or a suite that simply ran while a real job was left behind) calls this in
 * `afterAll`, so a leftover job does not sit there failing on the live worker
 * indefinitely. It only removes waiting/delayed jobs; it does not touch the queue
 * the test suites assert on (which is the separate test queue).
 */
export async function drainProductionQueue(): Promise<void> {
  const queue = new Queue(VIDEO_QUEUE_NAME, {
    connection: testQueueConnection(),
  });
  try {
    await queue.drain(true);
  } finally {
    await queue.close();
  }
}
