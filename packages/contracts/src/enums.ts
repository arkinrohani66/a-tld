/**
 * Domain enums for the TLD platform.
 *
 * Member names stay UPPERCASE for TypeScript consumers; every runtime value is
 * the lowercase snake_case form of the member name, and those wire values are
 * mirrored 1:1 by future database migrations.
 */
export enum UserRole {
  DRIVER = 'driver',
  INDIVIDUAL_SHIPPER = 'individual_shipper',
  COMPANY_SHIPPER = 'company_shipper',
  SUPER_ADMIN = 'super_admin',
  OPS_ADMIN = 'ops_admin',
  FINANCE_ADMIN = 'finance_admin',
  DISPUTE_ARBITRATOR = 'dispute_arbitrator',
}

export enum UserRoleStatus {
  ACTIVE = 'active',
  SUSPENDED = 'suspended',
  REVOKED = 'revoked',
}

export enum KycStatus {
  PENDING = 'pending',
  UNDER_REVIEW = 'under_review',
  APPROVED = 'approved',
  REJECTED = 'rejected',
  EXPIRED = 'expired',
}

export enum PlateType {
  PUBLIC = 'public',
  PRIVATE = 'private',
  OTHER = 'other',
}

export enum VehicleType {
  TRACTOR_UNIT = 'tractor_unit',
  TRUCK_10W = 'truck_10w',
  TRUCK_6W = 'truck_6w',
  TRUCK_SINGLE_AXLE = 'truck_single_axle',
  TRUCK_DOUBLE_AXLE = 'truck_double_axle',
  TRAILER = 'trailer',
  SEMI_TRAILER = 'semi_trailer',
}

export enum VehicleStatus {
  PENDING_DOCS = 'pending_docs',
  UNDER_REVIEW = 'under_review',
  APPROVED = 'approved',
  SUSPENDED = 'suspended',
  RETIRED = 'retired',
}

export enum LoadStatus {
  DRAFT = 'draft',
  POSTED = 'posted',
  OFFER_ACCEPTED = 'offer_accepted',
  IN_PROGRESS = 'in_progress',
  DELIVERED = 'delivered',
  DISPUTED = 'disputed',
  CANCELLED = 'cancelled',
}

export enum OfferStatus {
  PENDING = 'pending',
  ACCEPTED = 'accepted',
  REJECTED = 'rejected',
  WITHDRAWN = 'withdrawn',
  EXPIRED = 'expired',
}

export enum TripStatus {
  SCHEDULED = 'scheduled',
  EN_ROUTE = 'en_route',
  ARRIVED = 'arrived',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
  DISPUTED = 'disputed',
}

export enum EscrowStatus {
  PENDING = 'pending',
  FUNDED = 'funded',
  LOCKED_FOR_TRIP = 'locked_for_trip',
  RELEASED = 'released',
  REFUNDED = 'refunded',
  DISPUTED = 'disputed',
}

export enum DisputeStatus {
  OPEN = 'open',
  UNDER_REVIEW = 'under_review',
  RESOLVED_FOR_SHIPPER = 'resolved_for_shipper',
  RESOLVED_FOR_DRIVER = 'resolved_for_driver',
  RESOLVED_SPLIT = 'resolved_split',
  WITHDRAWN = 'withdrawn',
}

export enum NotificationChannel {
  SMS = 'sms',
  PUSH = 'push',
  IN_APP = 'in_app',
}

export enum NotificationStatus {
  PENDING = 'pending',
  SENT = 'sent',
  DELIVERED = 'delivered',
  FAILED = 'failed',
}

export enum OutboxStatus {
  PENDING = 'pending',
  PROCESSED = 'processed',
  FAILED = 'failed',
  DEAD_LETTER = 'dead_letter',
}

export enum LedgerEntryType {
  DEBIT = 'debit',
  CREDIT = 'credit',
}

export enum LedgerAccountCode {
  ESCROW_CASH = 'escrow_cash',
  SHIPPER_ESCROW_LIABILITY = 'shipper_escrow_liability',
  DRIVER_PAYABLE = 'driver_payable',
  PLATFORM_FEE_REVENUE = 'platform_fee_revenue',
  TAX_PAYABLE = 'tax_payable',
  REFUND_PAYABLE = 'refund_payable',
}

export enum Currency {
  IRR = 'irr',
}

export enum Language {
  FA = 'fa',
  TR = 'tr',
  EN = 'en',
}

export enum IntegrationsMode {
  SANDBOX = 'sandbox',
  LIVE = 'live',
}

/**
 * Plate background colour cannot be read from the plate text, so it is a
 * separate input supplied from vehicle documents and verification.
 */
export enum PlateBackgroundColor {
  WHITE = 'white',
  YELLOW = 'yellow',
  RED = 'red',
  BLUE = 'blue',
  GREEN = 'green',
  OTHER = 'other',
}

export enum CommercialFreightIneligibilityReason {
  INVALID_PLATE_FORMAT = 'invalid_plate_format',
  NOT_PUBLIC_PLATE = 'not_public_plate',
  NOT_YELLOW_PLATE = 'not_yellow_plate',
  INVALID_PUBLIC_FREIGHT_LETTER = 'invalid_public_freight_letter',
  VEHICLE_DOCUMENTS_NOT_VERIFIED = 'vehicle_documents_not_verified',
}
