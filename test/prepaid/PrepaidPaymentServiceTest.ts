/* eslint-disable @typescript-eslint/unbound-method */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import PrepaidPayment, { PrepaidPaymentStatus, PrepaidRefundStatus, buildPrepaidTagID, isPrepaidTagID } from '../../src/types/PrepaidPayment';
import { Request, Response } from 'express';

import ChargingStationClientFactory from '../../src/client/ocpp/ChargingStationClientFactory';
import ChargingStationStorage from '../../src/storage/mongodb/ChargingStationStorage';
import PaystackClient from '../../src/integration/payment/paystack/PaystackClient';
import PrepaidPaymentService from '../../src/server/rest/v1/service/PrepaidPaymentService';
import { ServerAction } from '../../src/types/Server';
import SettingStorage from '../../src/storage/mongodb/SettingStorage';
import SiteStorage from '../../src/storage/mongodb/SiteStorage';
import TagStorage from '../../src/storage/mongodb/TagStorage';
import Tenant from '../../src/types/Tenant';
import Transaction from '../../src/types/Transaction';
import TransactionStorage from '../../src/storage/mongodb/TransactionStorage';
import UserStorage from '../../src/storage/mongodb/UserStorage';
import Utils from '../../src/utils/Utils';
import crypto from 'crypto';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------
jest.mock('../../src/utils/Logging', () => ({
  __esModule: true,
  default: {
    logDebug: jest.fn(async () => Promise.resolve('')),
    logInfo: jest.fn(async () => Promise.resolve('')),
    logWarning: jest.fn(async () => Promise.resolve('')),
    logError: jest.fn(async () => Promise.resolve('')),
    logActionExceptionMessage: jest.fn(async () => Promise.resolve()),
    logPromiseError: jest.fn(),
    logConsoleDebug: jest.fn(),
    logConsoleError: jest.fn(),
  },
}));
jest.mock('../../src/utils/AxiosFactory', () => ({ __esModule: true, default: { getAxiosInstance: jest.fn(() => ({})) } }));
// In memory locks
const heldLocks = new Set<string>();
jest.mock('../../src/locking/LockingManager', () => ({
  __esModule: true,
  default: {
    createExclusiveLock: (tenantID: string, entity: string, key: string) => ({ id: `${tenantID}~${entity}~${key}` }),
    acquire: jest.fn(async (lock: { id: string }) => {
      if (heldLocks.has(lock.id)) {
        return Promise.resolve(false);
      }
      heldLocks.add(lock.id);
      return Promise.resolve(true);
    }),
    release: jest.fn(async (lock: { id: string }) => Promise.resolve(heldLocks.delete(lock.id))),
  },
}));
// In memory prepaid payments, with the same update conditions as the database
const payments = new Map<string, PrepaidPayment>();
jest.mock('../../src/storage/mongodb/PrepaidPaymentStorage', () => {
  const clone = (payment: PrepaidPayment) => (payment ? JSON.parse(JSON.stringify(payment)) as PrepaidPayment : null);
  const matches = (payment: PrepaidPayment, params: Record<string, any>) =>
    (!params.paymentIDs?.length || params.paymentIDs.includes(payment.id)) &&
    (!params.references?.length || params.references.includes(payment.reference)) &&
    (!params.statuses?.length || params.statuses.includes(payment.status)) &&
    (!params.transactionIDs?.length || params.transactionIDs.includes(payment.transactionID)) &&
    (!params.chargingStationIDs?.length || params.chargingStationIDs.includes(payment.chargingStationID)) &&
    (!params.connectorIDs?.length || params.connectorIDs.includes(payment.connectorID)) &&
    (!params.tagIDs?.length || params.tagIDs.includes(payment.tagID)) &&
    (!params.withoutTransaction || !payment.transactionID) &&
    (!params.startRequestedBefore || (payment.startRequestedAt && new Date(payment.startRequestedAt) <= params.startRequestedBefore));
  const getPrepaidPayments = async (tenant: unknown, params: Record<string, any> = {}) => {
    const result = Array.from(payments.values()).filter((payment) => matches(payment, params)).map(clone);
    return Promise.resolve({ count: result.length, result });
  };
  return {
    __esModule: true,
    default: {
      savePrepaidPayment: jest.fn(async (tenant: unknown, payment: PrepaidPayment) => {
        const id = payment.id ?? `0000000000000000000000${payments.size + 1}`.slice(-24);
        payments.set(id, clone({ ...payment, id }));
        return Promise.resolve(id);
      }),
      updatePrepaidPayment: jest.fn(async (tenant: unknown, id: string, fields: Partial<PrepaidPayment>,
          condition: { statuses?: PrepaidPaymentStatus[]; withoutTransaction?: boolean } = {}) => {
        const payment = payments.get(id);
        if (!payment || (condition.statuses && !condition.statuses.includes(payment.status)) ||
            (condition.withoutTransaction && payment.transactionID)) {
          return Promise.resolve(null);
        }
        payments.set(id, clone({ ...payment, ...fields }));
        return Promise.resolve(clone(payments.get(id)));
      }),
      getPrepaidPayment: jest.fn(async (tenant: unknown, id: string) => Promise.resolve(clone(payments.get(id)))),
      getPrepaidPaymentByReference: jest.fn(async (tenant: unknown, reference: string) =>
        Promise.resolve((await getPrepaidPayments(tenant, { references: [reference] })).result[0] ?? null)),
      getActivePrepaidPaymentByTransactionID: jest.fn(async (tenant: unknown, transactionID: number) =>
        Promise.resolve((await getPrepaidPayments(tenant, { transactionIDs: [transactionID], statuses: ['charging'] })).result[0] ?? null)),
      getPrepaidPayments: jest.fn(getPrepaidPayments),
    },
  };
});
jest.mock('../../src/storage/mongodb/ChargingStationStorage', () => ({ __esModule: true, default: { getChargingStation: jest.fn() } }));
jest.mock('../../src/client/ocpp/ChargingStationClientFactory', () => ({ __esModule: true, default: { getChargingStationClient: jest.fn() } }));
jest.mock('../../src/storage/mongodb/TagStorage', () => ({ __esModule: true, default: { getTag: jest.fn(), saveTag: jest.fn() } }));
jest.mock('../../src/storage/mongodb/SiteStorage', () => ({ __esModule: true, default: { addUsersToSite: jest.fn(), getSite: jest.fn() } }));
jest.mock('../../src/storage/mongodb/SettingStorage', () => ({
  __esModule: true,
  default: { getPricingSettings: jest.fn(), getSettingByIdentifier: jest.fn(), saveSettings: jest.fn() },
}));
jest.mock('../../src/storage/mongodb/TransactionStorage', () => ({
  __esModule: true,
  default: { getTransaction: jest.fn(), getActiveTransaction: jest.fn() },
}));
jest.mock('../../src/storage/mongodb/UserStorage', () => ({ __esModule: true, default: { getUserByEmail: jest.fn(), getUser: jest.fn() } }));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const tenant = { id: '5be7fb271014d90008992f06', subdomain: 'test' } as unknown as Tenant;
const SECRET_KEY = 'sk_test_secret';
const REFERENCE = 'PEV-ABCD1234';
const TAG_ID = 'PEVABCD1234';

let connectorStatus: string;
let tags: Map<string, Record<string, unknown>>;
let chargingStationClient: { remoteStartTransaction: jest.Mock<any>; remoteStopTransaction: jest.Mock<any> };
let paystackVerification: Record<string, unknown>;

const buildPayment = (fields: Partial<PrepaidPayment> = {}): PrepaidPayment => ({
  id: '000000000000000000000001',
  reference: REFERENCE,
  status: PrepaidPaymentStatus.PENDING,
  provider: 'paystack' as PrepaidPayment['provider'],
  email: 'customer@example.com',
  chargingStationID: 'CS1',
  connectorID: 1,
  siteID: 'SITE1',
  energyKWh: 5,
  ratePerKWh: 350,
  currency: 'NGN',
  amount: 1750,
  amountKobo: 175000,
  userID: 'PREPAID_USER',
  tagID: TAG_ID,
  energyDeliveredWh: 0,
  startAttempts: 0,
  ...fields,
});

const buildTransaction = (fields: Partial<Transaction> = {}): Transaction => ({
  id: 4242,
  chargeBoxID: 'CS1',
  connectorId: 1,
  tagID: TAG_ID,
  timestamp: new Date(),
  currentTotalConsumptionWh: 0,
  ...fields,
} as Transaction);

const flushPromises = async () => {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const buildResponse = () => {
  const res = { json: jest.fn(), sendStatus: jest.fn() };
  return res as unknown as Response & { json: jest.Mock<any>; sendStatus: jest.Mock<any> };
};

const callWebhook = async (body: Record<string, unknown>, signature?: string) => {
  const rawBody = Buffer.from(JSON.stringify(body));
  const req = {
    tenant,
    body,
    rawBody,
    headers: { 'x-paystack-signature': signature ?? crypto.createHmac('sha512', SECRET_KEY).update(rawBody).digest('hex') },
  } as unknown as Request;
  const res = buildResponse();
  await PrepaidPaymentService.handlePaystackWebhook(ServerAction.PREPAID_PAYMENT_WEBHOOK, req, res, jest.fn());
  return res;
};

describe('Prepaid self-service charging', () => {
  let paystackSpies: { mockRestore: () => void }[] = [];

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PAYSTACK_SECRET_KEY = SECRET_KEY;
    delete process.env.PREPAID_ENERGY_RATE_PER_KWH;
    payments.clear();
    heldLocks.clear();
    connectorStatus = 'Preparing';
    tags = new Map();
    paystackVerification = { status: 'success', reference: REFERENCE, amount: 175000, currency: 'NGN', paid_at: '2026-12-16T10:00:00.000Z' };
    paystackSpies = [];
    paystackSpies.push(jest.spyOn(PaystackClient.prototype, 'verifyTransaction').mockImplementation(async () => Promise.resolve({
      status: paystackVerification.status as string,
      reference: paystackVerification.reference as string,
      amount: paystackVerification.amount as number,
      currency: paystackVerification.currency as string,
      paidAt: paystackVerification.paid_at as string,
      raw: paystackVerification,
    })));
    paystackSpies.push(jest.spyOn(PaystackClient.prototype, 'initializeTransaction').mockImplementation(async () => Promise.resolve({
      authorizationURL: 'https://checkout.paystack.com/x', accessCode: 'x', reference: REFERENCE,
    })));
    chargingStationClient = {
      remoteStartTransaction: jest.fn(async () => Promise.resolve({ status: 'Accepted' })),
      remoteStopTransaction: jest.fn(async () => Promise.resolve({ status: 'Accepted' })),
    };
    (ChargingStationClientFactory.getChargingStationClient as jest.Mock<any>).mockImplementation(async () => Promise.resolve(chargingStationClient));
    (ChargingStationStorage.getChargingStation as jest.Mock<any>).mockImplementation(async () => Promise.resolve({
      id: 'CS1', siteID: 'SITE1', inactive: false, maximumPower: 160000,
      connectors: [{ connectorId: 1, status: connectorStatus, type: 'CCS', power: 80000 }],
    }));
    (TagStorage.getTag as jest.Mock<any>).mockImplementation(async (t: unknown, id: string) =>
      Promise.resolve(tags.has(id) ? { ...tags.get(id) } : null));
    (TagStorage.saveTag as jest.Mock<any>).mockImplementation(async (t: unknown, tag: Record<string, unknown>) => {
      tags.set(tag.id as string, { ...tag });
      return Promise.resolve();
    });
    (SiteStorage.addUsersToSite as jest.Mock<any>).mockImplementation(async () => Promise.resolve());
    (SettingStorage.getPricingSettings as jest.Mock<any>).mockImplementation(async () => Promise.resolve({ type: 'simple', simple: { price: 350, currency: 'NGN' } }));
    (UserStorage.getUserByEmail as jest.Mock<any>).mockImplementation(async () => Promise.resolve({ id: 'PREPAID_USER' }));
    (TransactionStorage.getActiveTransaction as jest.Mock<any>).mockImplementation(async () => Promise.resolve(null));
    (TransactionStorage.getTransaction as jest.Mock<any>).mockImplementation(async () => Promise.resolve(null));
  });

  afterEach(() => {
    paystackSpies.forEach((spy) => spy.mockRestore());
  });

  describe('Tags', () => {
    it('should build the tag of a payment from its reference and recognize it', () => {
      expect(buildPrepaidTagID(REFERENCE)).toBe(TAG_ID);
      expect(isPrepaidTagID(TAG_ID)).toBe(true);
      // RFID cards (hexadecimal) and other tags
      expect(isPrepaidTagID('04A2B3C4D5E6')).toBe(false);
      expect(isPrepaidTagID('pevabc')).toBe(false);
      expect(isPrepaidTagID(null)).toBe(false);
    });
  });

  describe('Paystack webhook', () => {
    it('should verify the signature on the raw body with the secret key', () => {
      const paystack = PaystackClient.getInstance(tenant);
      // Spacing differs from JSON.stringify(): the signature is only valid on the exact bytes sent by Paystack
      const rawBody = Buffer.from('{"event": "charge.success", "data": {"reference": "PEV-ABCD1234"}}');
      const signature = crypto.createHmac('sha512', SECRET_KEY).update(rawBody).digest('hex');
      expect(paystack.verifyWebhookSignature(rawBody, signature)).toBe(true);
      expect(paystack.verifyWebhookSignature(Buffer.from(JSON.stringify(JSON.parse(rawBody.toString()))), signature)).toBe(false);
      expect(paystack.verifyWebhookSignature(rawBody, 'bad')).toBe(false);
      expect(paystack.verifyWebhookSignature(null, signature)).toBe(false);
    });

    it('should refuse a webhook with an invalid signature', async () => {
      payments.set('000000000000000000000001', buildPayment());
      await expect(callWebhook({ event: 'charge.success', data: { reference: REFERENCE } }, 'bad')).rejects.toThrow('Invalid Paystack webhook signature');
      expect(payments.get('000000000000000000000001').status).toBe(PrepaidPaymentStatus.PENDING);
    });

    it('should mark the payment as paid and start the session on the backend', async () => {
      payments.set('000000000000000000000001', buildPayment());
      const res = await callWebhook({ event: 'charge.success', data: { reference: REFERENCE } });
      expect(res.sendStatus).toHaveBeenCalledWith(200);
      await flushPromises();
      const payment = payments.get('000000000000000000000001');
      expect(payment.status).toBe(PrepaidPaymentStatus.CHARGING);
      expect(payment.startRequestedAt).toBeDefined();
      expect(chargingStationClient.remoteStartTransaction).toHaveBeenCalledWith({ connectorId: 1, idTag: TAG_ID });
      // The tag is active for the session and the prepaid user can charge on the site
      expect(tags.get(TAG_ID)).toMatchObject({ active: true, userID: 'PREPAID_USER' });
      expect(jest.mocked(SiteStorage).addUsersToSite).toHaveBeenCalledWith(tenant, 'SITE1', ['PREPAID_USER']);
    });

    it('should keep the payment pending when Paystack has not received the money yet', async () => {
      paystackVerification.status = 'abandoned';
      payments.set('000000000000000000000001', buildPayment());
      await callWebhook({ event: 'charge.success', data: { reference: REFERENCE } });
      expect(payments.get('000000000000000000000001').status).toBe(PrepaidPaymentStatus.PENDING);
      expect(chargingStationClient.remoteStartTransaction).not.toHaveBeenCalled();
    });

    it('should fail a payment whose amount does not match', async () => {
      paystackVerification.amount = 100;
      payments.set('000000000000000000000001', buildPayment());
      await callWebhook({ event: 'charge.success', data: { reference: REFERENCE } });
      const payment = payments.get('000000000000000000000001');
      expect(payment.status).toBe(PrepaidPaymentStatus.FAILED);
      expect(payment.failureReason).toContain('does not match');
      expect(chargingStationClient.remoteStartTransaction).not.toHaveBeenCalled();
    });
  });

  describe('Payment confirmation page', () => {
    let paymentCounter = 100;
    const confirm = async (query: Record<string, unknown>) => {
      const res = buildResponse();
      await PrepaidPaymentService.handleConfirmPayment(ServerAction.PREPAID_PAYMENT_CONFIRM, { tenant, query } as unknown as Request, res, jest.fn());
      return res.json.mock.calls[0][0] as Record<string, unknown>;
    };
    // A new payment for each test (Paystack checks are throttled per payment)
    const addPendingPayment = () => {
      const id = `${++paymentCounter}`.padStart(24, '0');
      payments.set(id, buildPayment({ id }));
      return id;
    };

    it('should confirm a payment the webhook has not confirmed yet and start the session', async () => {
      const id = addPendingPayment();
      const result = await confirm({ Reference: REFERENCE });
      expect(result).toMatchObject({ reference: REFERENCE, paymentStatus: 'success', status: PrepaidPaymentStatus.CHARGING, amount: 1750, email: 'c***@example.com' });
      expect(payments.get(id).status).toBe(PrepaidPaymentStatus.CHARGING);
      expect(chargingStationClient.remoteStartTransaction).toHaveBeenCalledTimes(1);
    });

    it('should accept the reference added by Paystack to the callback URL', async () => {
      addPendingPayment();
      await expect(confirm({ reference: REFERENCE })).resolves.toMatchObject({ paymentStatus: 'success' });
    });

    it('should not ask Paystack again for a payment already confirmed', async () => {
      addPendingPayment();
      await confirm({ Reference: REFERENCE });
      await confirm({ Reference: REFERENCE });
      expect(jest.mocked(PaystackClient.prototype).verifyTransaction).toHaveBeenCalledTimes(1);
    });

    it('should stay pending without asking Paystack at each poll', async () => {
      paystackVerification.status = 'ongoing';
      addPendingPayment();
      await expect(confirm({ Reference: REFERENCE })).resolves.toMatchObject({ paymentStatus: 'pending', status: PrepaidPaymentStatus.PENDING });
      await confirm({ Reference: REFERENCE });
      expect(jest.mocked(PaystackClient.prototype).verifyTransaction).toHaveBeenCalledTimes(1);
    });

    it('should report a failed payment with its reason', async () => {
      paystackVerification.status = 'failed';
      addPendingPayment();
      await expect(confirm({ Reference: REFERENCE })).resolves.toMatchObject({ paymentStatus: 'failed', status: PrepaidPaymentStatus.FAILED, failureReason: 'Paystack status \'failed\'' });
    });

    it('should return the current status when Paystack cannot be reached', async () => {
      (PaystackClient.prototype.verifyTransaction as jest.Mock<any>).mockImplementation(async () => Promise.reject(new Error('timeout')));
      addPendingPayment();
      await expect(confirm({ Reference: REFERENCE })).resolves.toMatchObject({ paymentStatus: 'pending' });
    });

    it('should refuse an unknown or missing reference', async () => {
      await expect(confirm({ Reference: 'PEV-UNKNOWN' })).rejects.toThrow('Prepaid payment \'PEV-UNKNOWN\' does not exist');
      await expect(confirm({})).rejects.toThrow('Payment reference is mandatory');
    });
  });

  describe('Start', () => {
    it('should not start when the car is not plugged in and keep the payment paid for a retry', async () => {
      connectorStatus = 'Available';
      payments.set('000000000000000000000001', buildPayment({ status: PrepaidPaymentStatus.PAID, paidAt: new Date() }));
      await PrepaidPaymentService.checkPrepaidPayments(tenant);
      const payment = payments.get('000000000000000000000001');
      expect(payment.status).toBe(PrepaidPaymentStatus.PAID);
      expect(payment.lastStartError).toBe('Plug your car into the gun first');
      expect(chargingStationClient.remoteStartTransaction).not.toHaveBeenCalled();
    });

    it('should send only one remote start when the webhook and the browser start at the same time', async () => {
      payments.set('000000000000000000000001', buildPayment());
      let resolveStart: (value: unknown) => void;
      chargingStationClient.remoteStartTransaction.mockImplementation(async () => new Promise((resolve) => {
        resolveStart = resolve;
      }));
      await callWebhook({ event: 'charge.success', data: { reference: REFERENCE } });
      await flushPromises();
      const verifyRequest = { tenant, params: { reference: REFERENCE } } as unknown as Request;
      const verifyResponse = buildResponse();
      await PrepaidPaymentService.handleVerifyPayment(ServerAction.PREPAID_PAYMENT_VERIFY, verifyRequest, verifyResponse, jest.fn());
      resolveStart({ status: 'Accepted' });
      await flushPromises();
      expect(chargingStationClient.remoteStartTransaction).toHaveBeenCalledTimes(1);
      expect(payments.get('000000000000000000000001').status).toBe(PrepaidPaymentStatus.CHARGING);
    });

    it('should not take a payment for a gun that is held by another paid session', async () => {
      payments.set('000000000000000000000009', buildPayment({ id: '000000000000000000000009', reference: 'PEV-OTHER', status: PrepaidPaymentStatus.PAID }));
      const req = { tenant, body: { chargingStationID: 'CS1', connectorID: 1, energyKWh: 5, email: 'a@b.co' } } as unknown as Request;
      await expect(PrepaidPaymentService.handleInitializePayment(ServerAction.PREPAID_PAYMENT_INITIALIZE, req, buildResponse(), jest.fn()))
        .rejects.toThrow('The gun is already in use');
    });

    it('should price the energy with the price set by the admin', async () => {
      process.env.PREPAID_ENERGY_RATE_PER_KWH = '999';
      const req = { tenant, body: { chargingStationID: 'CS1', connectorID: 1, energyKWh: 2.5, email: 'Customer@Example.com' } } as unknown as Request;
      const res = buildResponse();
      await PrepaidPaymentService.handleInitializePayment(ServerAction.PREPAID_PAYMENT_INITIALIZE, req, res, jest.fn());
      expect(res.json.mock.calls[0][0]).toMatchObject({ amount: 875, amountKobo: 87500, ratePerKWh: 350, currency: 'NGN' });
      const payment = Array.from(payments.values())[0];
      expect(payment).toMatchObject({ email: 'customer@example.com', userID: 'PREPAID_USER', tagID: buildPrepaidTagID(payment.reference) });
      // The tag is only created (active) when the session is started
      expect(tags.size).toBe(0);
    });
  });

  describe('Payment initialization', () => {
    const initialize = async (body: Record<string, unknown>) => {
      const res = buildResponse();
      await PrepaidPaymentService.handleInitializePayment(ServerAction.PREPAID_PAYMENT_INITIALIZE,
        { tenant, body: { chargingStationID: 'CS1', connectorID: 1, energyKWh: 5, email: 'a@b.co', ...body } } as unknown as Request, res, jest.fn());
      return res;
    };

    beforeEach(() => {
      process.env.PAYSTACK_CALLBACK_URL = 'https://charge.example.com/charging/payment-success';
    });

    it('should record a pending payment visible to the admin and return the Paystack checkout', async () => {
      const res = await initialize({});
      expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'pending', amount: 1750, amountKobo: 175000, authorizationURL: 'https://checkout.paystack.com/x' });
      expect(Array.from(payments.values())[0]).toMatchObject({ status: PrepaidPaymentStatus.PENDING, chargingStationID: 'CS1', connectorID: 1, energyKWh: 5, amount: 1750 });
    });

    it('should only send the customer back to the web app after the payment', async () => {
      await initialize({ callbackURL: 'https://charge.example.com/other-page?x=1' });
      expect(jest.mocked(PaystackClient.prototype).initializeTransaction).toHaveBeenCalledWith(expect.objectContaining({ callbackURL: 'https://charge.example.com/other-page?x=1' }));
      await expect(initialize({ callbackURL: 'https://evil.example.org/pay' })).rejects.toThrow('callbackURL must be a page of the charging web app');
      await expect(initialize({ callbackURL: 'javascript:alert(1)' })).rejects.toThrow('callbackURL must be a page of the charging web app');
    });

    it('should refuse an invalid request', async () => {
      await expect(initialize({ email: 'not-an-email' })).rejects.toThrow('email is not valid');
      await expect(initialize({ energyKWh: 0 })).rejects.toThrow('mandatory');
      await expect(initialize({ connectorID: 7 })).rejects.toThrow('Connector ID \'7\' does not exist');
    });
  });

  describe('Stop at the energy bought', () => {
    beforeEach(async () => {
      payments.set('000000000000000000000001', buildPayment({ status: PrepaidPaymentStatus.CHARGING, startRequestedAt: new Date() }));
      tags.set(TAG_ID, { id: TAG_ID, active: true, userID: 'PREPAID_USER' });
      await PrepaidPaymentService.onTransactionStarted(tenant, buildTransaction());
    });

    it('should link the session to the payment', () => {
      expect(payments.get('000000000000000000000001')).toMatchObject({ status: PrepaidPaymentStatus.CHARGING, transactionID: 4242 });
    });

    it('should stop the session once (and only once) when the energy bought has been delivered', async () => {
      await PrepaidPaymentService.onTransactionConsumption(tenant, buildTransaction({ currentTotalConsumptionWh: 4999 }));
      expect(chargingStationClient.remoteStopTransaction).not.toHaveBeenCalled();
      await PrepaidPaymentService.onTransactionConsumption(tenant, buildTransaction({ currentTotalConsumptionWh: 5000 }));
      await PrepaidPaymentService.onTransactionConsumption(tenant, buildTransaction({ currentTotalConsumptionWh: 5020 }));
      expect(chargingStationClient.remoteStopTransaction).toHaveBeenCalledTimes(1);
      expect(chargingStationClient.remoteStopTransaction).toHaveBeenCalledWith({ transactionId: 4242 });
      // Settled when the Charging Station reports the end of the session, not when the stop is sent
      expect(payments.get('000000000000000000000001')).toMatchObject({ status: PrepaidPaymentStatus.CHARGING, stopReason: 'energy_limit_reached' });
    });

    it('should settle a completed session without charging the overrun', async () => {
      await PrepaidPaymentService.onTransactionStopped(tenant, buildTransaction({ stop: { totalConsumptionWh: 5030, timestamp: new Date() } as Transaction['stop'] }));
      expect(payments.get('000000000000000000000001')).toMatchObject({
        status: PrepaidPaymentStatus.COMPLETED, energyDeliveredWh: 5030, amountUsed: 1750, refundAmount: 0, refundStatus: PrepaidRefundStatus.NOT_NEEDED,
      });
      expect(tags.get(TAG_ID).active).toBe(false);
    });

    it('should flag the money of the energy not delivered for refund', async () => {
      await PrepaidPaymentService.onTransactionStopped(tenant, buildTransaction({ stop: { totalConsumptionWh: 4200, timestamp: new Date() } as Transaction['stop'] }));
      expect(payments.get('000000000000000000000001')).toMatchObject({
        status: PrepaidPaymentStatus.COMPLETED, stopReason: 'stopped_at_charger', amountUsed: 1470, refundAmount: 280, refundEnergyKWh: 0.8, refundStatus: PrepaidRefundStatus.DUE,
      });
    });

    it('should request again a stop not executed by the Charging Station', async () => {
      chargingStationClient.remoteStopTransaction.mockImplementation(async () => Promise.resolve({ status: 'Rejected' }));
      await PrepaidPaymentService.onTransactionConsumption(tenant, buildTransaction({ currentTotalConsumptionWh: 5000 }));
      const payment = payments.get('000000000000000000000001');
      payments.set(payment.id, { ...payment, stopRequestedAt: new Date(Date.now() - 2 * 60 * 1000) });
      (TransactionStorage.getTransaction as jest.Mock<any>).mockImplementation(async () => Promise.resolve(buildTransaction({ currentTotalConsumptionWh: 5100 })));
      await PrepaidPaymentService.checkPrepaidPayments(tenant);
      expect(chargingStationClient.remoteStopTransaction).toHaveBeenCalledTimes(2);
    });

    it('should settle a session whose end has been missed', async () => {
      (TransactionStorage.getTransaction as jest.Mock<any>).mockImplementation(async () =>
        Promise.resolve(buildTransaction({ stop: { totalConsumptionWh: 5000, timestamp: new Date() } as Transaction['stop'] })));
      await PrepaidPaymentService.checkPrepaidPayments(tenant);
      expect(payments.get('000000000000000000000001').status).toBe(PrepaidPaymentStatus.COMPLETED);
    });
  });

  describe('Sessions that never start', () => {
    it('should cancel a paid session not started after the timeout and flag the whole amount for refund', async () => {
      payments.set('000000000000000000000001', buildPayment({ status: PrepaidPaymentStatus.PAID, paidAt: new Date(Date.now() - 11 * 60 * 1000) }));
      await PrepaidPaymentService.checkPrepaidPayments(tenant);
      expect(payments.get('000000000000000000000001')).toMatchObject({
        status: PrepaidPaymentStatus.CANCELLED, stopReason: 'start_timeout', refundAmount: 1750, refundStatus: PrepaidRefundStatus.DUE,
      });
    });

    it('should cancel a start accepted by the Charging Station that never began', async () => {
      tags.set(TAG_ID, { id: TAG_ID, active: true, userID: 'PREPAID_USER' });
      payments.set('000000000000000000000001', buildPayment({
        status: PrepaidPaymentStatus.CHARGING, paidAt: new Date(Date.now() - 12 * 60 * 1000), startRequestedAt: new Date(Date.now() - 11 * 60 * 1000),
      }));
      await PrepaidPaymentService.checkPrepaidPayments(tenant);
      expect(payments.get('000000000000000000000001')).toMatchObject({ status: PrepaidPaymentStatus.CANCELLED, refundStatus: PrepaidRefundStatus.DUE });
      // A late start on the Charging Station is refused
      expect(tags.get(TAG_ID).active).toBe(false);
    });

    it('should cancel when the customer stops before the session has started', async () => {
      payments.set('000000000000000000000001', buildPayment({ status: PrepaidPaymentStatus.CHARGING, startRequestedAt: new Date() }));
      const req = { tenant, params: { reference: REFERENCE } } as unknown as Request;
      await PrepaidPaymentService.handleStopCharging(ServerAction.PREPAID_PAYMENT_STOP, req, buildResponse(), jest.fn());
      expect(payments.get('000000000000000000000001')).toMatchObject({ status: PrepaidPaymentStatus.CANCELLED, stopReason: 'user_stop', refundAmount: 1750 });
      expect(chargingStationClient.remoteStopTransaction).not.toHaveBeenCalled();
    });
  });

  describe('Other sessions', () => {
    it('should not look for a payment for the sessions of the other tags', async () => {
      const transaction = buildTransaction({ tagID: '04A2B3C4D5E6', currentTotalConsumptionWh: 99999 });
      await PrepaidPaymentService.onTransactionStarted(tenant, transaction);
      await PrepaidPaymentService.onTransactionConsumption(tenant, transaction);
      await PrepaidPaymentService.onTransactionStopped(tenant, transaction);
      const PrepaidPaymentStorage = jest.requireMock<{ default: Record<string, jest.Mock> }>('../../src/storage/mongodb/PrepaidPaymentStorage').default;
      expect(PrepaidPaymentStorage.getPrepaidPayments).not.toHaveBeenCalled();
      expect(PrepaidPaymentStorage.getActivePrepaidPaymentByTransactionID).not.toHaveBeenCalled();
    });
  });

  describe('Admin payments list', () => {
    const admin = { id: 'ADMIN1', role: 'A' };
    const list = async (query: Record<string, string>, user: Record<string, string> = admin) => {
      const res = buildResponse();
      await PrepaidPaymentService.handleAdminGetPayments(ServerAction.PREPAID_PAYMENTS_ADMIN_LIST, { tenant, user, query } as unknown as Request, res, jest.fn());
      return res.json.mock.calls[0][0] as { count: number; result: PrepaidPayment[] };
    };
    const storage = () => jest.requireMock<{ default: Record<string, jest.Mock> }>('../../src/storage/mongodb/PrepaidPaymentStorage').default;

    let getTimezone: jest.SpiedFunction<typeof Utils.getTimezone>;

    beforeEach(() => {
      getTimezone = jest.spyOn(Utils, 'getTimezone').mockReturnValue('Africa/Lagos');
    });

    afterEach(() => {
      getTimezone.mockRestore();
    });

    it('should pass the search, the filters, the sorting and the paging', async () => {
      payments.set('000000000000000000000001', buildPayment());
      const result = await list({
        Search: ' PEV-7K ', Status: 'completed|cancelled', RefundStatus: 'due', ChargingStationID: 'CS1', ConnectorID: '1|2',
        DateFrom: '2026-12-01', DateTo: '2026-12-31', TimeFrom: '22:00', TimeTo: '06:00',
        SortFields: '-refundAmount|email|unknownField', Limit: '20', Skip: '40',
      });
      expect(result).toHaveProperty('count');
      expect(storage().getPrepaidPayments).toHaveBeenLastCalledWith(tenant, {
        search: 'PEV-7K', statuses: ['completed', 'cancelled'], refundStatuses: ['due'], chargingStationIDs: ['CS1'], connectorIDs: [1, 2],
        // Whole days in Lagos (UTC+1)
        dateFrom: new Date('2026-11-30T23:00:00.000Z'), dateTo: new Date('2026-12-31T22:59:59.999Z'),
        timeFrom: '22:00', timeTo: '06:00', timezone: 'Africa/Lagos',
      }, { limit: 20, skip: 40, sort: { refundAmount: -1, email: 1 }, onlyRecordCount: false });
    });

    it('should list everything, newest first, without filters', async () => {
      await list({});
      expect(storage().getPrepaidPayments).toHaveBeenLastCalledWith(tenant, expect.objectContaining({
        search: null, statuses: [], refundStatuses: [], chargingStationIDs: [], connectorIDs: [], dateFrom: null, dateTo: null, timeFrom: null, timeTo: null,
      }), { limit: 100, skip: 0, sort: { createdOn: -1 }, onlyRecordCount: false });
    });

    it('should refuse invalid filters rather than ignore them', async () => {
      await expect(list({ Status: 'paid|done' })).rejects.toThrow('Status \'done\' is not valid');
      await expect(list({ RefundStatus: 'pending' })).rejects.toThrow('RefundStatus \'pending\' is not valid');
      await expect(list({ ConnectorID: 'A' })).rejects.toThrow('ConnectorID \'A\' is not valid');
      await expect(list({ DateFrom: '2026-13-01' })).rejects.toThrow('is not a valid date');
      await expect(list({ DateFrom: '2026-12-31', DateTo: '2026-12-01' })).rejects.toThrow('DateFrom must be before DateTo');
      await expect(list({ TimeFrom: '7:00' })).rejects.toThrow('TimeFrom');
    });

    it('should export the payments as a CSV file', async () => {
      payments.set('000000000000000000000001', buildPayment({
        status: PrepaidPaymentStatus.COMPLETED, createdOn: new Date('2026-12-16T09:59:41.000Z'), paidAt: new Date('2026-12-16T10:00:04.000Z'),
        siteName: 'Lekki, Phase "1"', connectorType: 'CCS2', transactionID: 4242,
        startedAt: new Date('2026-12-16T10:00:30.000Z'), stoppedAt: new Date('2026-12-16T10:41:00.000Z'), stopReason: 'user_stop',
        energyDeliveredWh: 3200, amountUsed: 1120, refundAmount: 630, refundEnergyKWh: 1.8, refundStatus: PrepaidRefundStatus.DUE,
      }));
      payments.set('000000000000000000000002', buildPayment({ id: '000000000000000000000002', reference: 'PEV-FAILED01', email: '=HYPERLINK("x")', status: PrepaidPaymentStatus.FAILED, failureReason: 'Paystack status \'failed\'' }));
      const chunks: string[] = [];
      const res = { attachment: jest.fn(), write: jest.fn((chunk: string) => chunks.push(chunk)), end: jest.fn(), json: jest.fn() };
      const req = { tenant, user: admin, query: { SortFields: 'reference' }, socket: { on: jest.fn() } };
      await PrepaidPaymentService.handleAdminExportPayments(ServerAction.PREPAID_PAYMENTS_ADMIN_EXPORT, req as unknown as Request, res as unknown as Response, jest.fn());
      expect(res.attachment).toHaveBeenCalledWith(expect.stringMatching(/^prepaid-payments-\d{4}-\d{2}-\d{2}-\d{4}\.csv$/));
      expect(res.end).toHaveBeenCalled();
      const lines = chunks.join('').split('\r\n');
      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe('Reference,Created On (Africa/Lagos),Paid At (Africa/Lagos),Status,Email,Charging Station,Site,Gun,Connector ID,Connector Type,' +
        'Energy Purchased (kWh),Rate per kWh,Currency,Amount Paid,Energy Delivered (kWh),Amount Used,Refund Amount,Refund Energy (kWh),Refund Status,' +
        'Refunded At (Africa/Lagos),Refund Note,Session ID,Started At (Africa/Lagos),Stopped At (Africa/Lagos),Duration (min),Stop Reason,Failure Reason,Paystack Reference');
      // Dates in Lagos time, quotes doubled, commas kept inside the quoted value
      expect(lines[1]).toBe('"PEV-ABCD1234","2026-12-16 10:59:41","2026-12-16 11:00:04","completed","customer@example.com","CS1","Lekki, Phase ""1""","A",1,"CCS2",' +
        '5,350,"NGN",1750,3.2,1120,630,1.8,"due","","",4242,"2026-12-16 11:00:30","2026-12-16 11:41:00",40.5,"user_stop","","PEV-ABCD1234"');
      // No spreadsheet formula can run from the customer's input
      expect(lines[2]).toContain('"PEV-FAILED01"');
      expect(lines[2]).not.toContain(',"=HYPERLINK');
    });

    it('should check the filters before starting the file', async () => {
      const res = { attachment: jest.fn(), write: jest.fn(), end: jest.fn() };
      const req = { tenant, user: admin, query: { Status: 'done' }, socket: { on: jest.fn() } };
      await expect(PrepaidPaymentService.handleAdminExportPayments(ServerAction.PREPAID_PAYMENTS_ADMIN_EXPORT,
        req as unknown as Request, res as unknown as Response, jest.fn())).rejects.toThrow('Status \'done\' is not valid');
      expect(res.attachment).not.toHaveBeenCalled();
      const req2 = { tenant, user: { id: 'U1', role: 'B' }, query: {}, socket: { on: jest.fn() } };
      await expect(PrepaidPaymentService.handleAdminExportPayments(ServerAction.PREPAID_PAYMENTS_ADMIN_EXPORT,
        req2 as unknown as Request, res as unknown as Response, jest.fn())).rejects.toThrow('Only admins');
    });

    it('should be reserved to admins', async () => {
      await expect(list({}, { id: 'U1', role: 'B' })).rejects.toThrow('Only admins');
    });
  });

  describe('Pricing', () => {
    const admin = { id: 'ADMIN1', role: 'A' };

    it('should give the price per kWh to the web app', async () => {
      const res = buildResponse();
      await PrepaidPaymentService.handleGetPricing(ServerAction.PREPAID_PRICING_GET, { tenant } as unknown as Request, res, jest.fn());
      expect(res.json).toHaveBeenCalledWith({ ratePerKWh: 350, currency: 'NGN' });
    });

    it('should answer 503 when no price has been set', async () => {
      (SettingStorage.getPricingSettings as jest.Mock<any>).mockImplementation(async () => Promise.resolve({}));
      await expect(PrepaidPaymentService.handleGetPricing(ServerAction.PREPAID_PRICING_GET, { tenant } as unknown as Request, buildResponse(), jest.fn()))
        .rejects.toMatchObject({ params: { errorCode: 503 } });
    });

    it('should let an admin set the price in the pricing settings', async () => {
      (SettingStorage.getSettingByIdentifier as jest.Mock<any>).mockImplementation(async () => Promise.resolve(
        { id: 'SETTING1', identifier: 'pricing', content: { type: 'simple', simple: { price: 350, currency: 'NGN' } }, sensitiveData: [] }));
      const req = { tenant, user: admin, body: { ratePerKWh: 412.5 } } as unknown as Request;
      await PrepaidPaymentService.handleAdminUpdatePricing(ServerAction.PREPAID_PRICING_ADMIN_UPDATE, req, buildResponse(), jest.fn());
      expect(SettingStorage.saveSettings).toHaveBeenCalledWith(tenant, expect.objectContaining({
        id: 'SETTING1', identifier: 'pricing', content: { type: 'simple', simple: { price: 412.5, currency: 'NGN' } },
      }));
    });

    it('should refuse an invalid price or a non admin', async () => {
      const update = async (user: unknown, body: unknown) => PrepaidPaymentService.handleAdminUpdatePricing(
        ServerAction.PREPAID_PRICING_ADMIN_UPDATE, { tenant, user, body } as unknown as Request, buildResponse(), jest.fn());
      await expect(update(admin, { ratePerKWh: 0 })).rejects.toThrow('ratePerKWh must be a number greater than 0');
      await expect(update(admin, { ratePerKWh: 'abc' })).rejects.toThrow('ratePerKWh must be a number greater than 0');
      await expect(update(admin, { ratePerKWh: 300, currency: 'naira' })).rejects.toThrow('currency must be an ISO 4217 code');
      await expect(update({ id: 'U1', role: 'B' }, { ratePerKWh: 300 })).rejects.toThrow('Only admins');
      expect(SettingStorage.saveSettings).not.toHaveBeenCalled();
    });
  });

  describe('Charging station details', () => {
    it('should list the guns with what prevents using them', async () => {
      connectorStatus = 'Available';
      const res = buildResponse();
      await PrepaidPaymentService.handleGetCharger(ServerAction.PREPAID_PAYMENT_GET_CHARGER,
        { tenant, params: { id: 'CS1' }, query: {} } as unknown as Request, res, jest.fn());
      expect(res.json.mock.calls[0][0]).toMatchObject({
        chargingStationID: 'CS1', online: true, ratePerKWh: 350, currency: 'NGN',
        guns: [{ connectorID: 1, label: 'Gun A', type: 'CCS2', powerWatts: 80000, status: 'Available', available: false, unavailableReason: 'Plug your car into the gun first' }],
      });
    });
  });

  describe('Charging progress', () => {
    const startedAt = new Date(Date.now() - 10 * 60 * 1000);
    const progress = async (query: Record<string, unknown> = {}) => {
      const res = buildResponse();
      await PrepaidPaymentService.handleGetChargingProgress(ServerAction.PREPAID_CHARGING_PROGRESS,
        { tenant, query: { Reference: REFERENCE, ChargingStationID: 'CS1', ConnectorID: '1', ...query } } as unknown as Request, res, jest.fn());
      return res.json.mock.calls[0][0] as Record<string, any>;
    };

    beforeEach(() => {
      connectorStatus = 'Charging';
      payments.set('000000000000000000000001', buildPayment({
        status: PrepaidPaymentStatus.CHARGING, paidAt: startedAt, startRequestedAt: startedAt, transactionID: 4242, startedAt,
      }));
      (TransactionStorage.getTransaction as jest.Mock<any>).mockImplementation(async () => Promise.resolve(
        buildTransaction({ timestamp: startedAt, currentTotalConsumptionWh: 2000, currentInstantWatts: 60000 })));
    });

    it('should give the progress of the session', async () => {
      const result = await progress();
      expect(result).toMatchObject({
        sessionStatus: 'charging', gunStatus: 'Charging', paymentStatus: 'success',
        energyPurchasedKWh: 5, amount: 1750, currency: 'NGN',
        energyDeliveredKWh: 2, energyRemainingKWh: 3, percentDelivered: 40, currentPowerKW: 60, currentCost: 700,
        // 3 kWh at 60 kW
        estimatedRemainingSeconds: 180,
      });
      expect(new Date(result.startedAt as string).getTime()).toBe(startedAt.getTime());
      expect(result.elapsedSeconds).toBeGreaterThanOrEqual(600);
      expect(new Date(result.estimatedCompletionAt as string).getTime() - Date.now()).toBeGreaterThan(170 * 1000);
    });

    it('should tell when the car does not draw power anymore (no completion estimate)', async () => {
      connectorStatus = 'SuspendedEV';
      (TransactionStorage.getTransaction as jest.Mock<any>).mockImplementation(async () => Promise.resolve(
        buildTransaction({ timestamp: startedAt, currentTotalConsumptionWh: 3200, currentInstantWatts: 0 })));
      await expect(progress()).resolves.toMatchObject({
        sessionStatus: 'suspended', gunStatus: 'SuspendedEV', energyRemainingKWh: 1.8, estimatedRemainingSeconds: null, estimatedCompletionAt: null,
      });
    });

    it('should tell when the session is starting or stopping', async () => {
      const payment = payments.get('000000000000000000000001');
      payments.set(payment.id, { ...payment, transactionID: null, startedAt: null });
      await expect(progress()).resolves.toMatchObject({ sessionStatus: 'starting', energyDeliveredKWh: 0, energyRemainingKWh: 5 });
      payments.set(payment.id, { ...payment, stopRequestedAt: new Date() });
      await expect(progress()).resolves.toMatchObject({ sessionStatus: 'stopping' });
    });

    it('should give the final figures of a completed session', async () => {
      const payment = payments.get('000000000000000000000001');
      payments.set(payment.id, {
        ...payment, status: PrepaidPaymentStatus.COMPLETED, energyDeliveredWh: 4200, stoppedAt: new Date(),
        amountUsed: 1470, refundAmount: 280, refundStatus: PrepaidRefundStatus.DUE,
      });
      await expect(progress()).resolves.toMatchObject({
        sessionStatus: 'completed', energyDeliveredKWh: 4.2, energyRemainingKWh: 0.8, currentPowerKW: 0, currentCost: 1470,
        amountUsed: 1470, refundAmount: 280, refundStatus: 'due', estimatedCompletionAt: null,
      });
    });

    it('should refuse a reference that is not the payment of this gun', async () => {
      await expect(progress({ ConnectorID: '2' })).rejects.toThrow('is not a payment of gun \'2\'');
      await expect(progress({ ChargingStationID: 'CS2' })).rejects.toThrow('of Charging Station \'CS2\'');
      await expect(progress({ ConnectorID: null })).rejects.toThrow('Reference, ChargingStationID and ConnectorID are mandatory');
    });
  });

  describe('Stop by the customer', () => {
    const stop = async () => {
      const res = buildResponse();
      await PrepaidPaymentService.handleStopCharging(ServerAction.PREPAID_PAYMENT_STOP, { tenant, params: { reference: REFERENCE }, query: {} } as unknown as Request, res, jest.fn());
      return res.json.mock.calls[0][0] as Record<string, any>;
    };

    it('should stop an ongoing session', async () => {
      payments.set('000000000000000000000001', buildPayment({ status: PrepaidPaymentStatus.CHARGING, startRequestedAt: new Date(), transactionID: 4242 }));
      await expect(stop()).resolves.toMatchObject({ sessionStatus: 'stopping', stopReason: 'user_stop', stopError: null });
      expect(chargingStationClient.remoteStopTransaction).toHaveBeenCalledWith({ transactionId: 4242 });
      // Pressed again: the stop is sent again
      await stop();
      expect(chargingStationClient.remoteStopTransaction).toHaveBeenCalledTimes(2);
    });

    it('should record the stop when the charging station cannot be reached', async () => {
      (ChargingStationClientFactory.getChargingStationClient as jest.Mock<any>).mockImplementation(async () => Promise.resolve(null));
      payments.set('000000000000000000000001', buildPayment({ status: PrepaidPaymentStatus.CHARGING, startRequestedAt: new Date(), transactionID: 4242 }));
      const result = await stop();
      expect(result).toMatchObject({ sessionStatus: 'stopping' });
      expect(result.stopError).toContain('will be retried');
      expect(payments.get('000000000000000000000001').stopRequestedAt).toBeDefined();
    });

    it('should cancel a paid session that has not started', async () => {
      payments.set('000000000000000000000001', buildPayment({ status: PrepaidPaymentStatus.PAID, paidAt: new Date() }));
      await expect(stop()).resolves.toMatchObject({ sessionStatus: 'cancelled', stopReason: 'user_stop', refundAmount: 1750, refundStatus: 'due' });
      expect(chargingStationClient.remoteStopTransaction).not.toHaveBeenCalled();
    });

    it('should return the final state of a session that has already ended', async () => {
      payments.set('000000000000000000000001', buildPayment({ status: PrepaidPaymentStatus.COMPLETED, transactionID: 4242, energyDeliveredWh: 5000, amountUsed: 1750, refundAmount: 0 }));
      await expect(stop()).resolves.toMatchObject({ sessionStatus: 'completed', stopError: null });
      expect(chargingStationClient.remoteStopTransaction).not.toHaveBeenCalled();
    });

    it('should refuse a stop before the payment is confirmed', async () => {
      payments.set('000000000000000000000001', buildPayment());
      await expect(stop()).rejects.toMatchObject({ params: { errorCode: 409 } });
    });
  });

  describe('Receipt', () => {
    const receipt = async () => {
      const res = buildResponse();
      await PrepaidPaymentService.handleGetReceipt(ServerAction.PREPAID_RECEIPT, { tenant, query: { Reference: REFERENCE } } as unknown as Request, res, jest.fn());
      return res.json.mock.calls[0][0] as Record<string, any>;
    };

    it('should give the data of the receipt of a completed session', async () => {
      const startedAt = new Date('2026-12-16T10:00:30.000Z');
      const stoppedAt = new Date('2026-12-16T10:41:00.000Z');
      payments.set('000000000000000000000001', buildPayment({
        status: PrepaidPaymentStatus.COMPLETED, paidAt: new Date('2026-12-16T10:00:04.000Z'), transactionID: 4242, siteName: 'Lekki Phase 1',
        connectorType: 'CCS2', startedAt, stoppedAt, stopReason: 'user_stop', energyDeliveredWh: 4200,
        amountUsed: 1470, refundAmount: 280, refundEnergyKWh: 0.8, refundStatus: PrepaidRefundStatus.DUE,
      }));
      (TransactionStorage.getTransaction as jest.Mock<any>).mockImplementation(async () => Promise.resolve(buildTransaction({
        timestamp: startedAt, meterStart: 1200000, stop: { timestamp: stoppedAt, meterStop: 1204200, totalConsumptionWh: 4200 } as Transaction['stop'],
      })));
      await expect(receipt()).resolves.toMatchObject({
        receiptNumber: REFERENCE, status: 'completed', sessionStatus: 'completed', email: 'c***@example.com', currency: 'NGN',
        chargingStationID: 'CS1', siteName: 'Lekki Phase 1', connectorID: 1, gunLabel: 'Gun A', connectorType: 'CCS2',
        ratePerKWh: 350, energyPurchasedKWh: 5, amountPaid: 1750, sessionID: 4242, durationSeconds: 2430, stopReason: 'user_stop',
        meterStartWh: 1200000, meterStopWh: 1204200, energyDeliveredKWh: 4.2, amountUsed: 1470, refundAmount: 280, refundEnergyKWh: 0.8, refundStatus: 'due',
      });
    });

    it('should give the receipt of a cancelled session with the full refund', async () => {
      payments.set('000000000000000000000001', buildPayment({
        status: PrepaidPaymentStatus.CANCELLED, stopReason: 'start_timeout', amountUsed: 0, refundAmount: 1750, refundEnergyKWh: 5, refundStatus: PrepaidRefundStatus.DUE,
      }));
      await expect(receipt()).resolves.toMatchObject({ status: 'cancelled', sessionID: null, energyDeliveredKWh: 0, amountUsed: 0, refundAmount: 1750, durationSeconds: 0 });
    });

    it('should not give a receipt before the session has ended', async () => {
      payments.set('000000000000000000000001', buildPayment({ status: PrepaidPaymentStatus.CHARGING, transactionID: 4242 }));
      await expect(receipt()).rejects.toThrow('The receipt is available once the charging session has ended');
      payments.set('000000000000000000000001', buildPayment());
      await expect(receipt()).rejects.toThrow('The payment has not been confirmed');
    });
  });

  describe('Customer status', () => {
    it('should not expose the email of the customer', async () => {
      payments.set('000000000000000000000001', buildPayment());
      const req = { tenant, params: { reference: REFERENCE }, query: {} } as unknown as Request;
      const res = buildResponse();
      await PrepaidPaymentService.handleGetPayment(ServerAction.PREPAID_PAYMENT_GET, req, res, jest.fn());
      expect(res.json.mock.calls[0][0]).toMatchObject({ email: 'c***@example.com' });
    });
  });
});
