import { RESTServerRoute, ServerAction } from '../../../../../types/Server';
import express, { NextFunction, Request, Response } from 'express';

import PrepaidPaymentService from '../../service/PrepaidPaymentService';
import PrepaidRevenueService from '../../service/PrepaidRevenueService';
import RouterUtils from '../../../../../utils/RouterUtils';

// Admin API of the prepaid payments (authenticated). The customer's API is public and lives in the UtilRouter.
export default class PrepaidPaymentRouter {
  private router: express.Router;

  public constructor() {
    this.router = express.Router();
  }

  public buildRoutes(): express.Router {
    this.buildRouteGetPricing();
    this.buildRouteUpdatePricing();
    this.buildRouteGetPayments();
    // Before 'prepaid/payments/:id', which would take 'export' for a payment ID
    this.buildRouteExportPayments();
    this.buildRouteGetPayment();
    this.buildRouteMarkRefunded();
    this.buildRouteRevenueSummary();
    this.buildRouteMonthlyRevenue();
    this.buildRouteRevenueByChargingStation();
    this.buildRouteChargingStationsRevenue();
    return this.router;
  }

  private buildRouteGetPricing(): void {
    this.router.get(`/${RESTServerRoute.REST_PREPAID_PRICING}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidPaymentService.handleAdminGetPricing.bind(this), ServerAction.PREPAID_PRICING_ADMIN_GET, req, res, next);
    });
  }

  private buildRouteUpdatePricing(): void {
    this.router.put(`/${RESTServerRoute.REST_PREPAID_PRICING}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidPaymentService.handleAdminUpdatePricing.bind(this), ServerAction.PREPAID_PRICING_ADMIN_UPDATE, req, res, next);
    });
  }

  private buildRouteGetPayments(): void {
    this.router.get(`/${RESTServerRoute.REST_PREPAID_ADMIN_PAYMENTS}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidPaymentService.handleAdminGetPayments.bind(this), ServerAction.PREPAID_PAYMENTS_ADMIN_LIST, req, res, next);
    });
  }

  private buildRouteExportPayments(): void {
    this.router.get(`/${RESTServerRoute.REST_PREPAID_ADMIN_PAYMENTS_EXPORT}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidPaymentService.handleAdminExportPayments.bind(this), ServerAction.PREPAID_PAYMENTS_ADMIN_EXPORT, req, res, next);
    });
  }

  private buildRouteGetPayment(): void {
    this.router.get(`/${RESTServerRoute.REST_PREPAID_ADMIN_PAYMENT}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidPaymentService.handleAdminGetPayment.bind(this), ServerAction.PREPAID_PAYMENT_ADMIN_GET, req, res, next);
    });
  }

  private buildRouteMarkRefunded(): void {
    this.router.put(`/${RESTServerRoute.REST_PREPAID_ADMIN_PAYMENT_REFUND}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidPaymentService.handleAdminMarkRefunded.bind(this), ServerAction.PREPAID_PAYMENT_ADMIN_REFUND, req, res, next);
    });
  }

  private buildRouteRevenueSummary(): void {
    this.router.get(`/${RESTServerRoute.REST_PREPAID_REVENUE_SUMMARY}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidRevenueService.handleGetRevenueSummary.bind(this), ServerAction.PREPAID_REVENUE_SUMMARY, req, res, next);
    });
  }

  private buildRouteMonthlyRevenue(): void {
    this.router.get(`/${RESTServerRoute.REST_PREPAID_REVENUE_MONTHLY}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidRevenueService.handleGetMonthlyRevenue.bind(this), ServerAction.PREPAID_REVENUE_MONTHLY, req, res, next);
    });
  }

  private buildRouteRevenueByChargingStation(): void {
    this.router.get(`/${RESTServerRoute.REST_PREPAID_REVENUE_BY_CHARGING_STATION}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidRevenueService.handleGetRevenueByChargingStation.bind(this), ServerAction.PREPAID_REVENUE_BY_CHARGING_STATION, req, res, next);
    });
  }

  private buildRouteChargingStationsRevenue(): void {
    this.router.get(`/${RESTServerRoute.REST_PREPAID_REVENUE_CHARGING_STATIONS}`, (req: Request, res: Response, next: NextFunction) => {
      void RouterUtils.handleRestServerAction(
        PrepaidRevenueService.handleGetChargingStationsRevenue.bind(this), ServerAction.PREPAID_REVENUE_CHARGING_STATIONS, req, res, next);
    });
  }
}
