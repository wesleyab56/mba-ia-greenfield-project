import {
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createWriteStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import storageConfig from '../../config/storage.config';
import {
  StorageException,
  StorageObjectNotFoundException,
} from '../../common/exceptions/domain.exception';

/** A part already stored by the storage, as reported by `listParts`. */
export interface StoredPart {
  partNumber: number;
  etag: string;
  size: number;
}

/** A part the client collected and reports back to complete a multipart upload. */
export interface UploadedPart {
  partNumber: number;
  etag: string;
}

/** Result of a `headObject` — the object's length and its content metadata. */
export interface StoredObjectHead {
  contentLength: number;
  contentType?: string;
  etag?: string;
}

/** A stored object's body plus the range headers a proxy must copy onto a response. */
export interface StoredObjectRange {
  body: Readable;
  contentRange?: string;
  contentLength?: number;
  contentType?: string;
  acceptRanges?: string;
}

/** Options for `presignGetObject` beyond the client's own request headers. */
export interface PresignGetObjectOptions {
  expiresIn?: number;
  responseContentDisposition?: string;
  responseContentType?: string;
}

// HTTP status an S3-compatible store returns when the bucket already exists.
const HTTP_CONFLICT = 409;

// HTTP status an S3-compatible store returns when the object/upload is absent.
const HTTP_NOT_FOUND = 404;

// SDK error names/codes that mean "this object or upload does not exist" — a
// client-side condition, distinct from a storage outage.
const NOT_FOUND_ERROR_NAMES = ['NoSuchUpload', 'NoSuchKey', 'NotFound'];

/**
 * The single boundary between the application and object storage: every S3 call
 * goes through here, so no other layer knows the SDK. Failures are translated
 * into domain exceptions with redacted messages — a missing object/upload becomes
 * `StorageObjectNotFoundException` (STORAGE_OBJECT_NOT_FOUND / 404) and every
 * other failure becomes `StorageException` (STORAGE_ERROR / 503). The raw SDK
 * error and credentials never leave this class.
 */
@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly s3: S3Client;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    // forcePathStyle is mandatory for a non-AWS endpoint; both checksum flags
    // are mandatory because the SDK otherwise signs a CRC32 over the empty body
    // of a presigned request and the store rejects the real payload with
    // `BadDigest` (verified in docs/phases/phase-03-videos/library-refs.md).
    this.s3 = new S3Client({
      endpoint: this.config.endpoint,
      region: this.config.region,
      credentials: {
        accessKeyId: this.config.accessKey,
        secretAccessKey: this.config.secretKey,
      },
      forcePathStyle: this.config.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  /** Ensure the bucket exists before the application serves any request. */
  async onModuleInit(): Promise<void> {
    await this.ensureBucket();
  }

  /** Release the client's sockets so a shutdown (or a test run) can terminate. */
  onModuleDestroy(): void {
    this.s3.destroy();
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    try {
      const out = await this.s3.send(
        new CreateMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          ContentType: contentType,
        }),
      );

      if (!out.UploadId) {
        throw new StorageException();
      }

      return out.UploadId;
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  async presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresIn: number = this.config.presignExpirationSeconds,
  ): Promise<string> {
    try {
      return await getSignedUrl(
        this.s3,
        new UploadPartCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
        }),
        { expiresIn },
      );
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  async listParts(key: string, uploadId: string): Promise<StoredPart[]> {
    try {
      const out = await this.s3.send(
        new ListPartsCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      );

      return (out.Parts ?? []).map((part) => ({
        partNumber: part.PartNumber ?? 0,
        etag: part.ETag ?? '',
        size: part.Size ?? 0,
      }));
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
  ): Promise<void> {
    try {
      await this.s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: parts.map((part) => ({
              PartNumber: part.partNumber,
              ETag: part.etag,
            })),
          },
        }),
      );
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.s3.send(
        new AbortMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      );
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  async headObject(key: string): Promise<StoredObjectHead> {
    try {
      const out = await this.s3.send(
        new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }),
      );

      return {
        contentLength: out.ContentLength ?? 0,
        contentType: out.ContentType,
        etag: out.ETag,
      };
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  async getObjectRange(
    key: string,
    range?: string,
  ): Promise<StoredObjectRange> {
    try {
      const out = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          ...(range !== undefined && { Range: range }),
        }),
      );

      if (!out.Body) {
        throw new StorageException();
      }

      return {
        body: out.Body as Readable,
        contentRange: out.ContentRange,
        contentLength: out.ContentLength,
        contentType: out.ContentType,
        acceptRanges: out.AcceptRanges,
      };
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  /**
   * Store a small object (the worker's generated thumbnail) with an explicit
   * content type. `body` accepts a `Buffer` or a `Readable`, so a caller can stream
   * a file straight off disk (`createReadStream(path)`) instead of buffering it.
   * The thumbnail is small, so the in-memory path is also acceptable; the API-level
   * multipart flow, not this method, is what handles the large originals.
   */
  async putObject(
    key: string,
    body: Buffer | Readable,
    contentType: string,
  ): Promise<void> {
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  /**
   * Stream an object to a local file. The body is piped straight to disk, so a
   * multi-gigabyte original never lands in the worker's heap — the download is to
   * a temporary file the worker deletes after processing, not into memory. A failure
   * partway through the stream surfaces as a `StorageException` rather than an empty
   * file, so the caller never treats a truncated download as a valid input.
   */
  async getObjectToFile(key: string, filePath: string): Promise<void> {
    try {
      const out = await this.s3.send(
        new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
      );

      if (!out.Body) {
        throw new StorageException();
      }

      await pipeline(out.Body as Readable, createWriteStream(filePath));
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  async presignGetObject(
    key: string,
    options: PresignGetObjectOptions = {},
  ): Promise<string> {
    try {
      const command = new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        ...(options.responseContentDisposition !== undefined && {
          ResponseContentDisposition: options.responseContentDisposition,
        }),
        ...(options.responseContentType !== undefined && {
          ResponseContentType: options.responseContentType,
        }),
      });

      return await getSignedUrl(this.s3, command, {
        expiresIn: options.expiresIn ?? this.config.presignExpirationSeconds,
      });
    } catch (err) {
      throw this.toDomainException(err);
    }
  }

  // Idempotent bucket bootstrap: creating a bucket that already exists is a
  // success, so a restart (or a store that bootstrapped the bucket itself) is a
  // no-op rather than a boot failure.
  private async ensureBucket(): Promise<void> {
    try {
      await this.s3.send(
        new CreateBucketCommand({ Bucket: this.config.bucket }),
      );
    } catch (err) {
      if (this.isBucketAlreadyExists(err)) {
        return;
      }
      throw this.toDomainException(err);
    }
  }

  private isBucketAlreadyExists(err: unknown): boolean {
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

  // Preserve a domain exception we raised ourselves (e.g. a missing UploadId),
  // classify an SDK "not found" as a client-side condition, and collapse every
  // other SDK failure into a redacted storage-unavailable error. The raw SDK
  // error never reaches the message.
  private toDomainException(
    err: unknown,
  ): StorageException | StorageObjectNotFoundException {
    if (
      err instanceof StorageException ||
      err instanceof StorageObjectNotFoundException
    ) {
      return err;
    }

    if (this.isNotFound(err)) {
      return new StorageObjectNotFoundException();
    }

    return new StorageException();
  }

  private isNotFound(err: unknown): boolean {
    if (typeof err !== 'object' || err === null) {
      return false;
    }

    const e = err as {
      name?: string;
      Code?: string;
      $metadata?: { httpStatusCode?: number };
    };

    return (
      NOT_FOUND_ERROR_NAMES.includes(e.name ?? '') ||
      NOT_FOUND_ERROR_NAMES.includes(e.Code ?? '') ||
      e.$metadata?.httpStatusCode === HTTP_NOT_FOUND
    );
  }
}
