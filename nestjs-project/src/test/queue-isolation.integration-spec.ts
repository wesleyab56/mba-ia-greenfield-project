import { PROCESS_VIDEO_JOB_NAME } from '../videos/videos.constants';
import {
  createTestQueue,
  VIDEO_TEST_QUEUE_NAME,
  type SuiteTestQueue,
} from './queue-isolation';

// Integration: the helper talks to the real Redis brought up by Compose, and proves
// the property the whole isolation mechanism rests on — an assertion on a queued job
// is deterministic because **no worker consumes the test queue**, not because of
// lucky ordering against the live `video-worker` container.
const SUITE = 'queue-isolation';
const OTHER_SUITE = 'another-suite';

describe('queue isolation helper (integration)', () => {
  let suiteQueue: SuiteTestQueue;
  let otherQueue: SuiteTestQueue;

  const payload = { videoId: 'video-1', publicId: 'public-1' };

  beforeAll(() => {
    suiteQueue = createTestQueue(SUITE);
    // A second handle stands in for a neighbouring suite sharing the same queue.
    otherQueue = createTestQueue(OTHER_SUITE);
  });

  beforeEach(async () => {
    await suiteQueue.obliterateTestQueue();
    await otherQueue.obliterateTestQueue();
  });

  afterAll(async () => {
    await suiteQueue.obliterateTestQueue();
    await suiteQueue.close();
    await otherQueue.close();
  });

  it('points at a queue that is not the production one', () => {
    expect(VIDEO_TEST_QUEUE_NAME).not.toBe('video-processing');
    expect(VIDEO_TEST_QUEUE_NAME.endsWith('-spec')).toBe(true);
    expect(suiteQueue.name).toBe(VIDEO_TEST_QUEUE_NAME);
  });

  it('leaves the test queue empty after cleanup', async () => {
    await suiteQueue.enqueueTestJob(payload);

    await suiteQueue.obliterateTestQueue();

    const jobs = await suiteQueue.queue.getJobs([
      'waiting',
      'delayed',
      'active',
      'completed',
      'failed',
    ]);
    expect(jobs).toHaveLength(0);
  });

  it('addresses its own namespaced job without touching another suite’s job', async () => {
    const mine = await suiteQueue.enqueueTestJob(payload, 'mine');
    const theirs = await otherQueue.enqueueTestJob(
      { videoId: 'video-2', publicId: 'public-2' },
      'theirs',
    );

    // Two distinct namespaces in one queue, so a suite can address exactly its own.
    expect(mine.id).toBe(suiteQueue.jobId('mine'));
    expect(mine.id).not.toBe(theirs.id);
    expect(mine.id).toContain(SUITE);
    expect(theirs.id).toContain(OTHER_SUITE);

    const retrievedMine = await suiteQueue.queue.getJob(
      suiteQueue.jobId('mine'),
    );
    expect(retrievedMine?.name).toBe(PROCESS_VIDEO_JOB_NAME);
    expect(retrievedMine?.data).toEqual(payload);
    expect(retrievedMine?.id).toBe(mine.id);

    // Retrieving "mine" neither removed nor altered the other suite's job: it is
    // still there, still waiting, with its own payload.
    const retrievedTheirs = await suiteQueue.queue.getJob(
      otherQueue.jobId('theirs'),
    );
    expect(retrievedTheirs?.id).toBe(theirs.id);
    expect(retrievedTheirs?.data).toEqual({
      videoId: 'video-2',
      publicId: 'public-2',
    });
    expect(await retrievedTheirs?.getState()).toBe('waiting');
  });
});
