import { ConnectorType, CurrentType, Voltage } from '../../types/ChargingStation';
import VirtualChargingStation, { VirtualChargingStationConfig } from './VirtualChargingStation';

import { CentralSystemImplementation } from '../../types/configuration/CentralSystemConfiguration';
import ChargingStationStorage from '../../storage/mongodb/ChargingStationStorage';
import Company from '../../types/Company';
import CompanyStorage from '../../storage/mongodb/CompanyStorage';
import Configuration from '../../utils/Configuration';
import Constants from '../../utils/Constants';
import DatabaseUtils from '../../storage/mongodb/DatabaseUtils';
import Logging from '../../utils/Logging';
import { OCPP201_URL_PATH } from '../../server/ocpp201/types/Ocpp201Types';
import RegistrationTokenStorage from '../../storage/mongodb/RegistrationTokenStorage';
import { ServerAction } from '../../types/Server';
import Site from '../../types/Site';
import SiteArea from '../../types/SiteArea';
import SiteAreaStorage from '../../storage/mongodb/SiteAreaStorage';
import SiteStorage from '../../storage/mongodb/SiteStorage';
import Tenant, { TenantComponents } from '../../types/Tenant';
import TenantStorage from '../../storage/mongodb/TenantStorage';
import TransactionStorage from '../../storage/mongodb/TransactionStorage';
import Utils from '../../utils/Utils';
import moment from 'moment';

const MODULE_NAME = 'VirtualChargingStationManager';
const DEFAULT_CHARGING_STATION_ID = 'VIRTUAL-PREPAID-01';
// Created for the station when no Site Area is given (Organization component active)
const DEFAULT_COMPANY_NAME = 'Virtual Test Company';
const DEFAULT_SITE_NAME = 'Virtual Test Site';
const DEFAULT_SITE_AREA_NAME = 'Virtual Test Site Area';

// Runs the virtual charging station of the test tenant in the process that runs the OCPP servers (VIRTUAL_CHARGER_* settings).
// The station connects to the OCPP 2.0.1 server over a real WebSocket: the server handles it like any other one.
// After a restart, the sessions left open are ended by the server itself (GetTransactionStatus reconciliation after the boot).
export default class VirtualChargingStationManager {
  private static station: VirtualChargingStation = null;

  public static async start(): Promise<void> {
    if (!Utils.convertToBoolean(process.env.VIRTUAL_CHARGER_ENABLED) || VirtualChargingStationManager.station) {
      return;
    }
    const tenantID = process.env.VIRTUAL_CHARGER_TENANT_ID;
    const chargingStationID = process.env.VIRTUAL_CHARGER_ID || DEFAULT_CHARGING_STATION_ID;
    try {
      if (!tenantID || !DatabaseUtils.isObjectID(tenantID)) {
        throw new Error('VIRTUAL_CHARGER_TENANT_ID must be the ID of the test tenant');
      }
      const tenant = await TenantStorage.getTenant(tenantID);
      if (!tenant) {
        throw new Error(`Tenant '${tenantID}' does not exist`);
      }
      const baseURL = VirtualChargingStationManager.getBaseURL();
      const tokenID = await VirtualChargingStationManager.getRegistrationTokenID(tenant, chargingStationID);
      const config = VirtualChargingStationManager.buildConfig(`${baseURL}/${tenant.id}/${tokenID}/${chargingStationID}`, chargingStationID);
      const station = new VirtualChargingStation(config, {
        getInitialMeterWh: async (evseId) => VirtualChargingStationManager.getLastMeterWh(tenant, chargingStationID, evseId),
        // Never blocks the boot: the station stays online
        onBooted: async () => VirtualChargingStationManager.configureChargingStation(tenant, config).catch((error: Error) =>
          VirtualChargingStationManager.log(tenant, 'error', `Virtual charging station '${chargingStationID}' not configured: ${error.message}`)),
        log: (level, message) => VirtualChargingStationManager.log(tenant, level, message),
      });
      VirtualChargingStationManager.station = station;
      station.start();
      VirtualChargingStationManager.log(tenant, 'info',
        `Virtual OCPP 2.0.1 charging station '${chargingStationID}' started (${config.numberOfEvses} guns, ${config.evseMaxPowerWatts / 1000} kW each)`);
    } catch (error) {
      VirtualChargingStationManager.log(null, 'error', `Virtual charging station '${chargingStationID}' not started: ${(error as Error).message}`);
    }
  }

  public static stop(): void {
    VirtualChargingStationManager.station?.stop();
    VirtualChargingStationManager.station = null;
  }

  // ------------------------------------------------------------------------
  // Settings
  // ------------------------------------------------------------------------
  public static buildConfig(url: string, chargingStationID: string): VirtualChargingStationConfig {
    const envNumber = (name: string, defaultValue: number, min: number) => {
      const value = Utils.convertToFloat(process.env[name]);
      return value >= min ? value : defaultValue;
    };
    return {
      url,
      chargingStationID,
      vendor: 'Virtual',
      model: 'Prepaid Simulator',
      serialNumber: chargingStationID,
      firmwareVersion: '1.0.0',
      numberOfEvses: Math.round(envNumber('VIRTUAL_CHARGER_CONNECTORS', 2, 1)),
      evseMaxPowerWatts: envNumber('VIRTUAL_CHARGER_CONNECTOR_POWER_KW', 80, 1) * 1000,
      stationMaxPowerWatts: envNumber('VIRTUAL_CHARGER_STATION_POWER_KW', 160, 1) * 1000,
      voltage: 400,
      batteryCapacityWh: envNumber('VIRTUAL_CHARGER_BATTERY_KWH', 60, 1) * 1000,
      initialStateOfChargePercent: Math.min(envNumber('VIRTUAL_CHARGER_INITIAL_SOC', 20, 0), 99),
      heartbeatIntervalSecs: 60,
      meterValueIntervalSecs: Math.round(envNumber('VIRTUAL_CHARGER_METER_INTERVAL_SECS', 10, 1)),
      speedFactor: envNumber('VIRTUAL_CHARGER_SPEED', 1, 0.01),
      carLeaveDelaySecs: 15,
      nextCarDelaySecs: 5,
      commandDelayMillis: 1000,
      reconnectDelaySecs: 10,
      requestTimeoutSecs: 60,
    };
  }

  // The OCPP 2.0.1 server of this process (the station connects to it directly, not through the public gateway)
  private static getBaseURL(): string {
    if (process.env.VIRTUAL_CHARGER_URL) {
      return process.env.VIRTUAL_CHARGER_URL.replace(/\/+$/, '');
    }
    const ocpp201ServerConfig = Configuration.getCentralSystemsConfig()?.find(
      (centralSystemConfig) => centralSystemConfig.implementation === CentralSystemImplementation.OCPP201);
    if (!ocpp201ServerConfig) {
      throw new Error('No OCPP 2.0.1 server is configured (CentralSystems) and VIRTUAL_CHARGER_URL is not set');
    }
    return `ws://127.0.0.1:${ocpp201ServerConfig.port}/${OCPP201_URL_PATH}`;
  }

  // The token of the station once it exists, else a token created for it (assigned to VIRTUAL_CHARGER_SITE_AREA_ID)
  private static async getRegistrationTokenID(tenant: Tenant, chargingStationID: string): Promise<string> {
    if (process.env.VIRTUAL_CHARGER_TOKEN_ID) {
      return process.env.VIRTUAL_CHARGER_TOKEN_ID;
    }
    const chargingStation = await ChargingStationStorage.getChargingStation(tenant, chargingStationID, { includeDeleted: true });
    if (chargingStation?.deleted) {
      throw new Error(`Charging Station '${chargingStationID}' has been deleted: restore it or use another VIRTUAL_CHARGER_ID`);
    }
    if (chargingStation?.tokenID && DatabaseUtils.isObjectID(chargingStation.tokenID)) {
      return chargingStation.tokenID;
    }
    const siteAreaID = await VirtualChargingStationManager.getSiteAreaID(tenant, null);
    return RegistrationTokenStorage.saveRegistrationToken(tenant, {
      description: `Virtual charging station '${chargingStationID}' (tests)`,
      expirationDate: moment().add(10, 'years').toDate(),
      siteAreaID,
      createdOn: new Date(),
    });
  }

  // The Site Area of VIRTUAL_CHARGER_SITE_AREA_ID, else the one already assigned to the station (e.g. in the dashboard),
  // else (Organization component active) the test Site Area, created with its Site and Company when it does not exist
  private static async getSiteAreaID(tenant: Tenant, currentSiteAreaID: string | null): Promise<string> {
    const siteAreaID = process.env.VIRTUAL_CHARGER_SITE_AREA_ID;
    if (!siteAreaID) {
      if (currentSiteAreaID) {
        return currentSiteAreaID;
      }
      if (!Utils.isTenantComponentActive(tenant, TenantComponents.ORGANIZATION)) {
        return null;
      }
      return VirtualChargingStationManager.getOrCreateDefaultSiteArea(tenant);
    }
    const siteArea = DatabaseUtils.isObjectID(siteAreaID) ? await SiteAreaStorage.getSiteArea(tenant, siteAreaID) : null;
    if (!siteArea) {
      throw new Error(`Site Area '${siteAreaID}' (VIRTUAL_CHARGER_SITE_AREA_ID) does not exist`);
    }
    return siteArea.id;
  }

  private static async getOrCreateDefaultSiteArea(tenant: Tenant): Promise<string> {
    const existingSiteArea = (await SiteAreaStorage.getSiteAreas(tenant, { name: DEFAULT_SITE_AREA_NAME }, Constants.DB_PARAMS_SINGLE_RECORD)).result[0];
    if (existingSiteArea) {
      return existingSiteArea.id;
    }
    // Site of the Site Area
    let siteID = (await SiteStorage.getSites(tenant, { name: DEFAULT_SITE_NAME }, Constants.DB_PARAMS_SINGLE_RECORD)).result[0]?.id;
    if (!siteID) {
      const companies = await CompanyStorage.getCompanies(tenant, { search: DEFAULT_COMPANY_NAME }, Constants.DB_PARAMS_MAX_LIMIT);
      let companyID = companies.result.find((company) => company.name === DEFAULT_COMPANY_NAME)?.id;
      if (!companyID) {
        companyID = await CompanyStorage.saveCompany(tenant, {
          name: DEFAULT_COMPANY_NAME,
          issuer: true,
          createdOn: new Date(),
        } as Company, false);
        VirtualChargingStationManager.log(tenant, 'info', `Company '${DEFAULT_COMPANY_NAME}' created for the virtual charging station`);
      }
      siteID = await SiteStorage.saveSite(tenant, {
        name: DEFAULT_SITE_NAME,
        issuer: true,
        public: false,
        companyID,
        autoUserSiteAssignment: false,
        createdOn: new Date(),
      } as Site);
      VirtualChargingStationManager.log(tenant, 'info', `Site '${DEFAULT_SITE_NAME}' created for the virtual charging station`);
    }
    const config = VirtualChargingStationManager.buildConfig(null, null);
    const siteAreaID = await SiteAreaStorage.saveSiteArea(tenant, {
      name: DEFAULT_SITE_AREA_NAME,
      issuer: true,
      siteID,
      // Same checks as the real charging stations: the users must be assigned to the Site
      accessControl: true,
      smartCharging: false,
      maximumPower: config.stationMaxPowerWatts,
      voltage: Voltage.VOLTAGE_400,
      numberOfPhases: 3,
      createdOn: new Date(),
    } as SiteArea);
    VirtualChargingStationManager.log(tenant, 'info', `Site Area '${DEFAULT_SITE_AREA_NAME}' created for the virtual charging station`);
    return siteAreaID;
  }

  // ------------------------------------------------------------------------
  // Station data
  // ------------------------------------------------------------------------
  // Meter register at the end of the gun's last session (meters only increase)
  private static async getLastMeterWh(tenant: Tenant, chargingStationID: string, evseId: number): Promise<number> {
    const lastTransaction = await TransactionStorage.getLastTransactionFromChargingStation(tenant, chargingStationID, evseId);
    if (!lastTransaction) {
      return 0;
    }
    return Math.max(lastTransaction.stop?.meterStop ?? 0, (lastTransaction.meterStart ?? 0) + (lastTransaction.currentTotalConsumptionWh ?? 0));
  }

  // Gives the guns the type and power of the simulation (no template matches the virtual station), and the station its
  // maximum power and Site Area
  private static async configureChargingStation(tenant: Tenant, config: VirtualChargingStationConfig): Promise<void> {
    const chargingStation = await ChargingStationStorage.getChargingStation(tenant, config.chargingStationID);
    if (!chargingStation) {
      return;
    }
    let connectorsChanged = false;
    for (const connector of chargingStation.connectors ?? []) {
      if (connector.type !== ConnectorType.COMBO_CCS || connector.power !== config.evseMaxPowerWatts || connector.currentType !== CurrentType.DC) {
        connector.type = ConnectorType.COMBO_CCS;
        connector.power = config.evseMaxPowerWatts;
        connector.currentType = CurrentType.DC;
        connector.amperage = Math.round(config.evseMaxPowerWatts / config.voltage);
        connectorsChanged = true;
      }
    }
    if (connectorsChanged) {
      await ChargingStationStorage.saveChargingStationConnectors(tenant, chargingStation.id, chargingStation.connectors);
    }
    const siteAreaID = await VirtualChargingStationManager.getSiteAreaID(tenant, chargingStation.siteAreaID);
    const siteArea = siteAreaID && chargingStation.siteAreaID !== siteAreaID ?
      await SiteAreaStorage.getSiteArea(tenant, siteAreaID, { withSite: true }) : null;
    if (chargingStation.maximumPower !== config.stationMaxPowerWatts || siteArea) {
      chargingStation.maximumPower = config.stationMaxPowerWatts;
      if (siteArea) {
        chargingStation.siteAreaID = siteArea.id;
        chargingStation.siteID = siteArea.siteID;
        chargingStation.companyID = siteArea.site?.companyID;
      }
      await ChargingStationStorage.saveChargingStation(tenant, chargingStation);
    }
    if (!chargingStation.siteAreaID && Utils.isTenantComponentActive(tenant, TenantComponents.ORGANIZATION)) {
      VirtualChargingStationManager.log(tenant, 'warning',
        `Virtual charging station '${config.chargingStationID}' has no Site Area: set VIRTUAL_CHARGER_SITE_AREA_ID or assign it in the dashboard`);
    }
  }

  private static log(tenant: Tenant | null, level: 'info' | 'warning' | 'error', message: string): void {
    const log = {
      tenantID: tenant?.id ?? Constants.DEFAULT_TENANT_ID,
      action: ServerAction.VIRTUAL_CHARGING_STATION,
      module: MODULE_NAME, method: 'log',
      message,
    };
    if (level === 'error') {
      Logging.logConsoleError(message);
      void Logging.logError(log);
    } else if (level === 'warning') {
      void Logging.logWarning(log);
    } else {
      void Logging.logInfo(log);
    }
  }
}
