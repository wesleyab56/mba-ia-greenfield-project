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
