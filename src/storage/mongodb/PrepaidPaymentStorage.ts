import PrepaidPayment, { PREPAID_SUCCESSFUL_PAYMENT_STATUSES, PrepaidPaymentStatus, PrepaidRefundStatus, PrepaidRevenueFilter, PrepaidRevenueGroup, PrepaidRevenueGroupBy } from '../../types/PrepaidPayment';
import global, { DatabaseCount, FilterParams } from '../../types/GlobalType';

import Constants from '../../utils/Constants';
import { DataResult } from '../../types/DataResult';
import DatabaseUtils from './DatabaseUtils';
import DbParams from '../../types/database/DbParams';
import Logging from '../../utils/Logging';
import { ObjectId } from 'mongodb';
import Tenant from '../../types/Tenant';
import Utils from '../../utils/Utils';

const MODULE_NAME = 'PrepaidPaymentStorage';
const COLLECTION_NAME = 'prepaidpayments';

const DATE_FIELDS = new Set<string>(['paidAt', 'lastStartAttemptAt', 'startRequestedAt', 'startedAt', 'stopRequestedAt', 'stoppedAt', 'refundedAt']);
const OBJECT_ID_FIELDS = new Set<string>(['siteID', 'siteAreaID', 'userID', 'refundedByUserID']);
const FLOAT_FIELDS = new Set<string>(['energyKWh', 'ratePerKWh', 'amount', 'energyDeliveredWh', 'amountUsed', 'refundAmount', 'refundEnergyKWh']);
const INT_FIELDS = new Set<string>(['connectorID', 'amountKobo', 'transactionID', 'startAttempts']);

export interface PrepaidPaymentsFilter {
  paymentIDs?: string[];
  references?: string[];
  statuses?: PrepaidPaymentStatus[];
  refundStatuses?: PrepaidRefundStatus[];
  transactionIDs?: number[];
  chargingStationIDs?: string[];
  connectorIDs?: number[];
  tagIDs?: string[];
  emails?: string[];
  search?: string;
  dateFrom?: Date;
  dateTo?: Date;
  // Time of the day of the creation ('HH:mm', 'timeTo' excluded) in 'timezone', over midnight when 'timeFrom' > 'timeTo'
  timeFrom?: string;
  timeTo?: string;
  timezone?: string;
  withoutTransaction?: boolean;
  paidBefore?: Date;
  startRequestedBefore?: Date;
  stopRequestedBefore?: Date;
}

export interface PrepaidPaymentUpdateCondition {
  statuses?: PrepaidPaymentStatus[];
  withoutTransaction?: boolean;
}

export default class PrepaidPaymentStorage {
  // Creates the payment (all its fields are written)
  public static async savePrepaidPayment(tenant: Tenant, payment: PrepaidPayment): Promise<string> {
    const startTime = Logging.traceDatabaseRequestStart();
    DatabaseUtils.checkTenantObject(tenant);
    const { id, createdBy, createdOn, lastChangedBy, lastChangedOn, ...fields } = payment;
    const paymentMDB: any = {
      _id: id ? DatabaseUtils.convertToObjectID(id) : new ObjectId(),
      ...PrepaidPaymentStorage.convertToMDB(fields),
      email: payment.email?.toLowerCase(),
      metadata: payment.metadata || {},
    };
    DatabaseUtils.addLastChangedCreatedProps(paymentMDB, { createdBy, createdOn, lastChangedBy, lastChangedOn });
    await global.database.getCollection<any>(tenant.id, COLLECTION_NAME).findOneAndUpdate(
      { _id: paymentMDB._id },
      { $set: paymentMDB },
      { upsert: true, returnDocument: 'after' }
    );
    await Logging.traceDatabaseRequestEnd(tenant, MODULE_NAME, 'savePrepaidPayment', startTime, paymentMDB);
    return paymentMDB._id.toString();
  }

  // Updates only the given fields, and only if the payment still matches the condition (several processes update the same payment:
  // payment webhook, customer's browser, OCPP messages, monitor). Returns the updated payment, or null if the condition is not met.
  public static async updatePrepaidPayment(tenant: Tenant, id: string, fields: Partial<PrepaidPayment>,
      condition: PrepaidPaymentUpdateCondition = {}): Promise<PrepaidPayment | null> {
    const startTime = Logging.traceDatabaseRequestStart();
    DatabaseUtils.checkTenantObject(tenant);
    const filter: FilterParams = { _id: DatabaseUtils.convertToObjectID(id) };
    if (!Utils.isEmptyArray(condition.statuses)) {
      filter.status = { $in: condition.statuses };
    }
    if (condition.withoutTransaction) {
      filter.transactionID = null;
    }
    // The identity and creation of the payment never change
    const updatableFields: Record<string, unknown> = { ...fields };
    delete updatableFields.id;
    delete updatableFields.createdBy;
    delete updatableFields.createdOn;
    const set = {
      ...PrepaidPaymentStorage.convertToMDB(updatableFields),
      lastChangedOn: new Date(),
    };
    const result = await global.database.getCollection<any>(tenant.id, COLLECTION_NAME).findOneAndUpdate(
      filter, { $set: set }, { returnDocument: 'after' });
    await Logging.traceDatabaseRequestEnd(tenant, MODULE_NAME, 'updatePrepaidPayment', startTime, set);
    if (!result.value) {
      return null;
    }
    return PrepaidPaymentStorage.getPrepaidPayment(tenant, id);
  }

  public static async getPrepaidPayment(tenant: Tenant, id: string): Promise<PrepaidPayment> {
    const payments = await PrepaidPaymentStorage.getPrepaidPayments(
      tenant, { paymentIDs: [id] }, Constants.DB_PARAMS_SINGLE_RECORD);
    return payments.count === 1 ? payments.result[0] : null;
  }

  public static async getPrepaidPaymentByReference(tenant: Tenant, reference: string): Promise<PrepaidPayment> {
    const payments = await PrepaidPaymentStorage.getPrepaidPayments(
      tenant, { references: [reference] }, Constants.DB_PARAMS_SINGLE_RECORD);
    return payments.count === 1 ? payments.result[0] : null;
  }

  public static async getActivePrepaidPaymentByTransactionID(tenant: Tenant, transactionID: number): Promise<PrepaidPayment> {
    const payments = await PrepaidPaymentStorage.getPrepaidPayments(tenant, {
      transactionIDs: [transactionID],
      statuses: [PrepaidPaymentStatus.CHARGING],
    }, Constants.DB_PARAMS_SINGLE_RECORD);
    return payments.count === 1 ? payments.result[0] : null;
  }

  public static async getPrepaidPayments(tenant: Tenant, params: PrepaidPaymentsFilter = {},
      dbParams: DbParams, projectFields?: string[]): Promise<DataResult<PrepaidPayment>> {
    const startTime = Logging.traceDatabaseRequestStart();
    DatabaseUtils.checkTenantObject(tenant);
    dbParams = Utils.cloneObject(dbParams);
    dbParams.limit = Utils.checkRecordLimit(dbParams.limit);
    dbParams.skip = Utils.checkRecordSkip(dbParams.skip);
    const aggregation: Record<string, unknown>[] = [];
    const filters: FilterParams = {};
    if (!Utils.isEmptyArray(params.paymentIDs)) {
      filters._id = { $in: params.paymentIDs.map((paymentID) => DatabaseUtils.convertToObjectID(paymentID)) };
    }
    if (!Utils.isEmptyArray(params.references)) {
      filters.reference = { $in: params.references };
    }
    if (!Utils.isEmptyArray(params.statuses)) {
      filters.status = { $in: params.statuses };
    }
    if (!Utils.isEmptyArray(params.refundStatuses)) {
      filters.refundStatus = { $in: params.refundStatuses };
    }
    if (!Utils.isEmptyArray(params.transactionIDs)) {
      filters.transactionID = { $in: params.transactionIDs };
    }
    if (params.withoutTransaction) {
      filters.transactionID = null;
    }
    if (!Utils.isEmptyArray(params.chargingStationIDs)) {
      filters.chargingStationID = { $in: params.chargingStationIDs };
    }
    if (!Utils.isEmptyArray(params.connectorIDs)) {
      filters.connectorID = { $in: params.connectorIDs };
    }
    if (!Utils.isEmptyArray(params.tagIDs)) {
      filters.tagID = { $in: params.tagIDs };
    }
    if (!Utils.isEmptyArray(params.emails)) {
      filters.email = { $in: params.emails.map((email) => email.toLowerCase()) };
    }
    if (params.search) {
      const searchRegex = { $regex: PrepaidPaymentStorage.escapeRegex(params.search), $options: 'i' };
      filters.$or = [
        { reference: searchRegex },
        { email: searchRegex },
        { chargingStationID: searchRegex },
        { siteName: searchRegex },
      ];
    }
    if (params.dateFrom || params.dateTo) {
      filters.createdOn = {};
      if (params.dateFrom) {
        filters.createdOn.$gte = Utils.convertToDate(params.dateFrom);
      }
      if (params.dateTo) {
        filters.createdOn.$lte = Utils.convertToDate(params.dateTo);
      }
    }
    if (params.paidBefore) {
      filters.paidAt = { $lte: params.paidBefore };
    }
    if (params.startRequestedBefore) {
      filters.startRequestedAt = { $lte: params.startRequestedBefore };
    }
    if (params.stopRequestedBefore) {
      filters.stopRequestedAt = { $lte: params.stopRequestedBefore };
    }
    if (!Utils.isEmptyJSon(filters)) {
      aggregation.push({ $match: filters });
    }
    const withTimeOfDay = PrepaidPaymentStorage.pushTimeOfDayFilter(aggregation, params);
    // Exact count (no ceiling): the admin's lists page through all the payments
    const countMDB = await global.database.getCollection<any>(tenant.id, COLLECTION_NAME)
      .aggregate([...aggregation, { $count: 'count' }], DatabaseUtils.buildAggregateOptions())
      .toArray() as DatabaseCount[];
    if (dbParams.onlyRecordCount) {
      await Logging.traceDatabaseRequestEnd(tenant, MODULE_NAME, 'getPrepaidPayments', startTime, aggregation, countMDB);
      return {
        count: (countMDB.length > 0 ? countMDB[0].count : 0),
        result: [],
      };
    }
    if (withTimeOfDay) {
      aggregation.push({ $project: { localTime: 0 } });
    }
    if (!dbParams.sort) {
      dbParams.sort = { createdOn: -1 };
    }
    // Same order on every page (payments with equal sort values)
    aggregation.push({ $sort: { ...dbParams.sort, _id: dbParams.sort._id ?? -1 } });
    aggregation.push({ $skip: dbParams.skip });
    aggregation.push({ $limit: dbParams.limit });
    DatabaseUtils.pushCreatedLastChangedInAggregation(tenant.id, aggregation);
    DatabaseUtils.pushRenameDatabaseID(aggregation);
    for (const objectIDField of OBJECT_ID_FIELDS) {
      DatabaseUtils.pushConvertObjectIDToString(aggregation, objectIDField);
    }
    DatabaseUtils.projectFields(aggregation, projectFields);
    const paymentsMDB = await global.database.getCollection<any>(tenant.id, COLLECTION_NAME)
      .aggregate(aggregation, DatabaseUtils.buildAggregateOptions())
      .toArray() as PrepaidPayment[];
    await Logging.traceDatabaseRequestEnd(tenant, MODULE_NAME, 'getPrepaidPayments', startTime, aggregation, paymentsMDB);
    return {
      count: (countMDB.length > 0 ? countMDB[0].count : 0),
      result: paymentsMDB,
    };
  }

  // Revenue figures of the payments, grouped by month (in the filter's timezone), by Charging Station or all together
  public static async getPrepaidRevenue(tenant: Tenant, filter: PrepaidRevenueFilter, groupBy: PrepaidRevenueGroupBy): Promise<PrepaidRevenueGroup[]> {
    const startTime = Logging.traceDatabaseRequestStart();
    DatabaseUtils.checkTenantObject(tenant);
    const aggregation = PrepaidPaymentStorage.buildRevenueAggregation(filter, groupBy);
    const groupsMDB = await global.database.getCollection<any>(tenant.id, COLLECTION_NAME)
      .aggregate(aggregation, DatabaseUtils.buildAggregateOptions())
      .toArray() as PrepaidRevenueGroup[];
    await Logging.traceDatabaseRequestEnd(tenant, MODULE_NAME, 'getPrepaidRevenue', startTime, aggregation, groupsMDB);
    return groupsMDB;
  }

  public static buildRevenueAggregation(filter: PrepaidRevenueFilter, groupBy: PrepaidRevenueGroupBy): Record<string, unknown>[] {
    const aggregation: Record<string, unknown>[] = [];
    const filters: FilterParams = {};
    if (filter.dateFrom || filter.dateTo) {
      filters.createdOn = {};
      if (filter.dateFrom) {
        filters.createdOn.$gte = Utils.convertToDate(filter.dateFrom);
      }
      if (filter.dateTo) {
        filters.createdOn.$lte = Utils.convertToDate(filter.dateTo);
      }
    }
    if (!Utils.isEmptyArray(filter.chargingStationIDs)) {
      filters.chargingStationID = { $in: filter.chargingStationIDs };
    }
    if (!Utils.isEmptyJSon(filters)) {
      aggregation.push({ $match: filters });
    }
    PrepaidPaymentStorage.pushTimeOfDayFilter(aggregation, filter);
    // Latest site name and currency of each group
    aggregation.push({ $sort: { createdOn: 1 } });
    let groupKey: unknown = null;
    if (groupBy === PrepaidRevenueGroupBy.MONTH) {
      groupKey = { $dateToString: { format: '%Y-%m', date: '$createdOn', timezone: filter.timezone } };
    } else if (groupBy === PrepaidRevenueGroupBy.CHARGING_STATION) {
      groupKey = '$chargingStationID';
    }
    const isSuccessful = { $in: ['$status', PREPAID_SUCCESSFUL_PAYMENT_STATUSES] };
    const hasRefund = { $in: ['$refundStatus', [PrepaidRefundStatus.DUE, PrepaidRefundStatus.REFUNDED]] };
    const isRefundDue = { $eq: ['$refundStatus', PrepaidRefundStatus.DUE] };
    const isRefunded = { $eq: ['$refundStatus', PrepaidRefundStatus.REFUNDED] };
    const valueOf = (field: string) => ({ $ifNull: [`$${field}`, 0] });
    const sumIf = (condition: unknown, value: unknown) => ({ $sum: { $cond: [condition, value, 0] } });
    aggregation.push({
      $group: {
        _id: groupKey,
        siteName: { $last: '$siteName' },
        currency: { $last: '$currency' },
        totalPayments: { $sum: 1 },
        successfulPayments: sumIf(isSuccessful, 1),
        pendingPayments: sumIf({ $eq: ['$status', PrepaidPaymentStatus.PENDING] }, 1),
        failedPayments: sumIf({ $eq: ['$status', PrepaidPaymentStatus.FAILED] }, 1),
        inProgressPayments: sumIf({ $in: ['$status', [PrepaidPaymentStatus.PAID, PrepaidPaymentStatus.CHARGING]] }, 1),
        totalAmount: { $sum: valueOf('amount') },
        successfulAmount: sumIf(isSuccessful, valueOf('amount')),
        energyPurchasedKWh: sumIf(isSuccessful, valueOf('energyKWh')),
        energyDeliveredWh: sumIf(isSuccessful, valueOf('energyDeliveredWh')),
        paymentsWithRefunds: sumIf(hasRefund, 1),
        dueRefunds: sumIf(isRefundDue, 1),
        refundedPayments: sumIf(isRefunded, 1),
        refundsAmount: sumIf(hasRefund, valueOf('refundAmount')),
        dueRefundsAmount: sumIf(isRefundDue, valueOf('refundAmount')),
        refundedAmount: sumIf(isRefunded, valueOf('refundAmount')),
        firstPaymentAt: { $min: '$createdOn' },
        lastPaymentAt: { $max: '$createdOn' },
      }
    });
    aggregation.push({ $addFields: { key: '$_id' } });
    aggregation.push({ $project: { _id: 0 } });
    aggregation.push({ $sort: { key: 1 } });
    return aggregation;
  }

  // Time of the day of the creation, in the timezone ('HH:mm:ss' strings compare in time order)
  private static pushTimeOfDayFilter(aggregation: Record<string, unknown>[], filter: { timeFrom?: string; timeTo?: string; timezone?: string }): boolean {
    if (!filter.timeFrom && !filter.timeTo) {
      return false;
    }
    aggregation.push({
      $addFields: { localTime: { $dateToString: { format: '%H:%M:%S', date: '$createdOn', timezone: filter.timezone || 'UTC' } } }
    });
    const timeFrom = filter.timeFrom ? `${filter.timeFrom}:00` : null;
    const timeTo = filter.timeTo ? `${filter.timeTo}:00` : null;
    if (timeFrom && timeTo && timeFrom > timeTo) {
      // Over midnight
      aggregation.push({ $match: { $or: [{ localTime: { $gte: timeFrom } }, { localTime: { $lt: timeTo } }] } });
    } else {
      const localTime: Record<string, string> = {};
      if (timeFrom) {
        localTime.$gte = timeFrom;
      }
      if (timeTo) {
        localTime.$lt = timeTo;
      }
      aggregation.push({ $match: { localTime } });
    }
    return true;
  }

  private static convertToMDB(fields: Record<string, unknown>): Record<string, unknown> {
    const fieldsMDB: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'undefined') {
        continue;
      }
      if (value === null) {
        fieldsMDB[key] = null;
      } else if (DATE_FIELDS.has(key)) {
        fieldsMDB[key] = Utils.convertToDate(value);
      } else if (OBJECT_ID_FIELDS.has(key)) {
        fieldsMDB[key] = DatabaseUtils.convertToObjectID(value as string);
      } else if (FLOAT_FIELDS.has(key)) {
        fieldsMDB[key] = Utils.convertToFloat(value as number);
      } else if (INT_FIELDS.has(key)) {
        fieldsMDB[key] = Utils.convertToInt(value as number);
      } else if (key === 'email') {
        fieldsMDB[key] = (value as string).toLowerCase();
      } else {
        fieldsMDB[key] = value;
      }
    }
    return fieldsMDB;
  }

  private static escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
}
