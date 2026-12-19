/**
 * Shared contracts for the TLD platform.
 *
 * Single source of truth for domain enums, transport types, error codes,
 * money arithmetic, fee calculation, escrow transitions and Iranian validators.
 * API, admin panel and future database migrations must mirror these definitions.
 */

export const TLD_CONTRACTS_PACKAGE_NAME = '@tld/contracts' as const;

export const TLD_CONTRACTS_VERSION = '0.1.0' as const;

export const API_CONTRACT_VERSION = 1 as const;

export * from './enums.js';
export * from './types.js';
export * from './errors.js';
export * from './finance/money.js';
export * from './finance/fee-calculator.js';
export * from './finance/escrow-state-machine.js';
export * from './finance/ledger-builder.js';
export * from './finance/pricing.js';
export * from './geo/provinces.js';
export * from './vehicle-labels.js';
export * from './validators/iran.js';
