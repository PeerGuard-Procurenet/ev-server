import ChargingStation, { Connector, ConnectorType } from '../../../../types/ChargingStation';
import { NextFunction, Request, Response } from 'express';
import PrepaidPayment, { PREPAID_REFERENCE_PREFIX, PrepaidChargerDetails, PrepaidChargerGun, PrepaidPaymentProvider, PrepaidPaymentStatus, PrepaidPaymentStatusResponse, PrepaidReceipt, PrepaidRefundStatus, PrepaidSessionStatus, PrepaidStopReason, buildPrepaidTagID, isPrepaidTagID } from '../../../../types/PrepaidPayment';
import Tenant, { TenantComponents } from '../../../../types/Tenant';
import User, { UserRole, UserStatus } from '../../../../types/User';

import AppError from '../../../../exception/AppError';
import Authorizations from '../../../../authorization/Authorizations';
import { ChargePointStatus } from '../../../../types/ocpp/OCPPServer';
import ChargingStationClientFactory from '../../../../client/ocpp/ChargingStationClientFactory';
import ChargingStationStorage from '../../../../storage/mongodb/ChargingStationStorage';
import Constants from '../../../../utils/Constants';
import { DataResult } from '../../../../types/DataResult';
import { Decimal } from 'decimal.js';
import { HTTPError } from '../../../../types/HTTPError';
import { LockEntity } from '../../../../types/Locking';
import LockingManager from '../../../../locking/LockingManager';
import Logging from '../../../../utils/Logging';
import { OCPPRemoteStartStopStatus } from '../../../../types/ocpp/OCPPClient';
import PaystackClient from '../../../../integration/payment/paystack/PaystackClient';
import PrepaidPaymentStorage from '../../../../storage/mongodb/PrepaidPaymentStorage';
import PrepaidPeriodParams from './PrepaidPeriodParams';
import { PricingSettingsType } from '../../../../types/Setting';
import { ServerAction } from '../../../../types/Server';
import SettingStorage from '../../../../storage/mongodb/SettingStorage';
import SiteStorage from '../../../../storage/mongodb/SiteStorage';
import { StatusCodes } from 'http-status-codes';
import Tag from '../../../../types/Tag';
import TagStorage from '../../../../storage/mongodb/TagStorage';
import TenantStorage from '../../../../storage/mongodb/TenantStorage';
import Transaction from '../../../../types/Transaction';
import TransactionStorage from '../../../../storage/mongodb/TransactionStorage';
import UserStorage from '../../../../storage/mongodb/UserStorage';
import UtilsService from './UtilsService';
import Utils from '../../../../utils/Utils';
import { customAlphabet } from 'nanoid';
import moment from 'moment-timezone';

const MODULE_NAME = 'PrepaidPaymentService';
const REFERENCE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const generateReferenceSuffix = customAlphabet(REFERENCE_ALPHABET, 8);

// A paid session that has not started after this delay is cancelled (the money is flagged for refund)
const START_TIMEOUT_MINS = 10;
// Delay between two start attempts of the monitor
const START_RETRY_SECS = 60;
// Delay before a stop that has not been executed by the Charging Station is requested again
const STOP_RETRY_SECS = 60;
// Gun statuses with the car plugged in and no session: the customer can pay and the session can be started
const STARTABLE_CONNECTOR_STATUSES: string[] = [ChargePointStatus.PREPARING, ChargePointStatus.FINISHING];
// Payments that hold the gun until their session has ended
const GUN_HOLDING_STATUSES = [PrepaidPaymentStatus.PAID, PrepaidPaymentStatus.CHARGING];

// Paystack requires a valid email (receipt)
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Minimum delay between two checks of a payment with the Paystack API by the confirmation page
const PAYSTACK_VERIFY_MIN_INTERVAL_MILLIS = 5 * 1000;

// Sanity limit of the price per kWh set by the admin
const MAX_RATE_PER_KWH = 1000000;

const ADMIN_SORT_FIELDS = new Set<string>([
  'createdOn', 'paidAt', 'startedAt', 'stoppedAt', 'reference', 'email', 'status', 'chargingStationID', 'connectorID', 'siteName',
  'amount', 'energyKWh', 'ratePerKWh', 'energyDeliveredWh', 'amountUsed', 'refundAmount', 'refundStatus', 'refundedAt',
]);

interface PrepaidPricing {
  ratePerKWh: number;
  currency: string;
  lastUpdated: Date | null;
  // Where the price comes from: set by the admin, or the environment fallback
  source: 'settings' | 'environment';
}

interface PrepaidActionResult {
  payment: PrepaidPayment;
  // Why the action could not be done (null when it has been done)
  error: string | null;
}

// Self-service prepaid charging: the customer scans the QR code of the Charging Station, buys an amount of energy (Paystack),
// the session is started by the backend once paid, and stopped when the energy bought has been delivered
export default class PrepaidPaymentService {
  private static readonly lastPaystackVerifications = new Map<string, number>();

  // ------------------------------------------------------------------------
  // Public API (customer's web app, no authentication: the payment reference is the customer's key)
  // ------------------------------------------------------------------------
  public static async handleGetCharger(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    const chargingStationID = PrepaidPaymentService.getStringParam(req.params.id) || PrepaidPaymentService.getStringParam(req.query.ID);
    if (!chargingStationID) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'Charging Station ID is mandatory',
        module: MODULE_NAME, method: 'handleGetCharger', action,
      });
    }
    res.json(await PrepaidPaymentService.buildChargerDetails(req.tenant, chargingStationID, action));
    next();
  }

  public static async handleInitializePayment(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    const chargingStationID = PrepaidPaymentService.getStringParam(req.body.chargingStationID);
    const connectorID = Utils.convertToInt(req.body.connectorID);
    const energyKWh = Utils.convertToFloat(req.body.energyKWh);
    const email = (PrepaidPaymentService.getStringParam(req.body.email) || '').trim().toLowerCase();
    const callbackURL = PrepaidPaymentService.getCallbackURL(PrepaidPaymentService.getStringParam(req.body.callbackURL), action);
    if (!chargingStationID || !connectorID || !energyKWh || !email) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'chargingStationID, connectorID, energyKWh and email are mandatory',
        module: MODULE_NAME, method: 'handleInitializePayment', action,
      });
    }
    if (energyKWh <= 0) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'energyKWh must be greater than 0',
        module: MODULE_NAME, method: 'handleInitializePayment', action,
      });
    }
    if (!EMAIL_REGEX.test(email)) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'email is not valid',
        module: MODULE_NAME, method: 'handleInitializePayment', action,
      });
    }
    const charger = await PrepaidPaymentService.buildChargerDetails(req.tenant, chargingStationID, action);
    const gun = charger.guns.find((item) => item.connectorID === connectorID);
    if (!gun) {
      throw new AppError({
        errorCode: StatusCodes.NOT_FOUND,
        message: `Connector ID '${connectorID}' does not exist on Charging Station '${chargingStationID}'`,
        module: MODULE_NAME, method: 'handleInitializePayment', action,
      });
    }
    // The car must be plugged in before paying (the session is started as soon as the payment is confirmed)
    if (!gun.available) {
      throw new AppError({
        errorCode: StatusCodes.CONFLICT,
        message: gun.unavailableReason,
        module: MODULE_NAME, method: 'handleInitializePayment', action,
      });
    }
    const amount = Utils.convertToFloat(new Decimal(energyKWh).mul(charger.ratePerKWh).toFixed(2));
    const amountKobo = Utils.convertToInt(new Decimal(amount).mul(100).toDecimalPlaces(0).toNumber());
    if (amountKobo <= 0) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'Computed payment amount must be greater than 0',
        module: MODULE_NAME, method: 'handleInitializePayment', action,
      });
    }
    const reference = `${PREPAID_REFERENCE_PREFIX}-${generateReferenceSuffix()}`;
    // The sessions of all the prepaid customers are recorded with one dedicated user (the customer is identified by the payment)
    const prepaidUser = await PrepaidPaymentService.getOrCreatePrepaidUser(req.tenant);
    const payment: PrepaidPayment = {
      reference,
      status: PrepaidPaymentStatus.PENDING,
      provider: PrepaidPaymentProvider.PAYSTACK,
      email,
      chargingStationID,
      connectorID,
      siteID: charger.siteID,
      siteAreaID: charger.siteAreaID,
      siteName: charger.siteName,
      connectorType: gun.type,
      connectorPowerWatts: gun.powerWatts,
      energyKWh,
      ratePerKWh: charger.ratePerKWh,
      currency: charger.currency,
      amount,
      amountKobo,
      callbackURL,
      userID: prepaidUser.id,
      tagID: buildPrepaidTagID(reference),
      energyDeliveredWh: 0,
      startAttempts: 0,
      createdOn: new Date(),
      lastChangedOn: new Date(),
    };
    payment.id = await PrepaidPaymentStorage.savePrepaidPayment(req.tenant, payment);
    let initResult: Awaited<ReturnType<PaystackClient['initializeTransaction']>>;
    try {
      initResult = await PaystackClient.getInstance(req.tenant).initializeTransaction({
        email,
        amountKobo,
        reference,
        currency: charger.currency,
        callbackURL,
        metadata: {
          prepaidPaymentID: payment.id,
          tenantID: req.tenant.id,
          chargingStationID,
          connectorID,
          energyKWh,
          ratePerKWh: charger.ratePerKWh,
        },
      });
    } catch (error) {
      await PrepaidPaymentStorage.updatePrepaidPayment(req.tenant, payment.id, {
        status: PrepaidPaymentStatus.FAILED,
        failureReason: `Paystack initialization failed: ${(error as Error)?.message}`,
      });
      throw error;
    }
    await PrepaidPaymentStorage.updatePrepaidPayment(req.tenant, payment.id, {
      authorizationURL: initResult.authorizationURL,
      accessCode: initResult.accessCode,
      paystackReference: initResult.reference,
      paystackAccessCode: initResult.accessCode,
    });
    await Logging.logInfo({
      tenantID: req.tenant.id,
      action,
      module: MODULE_NAME, method: 'handleInitializePayment',
      message: `Prepaid payment '${reference}' initialized for ${energyKWh} kWh on Charging Station '${chargingStationID}' gun '${connectorID}'`,
      detailedMessages: { paymentID: payment.id, amount, amountKobo },
    });
    res.json({
      id: payment.id,
      reference: payment.reference,
      status: payment.status,
      amount: payment.amount,
      amountKobo: payment.amountKobo,
      currency: payment.currency,
      energyKWh: payment.energyKWh,
      ratePerKWh: payment.ratePerKWh,
      authorizationURL: initResult.authorizationURL,
      accessCode: initResult.accessCode,
      publicKey: PaystackClient.getPublicKey(),
    });
    next();
  }

  public static async handleGetPayment(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    const payment = await PrepaidPaymentService.getPaymentOrThrow(req.tenant,
      PrepaidPaymentService.getStringParam(req.params.reference) || PrepaidPaymentService.getStringParam(req.query.Reference), action);
    res.json(await PrepaidPaymentService.buildStatusResponse(req.tenant, payment));
    next();
  }

  // Payment confirmation page of the web app (after the Paystack redirect): the payment is normally confirmed by the Paystack webhook,
  // it is checked with Paystack here only while it is still pending (webhook late or not received)
  public static async handleConfirmPayment(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    // 'reference' is the name of the parameter added by Paystack to the callback URL
    const reference = PrepaidPaymentService.getStringParam(req.query.Reference) || PrepaidPaymentService.getStringParam(req.query.reference);
    let payment = await PrepaidPaymentService.getPaymentOrThrow(req.tenant, reference, action);
    if ((payment.status === PrepaidPaymentStatus.PENDING || payment.status === PrepaidPaymentStatus.FAILED) &&
        PrepaidPaymentService.canVerifyWithPaystackNow(req.tenant, payment)) {
      try {
        payment = await PrepaidPaymentService.verifyAndMarkPaid(req.tenant, payment, action);
      } catch (error) {
        // Paystack not reachable: the current status is returned, the web app asks again
        await Logging.logWarning({
          tenantID: req.tenant.id, action,
          module: MODULE_NAME, method: 'handleConfirmPayment',
          message: `Prepaid payment '${payment.reference}' cannot be checked with Paystack: ${(error as Error)?.message}`,
        });
      }
    }
    // Paid but not started yet (e.g. webhook not received): start it, as the webhook would have done
    if (payment.status === PrepaidPaymentStatus.PAID) {
      payment = (await PrepaidPaymentService.startCharging(req.tenant, payment, action)).payment;
    }
    res.json(await PrepaidPaymentService.buildStatusResponse(req.tenant, payment));
    next();
  }

  // Charging progress page of the web app (polled)
  public static async handleGetChargingProgress(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    const reference = PrepaidPaymentService.getStringParam(req.query.Reference);
    const chargingStationID = PrepaidPaymentService.getStringParam(req.query.ChargingStationID);
    const connectorID = Utils.convertToInt(PrepaidPaymentService.getStringParam(req.query.ConnectorID));
    if (!reference || !chargingStationID || !connectorID) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'Reference, ChargingStationID and ConnectorID are mandatory',
        module: MODULE_NAME, method: 'handleGetChargingProgress', action,
      });
    }
    const payment = await PrepaidPaymentService.getPaymentOrThrow(req.tenant, reference, action);
    // The payment must be the one of this gun
    if (payment.chargingStationID !== chargingStationID || payment.connectorID !== connectorID) {
      throw new AppError({
        errorCode: StatusCodes.NOT_FOUND,
        message: `Prepaid payment '${reference}' is not a payment of gun '${connectorID}' of Charging Station '${chargingStationID}'`,
        module: MODULE_NAME, method: 'handleGetChargingProgress', action,
      });
    }
    res.json(await PrepaidPaymentService.buildStatusResponse(req.tenant, payment, await PrepaidPaymentService.getGunStatus(req.tenant, payment)));
    next();
  }

  // Called by the web app when Paystack redirects the customer: the session is started right away once the payment is confirmed
  public static async handleVerifyPayment(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    let payment = await PrepaidPaymentService.getPaymentOrThrow(req.tenant, PrepaidPaymentService.getStringParam(req.params.reference), action);
    payment = await PrepaidPaymentService.verifyAndMarkPaid(req.tenant, payment, action);
    if (payment.status === PrepaidPaymentStatus.PAID) {
      payment = (await PrepaidPaymentService.startCharging(req.tenant, payment, action)).payment;
    }
    res.json(await PrepaidPaymentService.buildStatusResponse(req.tenant, payment));
    next();
  }

  // Retry of the start by the customer (e.g. the Charging Station was not reachable when the payment was confirmed)
  public static async handleStartCharging(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    let payment = await PrepaidPaymentService.getPaymentOrThrow(req.tenant, PrepaidPaymentService.getStringParam(req.params.reference), action);
    if (payment.status === PrepaidPaymentStatus.PENDING) {
      payment = await PrepaidPaymentService.verifyAndMarkPaid(req.tenant, payment, action);
    }
    if (payment.status === PrepaidPaymentStatus.CHARGING) {
      res.json(await PrepaidPaymentService.buildStatusResponse(req.tenant, payment));
      next();
      return;
    }
    if (payment.status !== PrepaidPaymentStatus.PAID) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: `Prepaid payment '${payment.reference}' is not ready to start (status '${payment.status}')`,
        module: MODULE_NAME, method: 'handleStartCharging', action,
      });
    }
    const result = await PrepaidPaymentService.startCharging(req.tenant, payment, action);
    if (result.error) {
      throw new AppError({
        errorCode: StatusCodes.CONFLICT,
        message: result.error,
        module: MODULE_NAME, method: 'handleStartCharging', action,
      });
    }
    res.json(await PrepaidPaymentService.buildStatusResponse(req.tenant, result.payment));
    next();
  }

  // Stop requested by the customer (e.g. the car is full). Can be called several times: the current state is returned.
  public static async handleStopCharging(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    let payment = await PrepaidPaymentService.getPaymentOrThrow(req.tenant,
      PrepaidPaymentService.getStringParam(req.params.reference) || PrepaidPaymentService.getStringParam(req.query.Reference), action);
    if (payment.status === PrepaidPaymentStatus.PENDING || payment.status === PrepaidPaymentStatus.FAILED) {
      throw new AppError({
        errorCode: StatusCodes.CONFLICT,
        message: 'The payment has not been confirmed, there is no charging session to stop',
        module: MODULE_NAME, method: 'handleStopCharging', action,
      });
    }
    // Paid but not started yet: the session is cancelled (after any start in progress)
    if (payment.status === PrepaidPaymentStatus.PAID) {
      const startLock = LockingManager.createExclusiveLock(req.tenant.id, LockEntity.TRANSACTION, `prepaid-start-${payment.id}`, 120);
      const locked = await LockingManager.acquire(startLock, 30);
      try {
        payment = await PrepaidPaymentStorage.getPrepaidPayment(req.tenant, payment.id);
        if (payment.status === PrepaidPaymentStatus.PAID) {
          await PrepaidPaymentService.cancelPayment(req.tenant, payment, PrepaidStopReason.USER_STOP);
        }
      } finally {
        if (locked) {
          await LockingManager.release(startLock);
        }
      }
      payment = await PrepaidPaymentStorage.getPrepaidPayment(req.tenant, payment.id);
    }
    let stopError: string = null;
    if (payment.status === PrepaidPaymentStatus.CHARGING) {
      // The stop is recorded even if the Charging Station cannot be reached now: it is retried until the session ends
      const result = await PrepaidPaymentService.requestStop(req.tenant, payment, PrepaidStopReason.USER_STOP, action, true);
      payment = result.payment;
      stopError = result.error;
    }
    res.json({
      ...await PrepaidPaymentService.buildStatusResponse(req.tenant, payment, await PrepaidPaymentService.getGunStatus(req.tenant, payment)),
      stopError,
    });
    next();
  }

  // Data of the receipt of an ended session (completed, or cancelled before it started)
  public static async handleGetReceipt(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    const payment = await PrepaidPaymentService.getPaymentOrThrow(req.tenant, PrepaidPaymentService.getStringParam(req.query.Reference), action);
    if (payment.status === PrepaidPaymentStatus.PENDING || payment.status === PrepaidPaymentStatus.FAILED) {
      throw new AppError({
        errorCode: StatusCodes.CONFLICT,
        message: 'The payment has not been confirmed, there is no receipt',
        module: MODULE_NAME, method: 'handleGetReceipt', action,
      });
    }
    if (payment.status !== PrepaidPaymentStatus.COMPLETED && payment.status !== PrepaidPaymentStatus.CANCELLED) {
      throw new AppError({
        errorCode: StatusCodes.CONFLICT,
        message: 'The receipt is available once the charging session has ended',
        module: MODULE_NAME, method: 'handleGetReceipt', action,
      });
    }
    const transaction = payment.transactionID ? await TransactionStorage.getTransaction(req.tenant, payment.transactionID) : null;
    const startedAt = payment.startedAt ?? transaction?.timestamp ?? null;
    const stoppedAt = transaction?.stop?.timestamp ?? payment.stoppedAt ?? null;
    const receipt: PrepaidReceipt = {
      receiptNumber: payment.reference,
      reference: payment.reference,
      paystackReference: payment.paystackReference ?? payment.reference,
      status: payment.status,
      sessionStatus: PrepaidPaymentService.getSessionStatus(payment, null),
      email: PrepaidPaymentService.maskEmail(payment.email),
      paidAt: payment.paidAt ?? null,
      currency: payment.currency,
      chargingStationID: payment.chargingStationID,
      siteName: payment.siteName ?? null,
      connectorID: payment.connectorID,
      gunLabel: `Gun ${Utils.getConnectorLetterFromConnectorID(payment.connectorID)}`,
      connectorType: payment.connectorType ?? null,
      ratePerKWh: payment.ratePerKWh,
      energyPurchasedKWh: payment.energyKWh,
      amountPaid: payment.amount,
      sessionID: payment.transactionID ?? null,
      startedAt,
      stoppedAt,
      durationSeconds: startedAt && stoppedAt ? Math.max(moment(stoppedAt).diff(moment(startedAt), 'seconds'), 0) : 0,
      stopReason: payment.stopReason ?? null,
      meterStartWh: transaction?.meterStart ?? null,
      meterStopWh: transaction?.stop?.meterStop ?? null,
      energyDeliveredKWh: Utils.convertToFloat(new Decimal(payment.energyDeliveredWh || 0).div(1000).toFixed(3)),
      amountUsed: payment.amountUsed ?? 0,
      refundAmount: payment.refundAmount ?? 0,
      refundEnergyKWh: payment.refundEnergyKWh ?? 0,
      refundStatus: payment.refundStatus ?? PrepaidRefundStatus.NOT_NEEDED,
      refundedAt: payment.refundedAt ?? null,
      issuedAt: new Date(),
    };
    res.json(receipt);
    next();
  }

  public static async handlePaystackWebhook(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    let tenant = req.tenant;
    const metadataTenantID = req.body?.data?.metadata?.tenantID as string;
    if (!tenant && metadataTenantID) {
      tenant = await TenantStorage.getTenant(metadataTenantID);
    }
    if (!tenant) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'Unable to resolve tenant for Paystack webhook. Pass TenantID on the webhook URL or include metadata.tenantID',
        module: MODULE_NAME, method: 'handlePaystackWebhook', action,
      });
    }
    req.tenant = tenant;
    const paystack = PaystackClient.getInstance(tenant);
    const signature = (req.headers['x-paystack-signature'] || '') as string;
    if (!paystack.verifyWebhookSignature(req.rawBody, signature)) {
      throw new AppError({
        errorCode: StatusCodes.UNAUTHORIZED,
        message: 'Invalid Paystack webhook signature',
        module: MODULE_NAME, method: 'handlePaystackWebhook', action,
      });
    }
    const event = req.body;
    if (event?.event === 'charge.success') {
      const reference = event?.data?.reference as string;
      const payment = reference ? await PrepaidPaymentStorage.getPrepaidPaymentByReference(tenant, reference) : null;
      if (payment) {
        // The amount and status are always checked with the Paystack API (never trusted from the webhook)
        const paidPayment = await PrepaidPaymentService.verifyAndMarkPaid(tenant, payment, action);
        if (paidPayment.status === PrepaidPaymentStatus.PAID) {
          // Answer Paystack right away: the start can take time
          PrepaidPaymentService.startCharging(tenant, paidPayment, action).catch((error) => {
            Logging.logPromiseError(error, tenant.id);
          });
        }
      } else {
        await paystack.logWebhookIgnored(tenant, `No prepaid payment for reference '${reference}'`, event);
      }
    }
    res.sendStatus(StatusCodes.OK);
    next();
  }

  // ------------------------------------------------------------------------
  // Admin API (authenticated)
  // ------------------------------------------------------------------------
  // Currency of the price (else the default one)
  public static async getPricingCurrency(tenant: Tenant): Promise<string> {
    const pricing = await PrepaidPaymentService.findEnergyRate(tenant);
    return pricing?.currency ?? PrepaidPaymentService.getDefaultCurrency();
  }

  public static async handleGetPricing(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertTenant(req, action);
    const pricing = await PrepaidPaymentService.getEnergyRate(req.tenant, action);
    res.json({ ratePerKWh: pricing.ratePerKWh, currency: pricing.currency });
    next();
  }

  public static async handleAdminGetPricing(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertAdmin(req, action);
    const pricing = await PrepaidPaymentService.findEnergyRate(req.tenant);
    res.json(pricing ?? { ratePerKWh: null, currency: PrepaidPaymentService.getDefaultCurrency(), lastUpdated: null, source: null });
    next();
  }

  // The price is kept in the Pricing settings of the tenant (simple price): the same value as in the Settings > Pricing page
  public static async handleAdminUpdatePricing(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertAdmin(req, action);
    const ratePerKWh = typeof req.body?.ratePerKWh === 'number' ? req.body.ratePerKWh as number :
      Utils.convertToFloat(PrepaidPaymentService.getStringParam(req.body?.ratePerKWh));
    if (!Number.isFinite(ratePerKWh) || ratePerKWh <= 0 || ratePerKWh > MAX_RATE_PER_KWH) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: `ratePerKWh must be a number greater than 0 and lower than ${MAX_RATE_PER_KWH}`,
        module: MODULE_NAME, method: 'handleAdminUpdatePricing', action, user: req.user,
      });
    }
    const existingSetting = await SettingStorage.getSettingByIdentifier(req.tenant, TenantComponents.PRICING);
    const currency = (PrepaidPaymentService.getStringParam(req.body?.currency) ||
      existingSetting?.content?.simple?.currency || PrepaidPaymentService.getDefaultCurrency()).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'currency must be an ISO 4217 code (e.g. NGN)',
        module: MODULE_NAME, method: 'handleAdminUpdatePricing', action, user: req.user,
      });
    }
    const roundedRate = new Decimal(ratePerKWh).toDecimalPlaces(2).toNumber();
    await SettingStorage.saveSettings(req.tenant, {
      id: existingSetting?.id,
      identifier: TenantComponents.PRICING,
      content: {
        ...existingSetting?.content,
        type: PricingSettingsType.SIMPLE,
        simple: { price: roundedRate, currency },
      },
      sensitiveData: existingSetting?.sensitiveData ?? [],
      backupSensitiveData: existingSetting?.backupSensitiveData,
      createdBy: existingSetting?.createdBy ?? { id: req.user.id },
      createdOn: existingSetting?.createdOn ?? new Date(),
      lastChangedBy: { id: req.user.id },
      lastChangedOn: new Date(),
    });
    await Logging.logInfo({
      tenantID: req.tenant.id,
      action, user: req.user,
      module: MODULE_NAME, method: 'handleAdminUpdatePricing',
      message: `Prepaid price set to ${roundedRate} ${currency} per kWh` +
        `${existingSetting?.content?.simple ? ` (was ${existingSetting.content.simple.price} ${existingSetting.content.simple.currency})` : ''}`,
    });
    res.json(await PrepaidPaymentService.findEnergyRate(req.tenant));
    next();
  }

  // Payments of the period (same period filter as the revenue figures), with search, filters, sorting and paging
  public static async handleAdminGetPayments(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertAdmin(req, action);
    res.json(await PrepaidPaymentService.getAdminPayments(req, action));
    next();
  }

  // Same payments as the list (same filters and sorting), all pages, as a CSV file
  public static async handleAdminExportPayments(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertAdmin(req, action);
    // Checks the filters before the file is started (errors are then still sent as JSON)
    const timezone = PrepaidPeriodParams.getPeriodFilter(req, action).timezone;
    await PrepaidPaymentService.getAdminPayments(req, action, true);
    const fileName = `prepaid-payments-${moment.tz(timezone).format('YYYY-MM-DD-HHmm')}.csv`;
    await UtilsService.exportToCSV(req, res, fileName, null,
      async (request: Request) => PrepaidPaymentService.getAdminPayments(request, action),
      (request: Request, data: PrepaidPayment[], writeHeader: boolean) => PrepaidPaymentService.convertPaymentsToCSV(data, writeHeader, timezone));
    // The response has been sent (no next())
  }

  public static async handleAdminGetPayment(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertAdmin(req, action);
    const payment = await PrepaidPaymentService.getPaymentByIDOrThrow(req.tenant, PrepaidPaymentService.getStringParam(req.params.id), action);
    let transaction: Partial<Transaction> = null;
    if (payment.transactionID) {
      const fullTransaction = await TransactionStorage.getTransaction(req.tenant, payment.transactionID);
      if (fullTransaction) {
        transaction = {
          id: fullTransaction.id,
          timestamp: fullTransaction.timestamp,
          meterStart: fullTransaction.meterStart,
          currentTotalConsumptionWh: fullTransaction.currentTotalConsumptionWh,
          currentInstantWatts: fullTransaction.currentInstantWatts,
          stop: fullTransaction.stop,
        };
      }
    }
    res.json({ ...payment, transaction });
    next();
  }

  // The admin has refunded the customer in Paystack
  public static async handleAdminMarkRefunded(action: ServerAction, req: Request, res: Response, next: NextFunction): Promise<void> {
    PrepaidPaymentService.assertAdmin(req, action);
    const payment = await PrepaidPaymentService.getPaymentByIDOrThrow(req.tenant, PrepaidPaymentService.getStringParam(req.params.id), action);
    if (payment.refundStatus !== PrepaidRefundStatus.DUE) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: `Prepaid payment '${payment.reference}' has no refund due (refund status '${payment.refundStatus ?? 'none'}')`,
        module: MODULE_NAME, method: 'handleAdminMarkRefunded', action,
      });
    }
    const updated = await PrepaidPaymentStorage.updatePrepaidPayment(req.tenant, payment.id, {
      refundStatus: PrepaidRefundStatus.REFUNDED,
      refundedAt: new Date(),
      refundedByUserID: req.user.id,
      refundNote: (PrepaidPaymentService.getStringParam(req.body?.note) || '').substring(0, 500) || null,
    });
    await Logging.logInfo({
      tenantID: req.tenant.id,
      action, user: req.user,
      module: MODULE_NAME, method: 'handleAdminMarkRefunded',
      message: `Prepaid payment '${payment.reference}': refund of ${payment.refundAmount} ${payment.currency} has been marked as done`,
    });
    res.json(updated);
    next();
  }

  // ------------------------------------------------------------------------
  // OCPP hooks (must never fail the processing of the Charging Station's messages)
  // ------------------------------------------------------------------------
  // The session of a prepaid payment has started on the Charging Station
  public static async onTransactionStarted(tenant: Tenant, transaction: Transaction): Promise<void> {
    if (!isPrepaidTagID(transaction?.tagID)) {
      return;
    }
    try {
      const payments = await PrepaidPaymentStorage.getPrepaidPayments(tenant, {
        tagIDs: [transaction.tagID],
        chargingStationIDs: [transaction.chargeBoxID],
        statuses: GUN_HOLDING_STATUSES,
        withoutTransaction: true,
      }, Constants.DB_PARAMS_SINGLE_RECORD);
      const payment = payments.result[0];
      if (!payment) {
        return;
      }
      await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id, {
        transactionID: transaction.id,
        status: PrepaidPaymentStatus.CHARGING,
        startedAt: transaction.timestamp ?? new Date(),
      }, { statuses: GUN_HOLDING_STATUSES, withoutTransaction: true });
      await Logging.logInfo({
        tenantID: tenant.id,
        action: ServerAction.PREPAID_PAYMENT_SESSION,
        chargingStationID: transaction.chargeBoxID,
        module: MODULE_NAME, method: 'onTransactionStarted',
        message: `Prepaid payment '${payment.reference}' is linked to the transaction ID '${transaction.id}'`,
      });
    } catch (error) {
      await Logging.logActionExceptionMessage(tenant.id, ServerAction.PREPAID_PAYMENT_SESSION, error as Error);
    }
  }

  // New consumption of a session: stop it when the energy bought has been delivered
  public static async onTransactionConsumption(tenant: Tenant, transaction: Transaction): Promise<void> {
    if (!isPrepaidTagID(transaction?.tagID)) {
      return;
    }
    try {
      const payment = await PrepaidPaymentStorage.getActivePrepaidPaymentByTransactionID(tenant, transaction.id);
      if (!payment) {
        return;
      }
      const energyDeliveredWh = transaction.currentTotalConsumptionWh || 0;
      await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id, { energyDeliveredWh },
        { statuses: [PrepaidPaymentStatus.CHARGING] });
      if (energyDeliveredWh >= PrepaidPaymentService.getPurchasedWh(payment)) {
        await PrepaidPaymentService.requestStop(tenant, payment, PrepaidStopReason.ENERGY_LIMIT_REACHED, ServerAction.PREPAID_PAYMENT_STOP);
      }
    } catch (error) {
      await Logging.logActionExceptionMessage(tenant.id, ServerAction.PREPAID_PAYMENT_STOP, error as Error);
    }
  }

  // The session has ended (stopped by the backend, the customer, the charger or ended after an interruption): settle the payment
  public static async onTransactionStopped(tenant: Tenant, transaction: Transaction): Promise<void> {
    if (!isPrepaidTagID(transaction?.tagID)) {
      return;
    }
    try {
      const payment = await PrepaidPaymentStorage.getActivePrepaidPaymentByTransactionID(tenant, transaction.id);
      if (!payment) {
        return;
      }
      await PrepaidPaymentService.completePayment(tenant, payment, transaction);
    } catch (error) {
      await Logging.logActionExceptionMessage(tenant.id, ServerAction.PREPAID_PAYMENT_SESSION, error as Error);
    }
  }

  // ------------------------------------------------------------------------
  // Monitor (called periodically): start, stop and settle what the events have not done
  // ------------------------------------------------------------------------
  public static async checkPrepaidPayments(tenant: Tenant): Promise<void> {
    const action = ServerAction.PREPAID_PAYMENT_MONITOR;
    const now = Date.now();
    const startTimeoutDate = new Date(now - START_TIMEOUT_MINS * 60 * 1000);
    // Paid but not started
    const paidPayments = await PrepaidPaymentStorage.getPrepaidPayments(tenant,
      { statuses: [PrepaidPaymentStatus.PAID], withoutTransaction: true }, Constants.DB_PARAMS_MAX_LIMIT);
    for (const payment of paidPayments.result) {
      if (payment.paidAt && new Date(payment.paidAt).getTime() <= startTimeoutDate.getTime()) {
        await PrepaidPaymentService.cancelPayment(tenant, payment, PrepaidStopReason.START_TIMEOUT);
      } else if (!payment.lastStartAttemptAt || now - new Date(payment.lastStartAttemptAt).getTime() >= START_RETRY_SECS * 1000) {
        await PrepaidPaymentService.startCharging(tenant, payment, action);
      }
    }
    // Start accepted by the Charging Station but the session never started (e.g. the car has been unplugged)
    const notStartedPayments = await PrepaidPaymentStorage.getPrepaidPayments(tenant, {
      statuses: [PrepaidPaymentStatus.CHARGING], withoutTransaction: true, startRequestedBefore: startTimeoutDate,
    }, Constants.DB_PARAMS_MAX_LIMIT);
    for (const payment of notStartedPayments.result) {
      const transaction = await PrepaidPaymentService.findTransactionOfPayment(tenant, payment);
      if (transaction) {
        await PrepaidPaymentService.onTransactionStarted(tenant, transaction);
      } else {
        await PrepaidPaymentService.cancelPayment(tenant, payment, PrepaidStopReason.START_TIMEOUT);
      }
    }
    // Ongoing sessions
    const chargingPayments = await PrepaidPaymentStorage.getPrepaidPayments(tenant,
      { statuses: [PrepaidPaymentStatus.CHARGING] }, Constants.DB_PARAMS_MAX_LIMIT);
    for (const payment of chargingPayments.result) {
      if (!payment.transactionID) {
        continue;
      }
      const transaction = await TransactionStorage.getTransaction(tenant, payment.transactionID);
      if (!transaction) {
        continue;
      }
      if (transaction.stop) {
        // The end of the session has been missed
        await PrepaidPaymentService.completePayment(tenant, payment, transaction);
      } else if (payment.stopRequestedAt || (transaction.currentTotalConsumptionWh || 0) >= PrepaidPaymentService.getPurchasedWh(payment)) {
        // Stop not executed by the Charging Station yet: requested again (at most every STOP_RETRY_SECS)
        await PrepaidPaymentService.requestStop(tenant, payment,
          (payment.stopReason as PrepaidStopReason) ?? PrepaidStopReason.ENERGY_LIMIT_REACHED, action);
      }
    }
  }

  // ------------------------------------------------------------------------
  // Session
  // ------------------------------------------------------------------------
  private static async startCharging(tenant: Tenant, payment: PrepaidPayment, action: ServerAction): Promise<PrepaidActionResult> {
    // One start at a time (webhook, customer's browser and monitor can start the same payment)
    const startLock = LockingManager.createExclusiveLock(tenant.id, LockEntity.TRANSACTION, `prepaid-start-${payment.id}`, 120);
    if (!(await LockingManager.acquire(startLock))) {
      return { payment, error: 'The charging session is already being started' };
    }
    try {
      payment = await PrepaidPaymentStorage.getPrepaidPayment(tenant, payment.id);
      if (payment.status !== PrepaidPaymentStatus.PAID) {
        return { payment, error: null };
      }
      const chargingStation = await ChargingStationStorage.getChargingStation(tenant, payment.chargingStationID);
      const connector = chargingStation ? Utils.getConnectorFromID(chargingStation, payment.connectorID) : null;
      const unavailableReason = PrepaidPaymentService.getGunUnavailableReason(chargingStation, connector) ??
        await PrepaidPaymentService.getGunHeldByOtherPaymentReason(tenant, payment.chargingStationID, payment.connectorID, payment.id);
      if (unavailableReason) {
        return await PrepaidPaymentService.recordStartFailure(tenant, payment, unavailableReason, action);
      }
      const chargingStationClient = await ChargingStationClientFactory.getChargingStationClient(tenant, chargingStation);
      if (!chargingStationClient) {
        return await PrepaidPaymentService.recordStartFailure(tenant, payment, 'The charging station is not connected', action);
      }
      await PrepaidPaymentService.activatePrepaidTag(tenant, payment, chargingStation);
      let accepted = false;
      try {
        const result = await chargingStationClient.remoteStartTransaction({
          connectorId: payment.connectorID,
          idTag: payment.tagID,
        });
        accepted = result?.status === OCPPRemoteStartStopStatus.ACCEPTED;
      } catch (error) {
        await Logging.logWarning({
          tenantID: tenant.id, action,
          chargingStationID: payment.chargingStationID,
          module: MODULE_NAME, method: 'startCharging',
          message: `Prepaid payment '${payment.reference}': remote start failed: ${(error as Error)?.message}`,
        });
      }
      if (!accepted) {
        await PrepaidPaymentService.deactivatePrepaidTag(tenant, payment.tagID);
        return await PrepaidPaymentService.recordStartFailure(tenant, payment, 'The charging station has not accepted to start the session', action);
      }
      await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id, {
        startRequestedAt: new Date(),
        startAttempts: (payment.startAttempts ?? 0) + 1,
        lastStartAttemptAt: new Date(),
        lastStartError: null,
      });
      // Only if the session has not been linked in the meantime (the Charging Station may report it before answering)
      await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id,
        { status: PrepaidPaymentStatus.CHARGING }, { statuses: [PrepaidPaymentStatus.PAID] });
      await Logging.logInfo({
        tenantID: tenant.id, action,
        chargingStationID: payment.chargingStationID,
        module: MODULE_NAME, method: 'startCharging',
        message: `Prepaid payment '${payment.reference}': remote start accepted on gun '${payment.connectorID}'`,
      });
      return { payment: await PrepaidPaymentStorage.getPrepaidPayment(tenant, payment.id), error: null };
    } finally {
      await LockingManager.release(startLock);
    }
  }

  // The payment stays paid: the start is retried by the monitor (or the customer) until the start timeout
  private static async recordStartFailure(tenant: Tenant, payment: PrepaidPayment, error: string, action: ServerAction): Promise<PrepaidActionResult> {
    const updated = await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id, {
      startAttempts: (payment.startAttempts ?? 0) + 1,
      lastStartAttemptAt: new Date(),
      lastStartError: error,
    });
    await Logging.logWarning({
      tenantID: tenant.id, action,
      chargingStationID: payment.chargingStationID,
      module: MODULE_NAME, method: 'startCharging',
      message: `Prepaid payment '${payment.reference}' cannot be started on gun '${payment.connectorID}': ${error}`,
    });
    return { payment: updated ?? payment, error };
  }

  // Stops the session: the payment is settled when the Charging Station reports the end of the session
  private static async requestStop(tenant: Tenant, payment: PrepaidPayment, reason: PrepaidStopReason, action: ServerAction,
      forceRetry = false): Promise<PrepaidActionResult> {
    const stopLock = LockingManager.createExclusiveLock(tenant.id, LockEntity.TRANSACTION, `prepaid-stop-${payment.id}`, 120);
    if (!(await LockingManager.acquire(stopLock))) {
      return { payment, error: null };
    }
    try {
      payment = await PrepaidPaymentStorage.getPrepaidPayment(tenant, payment.id);
      if (payment.status !== PrepaidPaymentStatus.CHARGING) {
        return { payment, error: null };
      }
      if (!payment.transactionID) {
        const transaction = await PrepaidPaymentService.findTransactionOfPayment(tenant, payment);
        if (transaction) {
          await PrepaidPaymentService.onTransactionStarted(tenant, transaction);
          payment = await PrepaidPaymentStorage.getPrepaidPayment(tenant, payment.id);
        } else {
          // The session has not started yet: nothing to stop, the payment is cancelled
          await PrepaidPaymentService.cancelPayment(tenant, payment, reason);
          return { payment: await PrepaidPaymentStorage.getPrepaidPayment(tenant, payment.id), error: null };
        }
      }
      // Already requested recently
      if (!forceRetry && payment.stopRequestedAt && Date.now() - new Date(payment.stopRequestedAt).getTime() < STOP_RETRY_SECS * 1000) {
        return { payment, error: null };
      }
      payment = await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id, {
        stopRequestedAt: new Date(),
        stopReason: payment.stopReason ?? reason,
      }, { statuses: [PrepaidPaymentStatus.CHARGING] }) ?? payment;
      const chargingStation = await ChargingStationStorage.getChargingStation(tenant, payment.chargingStationID);
      const chargingStationClient = chargingStation ? await ChargingStationClientFactory.getChargingStationClient(tenant, chargingStation) : null;
      let error: string = null;
      if (!chargingStationClient) {
        error = 'The charging station is not connected, the stop will be retried';
      } else {
        try {
          const result = await chargingStationClient.remoteStopTransaction({ transactionId: payment.transactionID });
          if (result?.status !== OCPPRemoteStartStopStatus.ACCEPTED) {
            error = 'The charging station has not accepted to stop the session, the stop will be retried';
          }
        } catch (stopError) {
          error = `The stop has failed (${(stopError as Error)?.message}), it will be retried`;
        }
      }
      const log = {
        tenantID: tenant.id, action,
        chargingStationID: payment.chargingStationID,
        module: MODULE_NAME, method: 'requestStop',
        message: `Prepaid payment '${payment.reference}': stop of transaction ID '${payment.transactionID}' (${reason})${error ? `: ${error}` : ' requested'}`,
        detailedMessages: { energyDeliveredWh: payment.energyDeliveredWh, energyKWh: payment.energyKWh },
      };
      if (error) {
        await Logging.logWarning(log);
      } else {
        await Logging.logInfo(log);
      }
      return { payment, error };
    } finally {
      await LockingManager.release(stopLock);
    }
  }

  private static async completePayment(tenant: Tenant, payment: PrepaidPayment, transaction: Transaction): Promise<void> {
    const energyDeliveredWh = transaction.stop?.totalConsumptionWh ?? transaction.currentTotalConsumptionWh ?? 0;
    const updated = await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id, {
      status: PrepaidPaymentStatus.COMPLETED,
      stoppedAt: transaction.stop?.timestamp ?? new Date(),
      stopReason: payment.stopReason ?? PrepaidStopReason.STOPPED_AT_CHARGER,
      energyDeliveredWh,
      ...PrepaidPaymentService.computeSettlement(payment, energyDeliveredWh),
    }, { statuses: [PrepaidPaymentStatus.CHARGING] });
    if (!updated) {
      return;
    }
    await PrepaidPaymentService.deactivatePrepaidTag(tenant, payment.tagID);
    await Logging.logInfo({
      tenantID: tenant.id,
      action: ServerAction.PREPAID_PAYMENT_SESSION,
      chargingStationID: payment.chargingStationID,
      module: MODULE_NAME, method: 'completePayment',
      message: `Prepaid payment '${payment.reference}' completed: ${Utils.truncTo(energyDeliveredWh / 1000, 3)} kWh delivered of ${payment.energyKWh} kWh` +
        `${updated.refundStatus === PrepaidRefundStatus.DUE ? `, refund due: ${updated.refundAmount} ${payment.currency}` : ''}`,
    });
  }

  // Paid but the session has never started: all the money is due back
  private static async cancelPayment(tenant: Tenant, payment: PrepaidPayment, reason: PrepaidStopReason): Promise<void> {
    const updated = await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id, {
      status: PrepaidPaymentStatus.CANCELLED,
      stoppedAt: new Date(),
      stopReason: reason,
      energyDeliveredWh: 0,
      ...PrepaidPaymentService.computeSettlement(payment, 0),
    }, { statuses: GUN_HOLDING_STATUSES, withoutTransaction: true });
    if (!updated) {
      return;
    }
    // A late start on the Charging Station is refused
    await PrepaidPaymentService.deactivatePrepaidTag(tenant, payment.tagID);
    await Logging.logWarning({
      tenantID: tenant.id,
      action: ServerAction.PREPAID_PAYMENT_SESSION,
      chargingStationID: payment.chargingStationID,
      module: MODULE_NAME, method: 'cancelPayment',
      message: `Prepaid payment '${payment.reference}' cancelled (${reason}${payment.lastStartError ? `, last start error: ${payment.lastStartError}` : ''}): ` +
        `refund due: ${updated.refundAmount} ${payment.currency}`,
    });
  }

  private static computeSettlement(payment: PrepaidPayment, energyDeliveredWh: number): Partial<PrepaidPayment> {
    // A small overrun after the stop is not charged: the customer never pays more than the amount paid
    const energyUsedKWh = Decimal.min(new Decimal(energyDeliveredWh || 0).div(1000), payment.energyKWh);
    const amountUsed = Decimal.min(energyUsedKWh.mul(payment.ratePerKWh).toDecimalPlaces(2), payment.amount);
    const refundAmount = new Decimal(payment.amount).minus(amountUsed).toDecimalPlaces(2);
    return {
      amountUsed: amountUsed.toNumber(),
      refundAmount: refundAmount.toNumber(),
      refundEnergyKWh: new Decimal(payment.energyKWh).minus(energyUsedKWh).toDecimalPlaces(3).toNumber(),
      refundStatus: refundAmount.greaterThan(0) ? PrepaidRefundStatus.DUE : PrepaidRefundStatus.NOT_NEEDED,
    };
  }

  private static async findTransactionOfPayment(tenant: Tenant, payment: PrepaidPayment): Promise<Transaction | null> {
    const transaction = await TransactionStorage.getActiveTransaction(tenant, payment.chargingStationID, payment.connectorID);
    return transaction?.tagID === payment.tagID ? transaction : null;
  }

  // ------------------------------------------------------------------------
  // Payment
  // ------------------------------------------------------------------------
  // Checks the payment with the Paystack API: the payment stays pending until Paystack reports it as successful or failed
  private static async verifyAndMarkPaid(tenant: Tenant, payment: PrepaidPayment, action: ServerAction): Promise<PrepaidPayment> {
    if (payment.status !== PrepaidPaymentStatus.PENDING && payment.status !== PrepaidPaymentStatus.FAILED) {
      return payment;
    }
    const verified = await PaystackClient.getInstance(tenant).verifyTransaction(payment.reference);
    let failureReason: string = null;
    if (verified.status !== 'success') {
      // 'abandoned', 'ongoing', 'pending'...: the customer may still pay
      if (verified.status === 'failed' || verified.status === 'reversed') {
        failureReason = `Paystack status '${verified.status}'${verified.gatewayResponse ? ` (${verified.gatewayResponse})` : ''}`;
      } else {
        return payment;
      }
    } else if (Utils.convertToInt(verified.amount) !== payment.amountKobo ||
        (verified.currency && payment.currency && verified.currency.toUpperCase() !== payment.currency.toUpperCase())) {
      failureReason = `Amount paid ${verified.amount} ${verified.currency} does not match the amount due ${payment.amountKobo} ${payment.currency}`;
    }
    if (failureReason) {
      const failedPayment = await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id,
        { status: PrepaidPaymentStatus.FAILED, failureReason }, { statuses: [PrepaidPaymentStatus.PENDING, PrepaidPaymentStatus.FAILED] });
      await Logging.logError({
        tenantID: tenant.id, action,
        module: MODULE_NAME, method: 'verifyAndMarkPaid',
        message: `Prepaid payment '${payment.reference}' has failed: ${failureReason}`,
        detailedMessages: { verified: verified.raw },
      });
      return failedPayment ?? await PrepaidPaymentStorage.getPrepaidPayment(tenant, payment.id);
    }
    const paidPayment = await PrepaidPaymentStorage.updatePrepaidPayment(tenant, payment.id, {
      status: PrepaidPaymentStatus.PAID,
      paidAt: verified.paidAt ? new Date(verified.paidAt) : new Date(),
      paystackReference: verified.reference,
      failureReason: null,
    }, { statuses: [PrepaidPaymentStatus.PENDING, PrepaidPaymentStatus.FAILED] });
    if (!paidPayment) {
      // Marked as paid in the meantime (webhook and customer's browser)
      return PrepaidPaymentStorage.getPrepaidPayment(tenant, payment.id);
    }
    await Logging.logInfo({
      tenantID: tenant.id, action,
      module: MODULE_NAME, method: 'verifyAndMarkPaid',
      message: `Prepaid payment '${payment.reference}' marked as paid`,
    });
    return paidPayment;
  }

  // Price per kWh set by the admin (Pricing settings), or the environment fallback, or null when not set
  private static async findEnergyRate(tenant: Tenant): Promise<PrepaidPricing | null> {
    const defaultCurrency = PrepaidPaymentService.getDefaultCurrency();
    const pricingSettings = await SettingStorage.getPricingSettings(tenant);
    if (pricingSettings?.type === PricingSettingsType.SIMPLE && pricingSettings.simple?.price > 0) {
      return {
        ratePerKWh: Utils.convertToFloat(pricingSettings.simple.price),
        currency: pricingSettings.simple.currency || defaultCurrency,
        lastUpdated: pricingSettings.simple.last_updated ?? null,
        source: 'settings',
      };
    }
    const envRate = Utils.convertToFloat(process.env.PREPAID_ENERGY_RATE_PER_KWH);
    if (envRate > 0) {
      return { ratePerKWh: envRate, currency: defaultCurrency, lastUpdated: null, source: 'environment' };
    }
    return null;
  }

  private static async getEnergyRate(tenant: Tenant, action: ServerAction): Promise<PrepaidPricing> {
    const pricing = await PrepaidPaymentService.findEnergyRate(tenant);
    if (!pricing) {
      throw new AppError({
        errorCode: StatusCodes.SERVICE_UNAVAILABLE,
        message: 'The price of the energy has not been set',
        module: MODULE_NAME, method: 'getEnergyRate', action,
      });
    }
    return pricing;
  }

  private static getDefaultCurrency(): string {
    return (process.env.PREPAID_CURRENCY || 'NGN').toUpperCase();
  }

  // ------------------------------------------------------------------------
  // Prepaid user and tags
  // ------------------------------------------------------------------------
  private static async getOrCreatePrepaidUser(tenant: Tenant): Promise<User> {
    const email = PrepaidPaymentService.getPrepaidUserEmail();
    let user = await UserStorage.getUserByEmail(tenant, email);
    if (user) {
      return user;
    }
    const userLock = LockingManager.createExclusiveLock(tenant.id, LockEntity.USER, 'prepaid-user', 60);
    if (!(await LockingManager.acquire(userLock, 30))) {
      throw new AppError({
        errorCode: HTTPError.GENERAL_ERROR,
        message: 'The prepaid user cannot be created, please retry',
        module: MODULE_NAME, method: 'getOrCreatePrepaidUser',
        action: ServerAction.PREPAID_PAYMENT_INITIALIZE,
      });
    }
    try {
      user = await UserStorage.getUserByEmail(tenant, email);
      if (user) {
        return user;
      }
      const newUser = {
        id: null,
        issuer: true,
        name: 'Customers',
        firstName: 'Prepaid',
        email,
        locale: Constants.DEFAULT_LOCALE,
        phone: '',
        mobile: '',
        notificationsActive: false,
        notifications: {
          sendSessionStarted: false,
          sendOptimalChargeReached: false,
          sendEndOfCharge: false,
          sendEndOfSession: false,
          sendUserAccountStatusChanged: false,
          sendNewRegisteredUser: false,
          sendUnknownUserBadged: false,
          sendChargingStationStatusError: false,
          sendChargingStationRegistered: false,
          sendOcpiPatchStatusError: false,
          sendOicpPatchStatusError: false,
          sendUserAccountInactivity: false,
          sendPreparingSessionNotStarted: false,
          sendOfflineChargingStations: false,
          sendBillingSynchronizationFailed: false,
          sendBillingPeriodicOperationFailed: false,
          sendSessionNotStarted: false,
          sendCarCatalogSynchronizationFailed: false,
          sendEndUserErrorNotification: false,
          sendComputeAndApplyChargingProfilesFailed: false,
          sendBillingNewInvoice: false,
          sendAccountVerificationNotification: false,
          sendAdminAccountVerificationNotification: false,
        },
        role: UserRole.BASIC,
        status: UserStatus.ACTIVE,
        technical: true,
        freeAccess: true,
        eulaAcceptedHash: '',
        eulaAcceptedOn: new Date(),
        eulaAcceptedVersion: 0,
        passwordResetHash: null,
        passwordWrongNbrTrials: 0,
        passwordBlockedUntil: null,
      } as User;
      const userID = await UserStorage.saveUser(tenant, newUser);
      await UserStorage.saveUserRole(tenant, userID, UserRole.BASIC);
      await UserStorage.saveUserStatus(tenant, userID, UserStatus.ACTIVE);
      await UserStorage.saveUserPassword(tenant, userID, { password: await Utils.hashPasswordBcrypt(Utils.generatePassword()) });
      // Free access: the session is paid with Paystack, never billed
      await UserStorage.saveUserAdminData(tenant, userID, { technical: true, freeAccess: true });
      await Logging.logInfo({
        tenantID: tenant.id,
        action: ServerAction.PREPAID_PAYMENT_INITIALIZE,
        module: MODULE_NAME, method: 'getOrCreatePrepaidUser',
        message: `Prepaid user '${email}' has been created`,
      });
      return await UserStorage.getUser(tenant, userID);
    } finally {
      await LockingManager.release(userLock);
    }
  }

  private static getPrepaidUserEmail(): string {
    return (process.env.PREPAID_USER_EMAIL || 'prepaid-customers@e-mobility.local').trim().toLowerCase();
  }

  // The tag of the payment is only active while its session can start or is ongoing
  private static async activatePrepaidTag(tenant: Tenant, payment: PrepaidPayment, chargingStation: ChargingStation): Promise<void> {
    const userID = payment.userID ?? (await PrepaidPaymentService.getOrCreatePrepaidUser(tenant)).id;
    let tag: Tag = await TagStorage.getTag(tenant, payment.tagID);
    if (!tag) {
      tag = {
        id: payment.tagID,
        visualID: payment.tagID,
        description: `Prepaid session ${payment.reference}`,
        issuer: true,
        active: true,
        default: false,
        userID,
        createdOn: new Date(),
      };
      await TagStorage.saveTag(tenant, tag);
    } else if (!tag.active || tag.userID !== userID) {
      tag.active = true;
      tag.userID = userID;
      tag.lastChangedOn = new Date();
      await TagStorage.saveTag(tenant, tag);
    }
    // Users can only charge on the sites they are assigned to
    if (chargingStation.siteID) {
      try {
        await SiteStorage.addUsersToSite(tenant, chargingStation.siteID, [userID]);
      } catch (error) {
        // Already assigned
        if ((error as { code?: number })?.code !== 11000) {
          throw error;
        }
      }
    }
  }

  private static async deactivatePrepaidTag(tenant: Tenant, tagID: string): Promise<void> {
    if (!tagID) {
      return;
    }
    const tag = await TagStorage.getTag(tenant, tagID);
    if (tag?.active) {
      tag.active = false;
      tag.lastChangedOn = new Date();
      await TagStorage.saveTag(tenant, tag);
    }
  }

  // ------------------------------------------------------------------------
  // Charging Station
  // ------------------------------------------------------------------------
  private static async buildChargerDetails(tenant: Tenant, chargingStationID: string, action: ServerAction): Promise<PrepaidChargerDetails> {
    const chargingStation = await ChargingStationStorage.getChargingStation(tenant, chargingStationID, {
      withSite: true,
      withSiteArea: true,
    });
    if (!chargingStation) {
      throw new AppError({
        errorCode: StatusCodes.NOT_FOUND,
        message: `Charging Station '${chargingStationID}' does not exist`,
        module: MODULE_NAME, method: 'buildChargerDetails', action,
      });
    }
    const pricing = await PrepaidPaymentService.getEnergyRate(tenant, action);
    let siteName = chargingStation.site?.name;
    if (!siteName && chargingStation.siteID) {
      const site = await SiteStorage.getSite(tenant, chargingStation.siteID);
      siteName = site?.name;
    }
    const guns: PrepaidChargerGun[] = [];
    for (const connector of chargingStation.connectors || []) {
      if (!connector) {
        continue;
      }
      const unavailableReason = PrepaidPaymentService.getGunUnavailableReason(chargingStation, connector) ??
        await PrepaidPaymentService.getGunHeldByOtherPaymentReason(tenant, chargingStation.id, connector.connectorId);
      guns.push({
        connectorID: connector.connectorId,
        label: `Gun ${Utils.getConnectorLetterFromConnectorID(connector.connectorId)}`,
        type: PrepaidPaymentService.mapConnectorType(connector.type),
        powerWatts: connector.power || chargingStation.maximumPower || 0,
        status: connector.status,
        available: !unavailableReason,
        unavailableReason,
      });
    }
    return {
      chargingStationID: chargingStation.id,
      siteID: chargingStation.siteID,
      siteAreaID: chargingStation.siteAreaID,
      siteName: siteName || chargingStation.id,
      online: !chargingStation.inactive,
      maximumPowerWatts: chargingStation.maximumPower,
      ratePerKWh: pricing.ratePerKWh,
      currency: pricing.currency,
      guns,
    };
  }

  // Null when a session can be started on the gun: the charging station is online and the car is plugged in the free gun
  private static getGunUnavailableReason(chargingStation: ChargingStation, connector: Connector): string | null {
    if (!chargingStation || chargingStation.inactive) {
      return 'The charging station is offline';
    }
    if (!connector) {
      return 'The gun does not exist';
    }
    if (connector.currentTransactionID) {
      return 'The gun is already in use';
    }
    if (STARTABLE_CONNECTOR_STATUSES.includes(connector.status)) {
      return null;
    }
    switch (connector.status) {
      case ChargePointStatus.AVAILABLE:
        return 'Plug your car into the gun first';
      case ChargePointStatus.CHARGING:
      case ChargePointStatus.SUSPENDED_EV:
      case ChargePointStatus.SUSPENDED_EVSE:
      case ChargePointStatus.OCCUPIED:
      case ChargePointStatus.RESERVED:
        return 'The gun is already in use';
      case ChargePointStatus.FAULTED:
      case ChargePointStatus.UNAVAILABLE:
        return 'The gun is out of service';
      default:
        return 'The gun is not ready';
    }
  }

  // A paid session that has not started yet holds the gun
  private static async getGunHeldByOtherPaymentReason(tenant: Tenant, chargingStationID: string, connectorID: number,
      excludedPaymentID?: string): Promise<string | null> {
    const payments = await PrepaidPaymentStorage.getPrepaidPayments(tenant, {
      chargingStationIDs: [chargingStationID],
      connectorIDs: [connectorID],
      statuses: GUN_HOLDING_STATUSES,
    }, Constants.DB_PARAMS_MAX_LIMIT, ['id']);
    return payments.result.some((payment) => payment.id !== excludedPaymentID) ? 'The gun is already in use' : null;
  }

  private static mapConnectorType(type: ConnectorType): string {
    switch (type) {
      case ConnectorType.TYPE_2:
        return 'Type2';
      case ConnectorType.COMBO_CCS:
        return 'CCS2';
      case ConnectorType.CHADEMO:
        return 'CHAdeMO';
      case ConnectorType.TYPE_1:
        return 'Type1';
      case ConnectorType.TYPE_1_CCS:
        return 'CCS1';
      case ConnectorType.TYPE_3C:
        return 'Type3C';
      case ConnectorType.DOMESTIC:
        return 'Domestic';
      default:
        return type || 'Unknown';
    }
  }

  // ------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------
  private static getPurchasedWh(payment: PrepaidPayment): number {
    return new Decimal(payment.energyKWh).mul(1000).toNumber();
  }

  // gunStatus: current status of the gun of the payment, when known (used to tell a suspended session)
  private static async buildStatusResponse(tenant: Tenant, payment: PrepaidPayment, gunStatus: string = null): Promise<PrepaidPaymentStatusResponse> {
    let energyDeliveredWh = payment.energyDeliveredWh || 0;
    let currentPowerKW = 0;
    let elapsedSeconds = 0;
    const ended = payment.status === PrepaidPaymentStatus.COMPLETED || payment.status === PrepaidPaymentStatus.CANCELLED;
    if (payment.transactionID) {
      const transaction = await TransactionStorage.getTransaction(tenant, payment.transactionID);
      if (transaction) {
        if (!ended) {
          energyDeliveredWh = transaction.currentTotalConsumptionWh || energyDeliveredWh;
          currentPowerKW = Utils.convertToFloat(new Decimal(transaction.currentInstantWatts || 0).div(1000).toFixed(1));
        }
        const start = moment(transaction.timestamp ?? payment.startedAt);
        const end = transaction.stop?.timestamp ? moment(transaction.stop.timestamp) : (payment.stoppedAt ? moment(payment.stoppedAt) : moment());
        elapsedSeconds = Math.max(end.diff(start, 'seconds'), 0);
      }
    }
    const energyDeliveredKWh = Utils.convertToFloat(new Decimal(energyDeliveredWh).div(1000).toFixed(3));
    const energyPurchasedKWh = payment.energyKWh;
    const percentDelivered = energyPurchasedKWh > 0 ?
      Utils.convertToFloat(new Decimal(energyDeliveredKWh).div(energyPurchasedKWh).mul(100).toFixed(1)) : 0;
    const energyRemainingKWh = Decimal.max(new Decimal(energyPurchasedKWh).minus(energyDeliveredKWh), 0).toDecimalPlaces(3).toNumber();
    // Estimated with the current power (unknown while the car does not draw power)
    let estimatedRemainingSeconds: number = null;
    let estimatedCompletionAt: Date = null;
    if (payment.status === PrepaidPaymentStatus.CHARGING && payment.transactionID && currentPowerKW > 0) {
      estimatedRemainingSeconds = Utils.convertToInt(new Decimal(energyRemainingKWh).div(currentPowerKW).mul(3600).toDecimalPlaces(0).toNumber());
      estimatedCompletionAt = new Date(Date.now() + estimatedRemainingSeconds * 1000);
    }
    // Cost of the energy delivered so far (never more than the amount paid)
    const currentCost = ended && !Utils.isNullOrUndefined(payment.amountUsed) ? payment.amountUsed :
      Decimal.min(new Decimal(Math.min(energyDeliveredKWh, energyPurchasedKWh)).mul(payment.ratePerKWh).toDecimalPlaces(2), payment.amount).toNumber();
    return {
      id: payment.id,
      reference: payment.reference,
      status: payment.status,
      paymentStatus: PrepaidPaymentService.getPaymentStepStatus(payment),
      sessionStatus: PrepaidPaymentService.getSessionStatus(payment, gunStatus),
      gunStatus,
      failureReason: payment.status === PrepaidPaymentStatus.FAILED ? payment.failureReason : null,
      email: PrepaidPaymentService.maskEmail(payment.email),
      chargingStationID: payment.chargingStationID,
      connectorID: payment.connectorID,
      siteName: payment.siteName,
      connectorType: payment.connectorType,
      connectorPowerWatts: payment.connectorPowerWatts,
      energyKWh: payment.energyKWh,
      ratePerKWh: payment.ratePerKWh,
      currency: payment.currency,
      amount: payment.amount,
      paidAt: payment.paidAt,
      startedAt: payment.startedAt,
      stoppedAt: payment.stoppedAt,
      transactionID: payment.transactionID,
      transactionStarted: !!payment.transactionID,
      lastStartError: payment.status === PrepaidPaymentStatus.PAID ? payment.lastStartError : null,
      energyDeliveredKWh,
      energyPurchasedKWh,
      energyRemainingKWh,
      percentDelivered: Math.min(percentDelivered, 100),
      currentPowerKW,
      currentCost,
      elapsedSeconds,
      estimatedRemainingSeconds,
      estimatedCompletionAt,
      stopReason: payment.stopReason,
      amountUsed: payment.amountUsed,
      refundAmount: payment.refundAmount,
      refundStatus: payment.refundStatus,
    };
  }

  // Paystack sends the customer back to this URL after the payment: only the web app (same origin as PAYSTACK_CALLBACK_URL) is allowed
  private static getCallbackURL(requestedURL: string | null, action: ServerAction): string | null {
    const configuredURL = process.env.PAYSTACK_CALLBACK_URL || null;
    if (!requestedURL) {
      return configuredURL;
    }
    let requestedOrigin: string;
    try {
      requestedOrigin = new URL(requestedURL).origin;
    } catch (error) {
      requestedOrigin = null;
    }
    let allowedOrigin: string;
    try {
      allowedOrigin = configuredURL ? new URL(configuredURL).origin : null;
    } catch (error) {
      allowedOrigin = null;
    }
    if (!requestedOrigin || !allowedOrigin || requestedOrigin !== allowedOrigin) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'callbackURL must be a page of the charging web app',
        module: MODULE_NAME, method: 'getCallbackURL', action,
      });
    }
    return requestedURL;
  }

  // The confirmation page is polled: Paystack is asked at most every PAYSTACK_VERIFY_MIN_INTERVAL_MILLIS for a payment
  private static canVerifyWithPaystackNow(tenant: Tenant, payment: PrepaidPayment): boolean {
    const now = Date.now();
    const key = `${tenant.id}~${payment.id}`;
    const lastVerification = PrepaidPaymentService.lastPaystackVerifications.get(key);
    if (lastVerification && now - lastVerification < PAYSTACK_VERIFY_MIN_INTERVAL_MILLIS) {
      return false;
    }
    if (PrepaidPaymentService.lastPaystackVerifications.size > 10000) {
      PrepaidPaymentService.lastPaystackVerifications.clear();
    }
    PrepaidPaymentService.lastPaystackVerifications.set(key, now);
    return true;
  }

  private static async getGunStatus(tenant: Tenant, payment: PrepaidPayment): Promise<string | null> {
    const chargingStation = await ChargingStationStorage.getChargingStation(tenant, payment.chargingStationID);
    const connector = chargingStation ? Utils.getConnectorFromID(chargingStation, payment.connectorID) : null;
    return connector?.status ?? null;
  }

  // Status of the charging session for the web app
  private static getSessionStatus(payment: PrepaidPayment, gunStatus: string): PrepaidSessionStatus {
    switch (payment.status) {
      case PrepaidPaymentStatus.PENDING:
        return PrepaidSessionStatus.PAYMENT_PENDING;
      case PrepaidPaymentStatus.FAILED:
        return PrepaidSessionStatus.PAYMENT_FAILED;
      case PrepaidPaymentStatus.PAID:
        return PrepaidSessionStatus.STARTING;
      case PrepaidPaymentStatus.COMPLETED:
        return PrepaidSessionStatus.COMPLETED;
      case PrepaidPaymentStatus.CANCELLED:
        return PrepaidSessionStatus.CANCELLED;
    }
    // Charging
    if (!payment.transactionID) {
      return PrepaidSessionStatus.STARTING;
    }
    if (payment.stopRequestedAt) {
      return PrepaidSessionStatus.STOPPING;
    }
    if (gunStatus === ChargePointStatus.SUSPENDED_EV || gunStatus === ChargePointStatus.SUSPENDED_EVSE) {
      return PrepaidSessionStatus.SUSPENDED;
    }
    return PrepaidSessionStatus.CHARGING;
  }

  // Status of the payment for the web app
  private static getPaymentStepStatus(payment: PrepaidPayment): 'pending' | 'success' | 'failed' {
    switch (payment.status) {
      case PrepaidPaymentStatus.PENDING:
        return 'pending';
      case PrepaidPaymentStatus.FAILED:
        return 'failed';
      default:
        return 'success';
    }
  }

  private static maskEmail(email: string): string {
    if (!email) {
      return email;
    }
    const [name, domain] = email.split('@');
    return `${name.substring(0, 1)}***@${domain ?? ''}`;
  }

  private static assertTenant(req: Request, action: ServerAction): void {
    if (!req.tenant) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'Tenant is mandatory. Pass TenantID or Subdomain on the request',
        module: MODULE_NAME, method: 'assertTenant', action,
      });
    }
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

  private static async getPaymentOrThrow(tenant: Tenant, reference: string, action: ServerAction): Promise<PrepaidPayment> {
    if (!reference) {
      throw new AppError({
        errorCode: StatusCodes.BAD_REQUEST,
        message: 'Payment reference is mandatory',
        module: MODULE_NAME, method: 'getPaymentOrThrow', action,
      });
    }
    const payment = await PrepaidPaymentStorage.getPrepaidPaymentByReference(tenant, reference);
    if (!payment) {
      throw new AppError({
        errorCode: StatusCodes.NOT_FOUND,
        message: `Prepaid payment '${reference}' does not exist`,
        module: MODULE_NAME, method: 'getPaymentOrThrow', action,
      });
    }
    return payment;
  }

  private static async getPaymentByIDOrThrow(tenant: Tenant, id: string, action: ServerAction): Promise<PrepaidPayment> {
    const payment = id && /^[0-9a-fA-F]{24}$/.test(id) ? await PrepaidPaymentStorage.getPrepaidPayment(tenant, id) : null;
    if (!payment) {
      throw new AppError({
        errorCode: StatusCodes.NOT_FOUND,
        message: `Prepaid payment '${id}' does not exist`,
        module: MODULE_NAME, method: 'getPaymentByIDOrThrow', action,
      });
    }
    return payment;
  }

  // Query and body values are strings (never objects: they are used in database queries)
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
    const stringValue = PrepaidPaymentService.getStringParam(value);
    return stringValue ? stringValue.split('|').map((item) => item.trim()).filter((item) => item) : [];
  }

  private static async getAdminPayments(req: Request, action: ServerAction, onlyRecordCount = false): Promise<DataResult<PrepaidPayment>> {
    const query = req.query;
    const period = PrepaidPeriodParams.getPeriodFilter(req, action);
    const statuses = PrepaidPaymentService.getEnumListParam(query.Status, Object.values(PrepaidPaymentStatus), 'Status', action);
    const refundStatuses = PrepaidPaymentService.getEnumListParam(query.RefundStatus, Object.values(PrepaidRefundStatus), 'RefundStatus', action);
    const connectorIDs = PrepaidPaymentService.getListParam(query.ConnectorID).map((connectorID) => {
      const value = Utils.convertToInt(connectorID);
      if (!(value > 0) || String(value) !== connectorID) {
        PrepaidPeriodParams.throwBadRequest(`ConnectorID '${connectorID}' is not valid`, action);
      }
      return value;
    });
    return PrepaidPaymentStorage.getPrepaidPayments(req.tenant, {
      search: PrepaidPaymentService.getStringParam(query.Search)?.trim() || null,
      statuses,
      refundStatuses,
      chargingStationIDs: period.chargingStationIDs,
      connectorIDs,
      dateFrom: period.dateFrom,
      dateTo: period.dateTo,
      timeFrom: period.timeFrom,
      timeTo: period.timeTo,
      timezone: period.timezone,
    }, {
      limit: Utils.convertToInt(PrepaidPaymentService.getStringParam(query.Limit)) || Constants.DB_RECORD_COUNT_DEFAULT,
      skip: Utils.convertToInt(PrepaidPaymentService.getStringParam(query.Skip)) || 0,
      sort: PrepaidPaymentService.getSortParam(query.SortFields),
      onlyRecordCount: onlyRecordCount || Utils.convertToBoolean(PrepaidPaymentService.getStringParam(query.OnlyRecordCount)),
    });
  }

  private static convertPaymentsToCSV(payments: PrepaidPayment[], writeHeader: boolean, timezone: string): string {
    const date = (value: Date) => (value ? moment.tz(value, timezone).format('YYYY-MM-DD HH:mm:ss') : null);
    const headers = writeHeader ? [
      'Reference', `Created On (${timezone})`, `Paid At (${timezone})`, 'Status', 'Email', 'Charging Station', 'Site', 'Gun', 'Connector ID', 'Connector Type',
      'Energy Purchased (kWh)', 'Rate per kWh', 'Currency', 'Amount Paid', 'Energy Delivered (kWh)', 'Amount Used',
      'Refund Amount', 'Refund Energy (kWh)', 'Refund Status', `Refunded At (${timezone})`, 'Refund Note',
      'Session ID', `Started At (${timezone})`, `Stopped At (${timezone})`, 'Duration (min)', 'Stop Reason', 'Failure Reason', 'Paystack Reference',
    ].join(Constants.CSV_SEPARATOR) : null;
    const rows = payments.map((payment) => {
      const durationMins = payment.startedAt && payment.stoppedAt ?
        Utils.roundTo(Math.max(moment(payment.stoppedAt).diff(moment(payment.startedAt), 'seconds'), 0) / 60, 1) : null;
      return [
        payment.reference,
        date(payment.createdOn),
        date(payment.paidAt),
        payment.status,
        payment.email,
        payment.chargingStationID,
        payment.siteName,
        payment.connectorID ? Utils.getConnectorLetterFromConnectorID(payment.connectorID) : null,
        payment.connectorID,
        payment.connectorType,
        payment.energyKWh,
        payment.ratePerKWh,
        payment.currency,
        payment.amount,
        Utils.roundTo((payment.energyDeliveredWh || 0) / 1000, 3),
        payment.amountUsed,
        payment.refundAmount,
        payment.refundEnergyKWh,
        payment.refundStatus,
        date(payment.refundedAt),
        payment.refundNote,
        payment.transactionID,
        date(payment.startedAt),
        date(payment.stoppedAt),
        durationMins,
        payment.stopReason,
        payment.failureReason,
        payment.paystackReference ?? payment.reference,
      ].map((value) => Utils.escapeCsvValue(value ?? '')).join(Constants.CSV_SEPARATOR);
    }).join(Constants.CR_LF);
    if (headers === null) {
      return rows ? Constants.CR_LF + rows : '';
    }
    return rows ? [headers, rows].join(Constants.CR_LF) : headers;
  }

  // Values separated by '|', all of them known (an unknown value is refused rather than ignored)
  private static getEnumListParam<T extends string>(value: unknown, allowedValues: T[], name: string, action: ServerAction): T[] {
    const values = PrepaidPaymentService.getListParam(value);
    const unknownValues = values.filter((item) => !allowedValues.includes(item as T));
    if (unknownValues.length > 0) {
      PrepaidPeriodParams.throwBadRequest(`${name} '${unknownValues.join('|')}' is not valid (expected ${allowedValues.join(', ')})`, action);
    }
    return values as T[];
  }

  // 'createdOn' or '-createdOn' (descending), several fields separated by '|'
  private static getSortParam(value: unknown): Record<string, number> {
    const sort: Record<string, number> = {};
    for (const field of PrepaidPaymentService.getListParam(value)) {
      const descending = field.startsWith('-');
      const fieldName = descending ? field.substring(1) : field;
      if (ADMIN_SORT_FIELDS.has(fieldName)) {
        sort[fieldName] = descending ? -1 : 1;
      }
    }
    return Utils.isEmptyJSon(sort) ? { createdOn: -1 } : sort;
  }
}
