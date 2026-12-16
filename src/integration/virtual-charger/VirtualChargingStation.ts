import WebSocket from 'ws';
import { randomUUID } from 'crypto';

// A simulated OCPP 2.0.1 charging station (DC, one connector per EVSE, i.e. one gun per EVSE) for end to end tests of the
// platform, e.g. the prepaid self-service flow. It connects to the OCPP 2.0.1 server like a real charging station does, so the
// server handles it exactly as any other one: nothing in the server knows that it is simulated.
//
// Behaviour:
// - A car is always plugged into each idle gun (connector status Occupied, shown as Preparing), so a session can start at any time.
// - RequestStartTransaction starts a session: TransactionEvent Started (with the remoteStartId), then Updated every sample interval.
// - The car's battery fills up: at 100% the car stops drawing power (charging state SuspendedEV) until the session is stopped.
// - RequestStopTransaction, Reset and ChangeAvailability end the sessions like a real charging station (TransactionEvent Ended).
// - After a session, the car leaves (Available), then the next car is plugged in (Occupied).
// - After a restart, the sessions of the previous run are not known anymore: GetTransactionStatus answers that they are not
//   ongoing, and the server ends them (as for a real charging station after a power loss).

export interface VirtualChargingStationConfig {
  // e.g. ws://127.0.0.1:8011/OCPP201/<tenantID>/<tokenID>/<chargingStationID>
  url: string;
  chargingStationID: string;
  vendor: string;
  model: string;
  serialNumber: string;
  firmwareVersion: string;
  numberOfEvses: number;
  // Maximum power of each gun and of the whole station (shared between the guns)
  evseMaxPowerWatts: number;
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
  // Time between the end of a session and the car leaving, then between the car leaving and the next car plugged in
  carLeaveDelaySecs: number;
  nextCarDelaySecs: number;
  // Time between an accepted command and its effect (session start or stop, reset)
  commandDelayMillis: number;
  reconnectDelaySecs: number;
  requestTimeoutSecs: number;
}

export interface VirtualChargingStationHooks {
  // Energy register of each gun to start from (keeps the meters increasing across restarts)
  getInitialMeterWh?: (evseId: number) => Promise<number>;
  // Called once the station has booted and sent the status of its guns
  onBooted?: () => Promise<void>;
  log?: (level: 'info' | 'warning' | 'error', message: string) => void;
}

type ConnectorStatus = 'Available' | 'Occupied' | 'Reserved' | 'Unavailable' | 'Faulted';
type ChargingState = 'Charging' | 'EVConnected' | 'SuspendedEV' | 'SuspendedEVSE' | 'Idle';
type BootReason = 'PowerUp' | 'RemoteReset' | 'ScheduledReset';

export interface VirtualTransaction {
  transactionId: string;
  seqNo: number;
  remoteStartId: number | null;
  idToken: { idToken: string; type: string };
  startMeterWh: number;
  chargingState: ChargingState;
  // Started event not answered yet
  starting: boolean;
  ending: boolean;
}

export interface VirtualEvseState {
  evseId: number;
  connectorStatus: ConnectorStatus;
  carPlugged: boolean;
  inoperative: boolean;
  meterWh: number;
  stateOfChargePercent: number;
  powerWatts: number;
  transaction: VirtualTransaction | null;
}

interface DeviceModelVariable {
  value: string;
  readonly: boolean;
}

interface ComponentVariableRef {
  name?: string;
  instance?: string;
}

interface PendingRequest {
  resolve: (payload: Record<string, any>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const CALL = 2;
const CALL_RESULT = 3;
const CALL_ERROR = 4;
const SUBPROTOCOL = 'ocpp2.0.1';
const CONNECTOR_ID = 1;

const buildVariableKey = (componentName: string, variableName: string, componentInstance?: string, variableInstance?: string): string =>
  `${componentName}/${componentInstance ?? ''}|${variableName}/${variableInstance ?? ''}`;

export default class VirtualChargingStation {
  private readonly config: VirtualChargingStationConfig;
  private readonly hooks: VirtualChargingStationHooks;
  private readonly evses = new Map<number, VirtualEvseState>();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly deviceModel = new Map<string, DeviceModelVariable>();
  private readonly evseTimers = new Map<number, NodeJS.Timeout>();
  private ws: WebSocket | null = null;
  private booted = false;
  private running = false;
  private initialized = false;
  private bootReason: BootReason = 'PowerUp';
  private resetPending = false;
  private localListVersion = 0;
  private readonly localList = new Set<string>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private meterTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private bootRetryTimer: NodeJS.Timeout | null = null;

  public constructor(config: VirtualChargingStationConfig, hooks: VirtualChargingStationHooks = {}) {
    this.config = config;
    this.hooks = hooks;
    this.setVariable('DeviceDataCtrlr', 'ItemsPerMessage', '50', true, 'GetVariables');
    this.setVariable('DeviceDataCtrlr', 'ItemsPerMessage', '50', true, 'SetVariables');
    this.setVariable('OCPPCommCtrlr', 'HeartbeatInterval', String(config.heartbeatIntervalSecs));
    this.setVariable('OCPPCommCtrlr', 'MessageTimeout', String(config.requestTimeoutSecs), false, null, 'Default');
    this.setVariable('OCPPCommCtrlr', 'MessageAttempts', '3', false, null, 'TransactionEvent');
    this.setVariable('OCPPCommCtrlr', 'MessageAttemptInterval', '60', false, null, 'TransactionEvent');
    this.setVariable('OCPPCommCtrlr', 'OfflineThreshold', '60');
    this.setVariable('OCPPCommCtrlr', 'ResetRetries', '1');
    this.setVariable('OCPPCommCtrlr', 'UnlockOnEVSideDisconnect', 'true');
    this.setVariable('OCPPCommCtrlr', 'WebSocketPingInterval', '30');
    this.setVariable('SecurityCtrlr', 'SecurityProfile', '1', true);
    this.setVariable('SampledDataCtrlr', 'TxUpdatedInterval', String(config.meterValueIntervalSecs));
    this.setVariable('SampledDataCtrlr', 'TxUpdatedMeasurands', 'Energy.Active.Import.Register,Power.Active.Import,Voltage,Current.Import,SoC');
    this.setVariable('SampledDataCtrlr', 'TxEndedMeasurands', 'Energy.Active.Import.Register');
    this.setVariable('TxCtrlr', 'EVConnectionTimeOut', '60');
    this.setVariable('TxCtrlr', 'StopTxOnEVSideDisconnect', 'true', true);
    this.setVariable('TxCtrlr', 'StopTxOnInvalidId', 'true');
    this.setVariable('AuthCtrlr', 'AuthorizeRemoteStart', 'false');
    this.setVariable('AuthCtrlr', 'LocalAuthorizeOffline', 'false');
    this.setVariable('AuthCtrlr', 'LocalPreAuthorize', 'false');
    this.setVariable('AuthCtrlr', 'OfflineTxForUnknownIdEnabled', 'false');
    this.setVariable('AuthCacheCtrlr', 'Enabled', 'false');
    this.setVariable('LocalAuthListCtrlr', 'Enabled', 'false');
    this.setVariable('LocalAuthListCtrlr', 'Entries', '1000', true);
    this.setVariable('LocalAuthListCtrlr', 'ItemsPerMessage', '100', true);
    this.setVariable('ClockCtrlr', 'TimeZone', 'UTC');
    this.setVariable('ClockCtrlr', 'TimeOffset', '+00:00');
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
    for (const timer of this.evseTimers.values()) {
      clearTimeout(timer);
    }
    this.evseTimers.clear();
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

  public getEvses(): VirtualEvseState[] {
    return [...this.evses.values()].map((evse) => ({ ...evse, transaction: evse.transaction ? { ...evse.transaction } : null }));
  }

  public getLocalList(): { versionNumber: number; idTokens: string[] } {
    return { versionNumber: this.localListVersion, idTokens: [...this.localList] };
  }

  // ------------------------------------------------------------------------
  // Connection
  // ------------------------------------------------------------------------
  private connect(): void {
    if (!this.running) {
      return;
    }
    const ws = new WebSocket(this.config.url, SUBPROTOCOL);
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
      await this.initializeEvses();
      const response = await this.call('BootNotification', {
        reason: this.bootReason,
        chargingStation: {
          vendorName: this.config.vendor,
          model: this.config.model,
          serialNumber: this.config.serialNumber,
          firmwareVersion: this.config.firmwareVersion,
        },
      });
      if (response.status !== 'Accepted') {
        const retrySecs = Math.max(Number(response.interval) || 30, 10);
        this.log('warning', `Boot Notification ${String(response.status)}, retrying in ${retrySecs}s`);
        this.bootRetryTimer = setTimeout(() => void this.boot(), retrySecs * 1000);
        return;
      }
      this.booted = true;
      this.log('info', `Boot Notification (reason '${this.bootReason}') accepted`);
      // A reconnection without reboot is not a power up
      this.bootReason = 'PowerUp';
      for (const evse of this.evses.values()) {
        await this.sendStatusNotification(evse);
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

  private async initializeEvses(): Promise<void> {
    if (this.initialized) {
      return;
    }
    for (let evseId = 1; evseId <= this.config.numberOfEvses; evseId++) {
      const meterWh = this.hooks.getInitialMeterWh ? await this.hooks.getInitialMeterWh(evseId) : 0;
      this.evses.set(evseId, {
        evseId,
        connectorStatus: 'Occupied',
        carPlugged: true,
        inoperative: false,
        meterWh: Math.max(Math.round(meterWh || 0), 0),
        stateOfChargePercent: this.config.initialStateOfChargePercent,
        powerWatts: 0,
        transaction: null,
      });
    }
    this.initialized = true;
  }

  private startHeartbeat(): void {
    const intervalSecs = Math.max(Number(this.getVariable('OCPPCommCtrlr', 'HeartbeatInterval')) || this.config.heartbeatIntervalSecs, 10);
    this.heartbeatTimer = setInterval(() => {
      this.call('Heartbeat', {}).catch((error: Error) => this.log('warning', `Heartbeat failed: ${error.message}`));
    }, intervalSecs * 1000);
  }

  private startMeterValues(): void {
    const intervalSecs = Math.max(Number(this.getVariable('SampledDataCtrlr', 'TxUpdatedInterval')) || this.config.meterValueIntervalSecs, 1);
    this.meterTimer = setInterval(() => void this.sampleMeterValues(intervalSecs), intervalSecs * 1000);
  }

  // ------------------------------------------------------------------------
  // Simulation
  // ------------------------------------------------------------------------
  // Energy delivered since the last sample, with the station's power shared between the guns that charge
  private async sampleMeterValues(intervalSecs: number): Promise<void> {
    const activeEvses = [...this.evses.values()].filter((evse) => evse.transaction && !evse.transaction.starting && !evse.transaction.ending);
    const drawingEvses = activeEvses.filter((evse) => evse.stateOfChargePercent < 100 && !evse.inoperative);
    const sharedPowerWatts = drawingEvses.length > 0 ?
      Math.min(this.config.evseMaxPowerWatts, this.config.stationMaxPowerWatts / drawingEvses.length) : 0;
    for (const evse of activeEvses) {
      if (drawingEvses.includes(evse)) {
        const remainingWh = (100 - evse.stateOfChargePercent) / 100 * this.config.batteryCapacityWh;
        const energyWh = Math.min(sharedPowerWatts * intervalSecs * this.config.speedFactor / 3600, remainingWh);
        evse.meterWh += Math.round(energyWh);
        evse.stateOfChargePercent = Math.min(evse.stateOfChargePercent + energyWh / this.config.batteryCapacityWh * 100, 100);
        evse.powerWatts = evse.stateOfChargePercent >= 100 ? 0 : Math.round(sharedPowerWatts);
      } else {
        evse.powerWatts = 0;
      }
      // The car's battery is full: it does not draw power anymore
      const chargingState: ChargingState = evse.inoperative ? 'SuspendedEVSE' : (evse.powerWatts > 0 ? 'Charging' : 'SuspendedEV');
      const transaction = evse.transaction;
      const changed = chargingState !== transaction.chargingState;
      transaction.chargingState = chargingState;
      if (!this.isBooted()) {
        continue;
      }
      try {
        await this.sendTransactionEvent(evse, 'Updated', changed ? 'ChargingStateChanged' : 'MeterValuePeriodic', {
          includeChargingState: changed, context: 'Sample.Periodic',
        });
      } catch (error) {
        this.log('warning', `Transaction Event of gun ${evse.evseId} not sent: ${(error as Error).message}`);
      }
    }
  }

  private async startTransaction(evse: VirtualEvseState): Promise<void> {
    const transaction = evse.transaction;
    evse.powerWatts = evse.stateOfChargePercent < 100 ? Math.min(this.config.evseMaxPowerWatts, this.config.stationMaxPowerWatts) : 0;
    transaction.chargingState = evse.powerWatts > 0 ? 'Charging' : 'SuspendedEV';
    const response = await this.sendTransactionEvent(evse, 'Started', 'RemoteStart', {
      includeChargingState: true, includeIdToken: true, context: 'Transaction.Begin',
    });
    transaction.starting = false;
    const status = (response.idTokenInfo as Record<string, unknown>)?.status;
    if (status && status !== 'Accepted') {
      // Refused by the server: the session ends at once
      this.log('warning', `Transaction '${transaction.transactionId}' refused on gun ${evse.evseId} (${String(status)})`);
      await this.endTransaction(evse, 'Deauthorized', 'DeAuthorized');
      return;
    }
    this.log('info', `Transaction '${transaction.transactionId}' started on gun ${evse.evseId} for ID Token '${transaction.idToken.idToken}'`);
  }

  private async endTransaction(evse: VirtualEvseState, triggerReason: string, stoppedReason: string): Promise<void> {
    const transaction = evse.transaction;
    if (!transaction || transaction.ending) {
      return;
    }
    transaction.ending = true;
    evse.powerWatts = 0;
    transaction.chargingState = 'EVConnected';
    try {
      await this.sendTransactionEvent(evse, 'Ended', triggerReason, {
        includeChargingState: true, stoppedReason, context: 'Transaction.End',
      });
      this.log('info', `Transaction '${transaction.transactionId}' ended on gun ${evse.evseId} (${stoppedReason}), ` +
        `${evse.meterWh - transaction.startMeterWh} Wh delivered`);
    } finally {
      evse.transaction = null;
    }
    if (evse.inoperative) {
      await this.setConnectorStatus(evse, 'Unavailable');
    } else {
      this.scheduleCarLeaving(evse);
    }
    if (this.resetPending && ![...this.evses.values()].some((otherEvse) => otherEvse.transaction)) {
      this.reboot('ScheduledReset');
    }
  }

  // The car leaves, then the next one is plugged in
  private scheduleCarLeaving(evse: VirtualEvseState): void {
    this.scheduleEvseTimer(evse, this.config.carLeaveDelaySecs, () => {
      if (evse.transaction || !evse.carPlugged) {
        return;
      }
      evse.carPlugged = false;
      evse.stateOfChargePercent = this.config.initialStateOfChargePercent;
      this.updateConnectorStatus(evse);
      this.scheduleEvseTimer(evse, this.config.nextCarDelaySecs, () => {
        evse.carPlugged = true;
        this.updateConnectorStatus(evse);
      });
    });
  }

  private scheduleEvseTimer(evse: VirtualEvseState, delaySecs: number, callback: () => void): void {
    const previousTimer = this.evseTimers.get(evse.evseId);
    if (previousTimer) {
      clearTimeout(previousTimer);
    }
    this.evseTimers.set(evse.evseId, setTimeout(() => {
      this.evseTimers.delete(evse.evseId);
      callback();
    }, delaySecs * 1000));
  }

  private updateConnectorStatus(evse: VirtualEvseState): void {
    const status: ConnectorStatus = evse.inoperative ? 'Unavailable' : (evse.carPlugged ? 'Occupied' : 'Available');
    if (status !== evse.connectorStatus) {
      this.setConnectorStatus(evse, status).catch((error: Error) => this.log('warning', `Status not sent: ${error.message}`));
    }
  }

  private async setConnectorStatus(evse: VirtualEvseState, status: ConnectorStatus): Promise<void> {
    evse.connectorStatus = status;
    if (this.isBooted()) {
      await this.sendStatusNotification(evse);
    }
  }

  private async sendStatusNotification(evse: VirtualEvseState): Promise<void> {
    await this.call('StatusNotification', {
      timestamp: new Date().toISOString(),
      connectorStatus: evse.connectorStatus,
      evseId: evse.evseId,
      connectorId: CONNECTOR_ID,
    });
  }

  private async sendTransactionEvent(evse: VirtualEvseState, eventType: 'Started' | 'Updated' | 'Ended', triggerReason: string,
      options: { includeChargingState?: boolean; includeIdToken?: boolean; stoppedReason?: string; context?: string } = {}): Promise<Record<string, any>> {
    const transaction = evse.transaction;
    const transactionInfo: Record<string, unknown> = { transactionId: transaction.transactionId };
    if (options.includeChargingState) {
      transactionInfo.chargingState = transaction.chargingState;
    }
    if (options.stoppedReason) {
      transactionInfo.stoppedReason = options.stoppedReason;
    }
    if (eventType === 'Started' && transaction.remoteStartId !== null) {
      transactionInfo.remoteStartId = transaction.remoteStartId;
    }
    const request: Record<string, unknown> = {
      eventType,
      timestamp: new Date().toISOString(),
      triggerReason,
      seqNo: transaction.seqNo++,
      transactionInfo,
    };
    if (eventType === 'Started') {
      request.evse = { id: evse.evseId, connectorId: CONNECTOR_ID };
    }
    if (options.includeIdToken) {
      request.idToken = transaction.idToken;
    }
    if (options.context) {
      request.meterValue = [this.buildMeterValue(evse, options.context, eventType === 'Ended')];
    }
    return this.call('TransactionEvent', request);
  }

  private buildMeterValue(evse: VirtualEvseState, context: string, energyOnly = false): Record<string, unknown> {
    const sampledValue: Record<string, unknown>[] = [
      { value: evse.meterWh, context, measurand: 'Energy.Active.Import.Register', location: 'Outlet', unitOfMeasure: { unit: 'Wh' } },
    ];
    if (!energyOnly) {
      const currentAmps = evse.powerWatts > 0 ? Math.round(evse.powerWatts / this.config.voltage * 10) / 10 : 0;
      sampledValue.push(
        { value: evse.powerWatts, context, measurand: 'Power.Active.Import', location: 'Outlet', unitOfMeasure: { unit: 'W' } },
        { value: this.config.voltage, context, measurand: 'Voltage', location: 'Outlet', unitOfMeasure: { unit: 'V' } },
        { value: currentAmps, context, measurand: 'Current.Import', location: 'Outlet', unitOfMeasure: { unit: 'A' } },
        { value: Math.floor(evse.stateOfChargePercent), context, measurand: 'SoC', location: 'EV', unitOfMeasure: { unit: 'Percent' } },
      );
    }
    return { timestamp: new Date().toISOString(), sampledValue };
  }

  private reboot(reason: BootReason): void {
    this.resetPending = false;
    this.bootReason = reason;
    this.log('info', `Reset (${reason}): rebooting`);
    this.ws?.close();
  }

  // ------------------------------------------------------------------------
  // Device model
  // ------------------------------------------------------------------------
  private setVariable(componentName: string, variableName: string, value: string, readonly = false,
      variableInstance: string = null, componentInstance: string = null): void {
    // Instance of the variable, e.g. ItemsPerMessage of GetVariables
    this.deviceModel.set(buildVariableKey(componentName, variableName, componentInstance, variableInstance), { value, readonly });
  }

  private getVariable(componentName: string, variableName: string): string | undefined {
    return this.deviceModel.get(buildVariableKey(componentName, variableName))?.value;
  }

  private findVariable(component: ComponentVariableRef, variable: ComponentVariableRef): { entry?: DeviceModelVariable; status: string } {
    const entry = this.deviceModel.get(buildVariableKey(
      String(component?.name), String(variable?.name), component?.instance, variable?.instance));
    if (entry) {
      return { entry, status: 'Accepted' };
    }
    const componentPrefix = `${String(component?.name)}/${String(component?.instance ?? '')}|`;
    const componentKnown = [...this.deviceModel.keys()].some((key) => key.startsWith(componentPrefix));
    return { status: componentKnown ? 'UnknownVariable' : 'UnknownComponent' };
  }

  // ------------------------------------------------------------------------
  // Commands from the server
  // ------------------------------------------------------------------------
  private handleCommand(action: string, payload: Record<string, any>): Record<string, unknown> {
    switch (action) {
      case 'RequestStartTransaction':
        return this.handleRequestStartTransaction(payload);
      case 'RequestStopTransaction':
        return this.handleRequestStopTransaction(payload);
      case 'GetTransactionStatus':
        return this.handleGetTransactionStatus(payload);
      case 'UnlockConnector':
        return this.handleUnlockConnector(payload);
      case 'Reset':
        return this.handleReset(payload);
      case 'ChangeAvailability':
        return this.handleChangeAvailability(payload);
      case 'GetVariables':
        return this.handleGetVariables(payload);
      case 'SetVariables':
        return this.handleSetVariables(payload);
      case 'TriggerMessage':
        return this.handleTriggerMessage(payload);
      case 'GetLocalListVersion':
        return { versionNumber: this.localListVersion };
      case 'SendLocalList':
        return this.handleSendLocalList(payload);
      case 'ClearCache':
        return { status: 'Accepted' };
      case 'DataTransfer':
        return { status: 'UnknownVendorId' };
      case 'GetBaseReport':
        return { status: 'NotSupported' };
      case 'GetLog':
      case 'UpdateFirmware':
      case 'SetChargingProfile':
      case 'GetCompositeSchedule':
      case 'CancelReservation':
        return { status: 'Rejected' };
      case 'ClearChargingProfile':
        return { status: 'Unknown' };
      case 'ReserveNow':
        return { status: 'Rejected' };
      default:
        throw new OcppCallError('NotImplemented', `Action '${action}' is not supported`);
    }
  }

  private handleRequestStartTransaction(payload: Record<string, any>): Record<string, unknown> {
    const idToken = payload.idToken as { idToken: string; type: string };
    const evse = payload.evseId ?
      this.evses.get(Number(payload.evseId)) :
      [...this.evses.values()].find((candidate) => this.canStart(candidate));
    if (!idToken?.idToken || !evse || !this.canStart(evse)) {
      this.log('warning', `Remote start refused on gun ${String(payload.evseId ?? '-')}`);
      return { status: 'Rejected' };
    }
    const transactionId = randomUUID();
    // Reserved for this session until the Started event is answered
    evse.transaction = {
      transactionId,
      seqNo: 0,
      remoteStartId: Number.isInteger(payload.remoteStartId) ? payload.remoteStartId : null,
      idToken: { idToken: idToken.idToken, type: idToken.type },
      startMeterWh: evse.meterWh,
      chargingState: 'EVConnected',
      starting: true,
      ending: false,
    };
    setTimeout(() => {
      this.startTransaction(evse).catch((error: Error) => {
        this.log('error', `Transaction not started on gun ${evse.evseId}: ${error.message}`);
        if (evse.transaction?.transactionId === transactionId) {
          evse.transaction = null;
        }
      });
    }, this.config.commandDelayMillis);
    return { status: 'Accepted', transactionId };
  }

  private canStart(evse: VirtualEvseState): boolean {
    return !evse.transaction && !evse.inoperative && evse.carPlugged && !this.resetPending;
  }

  private handleRequestStopTransaction(payload: Record<string, any>): Record<string, unknown> {
    const evse = this.findEvseOfTransaction(payload.transactionId);
    if (!evse || evse.transaction.ending) {
      return { status: 'Rejected' };
    }
    this.endTransactionLater(evse, 'RemoteStop', 'Remote');
    return { status: 'Accepted' };
  }

  // The sessions of a previous run are not ongoing anymore (lost by the restart)
  private handleGetTransactionStatus(payload: Record<string, any>): Record<string, unknown> {
    if (!payload.transactionId) {
      return { messagesInQueue: false };
    }
    return { ongoingIndicator: !!this.findEvseOfTransaction(payload.transactionId), messagesInQueue: false };
  }

  private handleUnlockConnector(payload: Record<string, any>): Record<string, unknown> {
    const evse = this.evses.get(Number(payload.evseId));
    if (!evse || Number(payload.connectorId) !== CONNECTOR_ID) {
      return { status: 'UnknownConnector' };
    }
    // The cable stays locked during an authorized session
    if (evse.transaction) {
      return { status: 'OngoingAuthorizedTransaction' };
    }
    return { status: 'Unlocked' };
  }

  private handleReset(payload: Record<string, any>): Record<string, unknown> {
    if (payload.evseId) {
      // Reset of a single EVSE is not supported
      return { status: 'Rejected' };
    }
    const evsesWithTransaction = [...this.evses.values()].filter((evse) => evse.transaction);
    if (payload.type === 'OnIdle' && evsesWithTransaction.length > 0) {
      // Done once the sessions are finished
      this.resetPending = true;
      return { status: 'Scheduled' };
    }
    setTimeout(() => {
      void (async () => {
        for (const evse of evsesWithTransaction) {
          await this.endTransaction(evse, 'ResetCommand', 'ImmediateReset').catch((error: Error) => this.log('warning', `Stop on reset failed: ${error.message}`));
        }
        this.reboot('RemoteReset');
      })();
    }, this.config.commandDelayMillis);
    return { status: 'Accepted' };
  }

  private handleChangeAvailability(payload: Record<string, any>): Record<string, unknown> {
    const evseId = Number(payload.evse?.id) || 0;
    const inoperative = payload.operationalStatus === 'Inoperative';
    const evses = evseId === 0 ? [...this.evses.values()] : [this.evses.get(evseId)].filter((evse) => evse);
    if (evses.length === 0) {
      return { status: 'Rejected' };
    }
    let scheduled = false;
    for (const evse of evses) {
      evse.inoperative = inoperative;
      if (evse.transaction) {
        // Applied at the end of the session
        scheduled = scheduled || inoperative;
        continue;
      }
      this.updateConnectorStatus(evse);
    }
    return { status: scheduled ? 'Scheduled' : 'Accepted' };
  }

  private handleGetVariables(payload: Record<string, any>): Record<string, unknown> {
    const getVariableData: Record<string, any>[] = Array.isArray(payload.getVariableData) ? payload.getVariableData : [];
    return {
      getVariableResult: getVariableData.map((data) => {
        const result: Record<string, unknown> = { component: data.component, variable: data.variable };
        if (data.attributeType && data.attributeType !== 'Actual') {
          return { ...result, attributeStatus: 'NotSupportedAttributeType', attributeType: data.attributeType };
        }
        const { entry, status } = this.findVariable(data.component as ComponentVariableRef, data.variable as ComponentVariableRef);
        return entry ? { ...result, attributeStatus: status, attributeValue: entry.value } : { ...result, attributeStatus: status };
      }),
    };
  }

  private handleSetVariables(payload: Record<string, any>): Record<string, unknown> {
    const setVariableData: Record<string, any>[] = Array.isArray(payload.setVariableData) ? payload.setVariableData : [];
    return {
      setVariableResult: setVariableData.map((data) => {
        const result: Record<string, unknown> = { component: data.component, variable: data.variable };
        if (data.attributeType && data.attributeType !== 'Actual') {
          return { ...result, attributeStatus: 'NotSupportedAttributeType', attributeType: data.attributeType };
        }
        const { entry, status } = this.findVariable(data.component as ComponentVariableRef, data.variable as ComponentVariableRef);
        if (!entry) {
          return { ...result, attributeStatus: status };
        }
        if (entry.readonly) {
          return { ...result, attributeStatus: 'Rejected' };
        }
        entry.value = String(data.attributeValue);
        this.onVariableChanged(String(data.component?.name), String(data.variable?.name));
        return { ...result, attributeStatus: 'Accepted' };
      }),
    };
  }

  private onVariableChanged(componentName: string, variableName: string): void {
    if (componentName === 'OCPPCommCtrlr' && variableName === 'HeartbeatInterval' && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.startHeartbeat();
    }
    if (componentName === 'SampledDataCtrlr' && variableName === 'TxUpdatedInterval' && this.meterTimer) {
      clearInterval(this.meterTimer);
      this.startMeterValues();
    }
  }

  private handleSendLocalList(payload: Record<string, any>): Record<string, unknown> {
    if (this.getVariable('LocalAuthListCtrlr', 'Enabled') !== 'true') {
      return { status: 'Failed' };
    }
    const entries: Record<string, any>[] = Array.isArray(payload.localAuthorizationList) ? payload.localAuthorizationList : [];
    if (payload.updateType === 'Full') {
      this.localList.clear();
    }
    for (const entry of entries) {
      const idToken = String(entry.idToken?.idToken);
      // An entry without ID Token Info is removed (differential update)
      if (entry.idTokenInfo) {
        this.localList.add(idToken);
      } else {
        this.localList.delete(idToken);
      }
    }
    this.localListVersion = Number(payload.versionNumber) || 0;
    return { status: 'Accepted' };
  }

  private handleTriggerMessage(payload: Record<string, any>): Record<string, unknown> {
    const evseId = Number(payload.evse?.id) || 0;
    const evses = [...this.evses.values()].filter((evse) => evseId === 0 || evse.evseId === evseId);
    if (evseId > 0 && evses.length === 0) {
      return { status: 'Rejected' };
    }
    let send: () => Promise<unknown>;
    switch (payload.requestedMessage) {
      case 'Heartbeat':
        send = async () => this.call('Heartbeat', {});
        break;
      case 'StatusNotification':
        send = async () => {
          for (const evse of evses) {
            await this.sendStatusNotification(evse);
          }
        };
        break;
      case 'MeterValues':
        send = async () => {
          for (const evse of evses) {
            await this.call('MeterValues', { evseId: evse.evseId, meterValue: [this.buildMeterValue(evse, 'Trigger')] });
          }
        };
        break;
      case 'TransactionEvent':
        send = async () => {
          for (const evse of evses.filter((candidate) => candidate.transaction && !candidate.transaction.starting && !candidate.transaction.ending)) {
            await this.sendTransactionEvent(evse, 'Updated', 'Trigger', { includeChargingState: true, context: 'Trigger' });
          }
        };
        break;
      case 'BootNotification':
        // Already accepted
        return { status: 'Rejected' };
      default:
        return { status: 'NotImplemented' };
    }
    setTimeout(() => {
      send().catch((error: Error) => this.log('warning', `Triggered message not sent: ${error.message}`));
    }, Math.min(this.config.commandDelayMillis, 500));
    return { status: 'Accepted' };
  }

  private findEvseOfTransaction(transactionId: unknown): VirtualEvseState | undefined {
    return [...this.evses.values()].find((evse) => evse.transaction && evse.transaction.transactionId === transactionId);
  }

  private endTransactionLater(evse: VirtualEvseState, triggerReason: string, stoppedReason: string): void {
    setTimeout(() => {
      this.endTransaction(evse, triggerReason, stoppedReason).catch((error: Error) =>
        this.log('error', `Transaction not ended on gun ${evse.evseId}: ${error.message}`));
    }, this.config.commandDelayMillis);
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
        pendingRequest.resolve((message[2] ?? {}) as Record<string, any>);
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
    // At most 36 characters in OCPP 2.0.1
    const messageID = randomUUID();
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
    return this.config.url.replace(/(\/OCPP201\/[^/]+\/)[^/]+/i, '$1***');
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
