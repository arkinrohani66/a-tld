import { HttpException, HttpStatus } from '@nestjs/common';

/** Thrown for a malformed query or path parameter; body mirrors the platform error shape. */
export function invalid(code: string, message: string): HttpException {
  return new HttpException({ statusCode: HttpStatus.UNPROCESSABLE_ENTITY, code, message }, 422);
}
