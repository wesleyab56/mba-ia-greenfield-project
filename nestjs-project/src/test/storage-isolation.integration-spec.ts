import { ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import storageConfig from '../config/storage.config';
import {
  originalStorageKey,
  testPublicId,
  videoPrefix,
} from '../videos/storage/storage.keys';
import {
  cleanupObjects,
  cleanupSuiteObjects,
  closeStorageIsolation,
  ensureBucket,
  storageIsolationClient,
  suitePrefix,
} from './storage-isolation';

// Integration: the helper talks to the real bucket brought up by Compose, and proves
// the property storage isolation rests on — cleanup removes the suite's own prefix
// and nothing else, so a real video's objects survive a test run.
const SUITE = 'storage-isolation';
const OTHER_SUITE = 'other-suite';
// A prefix shaped like a real video's: `videos/<public_id>`, with no `test-` marker.
const REAL_VIDEO_PREFIX = videoPrefix('realpublicid');

const suiteKey = originalStorageKey(testPublicId(SUITE, 'mine'));
const otherKey = originalStorageKey(testPublicId(OTHER_SUITE, 'theirs'));
const realKey = `${REAL_VIDEO_PREFIX}/original`;

async function keysUnder(prefix: string): Promise<string[]> {
  const listed = await storageIsolationClient().send(
    new ListObjectsV2Command({
      Bucket: storageConfig().bucket,
      Prefix: prefix,
    }),
  );
  return (listed.Contents ?? []).map((object) => object.Key ?? '');
}

async function put(key: string, body: string): Promise<void> {
  await storageIsolationClient().send(
    new PutObjectCommand({
      Bucket: storageConfig().bucket,
      Key: key,
      Body: Buffer.from(body),
      ContentType: 'application/octet-stream',
    }),
  );
}

describe('storage isolation helper (integration)', () => {
  beforeAll(async () => {
    await ensureBucket();
    await put(suiteKey, 'suite fixture');
    await put(otherKey, 'neighbour fixture');
    await put(realKey, 'a real video object');
  });

  afterAll(async () => {
    await cleanupSuiteObjects(suitePrefix(SUITE));
    await cleanupSuiteObjects(suitePrefix(OTHER_SUITE));
    await cleanupObjects([realKey]);
    closeStorageIsolation();
  });

  it('ensures the bucket exists idempotently', async () => {
    // The store already holds the bucket; a second ensure must still resolve.
    await expect(ensureBucket()).resolves.toBeUndefined();
  });

  it('removes objects under the given prefix and leaves every other prefix intact', async () => {
    expect(await keysUnder(suitePrefix(SUITE))).toEqual([suiteKey]);

    await cleanupSuiteObjects(suitePrefix(SUITE));

    // Gone: only the suite's own object.
    expect(await keysUnder(suitePrefix(SUITE))).toEqual([]);
    // Intact: a neighbouring suite's fixture…
    expect(await keysUnder(suitePrefix(OTHER_SUITE))).toEqual([otherKey]);
    // …and a real video's object, which carries no suite prefix.
    expect(await keysUnder(REAL_VIDEO_PREFIX)).toEqual([realKey]);
  });
});
