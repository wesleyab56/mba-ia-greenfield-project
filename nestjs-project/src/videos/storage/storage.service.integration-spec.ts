import { ConfigModule } from '@nestjs/config';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import {
  DeleteObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import storageConfig from '../../config/storage.config';
import { StorageObjectNotFoundException } from '../../common/exceptions/domain.exception';
import {
  originalStorageKey,
  suiteStoragePrefix,
  testPublicId,
} from './storage.keys';
import { StorageService } from './storage.service';

// Exercises the real object storage brought up by Compose, through the same S3
// client the API uses. Fixtures live under the suite's own key prefix and are
// deleted in `afterAll`, so a repeated run starts clean (the shared isolation
// helper lands in SI-03.10, which adopts `suiteStoragePrefix`).
const SUITE = 'storage-adapter';

// S3's minimum part size for a non-final part is 5 MiB. The local store is laxer
// than that, but using the standard minimum keeps the fixture representative of
// what a real S3 would accept.
const PART_SIZE = 5 * 1024 * 1024;
const TOTAL_PARTS = 2;
const TOTAL_SIZE = PART_SIZE * TOTAL_PARTS;

describe('StorageService (integration)', () => {
  let module: TestingModule;
  let service: StorageService;
  // A plain client, built from the same config, used only to clean the suite's
  // fixtures by prefix — the adapter exposes no delete, deliberately.
  let cleanupClient: S3Client;
  let config: ConfigType<typeof storageConfig>;

  let body: Buffer;
  let mainKey: string;
  let abortKey: string;
  let mainUploadId: string | undefined;
  let abortUploadId: string | undefined;
  let mainCompleted = false;

  function makeBody(size: number): Buffer {
    const buffer = Buffer.alloc(size);
    // A byte-addressable pattern so a ranged read can be verified byte-for-byte,
    // not merely by length. The modulus is prime and does not divide the part
    // size, so the two parts are genuinely different content — otherwise identical
    // 5 MiB halves would carry identical ETags and weaken the resume proof.
    for (let index = 0; index < size; index++) {
      buffer[index] = index % 251;
    }
    return buffer;
  }

  async function collect(stream: Readable): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array),
      );
    }
    return Buffer.concat(chunks);
  }

  // Consume a response body so undici releases the socket.
  async function drain(response: Response): Promise<void> {
    await response.arrayBuffer();
  }

  const stripQuotes = (etag: string): string => etag.replace(/"/g, '');

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
      ],
      providers: [StorageService],
    }).compile();

    config = module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY);
    service = module.get(StorageService);

    cleanupClient = new S3Client({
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

    // Idempotent bucket bootstrap is proven here: the store already created the
    // bucket at boot, yet `onModuleInit` still resolves cleanly.
    await service.onModuleInit();

    body = makeBody(TOTAL_SIZE);
    mainKey = originalStorageKey(testPublicId(SUITE, 'main'));
    abortKey = originalStorageKey(testPublicId(SUITE, 'abort'));
  });

  afterAll(async () => {
    if (service) {
      // Release any upload the suite started but never completed/aborted.
      for (const [key, uploadId] of [
        [mainKey, mainUploadId],
        [abortKey, abortUploadId],
      ] as [string, string | undefined][]) {
        if (uploadId && !(key === mainKey && mainCompleted)) {
          await service
            .abortMultipartUpload(key, uploadId)
            .catch(() => undefined);
        }
      }

      // Delete the suite's fixtures by its own prefix.
      const listed = await cleanupClient
        .send(
          new ListObjectsV2Command({
            Bucket: config.bucket,
            Prefix: suiteStoragePrefix(SUITE),
          }),
        )
        .catch(() => ({ Contents: [] as { Key?: string }[] }));

      for (const object of listed.Contents ?? []) {
        if (object.Key) {
          await cleanupClient.send(
            new DeleteObjectCommand({ Bucket: config.bucket, Key: object.Key }),
          );
        }
      }
    }

    cleanupClient?.destroy();
    await module?.close();
  });

  it('runs the full presigned multipart round trip and reads it back', async () => {
    // 1. The API creates the multipart upload server-side.
    mainUploadId = await service.createMultipartUpload(mainKey, 'video/mp4');
    expect(typeof mainUploadId).toBe('string');
    expect(mainUploadId.length).toBeGreaterThan(0);

    // 2. Every part is uploaded by the client through a presigned URL — never by
    //    this process's storage adapter directly.
    const collectedEtags: string[] = [];
    for (let partNumber = 1; partNumber <= TOTAL_PARTS; partNumber++) {
      const url = await service.presignUploadPart(
        mainKey,
        mainUploadId,
        partNumber,
      );
      const start = (partNumber - 1) * PART_SIZE;
      const slice = body.subarray(start, start + PART_SIZE);

      const response = await fetch(url, {
        method: 'PUT',
        body: new Uint8Array(slice),
      });
      expect(response.status).toBe(200);

      const etag = response.headers.get('etag');
      expect(etag).toBeTruthy();
      collectedEtags.push(stripQuotes(etag as string));
      await drain(response);
    }
    console.log('[multipart] collected ETags:', collectedEtags.join(', '));

    // The two parts hold different bytes, so their ETags must differ — this is
    // what makes the listParts/ETag comparison below a real per-part proof rather
    // than a comparison a fixed value would satisfy trivially.
    expect(new Set(collectedEtags).size).toBe(TOTAL_PARTS);

    // 3. listParts is the resume source of truth: it must report exactly the
    //    parts the client uploaded, with matching ETags.
    const listed = await service.listParts(mainKey, mainUploadId);
    console.log('[multipart] listParts:', JSON.stringify(listed));
    expect(listed.map((part) => part.partNumber)).toEqual([1, 2]);
    expect(listed.map((part) => stripQuotes(part.etag))).toEqual(
      collectedEtags,
    );
    expect(listed.map((part) => part.size)).toEqual([PART_SIZE, PART_SIZE]);

    // 4. Complete with the parts the storage actually holds.
    await service.completeMultipartUpload(
      mainKey,
      mainUploadId,
      listed.map((part) => ({ partNumber: part.partNumber, etag: part.etag })),
    );
    mainCompleted = true;

    // 5. The stored object is the full 10 MiB.
    const head = await service.headObject(mainKey);
    expect(head.contentLength).toBe(TOTAL_SIZE);

    // 6a. A ranged read returns exactly the requested window, byte-for-byte.
    const windowStart = PART_SIZE - 1024;
    const windowEnd = windowStart + 2047;
    const rangeHeader = `bytes=${windowStart}-${windowEnd}`;
    const ranged = await service.getObjectRange(mainKey, rangeHeader);
    expect(ranged.contentRange).toBe(
      `bytes ${windowStart}-${windowEnd}/${TOTAL_SIZE}`,
    );
    expect(ranged.contentLength).toBe(windowEnd - windowStart + 1);

    const window = await collect(ranged.body);
    expect(window.length).toBe(windowEnd - windowStart + 1);
    expect(
      Buffer.compare(window, body.subarray(windowStart, windowEnd + 1)),
    ).toBe(0);

    // 6b. A full read returns the whole object.
    const full = await service.getObjectRange(mainKey);
    expect(full.acceptRanges).toBe('bytes');
    const whole = await collect(full.body);
    expect(whole.length).toBe(TOTAL_SIZE);
    expect(Buffer.compare(whole, body)).toBe(0);
  });

  it('aborts a second upload, releasing its parts', async () => {
    abortUploadId = await service.createMultipartUpload(abortKey, 'video/mp4');

    const url = await service.presignUploadPart(abortKey, abortUploadId, 1);
    const response = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(body.subarray(0, PART_SIZE)),
    });
    expect(response.status).toBe(200);
    await drain(response);

    expect((await service.listParts(abortKey, abortUploadId)).length).toBe(1);

    await service.abortMultipartUpload(abortKey, abortUploadId);

    // The parts are gone: listParts on the aborted upload must fail with a
    // not-found error (the upload no longer exists), not a generic outage.
    await expect(
      service.listParts(abortKey, abortUploadId),
    ).rejects.toBeInstanceOf(StorageObjectNotFoundException);
    await expect(
      service.listParts(abortKey, abortUploadId),
    ).rejects.toMatchObject({
      errorCode: 'STORAGE_OBJECT_NOT_FOUND',
      httpStatus: 404,
    });
  });

  it('honours a client-supplied range on a presigned GET', async () => {
    const url = await service.presignGetObject(mainKey);
    const response = await fetch(url, { headers: { Range: 'bytes=100-199' } });

    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(
      `bytes 100-199/${TOTAL_SIZE}`,
    );

    const ranged = Buffer.from(await response.arrayBuffer());
    expect(ranged.length).toBe(100);
    expect(Buffer.compare(ranged, body.subarray(100, 200))).toBe(0);
  });
});
