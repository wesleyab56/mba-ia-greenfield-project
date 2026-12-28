export abstract class DomainException extends Error {
  constructor(
    public readonly errorCode: string,
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class EmailAlreadyExistsException extends DomainException {
  constructor() {
    super('EMAIL_ALREADY_EXISTS', 409, 'Email is already registered');
  }
}

export class InvalidCredentialsException extends DomainException {
  constructor() {
    super('INVALID_CREDENTIALS', 401, 'Invalid email or password');
  }
}

export class EmailNotConfirmedException extends DomainException {
  constructor() {
    super('EMAIL_NOT_CONFIRMED', 403, 'Email address has not been confirmed');
  }
}

export class InvalidTokenException extends DomainException {
  constructor() {
    super('INVALID_TOKEN', 401, 'Token is invalid');
  }
}

export class TokenExpiredException extends DomainException {
  constructor() {
    super('TOKEN_EXPIRED', 401, 'Token has expired');
  }
}

export class TokenReuseDetectedException extends DomainException {
  constructor() {
    super(
      'TOKEN_REUSE_DETECTED',
      401,
      'Token reuse detected — all sessions revoked',
    );
  }
}

export class ChannelNotFoundException extends DomainException {
  constructor() {
    super('CHANNEL_NOT_FOUND', 404, 'Channel not found');
  }
}

// A declared total size above the configured cap. Rejected before the storage
// is ever contacted, which is how the 10GB ceiling is enforced without moving
// the bytes.
export class VideoTooLargeException extends DomainException {
  constructor() {
    super('VIDEO_TOO_LARGE', 413, 'Video exceeds the maximum allowed size');
  }
}

// A declared content type outside the configured allowlist (AMB-1).
export class UnsupportedMediaTypeException extends DomainException {
  constructor() {
    super('UNSUPPORTED_MEDIA_TYPE', 415, 'Unsupported media type');
  }
}

// Covers both an unknown video id and a video owned by another channel: the
// existence of another channel's video is never confirmed to the caller.
export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

// A handshake step (parts, completion or abort) invoked on a video whose status
// is no longer `draft`, or whose multipart upload id has already been cleared.
export class VideoUploadStateConflictException extends DomainException {
  constructor() {
    super(
      'VIDEO_UPLOAD_STATE_CONFLICT',
      409,
      'Upload is no longer in progress',
    );
  }
}

// The completion references a multipart upload the storage does not know — a
// client-side condition (an aborted or expired upload), never a server outage.
export class VideoUploadIncompleteException extends DomainException {
  constructor() {
    super('VIDEO_UPLOAD_INCOMPLETE', 409, 'Upload is incomplete');
  }
}

// Carries a fixed, redacted message on purpose: the raw SDK error and the
// storage credentials must never reach a response, a log, or an exception
// message. The original failure is deliberately not attached as a cause.
export class StorageException extends DomainException {
  constructor() {
    super('STORAGE_ERROR', 503, 'Object storage is unavailable');
  }
}

// Distinct from StorageException on purpose: "the object/upload does not exist"
// is a client-side condition (an aborted or expired upload, or a wrong upload
// id), not a storage outage. The completion path (SI-03.6) must tell the two
// apart. The message stays neutral and never carries the raw SDK error.
export class StorageObjectNotFoundException extends DomainException {
  constructor() {
    super('STORAGE_OBJECT_NOT_FOUND', 404, 'Storage object not found');
  }
}
