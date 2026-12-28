import {
  CreateBucketCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import storageConfig from '../config/storage.config';
import { suiteStoragePrefix } from '../videos/storage/storage.keys';

/**
 * Object-storage isolation for the shared bucket (SI-03.10, closes DG-3).
 *
 * The bucket is shared with the application and with a live `video-worker`, so a
 * suite must never wipe more than its own fixtures. Two rules make that safe:
 *
 * - A suite writes only under its own prefix — `suitePrefix(suite)` builds
 *   `videos/test-<suite>-`, so a fixture is addressable by prefix and cannot
 *   collide with a real video's `videos/<public_id>`.
 * - Cleanup deletes only under that prefix, so a real video's objects survive a
 *   test run.
 *
 * The raw S3 calls (`ListObjectsV2` + `DeleteObject`) live here rather than in a
 * suite because `StorageService` deliberately exposes **no** delete — deleting
 * stored media is a lifecycle decision the application never makes, so the cleanup
 * tool must not be part of the adapter. Every suite that touches storage uses this
 * single client and these two entry points instead of constructing its own.
 *
 * The client is module-scoped and lazily created; a suite closes it in `afterAll`
 * via `closeStorageIsolation()` (an open S3 client holds keep-alive sockets and
 * stops Jest from terminating). Each Jest test file gets its own module registry,
 * so the singleton is per-file.
 */

/** Store status meaning "the bucket already exists" — a success, not a failure. */
const HTTP_CONFLICT = 409;

let client: S3Client | undefined;

/** Per-suite key prefix: `videos/test-<suite>-`. Reuses the shared key builder. */
export function suitePrefix(suite: string): string {
  return suiteStoragePrefix(suite);
}

/**
 * The single raw S3 client suites use to place, inspect and delete fixtures. Built
 * from the same `storage.config.ts` namespace the adapter uses, including the two
 * checksum flags (`WHEN_REQUIRED`) a presigned request needs.
 */
export function storageIsolationClient(): S3Client {
  if (!client) {
    const config = storageConfig();
    client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      forcePathStyle: config.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }
  return client;
}

/**
 * Ensures the bucket exists. Idempotent: a store that already holds the bucket
 * (the container bootstraps it, and `StorageService.onModuleInit` also creates it)
 * answers with an "already exists" conflict, which is treated as success. Every
 * other failure propagates.
 */
export async function ensureBucket(): Promise<void> {
  try {
    await storageIsolationClient().send(
      new CreateBucketCommand({ Bucket: storageConfig().bucket }),
    );
  } catch (err) {
    if (!isBucketAlreadyExists(err)) {
      throw err;
    }
  }
}

/**
 * Deletes every object under `prefix` — and only under it. That bound is what
 * proves a real video's objects are not deleted by a test run: they never carry a
 * suite's `videos/test-<suite>-` prefix.
 */
export async function cleanupSuiteObjects(prefix: string): Promise<void> {
  const { bucket } = storageConfig();
  const listed = await storageIsolationClient().send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }),
  );

  await deleteKeys(listed.Contents?.map((object) => object.Key) ?? []);
}

/**
 * Deletes an explicit set of keys. The escape hatch for a suite whose fixtures do
 * **not** share a prefix — e.g. the videos-service suite, where the service
 * generates the `public_id` itself (cuid2), so its objects live at
 * `videos/<cuid>/...` and are tracked by key rather than by prefix. It exists so
 * that suite still uses this helper's single client instead of inventing one.
 */
export async function cleanupObjects(keys: string[]): Promise<void> {
  await deleteKeys(keys);
}

/** Releases the helper's client so Jest can terminate. */
export function closeStorageIsolation(): void {
  client?.destroy();
  client = undefined;
}

async function deleteKeys(keys: (string | undefined)[]): Promise<void> {
  const { bucket } = storageConfig();
  for (const key of keys) {
    if (key) {
      await storageIsolationClient().send(
        new DeleteObjectCommand({ Bucket: bucket, Key: key }),
      );
    }
  }
}

function isBucketAlreadyExists(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }

  const e = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };

  return (
    e.name === 'BucketAlreadyOwnedByYou' ||
    e.name === 'BucketAlreadyExists' ||
    e.Code === 'BucketAlreadyOwnedByYou' ||
    e.Code === 'BucketAlreadyExists' ||
    e.$metadata?.httpStatusCode === HTTP_CONFLICT
  );
}
