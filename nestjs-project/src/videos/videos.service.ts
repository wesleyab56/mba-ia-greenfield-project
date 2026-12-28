import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createId } from '@paralleldrive/cuid2';
import type { Readable } from 'node:stream';
import { QueryFailedError, Repository } from 'typeorm';
import {
  StorageObjectNotFoundException,
  UnsupportedMediaTypeException,
  VideoNotFoundException,
  VideoTooLargeException,
  VideoUploadIncompleteException,
  VideoUploadStateConflictException,
} from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import type {
  CompleteUploadDto,
  UploadedPartDto,
} from './dto/complete-upload.dto';
import type { CreateVideoDto } from './dto/create-video.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { originalStorageKey } from './storage/storage.keys';
import { StorageService, type StoredPart } from './storage/storage.service';
import { MEDIA_PRESIGN_EXPIRATION_SECONDS } from './videos.constants';
import { VideosQueueService } from './videos-queue.service';

const PG_UNIQUE_VIOLATION = '23505';
const PUBLIC_ID_COLUMN = 'public_id';
const MAX_PUBLIC_ID_ATTEMPTS = 5;

/** The upload handshake descriptor returned to the client on draft creation. */
export interface UploadDescriptor {
  upload_id: string;
  bucket: string;
  key: string;
  part_size: number;
  part_count: number;
  expires_at: string;
}

/** A freshly created draft plus the descriptor the client chunks against. */
export interface VideoDraftDescriptor {
  id: string;
  public_id: string;
  status: VideoStatus;
  upload: UploadDescriptor;
}

/** One presigned upload URL, as returned by the parts endpoint. */
export interface SignedPart {
  part_number: number;
  url: string;
  expires_at: string;
}

/** The result of completing a multipart upload; the status stays `draft`. */
export interface VideoCompletion {
  id: string;
  public_id: string;
  status: VideoStatus;
}

/**
 * A stored object streamed back to a client, plus the range headers the delivery
 * route copies onto the response. `contentRange` is present only for a ranged read
 * (the store returns it on a `206`), which is how the route tells a partial response
 * from a full one.
 */
export interface VideoStream {
  body: Readable;
  contentRange?: string;
  contentLength?: number;
  contentType?: string;
  acceptRanges?: string;
}

/** The owner-facing view of a video, used as the processing polling surface. */
export interface VideoView {
  id: string;
  public_id: string;
  title: string;
  status: VideoStatus;
  duration_seconds: number | null;
  metadata: Record<string, unknown> | null;
  thumbnail_key_present: boolean;
  error_message: string | null;
  created_at: string;
}

/** The upload context required by every in-flight handshake step. */
interface ActiveUpload {
  video: Video;
  key: string;
  uploadId: string;
  partCount: number;
}

// TypeORM's QueryFailedError exposes the driver error only through an `any`-typed
// `driverError` field, so the PostgreSQL-specific code/detail pair is declared here
// instead of being read off an `any` (which the type-aware lint rules reject).
interface PgDriverError extends QueryFailedError {
  code?: string;
  detail?: string;
}

function isPgUniqueViolationOnColumn(err: unknown, column: string): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const e = err as PgDriverError;
  return (
    e.code === PG_UNIQUE_VIOLATION &&
    typeof e.detail === 'string' &&
    e.detail.includes(column)
  );
}

/**
 * Owns the video draft lifecycle and the upload handshake: pre-registering a draft
 * (validating the declared content type and size against the configured allowlist
 * and cap before any storage call), handing out presigned part URLs, completing or
 * aborting the multipart upload, and reading a video back for its owner.
 *
 * The completion never moves the video out of `draft` — the queue producer (SI-03.7)
 * is the only writer that transitions it to `processing`.
 */
@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
    @Inject(storageConfig.KEY)
    private readonly storageConfiguration: ConfigType<typeof storageConfig>,
    private readonly storage: StorageService,
    private readonly queue: VideosQueueService,
  ) {}

  async createDraft(
    channelId: string,
    dto: CreateVideoDto,
  ): Promise<VideoDraftDescriptor> {
    this.assertAllowedContentType(dto.content_type);
    this.assertWithinSizeCap(dto.size_bytes);

    const partSize = this.config.uploadPartSizeBytes;
    const partCount = Math.ceil(dto.size_bytes / partSize);

    for (let attempt = 0; attempt <= MAX_PUBLIC_ID_ATTEMPTS; attempt++) {
      const publicId = createId();
      const key = originalStorageKey(publicId);
      // The multipart upload is created server-side; every part is later uploaded
      // by the client through a presigned URL, never by the API.
      const uploadId = await this.storage.createMultipartUpload(
        key,
        dto.content_type,
      );

      try {
        const draft = await this.videoRepository.save(
          this.videoRepository.create({
            channel_id: channelId,
            public_id: publicId,
            title: dto.title,
            status: VideoStatus.Draft,
            storage_key: key,
            multipart_upload_id: uploadId,
            upload_part_size: partSize,
            size_bytes: dto.size_bytes,
            content_type: dto.content_type,
          }),
        );

        return {
          id: draft.id,
          public_id: draft.public_id,
          status: draft.status,
          upload: {
            upload_id: uploadId,
            bucket: this.storageConfiguration.bucket,
            key,
            part_size: partSize,
            part_count: partCount,
            expires_at: this.uploadExpiry(),
          },
        };
      } catch (err) {
        if (isPgUniqueViolationOnColumn(err, PUBLIC_ID_COLUMN)) {
          // A cuid2 collision is astronomically unlikely, but the column is unique
          // and the plan mandates a retry. Release the just-created upload so the
          // retry never leaves an orphaned multipart behind (best-effort cleanup:
          // a failure here must not mask the retry).
          await this.storage
            .abortMultipartUpload(key, uploadId)
            .catch(() => undefined);
          continue;
        }
        throw err;
      }
    }

    throw new Error(
      'Public id conflict could not be resolved after max attempts',
    );
  }

  async signParts(
    id: string,
    channelId: string,
    partNumbers: number[],
  ): Promise<SignedPart[]> {
    const upload = await this.requireActiveUpload(id, channelId);
    this.assertPartsWithinCount(partNumbers, upload.partCount);
    const expiresAt = this.uploadExpiry();

    return Promise.all(
      partNumbers.map(async (partNumber) => ({
        part_number: partNumber,
        url: await this.storage.presignUploadPart(
          upload.key,
          upload.uploadId,
          partNumber,
        ),
        expires_at: expiresAt,
      })),
    );
  }

  async completeUpload(
    id: string,
    channelId: string,
    dto: CompleteUploadDto,
  ): Promise<VideoCompletion> {
    const upload = await this.requireActiveUpload(id, channelId);

    // The completion decision is made here, against the parts the storage really
    // holds, so an incompatible part list is a domain outcome rather than whatever
    // error code the store happens to return (`InvalidPart` collapses to a generic
    // storage failure one layer down). A completion the storage does not know (an
    // aborted or expired upload) is likewise the client's condition.
    let storedParts: StoredPart[];
    try {
      storedParts = await this.storage.listParts(upload.key, upload.uploadId);
    } catch (err) {
      if (err instanceof StorageObjectNotFoundException) {
        throw new VideoUploadIncompleteException();
      }
      throw err;
    }

    this.assertPartsMatchStorage(storedParts, dto.parts);

    try {
      await this.storage.completeMultipartUpload(
        upload.key,
        upload.uploadId,
        dto.parts.map((part) => ({
          partNumber: part.part_number,
          etag: part.etag,
        })),
      );
    } catch (err) {
      // Defensive: the upload could vanish between listParts and completion. It is
      // still a client-side condition, answered as an incomplete upload.
      if (err instanceof StorageObjectNotFoundException) {
        throw new VideoUploadIncompleteException();
      }
      throw err;
    }

    // The upload id is cleared once the multipart completes; the status deliberately
    // stays `draft` — the worker is the only writer that moves it to `processing`.
    upload.video.multipart_upload_id = null;
    const saved = await this.videoRepository.save(upload.video);

    // Publish the processing job only after the row is committed: BullMQ and
    // PostgreSQL are two systems, so a job enqueued before the commit could point at a
    // row that does not exist (TD-01). A failed commit surfaces here and the queue
    // stays empty.
    await this.queue.enqueueProcessing(saved);

    return {
      id: saved.id,
      public_id: saved.public_id,
      status: saved.status,
    };
  }

  async abortUpload(id: string, channelId: string): Promise<void> {
    const upload = await this.requireActiveUpload(id, channelId);

    await this.storage.abortMultipartUpload(upload.key, upload.uploadId);

    // Clearing the upload id marks the transfer abandoned; the released parts leave
    // nothing billable behind (AMB-2).
    upload.video.multipart_upload_id = null;
    await this.videoRepository.save(upload.video);
  }

  async getForChannel(id: string, channelId: string): Promise<Video> {
    const video = await this.videoRepository.findOne({ where: { id } });

    // An unknown id and a video owned by another channel are reported identically,
    // so the endpoint never confirms the existence of another channel's video.
    if (!video || video.channel_id !== channelId) {
      throw new VideoNotFoundException();
    }

    return video;
  }

  async getVideoView(id: string, channelId: string): Promise<VideoView> {
    const video = await this.getForChannel(id, channelId);

    return {
      id: video.id,
      public_id: video.public_id,
      title: video.title,
      status: video.status,
      duration_seconds: video.duration_seconds,
      metadata: video.metadata,
      thumbnail_key_present: video.thumbnail_key !== null,
      // Redacted failure reason is surfaced only on a terminal `error` video.
      error_message:
        video.status === VideoStatus.Error ? video.error_message : null,
      created_at: video.created_at.toISOString(),
    };
  }

  /**
   * Open a byte-range read of a video's original object for the delivery route
   * (TD-07). The caller's `Range` header is forwarded to the store, which answers a
   * partial read with `206` semantics; the store's range headers travel back to the
   * route so it can copy them onto the response.
   */
  async openStream(
    id: string,
    channelId: string | null,
    range?: string,
  ): Promise<VideoStream> {
    const video = await this.requireDeliverable(id, channelId);
    const key = video.storage_key;

    // The original key is written at draft creation and never cleared, so a
    // deliverable video always has it; a null here would be a data-integrity fault,
    // answered as not found rather than streamed from the wrong place.
    if (key === null) {
      throw new VideoNotFoundException();
    }

    return this.storage.getObjectRange(key, range);
  }

  /**
   * Resolve a short-lived presigned URL for a download (TD-08): the API authorizes
   * the request, then delegates the bytes to the store. The URL carries an attachment
   * disposition with the video's title, so the browser saves a named file. Download is
   * a user-facing action on a finished video, so an unknown, non-owned or not-yet-`ready`
   * video is answered as not found.
   */
  async presignDownload(id: string, channelId: string): Promise<string> {
    const video = await this.getForChannel(id, channelId);

    if (video.status !== VideoStatus.Ready || video.storage_key === null) {
      throw new VideoNotFoundException();
    }

    return this.storage.presignGetObject(video.storage_key, {
      expiresIn: MEDIA_PRESIGN_EXPIRATION_SECONDS,
      responseContentDisposition: attachmentDisposition(video.title),
    });
  }

  /**
   * Resolve a short-lived presigned URL for a video's thumbnail (TD-11: the thumbnail
   * is an object in the same private bucket, so it is reached through a signed URL the
   * same way the download is). The thumbnail is produced by the worker, so it may be
   * absent even for an otherwise deliverable video — a missing thumbnail is not found.
   */
  async presignThumbnail(
    id: string,
    channelId: string | null,
  ): Promise<string> {
    const video = await this.requireDeliverable(id, channelId);
    const key = video.thumbnail_key;

    if (key === null) {
      throw new VideoNotFoundException();
    }

    return this.storage.presignGetObject(key, {
      expiresIn: MEDIA_PRESIGN_EXPIRATION_SECONDS,
    });
  }

  // The Authorization Matrix for the delivery routes: a `ready` video is readable by
  // anyone (Fase 05's viewer links straight to it), and every other status only by its
  // owner — which is what lets an owner preview a draft or a processing video. A video
  // that is absent, owned by another channel, or not `ready` for an anonymous caller is
  // reported as not found rather than forbidden, so the route never confirms the
  // existence of another channel's video. `channelId` is null for an anonymous caller.
  private async requireDeliverable(
    id: string,
    channelId: string | null,
  ): Promise<Video> {
    const video = await this.videoRepository.findOne({ where: { id } });

    const isOwner = channelId !== null && video?.channel_id === channelId;

    if (!video || (video.status !== VideoStatus.Ready && !isOwner)) {
      throw new VideoNotFoundException();
    }

    return video;
  }

  // Load the caller's video and require an in-flight draft upload. Any step called
  // outside that condition — a completed, aborted or already-processing video, or a
  // cleared upload id — is a state conflict so no step is repeated or reordered.
  private async requireActiveUpload(
    id: string,
    channelId: string,
  ): Promise<ActiveUpload> {
    const video = await this.getForChannel(id, channelId);

    const key = video.storage_key;
    const uploadId = video.multipart_upload_id;
    const partSize = video.upload_part_size;
    const sizeBytes = video.size_bytes;

    if (
      video.status !== VideoStatus.Draft ||
      key === null ||
      uploadId === null ||
      partSize === null ||
      sizeBytes === null
    ) {
      throw new VideoUploadStateConflictException();
    }

    return {
      video,
      key,
      uploadId,
      partCount: Math.ceil(sizeBytes / partSize),
    };
  }

  private assertAllowedContentType(contentType: string): void {
    if (!this.config.allowedContentTypes.includes(contentType)) {
      throw new UnsupportedMediaTypeException();
    }
  }

  private assertWithinSizeCap(sizeBytes: number): void {
    if (sizeBytes > this.config.maxSizeBytes) {
      throw new VideoTooLargeException();
    }
  }

  // A part number beyond the video's part count is a request-shape violation. The
  // bound depends on per-video state the DTO cannot see, so it is enforced here and
  // surfaced as the validation error the contract documents (400 VALIDATION_ERROR),
  // through the project's ValidationExceptionFilter rather than a domain exception
  // (the Error Catalog assigns this case no code of its own).
  private assertPartsWithinCount(
    partNumbers: number[],
    partCount: number,
  ): void {
    if (partNumbers.some((partNumber) => partNumber > partCount)) {
      throw new BadRequestException([
        `each part number must be a positive integer between 1 and ${partCount}`,
      ]);
    }
  }

  private uploadExpiry(): string {
    return new Date(
      Date.now() + this.storageConfiguration.presignExpirationSeconds * 1000,
    ).toISOString();
  }

  // The submitted part list must mirror the parts the storage holds: every provided
  // part number must be present and carry a matching ETag, and no stored part may be
  // left out. Any divergence is an incomplete upload, decided in the domain rather
  // than inferred from the store's error code.
  private assertPartsMatchStorage(
    storedParts: StoredPart[],
    submittedParts: UploadedPartDto[],
  ): void {
    const storedEtagsByNumber = new Map<number, string>();
    for (const part of storedParts) {
      storedEtagsByNumber.set(part.partNumber, normalizeEtag(part.etag));
    }

    // Equal sizes are not sufficient on their own (a duplicate part number would pass
    // a size check), but they cheaply reject a missing or extra part before the
    // per-part comparison below.
    if (storedEtagsByNumber.size !== submittedParts.length) {
      throw new VideoUploadIncompleteException();
    }

    for (const part of submittedParts) {
      const storedEtag = storedEtagsByNumber.get(part.part_number);
      if (storedEtag === undefined || storedEtag !== normalizeEtag(part.etag)) {
        throw new VideoUploadIncompleteException();
      }
    }
  }
}

// The storage returns ETags wrapped in double quotes; a client may send them with or
// without. Stripping the quotes makes the comparison independent of that formatting.
function normalizeEtag(etag: string): string {
  return etag.replace(/"/g, '');
}

// The `response-content-disposition` a download redirect carries: an ASCII fallback
// plus the RFC 6266 UTF-8 form, so a title with accents (or quotes) still yields a
// usable filename and never breaks the header value or the presigned URL.
function attachmentDisposition(title: string): string {
  return `attachment; filename="${toAsciiFallback(title)}"; filename*=UTF-8''${encodeURIComponent(title)}`;
}

function toAsciiFallback(value: string): string {
  return Array.from(value)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      const printable = code >= 0x20 && code <= 0x7e;
      return printable && char !== '"' && char !== '\\' ? char : '_';
    })
    .join('');
}
