import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { OptionalAuth } from '../auth/decorators/optional-auth.decorator';
import type { JwtPayload } from '../auth/auth.types';
import { ChannelsService } from '../channels/channels.service';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { SignPartsDto } from './dto/sign-parts.dto';
import {
  VideosService,
  type VideoCompletion,
  type VideoDraftDescriptor,
  type VideoView,
  type SignedPart,
} from './videos.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(
    private readonly videosService: VideosService,
    private readonly channelsService: ChannelsService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Pre-register a video draft',
    description:
      'Validates the declared content type and size, creates the multipart upload and ' +
      'persists the draft, returning the upload descriptor the client chunks against.',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft created',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        public_id: { type: 'string' },
        status: { type: 'string', example: 'draft' },
        upload: {
          type: 'object',
          properties: {
            upload_id: { type: 'string' },
            bucket: { type: 'string' },
            key: { type: 'string' },
            part_size: { type: 'integer' },
            part_count: { type: 'integer' },
            expires_at: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The caller has no channel to own the video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'Declared size exceeds the configured maximum',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 415,
    description: 'Content type is outside the configured allowlist',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async create(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateVideoDto,
  ): Promise<VideoDraftDescriptor> {
    const channel = await this.channelsService.findByUserId(user.sub);
    return this.videosService.createDraft(channel.id, dto);
  }

  @Post(':id/upload/parts')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Presign upload part URLs',
    description:
      'Returns one presigned URL per requested part number, valid for the configured expiry.',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned part URLs',
    schema: {
      properties: {
        parts: {
          type: 'array',
          items: {
            properties: {
              part_number: { type: 'integer' },
              url: { type: 'string' },
              expires_at: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, or a part number beyond the part count',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found or owned by another channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload is no longer in progress',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async signParts(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: SignPartsDto,
  ): Promise<{ parts: SignedPart[] }> {
    const channel = await this.channelsService.findByUserId(user.sub);
    const parts = await this.videosService.signParts(
      id,
      channel.id,
      dto.part_numbers,
    );
    return { parts };
  }

  @Post(':id/upload/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete the multipart upload',
    description:
      'Finalises the multipart upload with the submitted parts and clears the upload id. ' +
      'The status stays `draft`; the worker moves it to `processing`.',
  })
  @ApiResponse({
    status: 202,
    description: 'Multipart upload completed',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        public_id: { type: 'string' },
        status: { type: 'string', example: 'draft' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found or owned by another channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload is no longer in progress',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Submitted parts do not match what the storage holds',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: CompleteUploadDto,
  ): Promise<VideoCompletion> {
    const channel = await this.channelsService.findByUserId(user.sub);
    return this.videosService.completeUpload(id, channel.id, dto);
  }

  @Delete(':id/upload')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Abort the multipart upload',
    description:
      'Aborts the in-flight multipart upload so an abandoned transfer leaves no billable parts behind.',
  })
  @ApiResponse({ status: 204, description: 'Upload aborted' })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found or owned by another channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload is no longer in progress',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async abortUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
  ): Promise<void> {
    const channel = await this.channelsService.findByUserId(user.sub);
    return this.videosService.abortUpload(id, channel.id);
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get a video',
    description:
      "Returns the video's status and metadata for its owner; the polling surface for processing.",
  })
  @ApiResponse({
    status: 200,
    description: 'The video',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        public_id: { type: 'string' },
        title: { type: 'string' },
        status: {
          type: 'string',
          enum: ['draft', 'processing', 'ready', 'error'],
        },
        duration_seconds: { type: 'number', nullable: true },
        metadata: { type: 'object', nullable: true },
        thumbnail_key_present: { type: 'boolean' },
        error_message: { type: 'string', nullable: true },
        created_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found or owned by another channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async findOne(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
  ): Promise<VideoView> {
    const channel = await this.channelsService.findByUserId(user.sub);
    return this.videosService.getVideoView(id, channel.id);
  }

  // Anonymous playback of a `ready` video is deliberate (Fase 05's viewer links
  // straight to it), so the route is optional-auth rather than protected: a token is
  // accepted and identifies the caller, but is not required.
  //
  // The media delivery routes (`stream`, `download`, `thumbnail`) are exempt from the
  // global throttle (SI-03.13). The global guard defaults to 10 requests/minute and was
  // written for the auth endpoints; a video player — and Fase 04's thumbnail grid —
  // legitimately issues far more than that, and these routes are high-volume, repeatable
  // and read-only. The exemption is deliberately scoped to these three routes: the upload
  // handshake and the auth endpoints stay under the default.
  @SkipThrottle()
  @Get(':id/stream')
  @OptionalAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Stream a video',
    description:
      'Proxies the stored object honouring the client `Range` header: a ranged ' +
      'request answers 206 with the requested window, a request without a range ' +
      'answers 200 with the full object. A `ready` video is readable anonymously; ' +
      'any other status requires ownership.',
  })
  @ApiResponse({
    status: 200,
    description: 'The full object, with `Accept-Ranges: bytes`',
  })
  @ApiResponse({
    status: 206,
    description:
      'The requested byte window, with `Content-Range: bytes <start>-<end>/<total>`',
  })
  @ApiResponse({
    status: 404,
    description:
      'Video not found, owned by another channel, or not `ready` for an anonymous caller',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async stream(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload | undefined,
    @Headers('range') range: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const channelId = user
      ? (await this.channelsService.findByUserId(user.sub)).id
      : null;
    const stream = await this.videosService.openStream(id, channelId, range);

    // Every header is set before the body starts: a failure after the first byte
    // cannot be turned into an error response, because the exception filters run
    // outside a response whose headers are already sent.
    response.status(
      stream.contentRange !== undefined
        ? HttpStatus.PARTIAL_CONTENT
        : HttpStatus.OK,
    );
    if (stream.contentRange !== undefined) {
      response.setHeader('Content-Range', stream.contentRange);
    }
    response.setHeader('Accept-Ranges', stream.acceptRanges ?? 'bytes');
    if (stream.contentType !== undefined) {
      response.setHeader('Content-Type', stream.contentType);
    }
    if (stream.contentLength !== undefined) {
      response.setHeader('Content-Length', String(stream.contentLength));
    }

    // A client that disconnects mid-stream would otherwise leave the storage socket
    // open: destroy the source stream when the response closes before it finished.
    response.on('close', () => {
      if (!response.writableEnded) {
        stream.body.destroy();
      }
    });

    return new StreamableFile(stream.body, {
      type: stream.contentType,
      length: stream.contentLength,
    });
  }

  // Same media-delivery exemption as `stream` (SI-03.13): high-volume, repeatable,
  // read-only delivery that the auth-oriented global default would throttle.
  @SkipThrottle()
  @Get(':id/download')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Download a video',
    description:
      'Authorizes the caller and redirects to a short-lived presigned URL carrying an ' +
      'attachment disposition with the video title. Only the owner of a `ready` video ' +
      'may download it.',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirect to a presigned URL with the attachment disposition',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found, owned by another channel, or not `ready`',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async download(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Res() response: Response,
  ): Promise<void> {
    const channel = await this.channelsService.findByUserId(user.sub);
    const url = await this.videosService.presignDownload(id, channel.id);

    // A redirect the caller cannot be told apart from a JSON error, so `@Res()` is
    // taken without passthrough: Nest must not try to send a second body afterwards.
    response.redirect(HttpStatus.FOUND, url);
  }

  // Same media-delivery exemption as `stream` (SI-03.13): a thumbnail grid issues many
  // of these, and they are high-volume, repeatable and read-only.
  @SkipThrottle()
  @Get(':id/thumbnail')
  @OptionalAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get a video thumbnail',
    description:
      'Redirects to a short-lived presigned URL for the thumbnail object. A `ready` ' +
      'video is readable anonymously; any other status requires ownership.',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirect to a presigned URL for the thumbnail object',
  })
  @ApiResponse({
    status: 404,
    description:
      'Video not found, thumbnail not generated yet, or not `ready` for an anonymous caller',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async thumbnail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload | undefined,
    @Res() response: Response,
  ): Promise<void> {
    const channelId = user
      ? (await this.channelsService.findByUserId(user.sub)).id
      : null;
    const url = await this.videosService.presignThumbnail(id, channelId);

    response.redirect(HttpStatus.FOUND, url);
  }
}
