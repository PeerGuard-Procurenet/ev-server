import { Request } from 'express';

import AppError from '../../../../exception/AppError';
import { PrepaidRevenueFilter } from '../../../../types/PrepaidPayment';
import { ServerAction } from '../../../../types/Server';
import { StatusCodes } from 'http-status-codes';
import Utils from '../../../../utils/Utils';
import moment from 'moment-timezone';

const MODULE_NAME = 'PrepaidPeriodParams';
const TIME_FROM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
// '24:00' is the end of the day
const TIME_TO_REGEX = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

// Period filter of the admin's lists and figures of the prepaid payments:
// DateFrom, DateTo, TimeFrom, TimeTo, Timezone and ChargingStationID query parameters
export default class PrepaidPeriodParams {
  public static getPeriodFilter(req: Request, action: ServerAction): PrepaidRevenueFilter {
    const query = req.query;
    const timezone = PrepaidPeriodParams.getStringParam(query.Timezone) || Utils.getTimezone(null) || 'UTC';
    if (!moment.tz.zone(timezone)) {
      PrepaidPeriodParams.throwBadRequest(`Timezone '${timezone}' is not valid (expected e.g. 'Africa/Lagos')`, action);
    }
    const dateFrom = PrepaidPeriodParams.getDateParam(query.DateFrom, timezone, false, 'DateFrom', action);
    const dateTo = PrepaidPeriodParams.getDateParam(query.DateTo, timezone, true, 'DateTo', action);
    if (dateFrom && dateTo && dateFrom > dateTo) {
      PrepaidPeriodParams.throwBadRequest('DateFrom must be before DateTo', action);
    }
    const timeFrom = PrepaidPeriodParams.getStringParam(query.TimeFrom);
    if (timeFrom && !TIME_FROM_REGEX.test(timeFrom)) {
      PrepaidPeriodParams.throwBadRequest(`TimeFrom '${timeFrom}' must be a time of the day such as 08:00`, action);
    }
    const timeTo = PrepaidPeriodParams.getStringParam(query.TimeTo);
    if (timeTo && !TIME_TO_REGEX.test(timeTo)) {
      PrepaidPeriodParams.throwBadRequest(`TimeTo '${timeTo}' must be a time of the day such as 18:00`, action);
    }
    if (timeFrom && timeTo && timeFrom === timeTo) {
      PrepaidPeriodParams.throwBadRequest('TimeFrom and TimeTo must be different', action);
    }
    return {
      dateFrom,
      dateTo,
      timeFrom,
      timeTo,
      timezone,
      chargingStationIDs: PrepaidPeriodParams.getListParam(query.ChargingStationID),
    };
  }

  // 'YYYY-MM-DD' is a whole day in the timezone (start of the day for DateFrom, end of the day for DateTo), else a date and time
  public static getDateParam(value: unknown, timezone: string, endOfDay: boolean, name: string, action: ServerAction): Date | null {
    const stringValue = PrepaidPeriodParams.getStringParam(value);
    if (!stringValue) {
      return null;
    }
    if (DATE_ONLY_REGEX.test(stringValue)) {
      const day = moment.tz(stringValue, 'YYYY-MM-DD', true, timezone);
      if (!day.isValid()) {
        PrepaidPeriodParams.throwBadRequest(`${name} '${stringValue}' is not a valid date`, action);
      }
      return (endOfDay ? day.endOf('day') : day.startOf('day')).toDate();
    }
    const date = new Date(stringValue);
    if (isNaN(date.getTime())) {
      PrepaidPeriodParams.throwBadRequest(`${name} '${stringValue}' is not a valid date`, action);
    }
    return date;
  }

  public static getStringParam(value: unknown): string | null {
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number') {
      return value.toString();
    }
    return null;
  }

  public static getListParam(value: unknown): string[] {
    const stringValue = PrepaidPeriodParams.getStringParam(value);
    return stringValue ? stringValue.split('|').map((item) => item.trim()).filter((item) => item) : [];
  }

  public static throwBadRequest(message: string, action: ServerAction): never {
    throw new AppError({
      errorCode: StatusCodes.BAD_REQUEST,
      message,
      module: MODULE_NAME, method: 'getPeriodFilter', action,
    });
  }
}
