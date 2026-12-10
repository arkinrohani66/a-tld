import { randomUUID } from 'node:crypto';

import {
  Catch,
  HttpException,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';

import { mapDatabaseError, type ApiErrorBody, type MappedError } from './database-error.js';

/**
 * The slice of the platform response object this filter uses, kept structural
 * so the filter does not depend on express (or on `@types/express`).
 */
interface HttpResponseLike {
  status(code: number): HttpResponseLike;
  header(name: string, value: string): HttpResponseLike;
  json(body: unknown): HttpResponseLike;
}

interface JsonHttpError {
  code?: unknown;
  message?: unknown;
}

function isJsonHttpError(value: unknown): value is JsonHttpError {
  return typeof value === 'object' && value !== null;
}

const SAFE_SQLSTATE = /^(?:[0-9A-Z]{5}|PGRST\d+)$/u;

/** Only a PostgreSQL/PostgREST status code; any other `code` text is dropped. */
function readSqlState(error: unknown): string | undefined {
  const candidate =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;

  return typeof candidate === 'string' && SAFE_SQLSTATE.test(candidate) ? candidate : undefined;
}

/** A fixed class label: `Error.name` itself can be caller-controlled text. */
function exceptionKind(error: unknown): string {
  if (error instanceof HttpException) {
    return 'HttpException';
  }

  if (error instanceof Error) {
    return 'Error';
  }

  return typeof error;
}

/**
 * Turns anything a controller or guard throws into one JSON body with a
 * request id. HTTP exceptions keep their status; database errors go through
 * `mapDatabaseError`, which never echoes driver detail or a token.
 */
@Catch()
export class DatabaseExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<HttpResponseLike>();
    const mapped = this.map(exception);
    const requestId = randomUUID();

    if (process.env['TLD_DEBUG_ERRORS'] === '1') {
      // Opt-in only, and deliberately a fixed field set: message, detail, hint,
      // query and stack can carry tokens, SQL or driver text, so none is logged.
      const diagnostic = {
        requestId,
        status: mapped.statusCode,
        code: mapped.code,
        sqlstate: readSqlState(exception),
        exception: exceptionKind(exception),
      };

      process.stderr.write(`[tld-api] unhandled error ${JSON.stringify(diagnostic)}\n`);
    }

    const body: ApiErrorBody = {
      statusCode: mapped.statusCode,
      code: mapped.code,
      message: mapped.message,
      requestId,
    };

    response.status(mapped.statusCode).header('x-request-id', requestId).json(body);
  }

  private map(exception: unknown): MappedError {
    if (exception instanceof HttpException) {
      const statusCode = exception.getStatus();
      const payload = exception.getResponse();

      if (isJsonHttpError(payload)) {
        const code = typeof payload.code === 'string' ? payload.code : `HTTP_${statusCode}`;
        const message = typeof payload.message === 'string' ? payload.message : exception.message;

        return { statusCode, code, message };
      }

      return { statusCode, code: `HTTP_${statusCode}`, message: exception.message };
    }

    return mapDatabaseError(exception);
  }
}
