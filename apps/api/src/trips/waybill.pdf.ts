import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import bidiFactory from 'bidi-js';
import PDFDocument from 'pdfkit';
import reshaper from 'arabic-persian-reshaper';

const { PersianShaper } = reshaper;

/**
 * Renders the platform's internal waybill (بارنامه داخلی) as a Persian PDF.
 *
 * pdfkit draws glyphs left-to-right with no Arabic shaping, so a Persian line
 * would come out as disconnected, reversed letters. Every text run is first
 * shaped (initial/medial/final forms) and then reordered to visual order by a
 * UAX #9 implementation; the result is drawn on an RTL layout where the right
 * margin is the start of the line. Numbers and Latin identifiers stay LTR
 * inside an RTL line because the bidi algorithm handles them, not because this
 * file reverses anything by hand.
 */

/**
 * The fonts live in the package's `assets/fonts`, next to `src` and `dist`
 * alike, so the path is resolved from this file's directory upward until the
 * package root is found. That works for `tsx src/...` in development and for
 * `node dist/...` in production without a copy step.
 */
function findAssetsDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(dir, 'assets', 'fonts');
    if (existsSync(candidate)) {
      return candidate;
    }
    dir = dirname(dir);
  }

  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'fonts');
}

const FONT_DIR = findAssetsDir();
const REGULAR_FONT = join(FONT_DIR, 'Vazirmatn-Regular.ttf');
const BOLD_FONT = join(FONT_DIR, 'Vazirmatn-Bold.ttf');

const bidi = bidiFactory();

/** Shape Persian letters and reorder one line into visual order. */
export function rtlLine(text: string): string {
  const shaped = PersianShaper.convertArabic(text);

  return bidi.getReorderedString(shaped, bidi.getEmbeddingLevels(shaped, 'rtl'));
}

export interface WaybillParty {
  /** «صاحب بار» or «راننده». */
  role: string;
  name: string | null;
  phone: string | null;
  company: string | null;
}

export interface WaybillLoad {
  cargoTitle: string;
  cargoDescription: string | null;
  weightKg: number | null;
  pickup: string;
  delivery: string;
}

export interface WaybillVehicle {
  plateText: string | null;
  vehicleType: string | null;
  trailerPlateText: string | null;
}

export interface WaybillFare {
  amountIrr: string;
  currency: string;
}

export interface WaybillInput {
  tripId: string;
  issuedAt: Date;
  tripStatus: string;
  shipper: WaybillParty;
  driver: WaybillParty;
  load: WaybillLoad;
  vehicle: WaybillVehicle;
  fare: WaybillFare;
  tareWeightKg: string | null;
  ladenWeightKg: string | null;
  consignmentNoteNumber: string | null;
  issuingCompany: string | null;
}

export interface WaybillDocument {
  /** The same string the PDF header shows, also used as the file name. */
  number: string;
  pdf: Buffer;
}

/** `TLD-WB-<trip date>-<first 8 hex of the trip id>`: stable, needs no counter. */
export function waybillNumber(tripId: string, issuedAt: Date): string {
  const compact = tripId.replaceAll('-', '').slice(0, 8).toUpperCase();
  const y = issuedAt.getUTCFullYear();
  const m = String(issuedAt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(issuedAt.getUTCDate()).padStart(2, '0');

  return `TLD-WB-${y}${m}${d}-${compact}`;
}

/** 1405/09/28 in the Jalali calendar, with Latin digits, always year first. */
export function jalaliDate(date: Date): string {
  // en-US orders the parts month/day/year and appends the era, so the parts
  // are reassembled by name instead of trusting the locale's order.
  const parts = new Intl.DateTimeFormat('en-US-u-ca-persian', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: 'Asia/Tehran',
  }).formatToParts(date);

  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';

  return `${pick('year')}/${pick('month')}/${pick('day')}`;
}

function jalaliDateTime(date: Date): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Tehran',
  }).format(date);

  return `${jalaliDate(date)} ${time}`;
}

/** Group thousands with a comma for display only; the wire value stays exact. */
export function groupDigits(value: string): string {
  const sign = value.startsWith('-') ? '-' : '';
  const digits = sign === '' ? value : value.slice(1);

  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/gu, ',');
}

export function currencyLabel(currency: string): string {
  switch (currency) {
    case 'irr':
      return 'ریال';
    case 'toman':
      return 'تومان';
    default:
      return currency.toUpperCase();
  }
}

export function tripStatusLabel(status: string): string {
  switch (status) {
    case 'scheduled':
      return 'زمان‌بندی‌شده';
    case 'en_route':
      return 'در مسیر';
    case 'arrived':
      return 'رسیده';
    case 'completed':
      return 'تکمیل‌شده';
    case 'cancelled':
      return 'لغوشده';
    case 'disputed':
      return 'اختلاف';
    default:
      return status;
  }
}

const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 40;
const ROW_HEIGHT = 22;
const LABEL_WIDTH = 110;
const VALUE_WIDTH = PAGE.width - 2 * MARGIN - LABEL_WIDTH;

/**
 * Build the PDF. The layout is a fixed table: a header, a metadata block, the
 * parties, the load, the vehicle, the fare and the weights, then a signature
 * area. Any Persian string is shaped by `rtlLine` at draw time.
 */
export async function renderWaybill(input: WaybillInput): Promise<WaybillDocument> {
  if (!existsSync(REGULAR_FONT) || !existsSync(BOLD_FONT)) {
    throw new Error(`the Persian fonts are missing under ${FONT_DIR}`);
  }

  const number = waybillNumber(input.tripId, input.issuedAt);

  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
    info: { Title: number, Author: 'TLD Platform', Creator: 'TLD API' },
  });

  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  let y = MARGIN;

  // One row of the table: a Persian label on the right, the value to its left.
  const row = (label: string, value: string, options: { bold?: boolean } = {}): void => {
    const font = options.bold === true ? BOLD_FONT : REGULAR_FONT;
    doc.font(font).fontSize(11);

    const valueRight = PAGE.width - MARGIN - LABEL_WIDTH;
    doc
      .fillColor('#5a6478')
      .text(rtlLine(label), valueRight, y + 4, { width: LABEL_WIDTH, align: 'right', lineBreak: false });
    doc
      .fillColor('#0f1b3d')
      .text(options.bold === true ? rtlLine(value) : value, MARGIN, y + 4, {
        width: VALUE_WIDTH - 8,
        align: 'right',
        lineBreak: false,
      });
    y += ROW_HEIGHT;
  };

  const section = (title: string): void => {
    y += 10;
    doc
      .font(BOLD_FONT)
      .fontSize(12)
      .fillColor('#1d4ed8')
      .text(rtlLine(title), MARGIN, y, { width: PAGE.width - 2 * MARGIN, align: 'right' });
    y += 22;
    doc
      .moveTo(MARGIN, y - 4)
      .lineTo(PAGE.width - MARGIN, y - 4)
      .strokeColor('#d8dde9')
      .lineWidth(0.5)
      .stroke();
  };

  // Header.
  doc
    .font(BOLD_FONT)
    .fontSize(20)
    .fillColor('#0f1b3d')
    .text(rtlLine('بارنامه داخلی پلتفرم TLD'), MARGIN, y, {
      width: PAGE.width - 2 * MARGIN,
      align: 'right',
    });
  y += 30;
  doc
    .font(REGULAR_FONT)
    .fontSize(10)
    .fillColor('#5a6478')
    .text(rtlLine('سند داخلی؛ جایگزین بارنامه رسمی صادرشده توسط شرکت حمل دارنده مجوز نیست.'), MARGIN, y, {
      width: PAGE.width - 2 * MARGIN,
      align: 'right',
    });
  y += 26;

  section('مشخصات سند');
  row('شماره بارنامه داخلی', number, { bold: true });
  row('شناسه سفر', input.tripId);
  row('وضعیت سفر', tripStatusLabel(input.tripStatus));
  row('تاریخ صدور', jalaliDateTime(input.issuedAt));
  if (input.consignmentNoteNumber !== null) {
    row('شماره بارنامه رسمی', input.consignmentNoteNumber);
  }
  if (input.issuingCompany !== null) {
    row('شرکت صادرکننده', input.issuingCompany);
  }

  section('طرفین');
  const party = (p: WaybillParty): void => {
    row(p.role, p.name ?? 'ثبت نشده');
    if (p.company !== null) {
      row('شرکت', p.company);
    }
    if (p.phone !== null) {
      row('تلفن', p.phone);
    }
  };
  party(input.shipper);
  party(input.driver);

  section('بار و مسیر');
  row('عنوان بار', input.load.cargoTitle);
  if (input.load.cargoDescription !== null) {
    row('توضیح بار', input.load.cargoDescription);
  }
  if (input.load.weightKg !== null) {
    row('وزن اعلامی', `${groupDigits(String(input.load.weightKg))} کیلوگرم`);
  }
  row('مبدأ', input.load.pickup);
  row('مقصد', input.load.delivery);

  section('ناوگان');
  row('پلاک کشنده', input.vehicle.plateText ?? 'ثبت نشده');
  if (input.vehicle.trailerPlateText !== null) {
    row('پلاک تریلی', input.vehicle.trailerPlateText);
  }
  if (input.vehicle.vehicleType !== null) {
    row('نوع وسیله', input.vehicle.vehicleType);
  }

  section('کرایه و وزن‌ها');
  row(
    'کرایه توافقی',
    `${groupDigits(input.fare.amountIrr)} ${currencyLabel(input.fare.currency)}`,
    { bold: true },
  );
  if (input.tareWeightKg !== null) {
    row('باسکول خالی', `${groupDigits(input.tareWeightKg)} کیلوگرم`);
  }
  if (input.ladenWeightKg !== null) {
    row('باسکول بارگیری', `${groupDigits(input.ladenWeightKg)} کیلوگرم`);
  }

  // Signatures: one row, shipper on the right half, driver on the left half,
  // clamped so it always fits above the footer on a single page.
  y = Math.min(y + 24, PAGE.height - MARGIN - 92);
  section('امضاها');
  doc.font(REGULAR_FONT).fontSize(10).fillColor('#5a6478');
  const half = (PAGE.width - 2 * MARGIN) / 2;
  doc.text(rtlLine('صاحب بار: __________'), MARGIN + half, y, { width: half, align: 'right' });
  doc.text(rtlLine('راننده: __________'), MARGIN, y, { width: half, align: 'right' });

  doc
    .fontSize(8)
    .fillColor('#7a8296')
    .text(
      rtlLine(`سند صادرشده توسط پلتفرم TLD در ${jalaliDateTime(input.issuedAt)}؛ اعتبار آن با شناسه سفر ${input.tripId} قابل بررسی است.`),
      MARGIN,
      PAGE.height - MARGIN - 24,
      { width: PAGE.width - 2 * MARGIN, align: 'right' },
    );

  doc.end();

  return { number, pdf: await finished };
}
