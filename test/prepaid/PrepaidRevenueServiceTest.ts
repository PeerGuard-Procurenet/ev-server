/* eslint-disable @typescript-eslint/unbound-method */
import { PrepaidPaymentStatus, PrepaidRefundStatus, PrepaidRevenueGroup, PrepaidRevenueGroupBy } from '../../src/types/PrepaidPayment';
import { NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import ChargingStationStorage from '../../src/storage/mongodb/ChargingStationStorage';
import PrepaidPaymentStorage from '../../src/storage/mongodb/PrepaidPaymentStorage';
import PrepaidRevenueService from '../../src/server/rest/v1/service/PrepaidRevenueService';
import { ServerAction } from '../../src/types/Server';
import SettingStorage from '../../src/storage/mongodb/SettingStorage';
import Tenant from '../../src/types/Tenant';
import Utils from '../../src/utils/Utils';

jest.mock('../../src/utils/Logging', () => ({
  __esModule: true,
  default: {
    logDebug: jest.fn(async () => Promise.resolve('')),
    logInfo: jest.fn(async () => Promise.resolve('')),
    logWarning: jest.fn(async () => Promise.resolve('')),
    logError: jest.fn(async () => Promise.resolve('')),
    traceDatabaseRequestStart: jest.fn(() => Date.now()),
    traceDatabaseRequestEnd: jest.fn(async () => Promise.resolve()),
  },
}));
jest.mock('../../src/storage/mongodb/ChargingStationStorage', () => ({ __esModule: true, default: { getChargingStations: jest.fn() } }));
jest.mock('../../src/storage/mongodb/SettingStorage', () => ({
  __esModule: true,
  default: { getPricingSettings: jest.fn(), getSettingByIdentifier: jest.fn(), saveSettings: jest.fn() },
}));

const tenant = { id: '5be7fb271014d90008992f06', subdomain: 'test' } as unknown as Tenant;
const admin = { id: 'ADMIN1', role: 'A' };

type Handler = 'handleGetRevenueSummary' | 'handleGetMonthlyRevenue' | 'handleGetRevenueByChargingStation' | 'handleGetChargingStationsRevenue';
const call = async (handler: Handler, query: Record<string, string> = {}, user: Record<string, string> = admin) => {
  const res = { json: jest.fn() };
  await PrepaidRevenueService[handler](ServerAction.PREPAID_REVENUE_SUMMARY, { tenant, user, query } as unknown as Request, res as unknown as Response, jest.fn() as NextFunction);
  return res.json.mock.calls[0][0] as Record<string, any>;
};

const group = (key: string, fields: Partial<PrepaidRevenueGroup> = {}): PrepaidRevenueGroup => ({
  key,
  siteName: null,
  currency: 'NGN',
  totalPayments: 0, successfulPayments: 0, pendingPayments: 0, failedPayments: 0, inProgressPayments: 0,
  totalAmount: 0, successfulAmount: 0, energyPurchasedKWh: 0, energyDeliveredWh: 0,
  paymentsWithRefunds: 0, dueRefunds: 0, refundedPayments: 0, refundsAmount: 0, dueRefundsAmount: 0, refundedAmount: 0,
  ...fields,
});

// Station CS1: 3 payments (2 paid: one fully used, one with 1.8 kWh unused, refund due), 1 failed
const CS1 = group('CS1', {
  siteName: 'Lekki Phase 1', totalPayments: 3, successfulPayments: 2, failedPayments: 1,
  totalAmount: 5250, successfulAmount: 3500, energyPurchasedKWh: 10, energyDeliveredWh: 8200,
  paymentsWithRefunds: 1, dueRefunds: 1, refundsAmount: 630, dueRefundsAmount: 630,
  firstPaymentAt: new Date('2026-03-02T09:00:00.000Z'), lastPaymentAt: new Date('2026-07-10T09:00:00.000Z'),
});
// Station CS2: 2 payments (both paid, one cancelled and refunded, one charging)
const CS2 = group('CS2', {
  siteName: 'Victoria Island', totalPayments: 2, successfulPayments: 2, inProgressPayments: 1,
  totalAmount: 7000, successfulAmount: 7000, energyPurchasedKWh: 20, energyDeliveredWh: 4000.4,
  paymentsWithRefunds: 1, refundedPayments: 1, refundsAmount: 3500, refundedAmount: 3500,
  firstPaymentAt: new Date('2026-07-01T09:00:00.000Z'), lastPaymentAt: new Date('2026-07-20T09:00:00.000Z'),
});

let getPrepaidRevenue: jest.SpiedFunction<typeof PrepaidPaymentStorage.getPrepaidRevenue>;

beforeEach(() => {
  jest.clearAllMocks();
  getPrepaidRevenue = jest.spyOn(PrepaidPaymentStorage, 'getPrepaidRevenue');
  jest.spyOn(Utils, 'getTimezone').mockReturnValue('Africa/Lagos');
  // CS3 has no payment
  (ChargingStationStorage.getChargingStations as jest.Mock<any>).mockImplementation(async () => Promise.resolve({
    count: 3,
    result: [
      { id: 'CS1', siteID: 'S1', site: { name: 'Lekki Phase 1' } },
      { id: 'CS2', siteID: 'S2', site: { name: 'Victoria Island' } },
      { id: 'CS3', siteID: 'S3', site: { name: 'Ikeja City Mall' } },
    ],
  }));
  (SettingStorage.getPricingSettings as jest.Mock<any>).mockImplementation(async () =>
    Promise.resolve({ type: 'simple', simple: { price: 350, currency: 'NGN' } }));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Revenue aggregation (database)', () => {
  const build = PrepaidPaymentStorage.buildRevenueAggregation.bind(PrepaidPaymentStorage) as typeof PrepaidPaymentStorage.buildRevenueAggregation;

  it('should filter on the dates and the charging stations', () => {
    const dateFrom = new Date('2026-01-01T00:00:00.000Z');
    const dateTo = new Date('2026-01-31T23:00:00.000Z');
    const pipeline = build({ dateFrom, dateTo, timezone: 'Africa/Lagos', chargingStationIDs: ['CS1'] }, PrepaidRevenueGroupBy.NONE);
    expect(pipeline[0]).toEqual({ $match: { createdOn: { $gte: dateFrom, $lte: dateTo }, chargingStationID: { $in: ['CS1'] } } });
    expect(pipeline.find((stage) => stage.$addFields && (stage.$addFields as any).localTime)).toBeUndefined();
    expect((pipeline.find((stage) => stage.$group).$group as any)._id).toBeNull();
  });

  it('should filter on a time range of the day in the timezone', () => {
    const pipeline = build({ timeFrom: '08:00', timeTo: '18:00', timezone: 'Africa/Lagos' }, PrepaidRevenueGroupBy.NONE);
    expect(pipeline[0]).toEqual({ $addFields: { localTime: { $dateToString: { format: '%H:%M:%S', date: '$createdOn', timezone: 'Africa/Lagos' } } } });
    expect(pipeline[1]).toEqual({ $match: { localTime: { $gte: '08:00:00', $lt: '18:00:00' } } });
  });

  it('should filter on a time range over midnight', () => {
    const pipeline = build({ timeFrom: '22:00', timeTo: '06:00', timezone: 'Africa/Lagos' }, PrepaidRevenueGroupBy.NONE);
    expect(pipeline[1]).toEqual({ $match: { $or: [{ localTime: { $gte: '22:00:00' } }, { localTime: { $lt: '06:00:00' } }] } });
  });

  it('should group by month in the timezone and by charging station', () => {
    const byMonth = build({ timezone: 'Africa/Lagos' }, PrepaidRevenueGroupBy.MONTH);
    expect((byMonth.find((stage) => stage.$group).$group as any)._id).toEqual({ $dateToString: { format: '%Y-%m', date: '$createdOn', timezone: 'Africa/Lagos' } });
    const byStation = build({ timezone: 'Africa/Lagos' }, PrepaidRevenueGroupBy.CHARGING_STATION);
    const groupStage = byStation.find((stage) => stage.$group).$group as any;
    expect(groupStage._id).toBe('$chargingStationID');
    // Successful = confirmed by Paystack, whatever happened to the session
    expect(groupStage.successfulAmount).toEqual({ $sum: { $cond: [{ $in: ['$status', [PrepaidPaymentStatus.PAID, PrepaidPaymentStatus.CHARGING, PrepaidPaymentStatus.COMPLETED, PrepaidPaymentStatus.CANCELLED]] }, { $ifNull: ['$amount', 0] }, 0] } });
    expect(groupStage.dueRefundsAmount).toEqual({ $sum: { $cond: [{ $eq: ['$refundStatus', PrepaidRefundStatus.DUE] }, { $ifNull: ['$refundAmount', 0] }, 0] } });
  });
});

describe('Revenue summary', () => {
  it('should give the totals of the period', async () => {
    getPrepaidRevenue.mockResolvedValue([group(null, {
      ...CS1, key: null,
      totalPayments: 5, successfulPayments: 4, failedPayments: 1, inProgressPayments: 1,
      totalAmount: 12250, successfulAmount: 10500, energyPurchasedKWh: 30, energyDeliveredWh: 12200.4,
      paymentsWithRefunds: 2, dueRefunds: 1, refundedPayments: 1, refundsAmount: 4130, dueRefundsAmount: 630, refundedAmount: 3500,
    })]);
    await expect(call('handleGetRevenueSummary', { DateFrom: '2026-01-01', DateTo: '2026-12-31' })).resolves.toEqual({
      filters: {
        dateFrom: new Date('2025-12-31T23:00:00.000Z'), dateTo: new Date('2026-12-31T22:59:59.999Z'),
        timeFrom: null, timeTo: null, timezone: 'Africa/Lagos', chargingStationIDs: [],
      },
      currency: 'NGN',
      totalPayments: 5, successfulPayments: 4, pendingPayments: 0, failedPayments: 1, inProgressPayments: 1,
      totalRevenue: 12250, receivedRevenue: 10500, successfulRevenue: 6370,
      totalEnergyPurchasedKWh: 30, totalEnergyDeliveredKWh: 12.2,
      paymentsWithRefunds: 2, dueRefunds: 1, refundedPayments: 1,
      totalRefundsAmount: 4130, dueRefundsAmount: 630, refundedAmount: 3500,
    });
    // Whole days in the timezone of the network (Lagos is UTC+1)
    expect(getPrepaidRevenue).toHaveBeenCalledWith(tenant, expect.objectContaining({
      dateFrom: new Date('2025-12-31T23:00:00.000Z'), dateTo: new Date('2026-12-31T22:59:59.999Z'), timezone: 'Africa/Lagos',
    }), PrepaidRevenueGroupBy.NONE);
  });

  it('should give zeros and the currency of the price when there is no payment', async () => {
    getPrepaidRevenue.mockResolvedValue([]);
    await expect(call('handleGetRevenueSummary')).resolves.toMatchObject({
      currency: 'NGN', totalPayments: 0, totalRevenue: 0, receivedRevenue: 0, successfulRevenue: 0, totalEnergyDeliveredKWh: 0,
    });
  });

  it('should pass the time range, the timezone and the charging stations', async () => {
    getPrepaidRevenue.mockResolvedValue([]);
    await call('handleGetRevenueSummary', {
      DateFrom: '2026-06-01T00:00:00Z', TimeFrom: '22:00', TimeTo: '06:00', Timezone: 'UTC', ChargingStationID: 'CS1|CS2',
    });
    expect(getPrepaidRevenue).toHaveBeenCalledWith(tenant, {
      dateFrom: new Date('2026-06-01T00:00:00.000Z'), dateTo: null, timeFrom: '22:00', timeTo: '06:00', timezone: 'UTC', chargingStationIDs: ['CS1', 'CS2'],
    }, PrepaidRevenueGroupBy.NONE);
  });

  it('should refuse invalid filters', async () => {
    getPrepaidRevenue.mockResolvedValue([]);
    const summary: Handler = 'handleGetRevenueSummary';
    await expect(call(summary, { DateFrom: '2026-02-30' })).rejects.toThrow('is not a valid date');
    await expect(call(summary, { DateFrom: 'yesterday' })).rejects.toThrow('is not a valid date');
    await expect(call(summary, { DateFrom: '2026-02-01', DateTo: '2026-01-01' })).rejects.toThrow('DateFrom must be before DateTo');
    await expect(call(summary, { TimeFrom: '8am' })).rejects.toThrow('TimeFrom');
    await expect(call(summary, { TimeTo: '25:00' })).rejects.toThrow('TimeTo');
    await expect(call(summary, { TimeFrom: '08:00', TimeTo: '08:00' })).rejects.toThrow('must be different');
    await expect(call(summary, { Timezone: 'Mars/Olympus' })).rejects.toThrow('is not valid');
    await expect(call(summary, { TimeFrom: '08:00', TimeTo: '24:00' })).resolves.toBeDefined();
  });

  it('should be reserved to admins', async () => {
    await expect(call('handleGetRevenueSummary', {}, { id: 'U1', role: 'B' })).rejects.toThrow('Only admins');
    expect(getPrepaidRevenue).not.toHaveBeenCalled();
  });
});

describe('Monthly revenue', () => {
  it('should give every month of the period, with or without payments', async () => {
    getPrepaidRevenue.mockResolvedValue([
      group('2026-03', { totalPayments: 1, successfulPayments: 1, totalAmount: 1750, successfulAmount: 1750, energyPurchasedKWh: 5, energyDeliveredWh: 5000 }),
      group('2026-07', { totalPayments: 2, successfulPayments: 1, failedPayments: 1, totalAmount: 3500, successfulAmount: 1750, energyPurchasedKWh: 5, energyDeliveredWh: 3200,
        paymentsWithRefunds: 1, dueRefunds: 1, refundsAmount: 630, dueRefundsAmount: 630 }),
    ]);
    const result = await call('handleGetMonthlyRevenue', { DateFrom: '2026-01-01', DateTo: '2026-12-31' });
    expect(getPrepaidRevenue).toHaveBeenCalledWith(tenant, expect.anything(), PrepaidRevenueGroupBy.MONTH);
    expect(result.months).toHaveLength(12);
    expect(result.months.map((month) => month.monthName)).toEqual([
      'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
    expect(result.months[0]).toMatchObject({ month: '2026-01', year: 2026, monthNumber: 1, label: 'Jan 2026', totalPayments: 0, successfulRevenue: 0 });
    expect(result.months[2]).toMatchObject({ month: '2026-03', successfulRevenue: 1750, totalEnergyDeliveredKWh: 5 });
    expect(result.months[6]).toMatchObject({ month: '2026-07', totalRevenue: 3500, receivedRevenue: 1750, successfulRevenue: 1120, dueRefundsAmount: 630 });
    expect(result.totals).toMatchObject({ totalPayments: 3, totalRevenue: 5250, receivedRevenue: 3500, successfulRevenue: 2870, totalEnergyDeliveredKWh: 8.2 });
  });

  it('should start at the first month with payments and end at the current month without a period', async () => {
    jest.useFakeTimers({ now: new Date('2026-05-15T12:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      getPrepaidRevenue.mockResolvedValue([group('2026-03', { totalPayments: 1 })]);
      const result = await call('handleGetMonthlyRevenue');
      expect(result.months.map((month) => month.month)).toEqual(['2026-03', '2026-04', '2026-05']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('should give no month without payments nor period', async () => {
    getPrepaidRevenue.mockResolvedValue([]);
    await expect(call('handleGetMonthlyRevenue')).resolves.toMatchObject({ months: [], totals: { totalPayments: 0 } });
  });
});

describe('Revenue by charging station', () => {
  it('should give the share of each charging station, highest revenue first', async () => {
    getPrepaidRevenue.mockResolvedValue([CS1, CS2]);
    const result = await call('handleGetRevenueByChargingStation');
    expect(getPrepaidRevenue).toHaveBeenCalledWith(tenant, expect.anything(), PrepaidRevenueGroupBy.CHARGING_STATION);
    expect(result.chargingStations).toEqual([
      { chargingStationID: 'CS2', siteName: 'Victoria Island', successfulPayments: 2, totalRevenue: 7000, receivedRevenue: 7000,
        successfulRevenue: 3500, totalEnergyDeliveredKWh: 4, revenueSharePercent: 54.95 },
      { chargingStationID: 'CS1', siteName: 'Lekki Phase 1', successfulPayments: 2, totalRevenue: 5250, receivedRevenue: 3500,
        successfulRevenue: 2870, totalEnergyDeliveredKWh: 8.2, revenueSharePercent: 45.05 },
      { chargingStationID: 'CS3', siteName: 'Ikeja City Mall', successfulPayments: 0, totalRevenue: 0, receivedRevenue: 0,
        successfulRevenue: 0, totalEnergyDeliveredKWh: 0, revenueSharePercent: 0 },
    ]);
    expect(result.totals).toMatchObject({ receivedRevenue: 10500, successfulRevenue: 6370 });
  });
});

describe('Charging stations revenue (list)', () => {
  it('should give the accumulated figures of each charging station', async () => {
    getPrepaidRevenue.mockResolvedValue([CS1, CS2]);
    const result = await call('handleGetChargingStationsRevenue');
    expect(result.count).toBe(3);
    expect(result.result[1]).toEqual({
      chargingStationID: 'CS1', siteName: 'Lekki Phase 1',
      totalPayments: 3, successfulPayments: 2, pendingPayments: 0, failedPayments: 1, inProgressPayments: 0,
      totalRevenue: 5250, receivedRevenue: 3500, successfulRevenue: 2870,
      totalEnergyPurchasedKWh: 10, totalEnergyDeliveredKWh: 8.2,
      paymentsWithRefunds: 1, dueRefunds: 1, refundedPayments: 0,
      totalRefundsAmount: 630, dueRefundsAmount: 630, refundedAmount: 0,
      firstPaymentAt: new Date('2026-03-02T09:00:00.000Z'), lastPaymentAt: new Date('2026-07-10T09:00:00.000Z'),
    });
    expect(result.totals).toMatchObject({ totalPayments: 5, totalRefundsAmount: 4130 });
  });

  it('should list the charging stations without payment, and the removed ones that have payments', async () => {
    getPrepaidRevenue.mockResolvedValue([CS1, CS2, group('OLD-CS', { siteName: 'Closed site', totalPayments: 1, successfulPayments: 1, totalAmount: 1750, successfulAmount: 1750 })]);
    const result = await call('handleGetChargingStationsRevenue', { ChargingStationID: 'CS1|CS3|OLD-CS', SortFields: 'chargingStationID' });
    const getChargingStations = jest.mocked(ChargingStationStorage.getChargingStations);
    expect(getChargingStations.mock.calls[0]).toEqual([tenant,
      { chargingStationIDs: ['CS1', 'CS3', 'OLD-CS'], issuer: true, withSite: true }, expect.anything(), ['id', 'siteID', 'site.name']]);
    expect(result.result.map((station) => [station.chargingStationID, station.siteName, station.totalPayments, station.successfulRevenue])).toEqual([
      ['CS1', 'Lekki Phase 1', 3, 2870],
      ['CS2', 'Victoria Island', 2, 3500],
      ['CS3', 'Ikeja City Mall', 0, 0],
      ['OLD-CS', 'Closed site', 1, 1750],
    ]);
    expect(result.result[2]).toMatchObject({ firstPaymentAt: null, lastPaymentAt: null, dueRefunds: 0, totalEnergyPurchasedKWh: 0 });
  });

  it('should search, sort and page', async () => {
    getPrepaidRevenue.mockResolvedValue([CS1, CS2]);
    const sorted = await call('handleGetChargingStationsRevenue', { SortFields: '-dueRefundsAmount' });
    expect(sorted.result.map((station) => station.chargingStationID)).toEqual(['CS1', 'CS2', 'CS3']);
    const paged = await call('handleGetChargingStationsRevenue', { SortFields: 'chargingStationID', Skip: '1', Limit: '1' });
    expect(paged).toMatchObject({ count: 3, result: [{ chargingStationID: 'CS2' }] });
    const searched = await call('handleGetChargingStationsRevenue', { Search: 'lekki' });
    expect(searched).toMatchObject({ count: 1, result: [{ chargingStationID: 'CS1' }], totals: { totalPayments: 3 } });
  });
});
