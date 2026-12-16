import Constants from '../../utils/Constants';
import { LockEntity } from '../../types/Locking';
import LockingManager from '../../locking/LockingManager';
import Logging from '../../utils/Logging';
import PrepaidPaymentService from '../../server/rest/v1/service/PrepaidPaymentService';
import { ServerAction } from '../../types/Server';
import TenantStorage from '../../storage/mongodb/TenantStorage';

const MODULE_NAME = 'PrepaidPaymentMonitor';
const CHECK_INTERVAL_MILLIS = 60 * 1000;

// Runs in the process connected to the Charging Stations (remote start / stop): retries the starts of the paid sessions,
// cancels the ones that never started, requests again the stops not executed and settles the sessions whose end has been missed
export default class PrepaidPaymentMonitor {
  private static interval: NodeJS.Timeout = null;
  private static running = false;

  public static start(): void {
    if (PrepaidPaymentMonitor.interval) {
      return;
    }
    PrepaidPaymentMonitor.interval = setInterval(() => {
      void PrepaidPaymentMonitor.checkAllTenants();
    }, CHECK_INTERVAL_MILLIS);
    PrepaidPaymentMonitor.interval.unref?.();
  }

  public static stop(): void {
    if (PrepaidPaymentMonitor.interval) {
      clearInterval(PrepaidPaymentMonitor.interval);
      PrepaidPaymentMonitor.interval = null;
    }
  }

  private static async checkAllTenants(): Promise<void> {
    if (PrepaidPaymentMonitor.running) {
      return;
    }
    PrepaidPaymentMonitor.running = true;
    try {
      const tenants = await TenantStorage.getTenants({}, Constants.DB_PARAMS_MAX_LIMIT, ['id', 'subdomain']);
      for (const tenant of tenants.result) {
        // Only one server instance checks a tenant at a time
        const lock = LockingManager.createExclusiveLock(tenant.id, LockEntity.TRANSACTION, 'prepaid-payment-monitor', 120);
        if (!(await LockingManager.acquire(lock))) {
          continue;
        }
        try {
          await PrepaidPaymentService.checkPrepaidPayments(tenant);
        } catch (error) {
          await Logging.logActionExceptionMessage(tenant.id, ServerAction.PREPAID_PAYMENT_MONITOR, error as Error);
        } finally {
          await LockingManager.release(lock);
        }
      }
    } catch (error) {
      await Logging.logError({
        tenantID: Constants.DEFAULT_TENANT_ID,
        action: ServerAction.PREPAID_PAYMENT_MONITOR,
        module: MODULE_NAME, method: 'checkAllTenants',
        message: `Prepaid payments cannot be checked: ${(error as Error)?.message}`,
      });
    } finally {
      PrepaidPaymentMonitor.running = false;
    }
  }
}
