import WebSocket from 'ws';

// A simulated OCPP 1.6-J charging station (DC, several guns) for end to end tests of the platform, e.g. the prepaid
// self-service flow. It connects to the OCPP 1.6 JSON server like a real charging station does, so the server handles
// it exactly as any other one: nothing in the server knows that it is simulated.
//
// Behaviour:
// - A car is always plugged into each idle gun (status Preparing), so a charging session can be started at any time.
// - RemoteStartTransaction starts a session (StartTransaction, then Charging and periodic MeterValues).
// - The car's battery fills up: at 100% the car stops drawing power (SuspendedEV) until the session is stopped.
// - RemoteStopTransaction, UnlockConnector, Reset and ChangeAvailability end the sessions like a real charging station.
// - After a session, the gun shows Finishing, then the next car is plugged in (Preparing).

export interface VirtualChargingStationConfig {
  // e.g. ws://127.0.0.1:8010/OCPP16/<tenantID>/<tokenID>/<chargingStationID>
  url: string;
  chargingStationID: string;
  vendor: string;
  model: string;
  serialNumber: string;
  firmwareVersion: string;
  numberOfConnectors: number;
  // Maximum power of each gun and of the whole station (shared between the guns)
  connectorMaxPowerWatts: number;
  stationMaxPowerWatts: number;
  // Simulated DC voltage
  voltage: number;
  // Simulated car
  batteryCapacityWh: number;
  initialStateOfChargePercent: number;
  heartbeatIntervalSecs: number;
  meterValueIntervalSecs: number;
  // Time multiplier of the energy delivered (2 = twice as much energy per meter value interval)
  speedFactor: number;
  // Time between the end of a session and the next car plugged in
  replugDelaySecs: number;
  reconnectDelaySecs: number;
  requestTimeoutSecs: number;
}

// A transaction left open on the server (e.g. by a restart of the simulator): ended on boot like a rebooted charging station does
export interface VirtualOpenTransaction {
  connectorId: number;
  transactionId: number;
  tagID: string;
  meterStopWh: number;
}

export interface VirtualChargingStationHooks {
  // Meter register of each gun to start from (keeps the meters increasing across restarts)
  getInitialMeterWh?: (connectorId: number) => Promise<number>;
  // Transactions to end at boot
  getOpenTransactions?: () => Promise<VirtualOpenTransaction[]>;
  // Called once the station has booted and sent the status of its guns
  onBooted?: () => Promise<void>;
  log?: (level: 'info' | 'warning' | 'error', message: string) => void;
}

type ConnectorStatus = 'Available' | 'Preparing' | 'Charging' | 'SuspendedEV' | 'SuspendedEVSE' | 'Finishing' | 'Unavailable' | 'Faulted';

export interface VirtualConnectorState {
  connectorId: number;
  status: ConnectorStatus;
  inoperative: boolean;
  meterWh: number;
  transactionId: number | null;
  // Remote start accepted, StartTransaction not answered yet
  starting: boolean;
  idTag: string | null;
  sessionStartMeterWh: number;
  stateOfChargePercent: number;
  powerWatts: number;
  stopping: boolean;
}

interface PendingRequest {
  resolve: (payload: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const CALL = 2;
const CALL_RESULT = 3;
const CALL_ERROR = 4;

export default class VirtualChargingStation {
  private readonly config: VirtualChargingStationConfig;
  private readonly hooks: VirtualChargingStationHooks;
  private readonly connectors = new Map<number, VirtualConnectorState>();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly configuration = new Map<string, { value: string; readonly: boolean }>();
  private ws: WebSocket | null = null;
  private booted = false;
  private running = false;
  private initialized = false;
  private messageCounter = 0;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private meterTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private bootRetryTimer: NodeJS.Timeout | null = null;
  private readonly replugTimers = new Map<number, NodeJS.Timeout>();

  public constructor(config: VirtualChargingStationConfig, hooks: VirtualChargingStationHooks = {}) {
    this.config = config;
    this.hooks = hooks;
    this.configuration.set('HeartbeatInterval', { value: String(config.heartbeatIntervalSecs), readonly: false });
    this.configuration.set('MeterValueSampleInterval', { value: String(config.meterValueIntervalSecs), readonly: false });
    this.configuration.set('MeterValuesSampledData', { value: 'Energy.Active.Import.Register,Power.Active.Import,Voltage,Current.Import,SoC', readonly: false });
    this.configuration.set('NumberOfConnectors', { value: String(config.numberOfConnectors), readonly: true });
    this.configuration.set('AuthorizeRemoteTxRequests', { value: 'false', readonly: false });
    this.configuration.set('LocalAuthorizeOffline', { value: 'false', readonly: false });
    this.configuration.set('LocalAuthListEnabled', { value: 'false', readonly: false });
    this.configuration.set('ConnectionTimeOut', { value: '60', readonly: false });
    this.configuration.set('StopTransactionOnEVSideDisconnect', { value: 'true', readonly: true });
    this.configuration.set('SupportedFeatureProfiles', { value: 'Core,RemoteTrigger', readonly: true });
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.connect();
  }

  public stop(): void {
    this.running = false;
    this.clearTimers();
    for (const timer of this.replugTimers.values()) {
      clearTimeout(timer);
    }
    this.replugTimers.clear();
    this.rejectPendingRequests('The virtual charging station has been stopped');
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.on('error', () => { /* Closing */ });
      this.ws.close();
      this.ws = null;
    }
  }

  public isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  public isBooted(): boolean {
    return this.booted;
  }

  public getConnectors(): VirtualConnectorState[] {
    return [...this.connectors.values()].map((connector) => ({ ...connector }));
  }

  // ------------------------------------------------------------------------
  // Connection
  // ------------------------------------------------------------------------
  private connect(): void {
    if (!this.running) {
      return;
    }
    const ws = new WebSocket(this.config.url, 'ocpp1.6');
    this.ws = ws;
    ws.on('open', () => {
      this.log('info', `Connected to '${this.getURLForLogs()}'`);
      void this.boot();
    });
    ws.on('message', (data: WebSocket.RawData) => {
      this.handleMessage(data.toString());
    });
    ws.on('close', (code: number) => {
      if (this.ws !== ws) {
        return;
      }
      this.log('warning', `Disconnected (code ${code}), reconnecting in ${this.config.reconnectDelaySecs}s`);
      this.onDisconnected();
    });
    ws.on('error', (error: Error) => {
      this.log('warning', `Connection error: ${error.message}`);
    });
  }

  private onDisconnected(): void {
    this.booted = false;
    this.ws = null;
    this.clearTimers();
    this.rejectPendingRequests('Disconnected');
    if (this.running) {
      this.reconnectTimer = setTimeout(() => this.connect(), this.config.reconnectDelaySecs * 1000);
    }
  }

  private clearTimers(): void {
    for (const timer of [this.heartbeatTimer, this.meterTimer, this.reconnectTimer, this.bootRetryTimer]) {
      if (timer) {
        clearTimeout(timer);
        clearInterval(timer);
      }
    }
    this.heartbeatTimer = null;
    this.meterTimer = null;
    this.reconnectTimer = null;
    this.bootRetryTimer = null;
  }

  private rejectPendingRequests(reason: string): void {
    for (const pendingRequest of this.pendingRequests.values()) {
      clearTimeout(pendingRequest.timer);
      pendingRequest.reject(new Error(reason));
    }
    this.pendingRequests.clear();
  }

  // ------------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------------
  private async boot(): Promise<void> {
    try {
      await this.initializeConnectors();
      const response = await this.call('BootNotification', {
        chargePointVendor: this.config.vendor,
        chargePointModel: this.config.model,
        chargePointSerialNumber: this.config.serialNumber,
        chargeBoxSerialNumber: this.config.serialNumber,
        firmwareVersion: this.config.firmwareVersion,
      });
      if (response.status !== 'Accepted') {
        const retrySecs = Math.max(Number(response.interval) || 30, 10);
        this.log('warning', `Boot Notification ${String(response.status)}, retrying in ${retrySecs}s`);
        this.bootRetryTimer = setTimeout(() => void this.boot(), retrySecs * 1000);
        return;
      }
      this.booted = true;
      this.log('info', 'Boot Notification accepted');
      // Transactions left open on the server by a restart are ended, as a rebooted charging station does
      await this.endOpenTransactions();
      await this.sendStatusNotification(0, 'Available');
      for (const connector of this.connectors.values()) {
        await this.sendStatusNotification(connector.connectorId, connector.status);
      }
      this.startHeartbeat();
      this.startMeterValues();
      if (this.hooks.onBooted) {
        await this.hooks.onBooted();
      }
    } catch (error) {
      this.log('error', `Boot failed: ${(error as Error).message}`);
      if (this.isConnected()) {
        this.bootRetryTimer = setTimeout(() => void this.boot(), this.config.reconnectDelaySecs * 1000);
      }
    }
  }

  private async initializeConnectors(): Promise<void> {
    if (this.initialized) {
      return;
    }
    for (let connectorId = 1; connectorId <= this.config.numberOfConnectors; connectorId++) {
      const meterWh = this.hooks.getInitialMeterWh ? await this.hooks.getInitialMeterWh(connectorId) : 0;
      this.connectors.set(connectorId, {
        connectorId,
        status: 'Preparing',
        inoperative: false,
        meterWh: Math.max(Math.round(meterWh || 0), 0),
        transactionId: null,
        starting: false,
        idTag: null,
        sessionStartMeterWh: 0,
        stateOfChargePercent: this.config.initialStateOfChargePercent,
        powerWatts: 0,
        stopping: false,
      });
    }
    this.initialized = true;
  }

  private async endOpenTransactions(): Promise<void> {
    if (!this.hooks.getOpenTransactions) {
      return;
    }
    const openTransactions = await this.hooks.getOpenTransactions();
    for (const openTransaction of openTransactions) {
      const connector = this.connectors.get(openTransaction.connectorId);
      // Already handled by this process (reconnection without restart)
      if (connector?.transactionId === openTransaction.transactionId) {
        continue;
      }
      const meterStopWh = Math.max(Math.round(openTransaction.meterStopWh), connector?.meterWh ?? 0);
      if (connector) {
        connector.meterWh = meterStopWh;
      }
      this.log('info', `Ending transaction ${openTransaction.transactionId} left open on gun ${openTransaction.connectorId} (reboot)`);
      await this.call('StopTransaction', {
        transactionId: openTransaction.transactionId,
        idTag: openTransaction.tagID,
        meterStop: meterStopWh,
        timestamp: new Date().toISOString(),
        reason: 'Reboot',
      });
    }
  }

  private startHeartbeat(): void {
    const intervalSecs = Math.max(Number(this.configuration.get('HeartbeatInterval').value) || this.config.heartbeatIntervalSecs, 10);
    this.heartbeatTimer = setInterval(() => {
      this.call('Heartbeat', {}).catch((error: Error) => this.log('warning', `Heartbeat failed: ${error.message}`));
    }, intervalSecs * 1000);
  }

  private startMeterValues(): void {
    const intervalSecs = Math.max(Number(this.configuration.get('MeterValueSampleInterval').value) || this.config.meterValueIntervalSecs, 1);
    this.meterTimer = setInterval(() => void this.sampleMeterValues(intervalSecs), intervalSecs * 1000);
  }

  // ------------------------------------------------------------------------
  // Simulation
  // ------------------------------------------------------------------------
  // Energy delivered since the last sample, with the station's power shared between the guns that charge
  private async sampleMeterValues(intervalSecs: number): Promise<void> {
    const activeConnectors = [...this.connectors.values()].filter((connector) => connector.transactionId && !connector.stopping);
    const drawingConnectors = activeConnectors.filter((connector) => connector.stateOfChargePercent < 100 && !connector.inoperative);
    const sharedPowerWatts = drawingConnectors.length > 0 ?
      Math.min(this.config.connectorMaxPowerWatts, this.config.stationMaxPowerWatts / drawingConnectors.length) : 0;
    for (const connector of activeConnectors) {
      const drawing = drawingConnectors.includes(connector);
      if (drawing) {
        const remainingWh = (100 - connector.stateOfChargePercent) / 100 * this.config.batteryCapacityWh;
        const energyWh = Math.min(sharedPowerWatts * intervalSecs * this.config.speedFactor / 3600, remainingWh);
        connector.meterWh += Math.round(energyWh);
        connector.stateOfChargePercent = Math.min(connector.stateOfChargePercent + energyWh / this.config.batteryCapacityWh * 100, 100);
        connector.powerWatts = connector.stateOfChargePercent >= 100 ? 0 : Math.round(sharedPowerWatts);
      } else {
        connector.powerWatts = 0;
      }
      // The car's battery is full: it does not draw power anymore
      const status: ConnectorStatus = connector.inoperative ? 'SuspendedEVSE' : (connector.powerWatts > 0 ? 'Charging' : 'SuspendedEV');
      if (this.isBooted()) {
        try {
          await this.sendMeterValues(connector, 'Sample.Periodic');
          if (status !== connector.status) {
            await this.setStatus(connector, status);
          }
        } catch (error) {
          this.log('warning', `Meter values of gun ${connector.connectorId} not sent: ${(error as Error).message}`);
        }
      }
    }
  }

  private async startSession(connector: VirtualConnectorState, idTag: string): Promise<void> {
    connector.idTag = idTag;
    connector.sessionStartMeterWh = connector.meterWh;
    connector.stopping = false;
    const response = await this.call('StartTransaction', {
      connectorId: connector.connectorId,
      idTag,
      meterStart: connector.meterWh,
      timestamp: new Date().toISOString(),
    });
    connector.transactionId = Number(response.transactionId);
    const idTagInfo = response.idTagInfo as Record<string, unknown>;
    if (idTagInfo?.status !== 'Accepted') {
      // Refused by the server: the session ends at once
      this.log('warning', `Transaction ${connector.transactionId} refused on gun ${connector.connectorId} (${String(idTagInfo?.status)})`);
      await this.endSession(connector, 'DeAuthorized');
      return;
    }
    connector.powerWatts = connector.stateOfChargePercent < 100 ? Math.min(this.config.connectorMaxPowerWatts, this.config.stationMaxPowerWatts) : 0;
    await this.setStatus(connector, connector.powerWatts > 0 ? 'Charging' : 'SuspendedEV');
    await this.sendMeterValues(connector, 'Transaction.Begin');
    this.log('info', `Transaction ${connector.transactionId} started on gun ${connector.connectorId} for tag '${idTag}'`);
  }

  private async endSession(connector: VirtualConnectorState, reason: string): Promise<void> {
    if (!connector.transactionId || connector.stopping) {
      return;
    }
    connector.stopping = true;
    connector.powerWatts = 0;
    const transactionId = connector.transactionId;
    try {
      await this.call('StopTransaction', {
        transactionId,
        idTag: connector.idTag,
        meterStop: connector.meterWh,
        timestamp: new Date().toISOString(),
        reason,
        transactionData: [{
          timestamp: new Date().toISOString(),
          sampledValue: [{
            value: String(connector.meterWh), measurand: 'Energy.Active.Import.Register', unit: 'Wh', context: 'Transaction.End', location: 'Outlet',
          }],
        }],
      });
      this.log('info', `Transaction ${transactionId} stopped on gun ${connector.connectorId} (${reason}), ${connector.meterWh - connector.sessionStartMeterWh} Wh delivered`);
    } finally {
      connector.transactionId = null;
      connector.idTag = null;
      connector.stopping = false;
    }
    if (connector.inoperative) {
      await this.setStatus(connector, 'Unavailable');
      return;
    }
    await this.setStatus(connector, 'Finishing');
    this.scheduleNextCar(connector);
  }

  // The car leaves and the next one is plugged in
  private scheduleNextCar(connector: VirtualConnectorState): void {
    const previousTimer = this.replugTimers.get(connector.connectorId);
    if (previousTimer) {
      clearTimeout(previousTimer);
    }
    this.replugTimers.set(connector.connectorId, setTimeout(() => {
      this.replugTimers.delete(connector.connectorId);
      if (connector.transactionId || connector.inoperative) {
        return;
      }
      connector.stateOfChargePercent = this.config.initialStateOfChargePercent;
      this.setStatus(connector, 'Preparing').catch((error: Error) => this.log('warning', `Status not sent: ${error.message}`));
    }, this.config.replugDelaySecs * 1000));
  }

  private async setStatus(connector: VirtualConnectorState, status: ConnectorStatus): Promise<void> {
    connector.status = status;
    if (this.isBooted()) {
      await this.sendStatusNotification(connector.connectorId, status);
    }
  }

  private async sendStatusNotification(connectorId: number, status: ConnectorStatus): Promise<void> {
    await this.call('StatusNotification', { connectorId, status, errorCode: 'NoError', timestamp: new Date().toISOString() });
  }

  private async sendMeterValues(connector: VirtualConnectorState, context: string): Promise<void> {
    const currentAmps = connector.powerWatts > 0 ? connector.powerWatts / this.config.voltage : 0;
    await this.call('MeterValues', {
      connectorId: connector.connectorId,
      // Outside a session (triggered by the server), the meter values have no transaction
      ...(connector.transactionId ? { transactionId: connector.transactionId } : {}),
      meterValue: [{
        timestamp: new Date().toISOString(),
        sampledValue: [
          { value: String(connector.meterWh), measurand: 'Energy.Active.Import.Register', unit: 'Wh', context, location: 'Outlet' },
          { value: String(connector.powerWatts), measurand: 'Power.Active.Import', unit: 'W', context, location: 'Outlet' },
          { value: String(this.config.voltage), measurand: 'Voltage', unit: 'V', context, location: 'Outlet' },
          { value: currentAmps.toFixed(1), measurand: 'Current.Import', unit: 'A', context, location: 'Outlet' },
          { value: String(Math.floor(connector.stateOfChargePercent)), measurand: 'SoC', unit: 'Percent', context, location: 'EV' },
        ],
      }],
    });
  }

  // ------------------------------------------------------------------------
  // Commands from the server
  // ------------------------------------------------------------------------
  private handleCommand(action: string, payload: Record<string, any>): Record<string, unknown> {
    switch (action) {
      case 'RemoteStartTransaction':
        return this.handleRemoteStart(payload);
      case 'RemoteStopTransaction':
        return this.handleRemoteStop(payload);
      case 'UnlockConnector':
        return this.handleUnlockConnector(payload);
      case 'Reset':
        return this.handleReset(payload);
      case 'ChangeAvailability':
        return this.handleChangeAvailability(payload);
      case 'GetConfiguration':
        return this.handleGetConfiguration(payload);
      case 'ChangeConfiguration':
        return this.handleChangeConfiguration(payload);
      case 'TriggerMessage':
        return this.handleTriggerMessage(payload);
      case 'ClearCache':
        return { status: 'Accepted' };
      case 'DataTransfer':
        return { status: 'UnknownVendorId' };
      case 'GetDiagnostics':
      case 'UpdateFirmware':
        return {};
      case 'SetChargingProfile':
      case 'ClearChargingProfile':
      case 'SendLocalList':
        return { status: 'Accepted' };
      case 'GetLocalListVersion':
        return { listVersion: 0 };
      case 'GetCompositeSchedule':
      case 'ReserveNow':
      case 'CancelReservation':
        return { status: 'Rejected' };
      default:
        throw new OcppCallError('NotImplemented', `Action '${action}' is not supported`);
    }
  }

  private handleRemoteStart(payload: Record<string, any>): Record<string, unknown> {
    const idTag = typeof payload.idTag === 'string' ? payload.idTag : null;
    const connector = payload.connectorId ?
      this.connectors.get(Number(payload.connectorId)) :
      [...this.connectors.values()].find((candidate) => this.canStart(candidate));
    if (!idTag || !connector || !this.canStart(connector)) {
      this.log('warning', `Remote start refused on gun ${String(payload.connectorId ?? '-')} (status '${connector?.status ?? 'unknown'}')`);
      return { status: 'Rejected' };
    }
    // Reserved for this session until StartTransaction is answered
    connector.starting = true;
    setTimeout(() => {
      this.startSession(connector, idTag).catch((error: Error) => {
        this.log('error', `Transaction not started on gun ${connector.connectorId}: ${error.message}`);
        connector.transactionId = null;
        connector.idTag = null;
      }).finally(() => {
        connector.starting = false;
      });
    }, 1000);
    return { status: 'Accepted' };
  }

  private canStart(connector: VirtualConnectorState): boolean {
    return !connector.transactionId && !connector.starting && !connector.inoperative && (connector.status === 'Preparing' || connector.status === 'Available');
  }

  private handleRemoteStop(payload: Record<string, any>): Record<string, unknown> {
    const connector = [...this.connectors.values()].find((candidate) => candidate.transactionId === Number(payload.transactionId));
    if (!connector) {
      return { status: 'Rejected' };
    }
    this.endSessionLater(connector, 'Remote');
    return { status: 'Accepted' };
  }

  private handleUnlockConnector(payload: Record<string, any>): Record<string, unknown> {
    const connector = this.connectors.get(Number(payload.connectorId));
    if (!connector) {
      return { status: 'NotSupported' };
    }
    if (connector.transactionId) {
      this.endSessionLater(connector, 'UnlockCommand');
    }
    return { status: 'Unlocked' };
  }

  private handleReset(payload: Record<string, any>): Record<string, unknown> {
    const reason = payload.type === 'Hard' ? 'HardReset' : 'SoftReset';
    setTimeout(() => {
      void (async () => {
        for (const connector of this.connectors.values()) {
          if (connector.transactionId) {
            await this.endSession(connector, reason).catch((error: Error) => this.log('warning', `Stop on reset failed: ${error.message}`));
          }
        }
        // Reboot: new connection and Boot Notification
        this.log('info', `${reason}: rebooting`);
        this.ws?.close();
      })();
    }, 1000);
    return { status: 'Accepted' };
  }

  private handleChangeAvailability(payload: Record<string, any>): Record<string, unknown> {
    const connectorId = Number(payload.connectorId) || 0;
    const inoperative = payload.type === 'Inoperative';
    const connectors = connectorId === 0 ? [...this.connectors.values()] : [this.connectors.get(connectorId)].filter((connector) => connector);
    if (connectors.length === 0) {
      return { status: 'Rejected' };
    }
    let scheduled = false;
    for (const connector of connectors) {
      connector.inoperative = inoperative;
      if (connector.transactionId) {
        // Applied at the end of the session
        scheduled = scheduled || inoperative;
        continue;
      }
      this.setStatus(connector, inoperative ? 'Unavailable' : 'Preparing').catch((error: Error) => this.log('warning', `Status not sent: ${error.message}`));
    }
    return { status: scheduled ? 'Scheduled' : 'Accepted' };
  }

  private handleGetConfiguration(payload: Record<string, any>): Record<string, unknown> {
    const requestedKeys: string[] = Array.isArray(payload.key) && payload.key.length > 0 ? payload.key : [...this.configuration.keys()];
    const configurationKey = requestedKeys.filter((key) => this.configuration.has(key)).map((key) => ({
      key, readonly: this.configuration.get(key).readonly, value: this.configuration.get(key).value,
    }));
    const unknownKey = requestedKeys.filter((key) => !this.configuration.has(key));
    return unknownKey.length > 0 ? { configurationKey, unknownKey } : { configurationKey };
  }

  private handleChangeConfiguration(payload: Record<string, any>): Record<string, unknown> {
    const entry = this.configuration.get(String(payload.key));
    if (!entry) {
      return { status: 'NotSupported' };
    }
    if (entry.readonly) {
      return { status: 'Rejected' };
    }
    entry.value = String(payload.value);
    if (payload.key === 'HeartbeatInterval' && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.startHeartbeat();
    }
    if (payload.key === 'MeterValueSampleInterval' && this.meterTimer) {
      clearInterval(this.meterTimer);
      this.startMeterValues();
    }
    return { status: 'Accepted' };
  }

  private handleTriggerMessage(payload: Record<string, any>): Record<string, unknown> {
    const connectorId = Number(payload.connectorId) || 0;
    let send: () => Promise<unknown>;
    switch (payload.requestedMessage) {
      case 'Heartbeat':
        send = async () => this.call('Heartbeat', {});
        break;
      case 'StatusNotification':
        send = async () => {
          for (const connector of this.connectors.values()) {
            if (connectorId === 0 || connector.connectorId === connectorId) {
              await this.sendStatusNotification(connector.connectorId, connector.status);
            }
          }
        };
        break;
      case 'MeterValues':
        send = async () => {
          for (const connector of this.connectors.values()) {
            if (connectorId === 0 || connector.connectorId === connectorId) {
              await this.sendMeterValues(connector, 'Trigger');
            }
          }
        };
        break;
      default:
        return { status: 'NotImplemented' };
    }
    setTimeout(() => {
      send().catch((error: Error) => this.log('warning', `Triggered message not sent: ${error.message}`));
    }, 500);
    return { status: 'Accepted' };
  }

  private endSessionLater(connector: VirtualConnectorState, reason: string): void {
    setTimeout(() => {
      this.endSession(connector, reason).catch((error: Error) => this.log('error', `Transaction not stopped on gun ${connector.connectorId}: ${error.message}`));
    }, 1000);
  }

  // ------------------------------------------------------------------------
  // OCPP-J messages
  // ------------------------------------------------------------------------
  private handleMessage(rawMessage: string): void {
    let message: unknown[];
    try {
      message = JSON.parse(rawMessage);
    } catch (error) {
      this.log('warning', `Invalid message received: ${rawMessage}`);
      return;
    }
    if (!Array.isArray(message)) {
      return;
    }
    const [messageType, messageID] = message as [number, string];
    if (messageType === CALL_RESULT || messageType === CALL_ERROR) {
      const pendingRequest = this.pendingRequests.get(messageID);
      if (!pendingRequest) {
        return;
      }
      this.pendingRequests.delete(messageID);
      clearTimeout(pendingRequest.timer);
      if (messageType === CALL_RESULT) {
        pendingRequest.resolve((message[2] ?? {}) as Record<string, unknown>);
      } else {
        pendingRequest.reject(new Error(`${String(message[2])}: ${String(message[3])}`));
      }
      return;
    }
    if (messageType === CALL) {
      const action = String(message[2]);
      try {
        const response = this.handleCommand(action, (message[3] ?? {}) as Record<string, any>);
        this.send([CALL_RESULT, messageID, response]);
      } catch (error) {
        const code = error instanceof OcppCallError ? error.code : 'InternalError';
        this.send([CALL_ERROR, messageID, code, (error as Error).message, {}]);
      }
    }
  }

  private async call(action: string, payload: Record<string, unknown>): Promise<Record<string, any>> {
    if (!this.isConnected()) {
      throw new Error(`Cannot send '${action}': not connected`);
    }
    const messageID = `${this.config.chargingStationID}-${Date.now()}-${++this.messageCounter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(messageID);
        reject(new Error(`'${action}' has not been answered within ${this.config.requestTimeoutSecs}s`));
      }, this.config.requestTimeoutSecs * 1000);
      this.pendingRequests.set(messageID, { resolve, reject, timer });
      try {
        this.send([CALL, messageID, action, payload]);
      } catch (error) {
        clearTimeout(timer);
        this.pendingRequests.delete(messageID);
        reject(error);
      }
    });
  }

  private send(message: unknown[]): void {
    if (!this.isConnected()) {
      throw new Error('Not connected');
    }
    this.ws.send(JSON.stringify(message));
  }

  private getURLForLogs(): string {
    // The registration token is a secret
    return this.config.url.replace(/(\/OCPP16\/[^/]+\/)[^/]+/i, '$1***');
  }

  private log(level: 'info' | 'warning' | 'error', message: string): void {
    if (this.hooks.log) {
      this.hooks.log(level, `Virtual charging station '${this.config.chargingStationID}': ${message}`);
    }
  }
}

export class OcppCallError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
