import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import storageConfig from '../../config/storage.config';
import {
  StorageException,
  StorageObjectNotFoundException,
} from '../../common/exceptions/domain.exception';

// Replace `S3Client` with a spy and keep the rest of the module real. The spy
// records the exact options object the service passes to `new S3Client(...)`,
// and its instances expose a `send` mock the test can drive. This is what makes
// the checksum assertion below non-vacuous: it reads the argument the constructor
// actually received, not a re-declaration of the service's intent.
jest.mock('@aws-sdk/client-s3', () => {
  const actual = jest.requireActual('@aws-sdk/client-s3');
  return {
    ...actual,
    S3Client: jest.fn().mockImplementation(() => ({
      send: jest.fn(),
      destroy: jest.fn(),
    })),
  };
});

import { S3Client } from '@aws-sdk/client-s3';
import { StorageService } from './storage.service';

const CONFIG = {
  endpoint: 'http://storage:9000',
  region: 'us-east-1',
  bucket: 'streamtube',
  accessKey: 'test-access-key',
  secretKey: 'test-secret-key',
  forcePathStyle: true,
  presignExpirationSeconds: 3600,
};

const s3ClientCtor = S3Client as unknown as jest.Mock;

describe('StorageService', () => {
  let module: TestingModule;
  let service: StorageService;

  beforeEach(async () => {
    // Clear call/result history so mock.results[0] always belongs to this test's
    // construction (the implementation is preserved by mockClear).
    jest.clearAllMocks();

    module = await Test.createTestingModule({
      providers: [
        StorageService,
        { provide: storageConfig.KEY, useValue: CONFIG },
      ],
    }).compile();

    service = module.get(StorageService);
  });

  afterEach(async () => {
    await module.close();
  });

  it('constructs the S3 client with the two checksum flags and path style', () => {
    // The object asserted here is the very reference handed to the (spied)
    // constructor in StorageService's constructor — so the presence of the flags
    // proves the client was built with them, per TD-02 / library-refs.md.
    const options = s3ClientCtor.mock.calls[0][0];
    expect(options.requestChecksumCalculation).toBe('WHEN_REQUIRED');
    expect(options.responseChecksumValidation).toBe('WHEN_REQUIRED');
    expect(options.forcePathStyle).toBe(true);
  });

  it('maps a generic SDK failure to StorageException / STORAGE_ERROR without leaking it', async () => {
    const send = getSendMock();
    send.mockRejectedValue(
      new Error('AccessDenied: secret key "test-secret-key" rejected'),
    );

    const error = await service
      .headObject('videos/some-id/original')
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(StorageException);
    expect(error).toMatchObject({
      errorCode: 'STORAGE_ERROR',
      httpStatus: 503,
    });
    expect((error as Error).message).toBe('Object storage is unavailable');
    expect((error as Error).message).not.toContain('test-secret-key');
  });

  it('maps an SDK "not found" failure to StorageObjectNotFoundException / 404', async () => {
    const send = getSendMock();
    // The store reports a missing multipart upload as `NoSuchUpload` — a
    // client-side condition the completion path must tell apart from an outage.
    send.mockRejectedValue({
      name: 'NoSuchUpload',
      $metadata: { httpStatusCode: 404 },
    });

    const error = await service
      .listParts('videos/some-id/original', 'gone-upload-id')
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(StorageObjectNotFoundException);
    expect(error).toMatchObject({
      errorCode: 'STORAGE_OBJECT_NOT_FOUND',
      httpStatus: 404,
    });
    expect((error as Error).message).toBe('Storage object not found');
  });

  it('classifies a bare 404 status as not found even without a named code', async () => {
    const send = getSendMock();
    send.mockRejectedValue({
      name: 'SomeUnnamedError',
      $metadata: { httpStatusCode: 404 },
    });

    const error = await service
      .listParts('videos/some-id/original', 'gone-upload-id')
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(StorageObjectNotFoundException);
  });

  it('treats an already-existing bucket as a success (idempotent boot)', async () => {
    const send = getSendMock();
    send.mockRejectedValueOnce({
      name: 'BucketAlreadyOwnedByYou',
      $metadata: { httpStatusCode: 409 },
    });

    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });

  it('stores a small object with the given key and content type', async () => {
    const send = getSendMock();
    send.mockResolvedValue({});

    const body = Buffer.from('thumbnail-bytes');
    await service.putObject('videos/x/thumbnail.jpg', body, 'image/jpeg');

    // The argument the service really handed the (spied) client — key and type
    // included, so the worker's thumbnail upload cannot silently drop its MIME type.
    const command = send.mock.calls[0][0];
    expect(command.input).toMatchObject({
      Bucket: CONFIG.bucket,
      Key: 'videos/x/thumbnail.jpg',
      ContentType: 'image/jpeg',
    });
  });

  it('maps a putObject SDK failure to StorageException without leaking it', async () => {
    const send = getSendMock();
    send.mockRejectedValue(
      new Error('AccessDenied: secret key "test-secret-key" rejected'),
    );

    const error = await service
      .putObject('videos/x/thumbnail.jpg', Buffer.from('x'), 'image/jpeg')
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(StorageException);
    expect(error).toMatchObject({
      errorCode: 'STORAGE_ERROR',
      httpStatus: 503,
    });
    expect((error as Error).message).toBe('Object storage is unavailable');
    expect((error as Error).message).not.toContain('test-secret-key');
  });

  it('streams an object body to a file on disk', async () => {
    const send = getSendMock();
    const workDir = await mkdtemp(join(tmpdir(), 'storage-adapter-tofile-'));
    const targetPath = join(workDir, 'original');

    try {
      send.mockResolvedValue({
        Body: Readable.from([Buffer.from('hello-object')]),
      });

      await service.getObjectToFile('videos/x/original', targetPath);

      const written = await readFile(targetPath);
      expect(written.toString()).toBe('hello-object');
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('maps a getObjectToFile failure to StorageObjectNotFoundException / 404', async () => {
    const send = getSendMock();
    send.mockRejectedValue({
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    });

    const error = await service
      .getObjectToFile('videos/x/original', '/tmp/does-not-matter')
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(StorageObjectNotFoundException);
    expect(error).toMatchObject({
      errorCode: 'STORAGE_OBJECT_NOT_FOUND',
      httpStatus: 404,
    });
  });

  it('maps a missing body on getObjectToFile to StorageException', async () => {
    const send = getSendMock();
    send.mockResolvedValue({});

    const error = await service
      .getObjectToFile('videos/x/original', '/tmp/does-not-matter')
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(StorageException);
    expect((error as Error).message).toBe('Object storage is unavailable');
  });

  function getSendMock(): jest.Mock {
    return s3ClientCtor.mock.results[0].value.send as jest.Mock;
  }
});
