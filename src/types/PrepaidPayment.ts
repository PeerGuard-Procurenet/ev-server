import CreatedUpdatedProps from './CreatedUpdatedProps';

export enum PrepaidPaymentStatus {
  // Waiting for the customer to pay
  PENDING = 'pending',
  // Paid, the charging session has not been started yet
  PAID = 'paid',
  // The Charging Station has accepted to start (transactionID is set once the session has really started)
  CHARGING = 'charging',
  // The charging session has ended
  COMPLETED = 'completed',
  // Paid but the charging session never started
  CANCELLED = 'cancelled',
  // The payment did not succeed (or its amount does not match)
  FAILED = 'failed',
}

// Money paid for energy that has not been delivered: refunded by an admin
export enum PrepaidRefundStatus {
  NOT_NEEDED = 'not_needed',
  DUE = 'due',
  REFUNDED = 'refunded',
}

// Status of the charging session for the web app
export enum PrepaidSessionStatus {
  PAYMENT_PENDING = 'payment_pending',
  PAYMENT_FAILED = 'payment_failed',
  // Paid: the session is being started on the Charging Station
  STARTING = 'starting',
  CHARGING = 'charging',
  // The car (or the charger) does not draw power anymore, e.g. battery full
  SUSPENDED = 'suspended',
  // The stop has been requested, waiting for the Charging Station to end the session
  STOPPING = 'stopping',
  COMPLETED = 'completed',
  // Paid but the session never started
  CANCELLED = 'cancelled',
}

export enum PrepaidPaymentProvider {
  PAYSTACK = 'paystack',
}

export enum PrepaidStopReason {
  ENERGY_LIMIT_REACHED = 'energy_limit_reached',
  USER_STOP = 'user_stop',
  STOPPED_AT_CHARGER = 'stopped_at_charger',
  START_TIMEOUT = 'start_timeout',
}

// Payment references are 'PEV-XXXXXXXX' and the tag of a payment is its reference without the dash
export const PREPAID_REFERENCE_PREFIX = 'PEV';

export function buildPrepaidTagID(reference: string): string {
  return reference.replace(/[^A-Za-z0-9]/g, '').substring(0, 20);
}

// Tags of the prepaid sessions are only used by remote starts: they must never be sent to the Charging Stations
export function isPrepaidTagID(tagID: string): boolean {
  return !!tagID && tagID.startsWith(PREPAID_REFERENCE_PREFIX) && /^[A-Z0-9]+$/.test(tagID);
}

export default interface PrepaidPayment extends CreatedUpdatedProps {
  id?: string;
  reference: string;
  status: PrepaidPaymentStatus;
  provider: PrepaidPaymentProvider;
  email: string;
  chargingStationID: string;
  connectorID: number;
  siteID?: string;
  siteAreaID?: string;
  siteName?: string;
  connectorType?: string;
  connectorPowerWatts?: number;
  energyKWh: number;
  ratePerKWh: number;
  currency: string;
  amount: number;
  amountKobo: number;
  callbackURL?: string;
  authorizationURL?: string;
  accessCode?: string;
  paystackReference?: string;
  paystackAccessCode?: string;
  paidAt?: Date;
  failureReason?: string;
  userID?: string;
  tagID?: string;
  // Start
  startAttempts?: number;
  lastStartAttemptAt?: Date;
  lastStartError?: string;
  // Remote start accepted by the Charging Station
  startRequestedAt?: Date;
  transactionID?: number;
  startedAt?: Date;
  // Stop
  stopRequestedAt?: Date;
  stoppedAt?: Date;
  stopReason?: string;
  energyDeliveredWh?: number;
  // Settlement (set when the session has ended)
  amountUsed?: number;
  refundAmount?: number;
  refundEnergyKWh?: number;
  refundStatus?: PrepaidRefundStatus;
  refundedAt?: Date;
  refundedByUserID?: string;
  refundNote?: string;
  metadata?: Record<string, unknown>;
}

export interface PrepaidChargerGun {
  connectorID: number;
  label: string;
  type: string;
  powerWatts: number;
  status: string;
  // The car is plugged in and the gun is free: payment is possible
  available: boolean;
  // Why the gun cannot be used right now (null when available)
  unavailableReason: string | null;
}

export interface PrepaidChargerDetails {
  chargingStationID: string;
  siteID?: string;
  siteAreaID?: string;
  siteName?: string;
  online: boolean;
  maximumPowerWatts?: number;
  ratePerKWh: number;
  currency: string;
  guns: PrepaidChargerGun[];
}

export interface PrepaidPaymentStatusResponse {
  id: string;
  reference: string;
  status: PrepaidPaymentStatus;
  // Outcome of the payment itself: 'success' once paid (whatever happens to the session afterwards)
  paymentStatus: 'pending' | 'success' | 'failed';
  sessionStatus: PrepaidSessionStatus;
  // Current status of the gun (only on the charging progress)
  gunStatus: string | null;
  failureReason?: string | null;
  // Masked for the public API
  email: string;
  chargingStationID: string;
  connectorID: number;
  siteName?: string;
  connectorType?: string;
  connectorPowerWatts?: number;
  energyKWh: number;
  ratePerKWh: number;
  currency: string;
  amount: number;
  paidAt?: Date;
  startedAt?: Date;
  stoppedAt?: Date;
  transactionID?: number;
  // The charging session has really started on the Charging Station
  transactionStarted: boolean;
  lastStartError?: string;
  energyDeliveredKWh: number;
  energyPurchasedKWh: number;
  energyRemainingKWh: number;
  percentDelivered: number;
  currentPowerKW: number;
  // Cost of the energy delivered so far
  currentCost: number;
  elapsedSeconds: number;
  estimatedRemainingSeconds: number | null;
  estimatedCompletionAt: Date | null;
  stopReason?: string;
  // Settlement (for the receipt)
  amountUsed?: number;
  refundAmount?: number;
  refundStatus?: PrepaidRefundStatus;
}

// Data of the receipt built by the web app
export interface PrepaidReceipt {
  receiptNumber: string;
  reference: string;
  paystackReference: string;
  status: PrepaidPaymentStatus;
  sessionStatus: PrepaidSessionStatus;
  // Masked
  email: string;
  paidAt: Date | null;
  currency: string;
  chargingStationID: string;
  siteName: string | null;
  connectorID: number;
  gunLabel: string;
  connectorType: string | null;
  // Purchase
  ratePerKWh: number;
  energyPurchasedKWh: number;
  amountPaid: number;
  // Session (sessionID is the transaction ID of the platform, null if the session never started)
  sessionID: number | null;
  startedAt: Date | null;
  stoppedAt: Date | null;
  durationSeconds: number;
  stopReason: string | null;
  meterStartWh: number | null;
  meterStopWh: number | null;
  energyDeliveredKWh: number;
  // Settlement
  amountUsed: number;
  refundAmount: number;
  refundEnergyKWh: number;
  refundStatus: PrepaidRefundStatus;
  refundedAt: Date | null;
  issuedAt: Date;
}

// ---------------------------------------------------------------------------
// Revenue (admin)
// ---------------------------------------------------------------------------
// Payments confirmed by Paystack (money received), whatever happened to the session afterwards
export const PREPAID_SUCCESSFUL_PAYMENT_STATUSES = [
  PrepaidPaymentStatus.PAID, PrepaidPaymentStatus.CHARGING, PrepaidPaymentStatus.COMPLETED, PrepaidPaymentStatus.CANCELLED,
];

export enum PrepaidRevenueGroupBy {
  NONE = 'none',
  MONTH = 'month',
  CHARGING_STATION = 'charging_station',
}

export interface PrepaidRevenueFilter {
  // Creation date of the payments (inclusive bounds)
  dateFrom?: Date;
  dateTo?: Date;
  // Time of the day of the creation of the payments ('HH:mm', 'timeTo' excluded), in 'timezone'.
  // 'timeFrom' later than 'timeTo' is a range over midnight (e.g. 22:00 to 06:00).
  timeFrom?: string;
  timeTo?: string;
  timezone: string;
  chargingStationIDs?: string[];
}

// Sums of a group of payments, as computed by the database
export interface PrepaidRevenueGroup {
  // null (no grouping), 'YYYY-MM' (month) or the Charging Station ID
  key: string;
  siteName?: string;
  currency?: string;
  totalPayments: number;
  successfulPayments: number;
  pendingPayments: number;
  failedPayments: number;
  inProgressPayments: number;
  totalAmount: number;
  successfulAmount: number;
  energyPurchasedKWh: number;
  energyDeliveredWh: number;
  paymentsWithRefunds: number;
  dueRefunds: number;
  refundedPayments: number;
  refundsAmount: number;
  dueRefundsAmount: number;
  refundedAmount: number;
  firstPaymentAt?: Date;
  lastPaymentAt?: Date;
}

export interface PrepaidRevenueMetrics {
  totalPayments: number;
  successfulPayments: number;
  pendingPayments: number;
  failedPayments: number;
  inProgressPayments: number;
  // All the payments started
  totalRevenue: number;
  // Received from Paystack, before the refunds
  receivedRevenue: number;
  // Received and kept: receivedRevenue - totalRefundsAmount (refunds due or done)
  successfulRevenue: number;
  totalEnergyPurchasedKWh: number;
  totalEnergyDeliveredKWh: number;
  paymentsWithRefunds: number;
  dueRefunds: number;
  refundedPayments: number;
  totalRefundsAmount: number;
  dueRefundsAmount: number;
  refundedAmount: number;
}

export interface PrepaidRevenueAppliedFilters {
  dateFrom: Date;
  dateTo: Date;
  timeFrom: string;
  timeTo: string;
  timezone: string;
  chargingStationIDs: string[];
}

export interface PrepaidRevenueMonth extends PrepaidRevenueMetrics {
  month: string;
  year: number;
  monthNumber: number;
  monthName: string;
  label: string;
}

export interface PrepaidRevenueStationShare {
  chargingStationID: string;
  siteName: string;
  successfulPayments: number;
  totalRevenue: number;
  receivedRevenue: number;
  successfulRevenue: number;
  totalEnergyDeliveredKWh: number;
  revenueSharePercent: number;
}

export interface PrepaidRevenueStation extends PrepaidRevenueMetrics {
  chargingStationID: string;
  siteName: string;
  firstPaymentAt: Date;
  lastPaymentAt: Date;
}
