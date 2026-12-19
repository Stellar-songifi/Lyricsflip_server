import { runtimeEnv } from './config/runtime-env';
import {
  DomainException,
  ErrorCode,
} from './common/exceptions/domain.exception';
import {
  ClassSerializerInterceptor,
  INestApplication,
  HttpStatus,
  HttpException,
  ValidationPipe,
  type ValidationError,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { json, urlencoded } from 'express';
import { allowedOrigins } from './common/security/cors';

/**
 * Global route prefix.
 *
 * URI versioning is enabled in app.openapi.ts, so Nest appends the version
 * segment after this prefix. Keeping the prefix at `api` (not `api/v1`)
 * yields `/api/v1/...` and avoids a duplicated `/api/v1/v1/...` segment.
 */
export const API_GLOBAL_PREFIX = 'api';

/**
 * Global request validation and response serialization.
 *
 * Shared by main.ts and the e2e tests so tests exercise the same pipeline
 * production does.
 */
export function configureApp(app: INestApplication): void {
  const validationOptions = {
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    disableErrorMessages: process.env.NODE_ENV === 'production',
  };
  const defaultExceptionFactory = new ValidationPipe(
    validationOptions,
  ).createExceptionFactory() as (errors: ValidationError[]) => HttpException;
  app.useGlobalPipes(
    new ValidationPipe({
      ...validationOptions,
      exceptionFactory: (errors) => {
        const exception = defaultExceptionFactory(errors);
        const body = exception.getResponse();
        const message =
          typeof body === 'string'
            ? body
            : (body as { message: string | string[] }).message;
        return new DomainException(
          ErrorCode.VALIDATION_ERROR,
          HttpStatus.BAD_REQUEST,
          message,
        );
      },
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      disableErrorMessages: runtimeEnv().NODE_ENV === 'production',
    }),
  );

  // Applies @Exclude/@Expose on entities, so fields such as
  // User.passwordHash and User.email are stripped from every response.
  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)));

  // Single body-parser registration point for the whole app (main.ts and the
  // e2e tests both call configureApp, so precedence is identical everywhere).
  //
  // Precedence for each parser:
  //   1. Parser-specific variable (HTTP_JSON_BODY_LIMIT / HTTP_URLENCODED_BODY_LIMIT)
  //   2. Shared fallback HTTP_BODY_LIMIT
  //   3. Built-in default '100kb'
  //
  // Requests at or below the resolved limit are accepted; requests above it
  // are rejected by express with HTTP 413 Payload Too Large.
  // Multipart uploads are not handled here; see [R2-27].
  app.use(
    json({
      limit: getBodyLimit(
        'HTTP_JSON_BODY_LIMIT',
        getBodyLimit('HTTP_BODY_LIMIT', '100kb'),
      ),
    }),
  );
  app.use(
    urlencoded({
      extended: true,
      limit: getBodyLimit(
        'HTTP_URLENCODED_BODY_LIMIT',
        getBodyLimit('HTTP_BODY_LIMIT', '100kb'),
      ),
    }),
  );

  // CORS must be registered before the HTTP adapter starts listening,
  // otherwise the configuration is never applied to the running server.
  app.enableCors({
    origin: allowedOrigins(),
    credentials: true,
  });
}

/**
 * Resolves a body limit from the environment, falling back to a default.
 *
 * Empty/whitespace-only values are treated as unset so that a blank
 * HTTP_JSON_BODY_LIMIT still falls through to HTTP_BODY_LIMIT.
 */
export function getBodyLimit(envVar: string, fallback: string): string {
  const value = runtimeEnv()[envVar]?.trim();
  return value && value.length > 0 ? value : fallback;
}

/** Backwards-compatible parser; app configuration uses the shared helper. */
export function parseAllowedOrigins(frontendUrl?: string): string[] {
  return allowedOrigins(frontendUrl ?? '');
}
