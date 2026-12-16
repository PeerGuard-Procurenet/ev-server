import { NextFunction, Request, Response } from 'express';
import { PrepaidRevenueAppliedFilters, PrepaidRevenueFilter, PrepaidRevenueGroup, PrepaidRevenueGroupBy, PrepaidRevenueMetrics, PrepaidRevenueMonth, PrepaidRevenueStation, PrepaidRevenueStationShare } from '../../../../types/PrepaidPayment';

import AppError from '../../../../exception/AppError';
import Authorizations from '../../../../authorization/Authorizations';
import ChargingStationStorage from '../../../../storage/mongodb/ChargingStationStorage';
import Constants from '../../../../utils/Constants';
import PrepaidPaymentService from './PrepaidPaymentService';
import PrepaidPeriodParams from './PrepaidPeriodParams';
import PrepaidPaymentStorage from '../../../../storage/mongodb/PrepaidPaymentStorage';
import { ServerAction } from '../../../../types/Server';
import { StatusCodes } from 'http-status-codes';
import Tenant from '../../../../types/Tenant';
import Utils from '../../../../utils/Utils';
import moment from 'moment-timezone';

const MODULE_NAME = 'PrepaidRevenueService';
const MAX_MONTHS = 600;
const STATION_SORT_FIELDS = new Set<string>([
  'chargingStationID', 'siteName', 'firstPaymentAt', 'lastPaymentAt',
  'totalPayments', 'successfulPayments', 'pendingPayments', 'failedPayments', 'inProgressPayments',
  'totalRevenue', 'receivedRevenue', 'successfulRevenue', 'totalEnergyPurchasedKWh', 'totalEnergyDeliveredKWh',
  'paymentsWithRefunds', 'dueRefunds', 'refundedPayments', 'totalRefundsAmount', 'dueRefundsAmount', 'refundedAmount',
]);

// Revenue of the prepaid payments (admin only). All the figures are computed by the database on the payments created in the filtered period.
export default class PrepaidRevenueService {
  // Totals of the period
  public static async handleGetRevenueSummary(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidRevenueService.assertAdmin(req, action);
    const filter = PrepaidPeriodParams.getPeriodFilter(req, action);
    const groups = await PrepaidPaymentStorage.getPrepaidRevenue(req.tenant, filter, PrepaidRevenueGroupBy.NONE);
    res.json({
      filters: PrepaidRevenueService.getAppliedFilters(filter),
      currency: await PrepaidRevenueService.getCurrency(req.tenant, groups),
      ...PrepaidRevenueService.buildMetrics(PrepaidRevenueService.combineGroups(groups)),
    });
    next();
  }

  // One entry per month of the period (months without payments included)
  public static async handleGetMonthlyRevenue(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidRevenueService.assertAdmin(req, action);
    const filter = PrepaidPeriodParams.getPeriodFilter(req, action);
    const groups = await PrepaidPaymentStorage.getPrepaidRevenue(req.tenant, filter, PrepaidRevenueGroupBy.MONTH);
    const groupsByMonth = new Map<string, PrepaidRevenueGroup>(groups.filter((group) => group.key).map((group) => [group.key, group]));
    const monthKeys = [...groupsByMonth.keys()].sort();
    const firstMonth = filter.dateFrom ? moment.tz(filter.dateFrom, filter.timezone).startOf('month') :
      (monthKeys.length > 0 ? moment.tz(monthKeys[0], 'YYYY-MM', filter.timezone) : null);
    // Up to the current month when the period has no end
    const lastMonth = moment.tz(filter.dateTo ?? new Date(), filter.timezone).startOf('month');
    const months: PrepaidRevenueMonth[] = [];
    if (firstMonth && !firstMonth.isAfter(lastMonth)) {
      if (lastMonth.diff(firstMonth, 'months') + 1 > MAX_MONTHS) {
        throw new AppError({
          errorCode: StatusCodes.BAD_REQUEST,
          message: `The period is too long for a monthly breakdown (${MAX_MONTHS} months at most)`,
          module: MODULE_NAME, method: 'handleGetMonthlyRevenue', action,
        });
      }
      for (const month = firstMonth.clone().locale('en'); !month.isAfter(lastMonth); month.add(1, 'month')) {
        const key = month.format('YYYY-MM');
        months.push({
          month: key,
          year: month.year(),
          monthNumber: month.month() + 1,
          monthName: month.format('MMMM'),
          label: month.format('MMM YYYY'),
          ...PrepaidRevenueService.buildMetrics(groupsByMonth.get(key) ?? PrepaidRevenueService.combineGroups([])),
        });
      }
    }
    res.json({
      filters: PrepaidRevenueService.getAppliedFilters(filter),
      currency: await PrepaidRevenueService.getCurrency(req.tenant, groups),
      months,
      totals: PrepaidRevenueService.buildMetrics(PrepaidRevenueService.combineGroups(groups)),
    });
    next();
  }

  // Share of each Charging Station in the revenue (for charts), highest revenue first
  public static async handleGetRevenueByChargingStation(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidRevenueService.assertAdmin(req, action);
    const filter = PrepaidPeriodParams.getPeriodFilter(req, action);
    const groups = await PrepaidRevenueService.getChargingStationGroups(req.tenant, filter);
    const totals = PrepaidRevenueService.buildMetrics(PrepaidRevenueService.combineGroups(groups));
    const chargingStations: PrepaidRevenueStationShare[] = groups.map((group) => {
      const metrics = PrepaidRevenueService.buildMetrics(group);
      return {
        chargingStationID: group.key,
        siteName: group.siteName ?? null,
        successfulPayments: metrics.successfulPayments,
        totalRevenue: metrics.totalRevenue,
        receivedRevenue: metrics.receivedRevenue,
        successfulRevenue: metrics.successfulRevenue,
        totalEnergyDeliveredKWh: metrics.totalEnergyDeliveredKWh,
        revenueSharePercent: totals.successfulRevenue > 0 ? Utils.roundTo(metrics.successfulRevenue * 100 / totals.successfulRevenue, 2) : 0,
      };
    }).sort((a, b) => b.successfulRevenue - a.successfulRevenue || a.chargingStationID.localeCompare(b.chargingStationID));
    res.json({
      filters: PrepaidRevenueService.getAppliedFilters(filter),
      currency: await PrepaidRevenueService.getCurrency(req.tenant, groups),
      chargingStations,
      totals,
    });
    next();
  }

  // Accumulated figures of each Charging Station (table), with search, sorting and paging
  public static async handleGetChargingStationsRevenue(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidRevenueService.assertAdmin(req, action);
    const filter = PrepaidPeriodParams.getPeriodFilter(req, action);
    const groups = await PrepaidRevenueService.getChargingStationGroups(req.tenant, filter);
    const search = (PrepaidRevenueService.getStringParam(req.query.Search) || '').trim().toLowerCase();
    const matchingGroups = groups.filter((group) => !search ||
      group.key?.toLowerCase().includes(search) || group.siteName?.toLowerCase().includes(search));
    const chargingStations: PrepaidRevenueStation[] = matchingGroups.map((group) => ({
      chargingStationID: group.key,
      siteName: group.siteName ?? null,
      ...PrepaidRevenueService.buildMetrics(group),
      firstPaymentAt: group.firstPaymentAt ?? null,
      lastPaymentAt: group.lastPaymentAt ?? null,
    }));
    const sort = PrepaidRevenueService.getSortParam(req.query.SortFields);
    chargingStations.sort((a, b) => {
      for (const [field, direction] of sort) {
        const comparison = PrepaidRevenueService.compareValues(a[field], b[field]);
        if (comparison !== 0) {
          return comparison * direction;
        }
      }
      return 0;
    });
    const skip = Math.max(Utils.convertToInt(PrepaidRevenueService.getStringParam(req.query.Skip)) || 0, 0);
    const limit = Math.max(Utils.convertToInt(PrepaidRevenueService.getStringParam(req.query.Limit)) || Constants.DB_RECORD_COUNT_DEFAULT, 1);
    res.json({
      filters: PrepaidRevenueService.getAppliedFilters(filter),
      currency: await PrepaidRevenueService.getCurrency(req.tenant, groups),
      count: chargingStations.length,
      result: chargingStations.slice(skip, skip + limit),
      totals: PrepaidRevenueService.buildMetrics(PrepaidRevenueService.combineGroups(matchingGroups)),
    });
    next();
  }

  // ------------------------------------------------------------------------
  // Figures
  // ------------------------------------------------------------------------
  public static buildMetrics(group: PrepaidRevenueGroup): PrepaidRevenueMetrics {
    const amount = (value: number) => Utils.roundTo(value || 0, 2);
    const receivedRevenue = amount(group.successfulAmount);
    const totalRefundsAmount = amount(group.refundsAmount);
    return {
      totalPayments: group.totalPayments || 0,
      successfulPayments: group.successfulPayments || 0,
      pendingPayments: group.pendingPayments || 0,
      failedPayments: group.failedPayments || 0,
      inProgressPayments: group.inProgressPayments || 0,
      totalRevenue: amount(group.totalAmount),
      receivedRevenue,
      successfulRevenue: amount(receivedRevenue - totalRefundsAmount),
      totalEnergyPurchasedKWh: Utils.roundTo(group.energyPurchasedKWh || 0, 3),
      totalEnergyDeliveredKWh: Utils.roundTo((group.energyDeliveredWh || 0) / 1000, 3),
      paymentsWithRefunds: group.paymentsWithRefunds || 0,
      dueRefunds: group.dueRefunds || 0,
      refundedPayments: group.refundedPayments || 0,
      totalRefundsAmount,
      dueRefundsAmount: amount(group.dueRefundsAmount),
      refundedAmount: amount(group.refundedAmount),
    };
  }

  // Sum of groups (an empty group when there is none)
  public static combineGroups(groups: PrepaidRevenueGroup[]): PrepaidRevenueGroup {
    const combined: PrepaidRevenueGroup = {
      key: null,
      totalPayments: 0, successfulPayments: 0, pendingPayments: 0, failedPayments: 0, inProgressPayments: 0,
      totalAmount: 0, successfulAmount: 0, energyPurchasedKWh: 0, energyDeliveredWh: 0,
      paymentsWithRefunds: 0, dueRefunds: 0, refundedPayments: 0, refundsAmount: 0, dueRefundsAmount: 0, refundedAmount: 0,
    };
    for (const group of groups) {
      for (const field of Object.keys(combined)) {
        if (field !== 'key') {
          combined[field] += Utils.convertToFloat(group[field] || 0);
        }
      }
    }
    return combined;
  }

  // One group per Charging Station of the network (those without payment in the period have zeros), plus the
  // removed Charging Stations that still have payments in the period. The site name is the current one of the Charging Station.
  private static async getChargingStationGroups(tenant: Tenant, filter: PrepaidRevenueFilter): Promise<PrepaidRevenueGroup[]> {
    const groups = await PrepaidPaymentStorage.getPrepaidRevenue(tenant, filter, PrepaidRevenueGroupBy.CHARGING_STATION);
    const groupsByStation = new Map<string, PrepaidRevenueGroup>(groups.filter((group) => group.key).map((group) => [group.key, group]));
    const chargingStations = await ChargingStationStorage.getChargingStations(tenant, {
      chargingStationIDs: Utils.isEmptyArray(filter.chargingStationIDs) ? null : filter.chargingStationIDs,
      issuer: true,
      withSite: true,
    }, Constants.DB_PARAMS_MAX_LIMIT, ['id', 'siteID', 'site.name']);
    for (const chargingStation of chargingStations.result) {
      const group = groupsByStation.get(chargingStation.id);
      if (group) {
        group.siteName = chargingStation.site?.name ?? group.siteName ?? null;
      } else {
        groupsByStation.set(chargingStation.id, {
          ...PrepaidRevenueService.combineGroups([]),
          key: chargingStation.id,
          siteName: chargingStation.site?.name ?? null,
        });
      }
    }
    return [...groupsByStation.values()];
  }

  // Currency of the latest payment, else the one of the price
  private static async getCurrency(tenant: Tenant, groups: PrepaidRevenueGroup[]): Promise<string> {
    const latestGroup = [...groups].filter((group) => group.currency)
      .sort((a, b) => moment(b.lastPaymentAt).valueOf() - moment(a.lastPaymentAt).valueOf())[0];
    if (latestGroup) {
      return latestGroup.currency;
    }
    return PrepaidPaymentService.getPricingCurrency(tenant);
  }

  // ------------------------------------------------------------------------
  // Parameters
  // ------------------------------------------------------------------------
  private static getAppliedFilters(filter: PrepaidRevenueFilter): PrepaidRevenueAppliedFilters {
    return {
      dateFrom: filter.dateFrom ?? null,
      dateTo: filter.dateTo ?? null,
      timeFrom: filter.timeFrom ?? null,
      timeTo: filter.timeTo ?? null,
      timezone: filter.timezone,
      chargingStationIDs: filter.chargingStationIDs ?? [],
    };
  }

  // Fields separated by '|', '-' for descending (default: highest successful revenue first)
  private static getSortParam(value: unknown): [string, number][] {
    const sort: [string, number][] = [];
    for (const field of PrepaidRevenueService.getListParam(value)) {
      const descending = field.startsWith('-');
      const fieldName = descending ? field.substring(1) : field;
      if (STATION_SORT_FIELDS.has(fieldName)) {
        sort.push([fieldName, descending ? -1 : 1]);
      }
    }
    if (sort.length === 0) {
      sort.push(['successfulRevenue', -1]);
    }
    sort.push(['chargingStationID', 1]);
    return sort;
  }

  private static compareValues(a: unknown, b: unknown): number {
    if (a === b) {
      return 0;
    }
    if (a === null || typeof a === 'undefined') {
      return -1;
    }
    if (b === null || typeof b === 'undefined') {
      return 1;
    }
    if (typeof a === 'number' && typeof b === 'number') {
      return a - b;
    }
    if (a instanceof Date || b instanceof Date) {
      return moment(a as Date).valueOf() - moment(b as Date).valueOf();
    }
    return String(a).localeCompare(String(b));
  }

  private static getStringParam(value: unknown): string | null {
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number') {
      return value.toString();
    }
    return null;
  }

  private static getListParam(value: unknown): string[] {
    const stringValue = PrepaidRevenueService.getStringParam(value);
    return stringValue ? stringValue.split('|').map((item) => item.trim()).filter((item) => item) : [];
  }

  private static assertAdmin(req: Request, action: ServerAction): void {
    if (!req.user || !Authorizations.isAdmin(req.user)) {
      throw new AppError({
        errorCode: StatusCodes.FORBIDDEN,
        message: 'Only admins can access the prepaid payments',
        module: MODULE_NAME, method: 'assertAdmin', action,
        user: req.user,
      });
    }
  }
}
