import { UnprocessableEntityException } from '@nestjs/common';

/**
 * Validation for the trip-chat endpoints. Who may write is the database
 * guard's decision; this file only bounds the message.
 */

export const MAX_MESSAGE_LENGTH = 2000;

export function parseMessageBody(body: unknown): string {
  const value =
    typeof body === 'object' && body !== null ? (body as { body?: unknown }).body : undefined;

  if (typeof value !== 'string') {
    throw new UnprocessableEntityException({
      code: 'VALIDATION_ERROR',
      message: 'body must be a string',
      field: 'body',
    });
  }

  const trimmed = value.trim();

  if (trimmed.length === 0 || trimmed.length > MAX_MESSAGE_LENGTH) {
    throw new UnprocessableEntityException({
      code: 'VALIDATION_ERROR',
      message: `body must be between 1 and ${MAX_MESSAGE_LENGTH} characters`,
      field: 'body',
    });
  }

  return trimmed;
}
