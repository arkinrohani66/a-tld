import {
  CommercialFreightIneligibilityReason,
  PlateBackgroundColor,
  PlateType,
} from '../enums.js';

const PERSIAN_DIGIT_BASE = 0x06f0;
const ARABIC_DIGIT_BASE = 0x0660;
const PERSIAN_LETTERS = 'بپتثجچحخدذرزسشصطظعفقکگلمنوهی';
const COMMERCIAL_FREIGHT_LETTER = 'ع';

const PLATE_STRUCTURE = new RegExp(`^(\\d{2})([${PERSIAN_LETTERS}])(\\d{3})(\\d{2})$`, 'u');
const mobilePatterns = [/^09\d{9}$/u, /^\+989\d{9}$/u, /^00989\d{9}$/u];
const isoDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/u;

export interface CommercialFreightEligibilityInput {
  plate: string;
  plateType: PlateType;
  backgroundColor: PlateBackgroundColor;
  vehicleDocumentsVerified: boolean;
}

export interface CommercialFreightEligibilityResult {
  eligible: boolean;
  normalizedPlate: string | null;
  reasons: readonly CommercialFreightIneligibilityReason[];
}

interface ParsedPlate {
  compact: string;
  groups: readonly [string, string, string, string] | null;
  formatValid: boolean;
}

/** Converts Persian (۰-۹) and Arabic-Indic (٠-٩) digits to ASCII digits. */
export function normalizePersianDigits(value: string): string {
  let normalized = '';

  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;

    if (codePoint >= PERSIAN_DIGIT_BASE && codePoint <= PERSIAN_DIGIT_BASE + 9) {
      normalized += String(codePoint - PERSIAN_DIGIT_BASE);
    } else if (codePoint >= ARABIC_DIGIT_BASE && codePoint <= ARABIC_DIGIT_BASE + 9) {
      normalized += String(codePoint - ARABIC_DIGIT_BASE);
    } else {
      normalized += character;
    }
  }

  return normalized;
}

/** Normalises Arabic ی/ك to Persian ی/ک and trims surrounding whitespace. */
export function normalizePersianLetters(value: string): string {
  return value.replace(/\u064a/gu, '\u06cc').replace(/\u0643/gu, '\u06a9').trim();
}

function isAllZero(digits: string): boolean {
  return /^0+$/u.test(digits);
}

function parsePlate(value: string): ParsedPlate {
  if (typeof value !== 'string') {
    return { compact: '', groups: null, formatValid: false };
  }

  const compact = normalizePersianLetters(normalizePersianDigits(value)).replace(/[\s-]+/gu, '');
  const match = PLATE_STRUCTURE.exec(compact);

  if (match === null) {
    return { compact, groups: null, formatValid: false };
  }

  const groups = [match[1] ?? '', match[2] ?? '', match[3] ?? '', match[4] ?? ''] as const;

  return {
    compact,
    groups,
    formatValid: !isAllZero(groups[0]) && !isAllZero(groups[2]) && !isAllZero(groups[3]),
  };
}

/**
 * Normalises a heavy-vehicle plate to `NN-L-NNN-NN` when it has a supported
 * structure (spaces and dashes accepted as separators, no digit group all
 * zero), otherwise returns the normalised text without separators.
 * Never throws.
 */
export function normalizeIranianPlate(value: string): string {
  const parsed = parsePlate(value);

  if (parsed.groups === null || !parsed.formatValid) {
    return parsed.compact;
  }

  const [prefix, letter, serial, region] = parsed.groups;

  return `${prefix}-${letter}-${serial}-${region}`;
}

/**
 * Validates the text structure of a heavy-vehicle plate only: two digits, one
 * supported Persian letter, three digits and a two-digit region, with optional
 * spaces or dashes between groups. No digit group may be all zero.
 * The plate background colour is not part of the plate text.
 */
export function isValidIranianPlateFormat(value: string): boolean {
  return parsePlate(value).formatValid;
}

/**
 * Text-level commercial freight eligibility: a structurally valid plate whose
 * letter is ع. Says nothing about colour, which must be verified separately.
 */
export function isEligibleCommercialFreightPlate(value: string): boolean {
  const parsed = parsePlate(value);

  return parsed.formatValid && parsed.groups?.[1] === COMMERCIAL_FREIGHT_LETTER;
}

/**
 * Legacy name kept for Phase 1-A callers: true only for text-eligible plates,
 * i.e. structurally valid plates carrying the ع letter.
 */
export function isValidIranianPlate(value: string): boolean {
  return isEligibleCommercialFreightPlate(value);
}

/**
 * Assesses commercial freight eligibility from the plate text plus the inputs
 * the plate cannot express: public plate type, yellow background and verified
 * vehicle documents. Every check runs independently and every applicable reason
 * is returned in enum declaration order. Never throws for bad input.
 *
 * Trailer and semi-trailer plate formats are NOT verified: the orange hazmat
 * panel is not a registration plate and the format awaits authoritative
 * confirmation. Never enforce this in a SQL CHECK.
 */
export function assessCommercialFreightEligibility(
  input: CommercialFreightEligibilityInput,
): CommercialFreightEligibilityResult {
  const plate = typeof input?.plate === 'string' ? input.plate : '';
  const parsed = parsePlate(plate);
  const reasons: CommercialFreightIneligibilityReason[] = [];

  if (!parsed.formatValid) {
    reasons.push(CommercialFreightIneligibilityReason.INVALID_PLATE_FORMAT);
  }

  if (input?.plateType !== PlateType.PUBLIC) {
    reasons.push(CommercialFreightIneligibilityReason.NOT_PUBLIC_PLATE);
  }

  if (input?.backgroundColor !== PlateBackgroundColor.YELLOW) {
    reasons.push(CommercialFreightIneligibilityReason.NOT_YELLOW_PLATE);
  }

  if (parsed.formatValid && parsed.groups?.[1] !== COMMERCIAL_FREIGHT_LETTER) {
    reasons.push(CommercialFreightIneligibilityReason.INVALID_PUBLIC_FREIGHT_LETTER);
  }

  if (input?.vehicleDocumentsVerified !== true) {
    reasons.push(CommercialFreightIneligibilityReason.VEHICLE_DOCUMENTS_NOT_VERIFIED);
  }

  const frozenReasons = Object.freeze(reasons) as readonly CommercialFreightIneligibilityReason[];

  return Object.freeze({
    eligible: frozenReasons.length === 0,
    normalizedPlate: parsed.formatValid ? normalizeIranianPlate(plate) : null,
    reasons: frozenReasons,
  });
}

export function isValidIranianMobile(value: string): boolean {
  const digitsOnly = normalizePersianDigits(value).replace(/[\s-]+/gu, '');

  return mobilePatterns.some((pattern) => pattern.test(digitsOnly));
}

export function isValidNationalId(value: string): boolean {
  const digits = normalizePersianDigits(value).trim();

  if (!/^\d{10}$/u.test(digits)) {
    return false;
  }

  if (/^(\d)\1{9}$/u.test(digits)) {
    return false;
  }

  const numbers = [...digits].map(Number);
  let weightedSum = 0;

  for (let index = 0; index < 9; index += 1) {
    weightedSum += (numbers[index] ?? 0) * (10 - index);
  }

  const remainder = weightedSum % 11;
  const checkDigit = remainder < 2 ? remainder : 11 - remainder;

  return checkDigit === numbers[9];
}

/**
 * Validates the 11-digit national ID of an Iranian legal entity (شناسه ملی).
 * The algorithm is unofficial: the tenth digit plus two is added to each of the
 * ten leading digits, the result is multiplied by the repeating weights
 * 29, 27, 23, 19, 17 and the remainder modulo 11 (10 mapped to 0) must equal
 * the eleventh digit. The "digits 4-9 not all zero" rule is deliberately absent.
 */
export function isValidLegalId(value: string): boolean {
  const digits = normalizePersianDigits(value).trim();

  if (!/^\d{11}$/u.test(digits)) {
    return false;
  }

  const numbers = [...digits].map(Number);
  const aux = (numbers[9] ?? 0) + 2;
  const weights = [29, 27, 23, 19, 17, 29, 27, 23, 19, 17];
  let weightedSum = 0;

  for (let index = 0; index < 10; index += 1) {
    weightedSum += ((numbers[index] ?? 0) + aux) * (weights[index] ?? 0);
  }

  const remainder = weightedSum % 11;
  const checkDigit = remainder === 10 ? 0 : remainder;

  return checkDigit === numbers[10];
}

export function isValidIban(value: string): boolean {
  const normalized = normalizePersianDigits(value).replace(/\s+/gu, '');

  if (!/^IR\d{24}$/u.test(normalized)) {
    return false;
  }

  const rearranged = `${normalized.slice(4)}${normalized.slice(0, 4)}`;
  let numeric = '';

  for (const character of rearranged) {
    if (character >= 'A' && character <= 'Z') {
      numeric += String(character.charCodeAt(0) - 55);
    } else {
      numeric += character;
    }
  }

  return BigInt(numeric) % 97n === 1n;
}

export function isValidRialAmount(value: unknown): value is bigint {
  return typeof value === 'bigint' && value >= 0n;
}

export function isValidISODate(value: string): boolean {
  const match = isoDatePattern.exec(value);

  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }

  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysPerMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  return day <= (daysPerMonth[month - 1] ?? 0);
}
