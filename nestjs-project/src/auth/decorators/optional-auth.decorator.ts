import { SetMetadata } from '@nestjs/common';

/**
 * The third authentication state, alongside the default (protected) and `@Public()`.
 *
 * A route marked `@OptionalAuth()` is served to anonymous callers, yet a token that
 * *is* presented is still verified and its payload attached to the request — so an
 * authenticated caller becomes identifiable without being required. A present but
 * invalid token is rejected (401), exactly as on a protected route.
 *
 * The need is a route whose authorization depends on *who* is calling when anyone may
 * call it: `GET /videos/:id/stream` serves a `ready` video to the world, but every
 * other status only to its owner (the Authorization Matrix). `@Public()` cannot express
 * that — it skips verification entirely, so the owner is indistinguishable from a
 * stranger; the default state cannot either, because it rejects the anonymous caller.
 */
export const IS_OPTIONAL_AUTH_KEY = 'isOptionalAuth';
export const OptionalAuth = () => SetMetadata(IS_OPTIONAL_AUTH_KEY, true);
