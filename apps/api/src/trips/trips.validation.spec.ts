import 'reflect-metadata';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HttpException } from '@nestjs/common';

import {
  CONTENT_SHA256_PATTERN,
  DOCUMENT_MIME_TYPES,
  DOCUMENT_TYPES,
  STORAGE_KEY_PATTERN,
  TRIP_STATUSES,
  parseCreateDocument,
  parseDepartBody,
  parseTripId,
  parseTripStatusFilter,
  type CreateDocumentPayload,
} from './trips.validation.js';

const TRIP_ID = '88888888-8888-4888-8888-888888888888';
const SHA = 'a'.repeat(64);

const TARE_BODY = {
  documentType: 'tare_weighbridge_ticket',
  storageKey: `trips/${TRIP_ID}/tare.jpg`,
  contentSha256: SHA,
  mimeType: 'image/jpeg',
  weightKg: 20_000,
};

function refusal(run: () => unknown): { status: number; code: string; message: string } {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof HttpException, 'a refusal is always an HTTP exception');
    const response = error.getResponse() as { code: string; message: string };

    return { status: error.getStatus(), code: response.code, message: response.message };
  }

  assert.fail('expected a refusal');
}

test('the enum lists the API accepts are the six trip states and the six document types', () => {
  assert.deepEqual([...TRIP_STATUSES], [
    'scheduled',
    'en_route',
    'arrived',
    'completed',
    'cancelled',
    'disputed',
  ]);
  assert.deepEqual([...DOCUMENT_TYPES], [
    'tare_weighbridge_ticket',
    'laden_weighbridge_ticket',
    'loading_photo',
    'consignment_note',
    'delivery_photo',
    'receiver_confirmation',
  ]);
});

test('the MIME list is closed at four exact values', () => {
  assert.deepEqual(
    [...DOCUMENT_MIME_TYPES],
    ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
  );
  assert.equal((DOCUMENT_MIME_TYPES as readonly string[]).includes('image/heic'), false);
  assert.equal((DOCUMENT_MIME_TYPES as readonly string[]).includes('image/gif'), false);
  assert.equal((DOCUMENT_MIME_TYPES as readonly string[]).includes('image/jpg'), false);
  assert.equal((DOCUMENT_MIME_TYPES as readonly string[]).includes('application/octet-stream'), false);
});

test('the attestation pattern is exactly 64 lower-case hex characters', () => {
  assert.ok(CONTENT_SHA256_PATTERN.test(SHA));
  assert.equal(CONTENT_SHA256_PATTERN.test('A'.repeat(64)), false);
  assert.equal(CONTENT_SHA256_PATTERN.test('a'.repeat(63)), false);
  assert.equal(CONTENT_SHA256_PATTERN.test('a'.repeat(65)), false);
  assert.equal(CONTENT_SHA256_PATTERN.test(`${SHA}\n`), false);
  assert.equal(CONTENT_SHA256_PATTERN.test('g'.repeat(64)), false);
});

test('the storage key pattern is a relative path with no traversal', () => {
  for (const key of [`trips/${TRIP_ID}/tare.jpg`, 'a', 'A/b_c-d.e/f', '0/x']) {
    assert.ok(STORAGE_KEY_PATTERN.test(key) && !key.includes('..'), key);
  }

  for (const key of ['', '/etc/passwd', 'a/../b', '..', ' a/b', 'a b', 'a\\b', 'a:b']) {
    assert.equal(
      STORAGE_KEY_PATTERN.test(key) && !key.includes('..'),
      false,
      `"${key}" must not be a document path`,
    );
  }
});

test('a trip id is a uuid and nothing else', () => {
  assert.equal(parseTripId(TRIP_ID), TRIP_ID);
  assert.equal(parseTripId(`  ${TRIP_ID}  `), TRIP_ID);
  assert.equal(
    parseTripId('88888888-8888-4888-8888-88888888888A'),
    '88888888-8888-4888-8888-88888888888A',
  );

  for (const id of ['', 'x', '88888888-8888-4888-8888-88888888888', '00000000-0000-0000-0000-0000000000000']) {
    assert.equal(refusal(() => parseTripId(id)).status, 422, id);
  }
});

test('a weighbridge ticket parses to a canonical weight string', () => {
  const payload: CreateDocumentPayload = parseCreateDocument(TARE_BODY);

  assert.equal(payload.documentType, 'tare_weighbridge_ticket');
  assert.equal(payload.weightKg, '20000');
  assert.equal(payload.mimeType, 'image/jpeg');
  assert.equal(payload.consignmentNoteNumber, null);
  assert.equal(payload.issuingCompany, null);
  assert.equal(payload.issueDate, null);
});

test('a consignment note keeps its three fields, trimmed', () => {
  const payload = parseCreateDocument({
    documentType: 'consignment_note',
    storageKey: `trips/${TRIP_ID}/note.pdf`,
    contentSha256: SHA,
    mimeType: 'application/pdf',
    consignmentNoteNumber: '  CN-0001  ',
    issuingCompany: '  Rahbar Logistics  ',
    issueDate: '2026-12-09',
  });

  assert.equal(payload.weightKg, null);
  assert.equal(payload.consignmentNoteNumber, 'CN-0001');
  assert.equal(payload.issuingCompany, 'Rahbar Logistics');
  assert.equal(payload.issueDate, '2026-12-09');
});

test('a blank consignment field is refused, not silently dropped', () => {
  const result = refusal(() =>
    parseCreateDocument({
      documentType: 'consignment_note',
      storageKey: 'a/note.pdf',
      contentSha256: SHA,
      mimeType: 'application/pdf',
      consignmentNoteNumber: '   ',
    }),
  );

  assert.equal(result.status, 422);
  assert.equal(result.code, 'VALIDATION_ERROR');
});

test('weights are canonical positive integers within the bigint range', () => {
  const weightOf = (weightKg: unknown): string | null =>
    parseCreateDocument({ ...TARE_BODY, weightKg }).weightKg;

  assert.equal(weightOf(1), '1');
  assert.equal(weightOf('20000'), '20000');
  assert.equal(weightOf('9223372036854775807'), '9223372036854775807');

  for (const weightKg of [0, -1, 1.5, '1.5', '2e4', '020000', ' 20000', '+20000', true, {}, '9223372036854775808']) {
    assert.equal(refusal(() => weightOf(weightKg)).status, 422, JSON.stringify(weightKg));
  }
});

test('a weight or a consignment field on the wrong document type is refused', () => {
  assert.equal(
    refusal(() =>
      parseCreateDocument({
        documentType: 'delivery_photo',
        storageKey: 'a/b.jpg',
        contentSha256: SHA,
        mimeType: 'image/jpeg',
        weightKg: 10,
      }),
    ).status,
    422,
  );

  assert.equal(
    refusal(() =>
      parseCreateDocument({
        documentType: 'loading_photo',
        storageKey: 'a/b.jpg',
        contentSha256: SHA,
        mimeType: 'image/jpeg',
        issuingCompany: 'Rahbar',
      }),
    ).status,
    422,
  );
});

test('an unknown field is refused with its name', () => {
  const result = refusal(() => parseCreateDocument({ ...TARE_BODY, extra: 1 }));

  assert.equal(result.status, 422);
  assert.match(result.message, /extra/u);
});

test('a state, identity or ledger field is a read-only field error', () => {
  for (const field of [
    'recordedBy',
    'recorded_at',
    'createdAt',
    'updatedAt',
    'tripStatus',
    'enRouteAt',
    'driverId',
    'shipperId',
    'loadId',
    'fee',
    'tax',
    'net',
    'escrowId',
    'ledgerId',
  ]) {
    const result = refusal(() => parseCreateDocument({ ...TARE_BODY, [field]: 'x' }));

    assert.equal(result.status, 422, field);
    assert.equal(result.code, 'READ_ONLY_FIELD', field);
  }
});

test('an issue date that is not a real calendar date is refused', () => {
  const withDate = (issueDate: string): unknown =>
    parseCreateDocument({
      documentType: 'consignment_note',
      storageKey: 'a/note.pdf',
      contentSha256: SHA,
      mimeType: 'application/pdf',
      issueDate,
    });

  assert.equal((withDate('2026-12-09') as CreateDocumentPayload).issueDate, '2026-12-09');

  for (const issueDate of ['2026-13-01', '2026-02-30', '09/12/2026', '2026-1-1', '2026-12-09T00:00:00Z']) {
    assert.equal(refusal(() => withDate(issueDate)).status, 422, issueDate);
  }
});

test('a body that is not an object is refused', () => {
  for (const body of [null, undefined, [], 'a', 1]) {
    assert.equal(refusal(() => parseCreateDocument(body)).status, 422, String(body));
  }
});

test('depart accepts an absent or empty body and refuses every field', () => {
  assert.equal(parseDepartBody({}), undefined);
  assert.equal(parseDepartBody(undefined), undefined);

  for (const payload of [{ tripStatus: 'en_route' }, { en_route_at: '2035-01-01' }, { any: 1 }]) {
    const result = refusal(() => parseDepartBody(payload));

    assert.equal(result.status, 422);
    assert.equal(result.code, 'READ_ONLY_FIELD');
  }

  for (const body of [null, [], 'x']) {
    assert.equal(refusal(() => parseDepartBody(body)).status, 422, String(body));
  }
});

test('the status filter accepts a trip status and refuses anything else', () => {
  assert.equal(parseTripStatusFilter({}), undefined);
  assert.equal(parseTripStatusFilter({ status: 'en_route' }), 'en_route');
  assert.equal(parseTripStatusFilter({ status: ' en_route ' }), 'en_route');

  for (const status of ['', 'EN_ROUTE', 'en-route', ['en_route', 'arrived'], 1]) {
    assert.equal(refusal(() => parseTripStatusFilter({ status })).status, 422, JSON.stringify(status));
  }
});
