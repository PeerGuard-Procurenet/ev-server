import { Ocpp201IncomingAction, Ocpp201OutgoingAction } from '../../src/server/ocpp201/types/Ocpp201Types';
import VirtualChargingStation, { VirtualChargingStationConfig } from '../../src/integration/virtual-charger/VirtualChargingStation';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from '@jest/globals';

import { AddressInfo } from 'net';
import Ocpp201SchemaValidator from '../../src/server/ocpp201/validator/Ocpp201SchemaValidator';

type ResultHandler = (payload: unknown) => void;
type Call = { action: string; payload: Record<string, any> };

const ID_TOKEN = { idToken: 'PEV12345678', type: 'Central' };

// A fake OCPP 2.0.1 CSMS: answers the station's messages and sends it commands, over a real WebSocket.
// Every message of the station is checked against the official OCPP 2.0.1 schemas used by the server.
class FakeCsms {
  public readonly calls: Call[] = [];
  public readonly schemaErrors: string[] = [];
  public protocol: string;
  public url: string;
  public connections = 0;
  public answers: Record<string, (payload: Record<string, any>) => Record<string, unknown>> = {
    BootNotification: () => ({ status: 'Accepted', currentTime: new Date().toISOString(), interval: 60 }),
    Heartbeat: () => ({ currentTime: new Date().toISOString() }),
    TransactionEvent: (payload) => (payload.idToken ? { idTokenInfo: { status: 'Accepted' } } : {}),
  };

  private readonly server: WebSocketServer;
  private socket: WebSocket;
  private readonly results = new Map<string, { action: string; handler: ResultHandler }>();
  private counter = 0;

  public constructor() {
    this.server = new WebSocketServer({ port: 0, handleProtocols: (protocols) => protocols.values().next().value });
    this.server.on('connection', (socket, request) => {
      this.socket = socket;
      this.protocol = socket.protocol;
      this.url = request.url;
      this.connections++;
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as unknown[];
        if (message[0] === 2) {
          const action = message[2] as string;
          const payload = message[3] as Record<string, any>;
          this.check(`${action} request`, () => {
            expect((message[1] as string).length).toBeLessThanOrEqual(36);
            Ocpp201SchemaValidator.getInstance().validateIncomingRequest(action as Ocpp201IncomingAction, payload);
          });
          this.calls.push({ action, payload });
          const answer = this.answers[action] ? this.answers[action](payload) : {};
          socket.send(JSON.stringify([3, message[1], answer]));
        } else if (message[0] === 3 || message[0] === 4) {
          const pending = this.results.get(message[1] as string);
          if (pending && message[0] === 3) {
            this.check(`${pending.action} response`, () => Ocpp201SchemaValidator.getInstance().validateIncomingResponse(
              pending.action as Ocpp201OutgoingAction, message[2] as Record<string, unknown>));
          }
          pending?.handler(message[0] === 3 ? message[2] : { error: message[2] });
        }
      });
    });
  }

  public get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  public async command(action: string, payload: Record<string, unknown>): Promise<Record<string, any>> {
    const id = `csms-${++this.counter}`;
    this.check(`${action} command`, () => {
      if (Ocpp201SchemaValidator.getInstance().hasSchema(action, 'Request')) {
        Ocpp201SchemaValidator.getInstance().validateOutgoingRequest(action as Ocpp201OutgoingAction, payload);
      }
    });
    return new Promise((resolve) => {
      this.results.set(id, { action, handler: resolve });
      this.socket.send(JSON.stringify([2, id, action, payload]));
    });
  }

  public dropConnection(): void {
    this.socket?.terminate();
  }

  public async waitFor(predicate: (call: Call) => boolean, timeoutMillis = 8000): Promise<Call> {
    const start = Date.now();
    while (Date.now() - start < timeoutMillis) {
      const call = this.calls.find(predicate);
      if (call) {
        return call;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Expected message not received');
  }

  public statuses(evseId: number): string[] {
    return this.calls.filter((call) => call.action === 'StatusNotification' && call.payload.evseId === evseId).map((call) => call.payload.connectorStatus as string);
  }

  public transactionEvents(transactionId: string): Record<string, any>[] {
    return this.calls.filter((call) => call.action === 'TransactionEvent' && call.payload.transactionInfo.transactionId === transactionId).map((call) => call.payload);
  }

  public async close(): Promise<void> {
    for (const client of this.server.clients) {
      client.terminate();
    }
    await new Promise((resolve) => this.server.close(resolve));
  }

  private check(what: string, validate: () => void): void {
    try {
      validate();
    } catch (error) {
      this.schemaErrors.push(`${what}: ${(error as Error).message}`);
    }
  }
}

const buildConfig = (port: number, fields: Partial<VirtualChargingStationConfig> = {}): VirtualChargingStationConfig => ({
  url: `ws://127.0.0.1:${port}/OCPP201/TENANT/TOKEN/VIRTUAL-1`,
  chargingStationID: 'VIRTUAL-1',
  vendor: 'Virtual',
  model: 'Prepaid Simulator',
  serialNumber: 'VIRTUAL-1',
  firmwareVersion: '1.0.0',
  numberOfEvses: 2,
  evseMaxPowerWatts: 80000,
  stationMaxPowerWatts: 160000,
  voltage: 400,
  batteryCapacityWh: 60000,
  initialStateOfChargePercent: 20,
  heartbeatIntervalSecs: 60,
  meterValueIntervalSecs: 1,
  // 80 kW at 45x: 1 kWh per second
  speedFactor: 45,
  carLeaveDelaySecs: 0.5,
  nextCarDelaySecs: 0.5,
  commandDelayMillis: 100,
  reconnectDelaySecs: 1,
  requestTimeoutSecs: 5,
  ...fields,
});

let csms: FakeCsms;
let station: VirtualChargingStation;

const startStation = async (fields: Partial<VirtualChargingStationConfig> = {}, initialMeterWh = 1000000) => {
  csms = new FakeCsms();
  station = new VirtualChargingStation(buildConfig(csms.port, fields), {
    getInitialMeterWh: async () => Promise.resolve(initialMeterWh),
  });
  station.start();
  await csms.waitFor((call) => call.action === 'StatusNotification' && call.payload.evseId === 2);
};

const energyOf = (event: Record<string, any>): number =>
  event.meterValue[0].sampledValue.find((value: Record<string, any>) => value.measurand === 'Energy.Active.Import.Register').value;

const powerOf = (event: Record<string, any>): number =>
  event.meterValue[0].sampledValue.find((value: Record<string, any>) => value.measurand === 'Power.Active.Import').value;

const startTransaction = async (evseId: number, remoteStartId = 42): Promise<string> => {
  const response = await csms.command('RequestStartTransaction', { idToken: ID_TOKEN, remoteStartId, evseId });
  expect(response.status).toBe('Accepted');
  const transactionId = response.transactionId as string;
  await csms.waitFor((call) => call.action === 'TransactionEvent' && call.payload.eventType === 'Started' &&
    call.payload.transactionInfo.transactionId === transactionId);
  return transactionId;
};

afterEach(async () => {
  station?.stop();
  await csms?.close();
  // Every message exchanged must be valid OCPP 2.0.1
  expect(csms?.schemaErrors ?? []).toEqual([]);
});

describe('Virtual OCPP 2.0.1 charging station', () => {
  it('should boot like an OCPP 2.0.1 charging station with a car plugged into each gun', async () => {
    await startStation();
    expect(csms.protocol).toBe('ocpp2.0.1');
    expect(csms.url).toBe('/OCPP201/TENANT/TOKEN/VIRTUAL-1');
    const boot = await csms.waitFor((call) => call.action === 'BootNotification');
    expect(boot.payload).toEqual({
      reason: 'PowerUp',
      chargingStation: { vendorName: 'Virtual', model: 'Prepaid Simulator', serialNumber: 'VIRTUAL-1', firmwareVersion: '1.0.0' },
    });
    // Occupied without a transaction: shown as Preparing by the platform
    expect(csms.statuses(1)).toEqual(['Occupied']);
    expect(csms.statuses(2)).toEqual(['Occupied']);
    expect(csms.calls.find((call) => call.action === 'StatusNotification').payload.connectorId).toBe(1);
    expect(station.isBooted()).toBe(true);
  });

  it('should run a full remote session: start with the remote start ID, meter values, stop, car leaving and next car', async () => {
    await startStation();
    const transactionId = await startTransaction(1, 4242);
    const started = csms.transactionEvents(transactionId)[0];
    expect(started).toMatchObject({
      eventType: 'Started', triggerReason: 'RemoteStart', seqNo: 0,
      transactionInfo: { transactionId, remoteStartId: 4242, chargingState: 'Charging' },
      idToken: ID_TOKEN, evse: { id: 1, connectorId: 1 },
    });
    expect(started.meterValue[0].sampledValue[0]).toMatchObject({ context: 'Transaction.Begin', value: 1000000 });
    // Energy delivered: about 1 kWh per second
    await csms.waitFor((call) => call.action === 'TransactionEvent' && call.payload.eventType === 'Updated' &&
      call.payload.transactionInfo.transactionId === transactionId && energyOf(call.payload) >= 1002000);
    const stopResponse = await csms.command('RequestStopTransaction', { transactionId });
    expect(stopResponse.status).toBe('Accepted');
    const ended = (await csms.waitFor((call) => call.action === 'TransactionEvent' && call.payload.eventType === 'Ended')).payload;
    expect(ended).toMatchObject({
      triggerReason: 'RemoteStop', transactionInfo: { transactionId, stoppedReason: 'Remote', chargingState: 'EVConnected' },
    });
    expect(ended.meterValue[0].sampledValue[0].context).toBe('Transaction.End');
    // Sequence numbers increase without gaps
    const events = csms.transactionEvents(transactionId);
    expect(events.map((event) => event.seqNo)).toEqual(events.map((_event, index) => index));
    // Meter never goes down
    const energies = events.map(energyOf);
    expect(energies).toEqual([...energies].sort((a, b) => a - b));
    // The car leaves, the next car is plugged in
    await csms.waitFor((call) => call.action === 'StatusNotification' && call.payload.evseId === 1 && call.payload.connectorStatus === 'Available');
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(csms.statuses(1)).toEqual(['Occupied', 'Available', 'Occupied']);
    // Stopping an ended transaction is refused
    expect((await csms.command('RequestStopTransaction', { transactionId })).status).toBe('Rejected');
  });

  it('should share the station power between the guns that charge', async () => {
    await startStation({ stationMaxPowerWatts: 100000 });
    const transaction1 = await startTransaction(1, 1);
    const transaction2 = await startTransaction(2, 2);
    const updated = async (transactionId: string) => (await csms.waitFor((call) => call.action === 'TransactionEvent' &&
      call.payload.eventType === 'Updated' && call.payload.transactionInfo.transactionId === transactionId)).payload;
    expect(powerOf(await updated(transaction1))).toBe(50000);
    expect(powerOf(await updated(transaction2))).toBe(50000);
    // Refused: both guns are in use
    expect((await csms.command('RequestStartTransaction', { idToken: ID_TOKEN, remoteStartId: 3 })).status).toBe('Rejected');
  });

  it('should suspend the session when the car is full (SuspendedEV)', async () => {
    // 2 kWh to charge
    await startStation({ batteryCapacityWh: 2500, initialStateOfChargePercent: 20 });
    const transactionId = await startTransaction(1);
    const suspended = (await csms.waitFor((call) => call.action === 'TransactionEvent' &&
      call.payload.transactionInfo.chargingState === 'SuspendedEV')).payload;
    expect(suspended).toMatchObject({ eventType: 'Updated', triggerReason: 'ChargingStateChanged', transactionInfo: { transactionId } });
    expect(powerOf(suspended)).toBe(0);
    expect(energyOf(suspended)).toBe(1002000);
    // The session stays open until it is stopped
    expect(station.getEvses()[0].transaction?.transactionId).toBe(transactionId);
  });

  it('should end the session at once when the CSMS refuses the ID Token', async () => {
    await startStation();
    csms.answers.TransactionEvent = (payload) => (payload.idToken ? { idTokenInfo: { status: 'Invalid' } } : {});
    const response = await csms.command('RequestStartTransaction', { idToken: ID_TOKEN, remoteStartId: 7, evseId: 1 });
    const ended = (await csms.waitFor((call) => call.action === 'TransactionEvent' && call.payload.eventType === 'Ended')).payload;
    expect(ended).toMatchObject({
      triggerReason: 'Deauthorized', transactionInfo: { transactionId: response.transactionId, stoppedReason: 'DeAuthorized' },
    });
  });

  it('should answer GetTransactionStatus: the sessions of a previous run are not ongoing anymore', async () => {
    await startStation();
    expect(await csms.command('GetTransactionStatus', {})).toEqual({ messagesInQueue: false });
    expect(await csms.command('GetTransactionStatus', { transactionId: 'lost-in-restart' })).toEqual({ ongoingIndicator: false, messagesInQueue: false });
    const transactionId = await startTransaction(1);
    expect(await csms.command('GetTransactionStatus', { transactionId })).toEqual({ ongoingIndicator: true, messagesInQueue: false });
  });

  it('should expose a device model and accept the Local Authorization List', async () => {
    await startStation();
    const variables = await csms.command('GetVariables', { getVariableData: [
      { component: { name: 'DeviceDataCtrlr' }, variable: { name: 'ItemsPerMessage', instance: 'GetVariables' } },
      { component: { name: 'OCPPCommCtrlr' }, variable: { name: 'HeartbeatInterval' } },
      { component: { name: 'OCPPCommCtrlr' }, variable: { name: 'Unknown' } },
      { component: { name: 'UnknownCtrlr' }, variable: { name: 'Enabled' } },
    ] });
    expect(variables.getVariableResult.map((result: Record<string, unknown>) => [result.attributeStatus, result.attributeValue ?? null])).toEqual([
      ['Accepted', '50'], ['Accepted', '60'], ['UnknownVariable', null], ['UnknownComponent', null],
    ]);
    // As done by the server after the boot
    const set = await csms.command('SetVariables', { setVariableData: [
      { component: { name: 'LocalAuthListCtrlr' }, variable: { name: 'Enabled' }, attributeValue: 'true' },
      { component: { name: 'AuthCtrlr' }, variable: { name: 'LocalAuthorizeOffline' }, attributeValue: 'true' },
      { component: { name: 'LocalAuthListCtrlr' }, variable: { name: 'Entries' }, attributeValue: '5' },
    ] });
    expect(set.setVariableResult.map((result: Record<string, unknown>) => result.attributeStatus)).toEqual(['Accepted', 'Accepted', 'Rejected']);
    expect((await csms.command('GetLocalListVersion', {})).versionNumber).toBe(0);
    expect((await csms.command('SendLocalList', { versionNumber: 3, updateType: 'Full', localAuthorizationList: [
      { idToken: { idToken: 'TAG1', type: 'ISO14443' }, idTokenInfo: { status: 'Accepted' } },
    ] })).status).toBe('Accepted');
    expect((await csms.command('GetLocalListVersion', {})).versionNumber).toBe(3);
    expect(station.getLocalList()).toEqual({ versionNumber: 3, idTokens: ['TAG1'] });
  });

  it('should answer the other commands like a real charging station', async () => {
    await startStation();
    const transactionId = await startTransaction(1);
    expect((await csms.command('UnlockConnector', { evseId: 1, connectorId: 1 })).status).toBe('OngoingAuthorizedTransaction');
    expect((await csms.command('UnlockConnector', { evseId: 2, connectorId: 1 })).status).toBe('Unlocked');
    expect((await csms.command('UnlockConnector', { evseId: 9, connectorId: 1 })).status).toBe('UnknownConnector');
    // Gun 2 out of service, then back
    expect((await csms.command('ChangeAvailability', { operationalStatus: 'Inoperative', evse: { id: 2 } })).status).toBe('Accepted');
    await csms.waitFor((call) => call.action === 'StatusNotification' && call.payload.evseId === 2 && call.payload.connectorStatus === 'Unavailable');
    expect((await csms.command('RequestStartTransaction', { idToken: ID_TOKEN, remoteStartId: 5, evseId: 2 })).status).toBe('Rejected');
    expect((await csms.command('ChangeAvailability', { operationalStatus: 'Operative', evse: { id: 2 } })).status).toBe('Accepted');
    // Gun 1 has a session: applied at its end
    expect((await csms.command('ChangeAvailability', { operationalStatus: 'Inoperative', evse: { id: 1 } })).status).toBe('Scheduled');
    expect((await csms.command('ChangeAvailability', { operationalStatus: 'Operative', evse: { id: 1 } })).status).toBe('Accepted');
    // Triggered messages
    expect((await csms.command('TriggerMessage', { requestedMessage: 'MeterValues', evse: { id: 1 } })).status).toBe('Accepted');
    await csms.waitFor((call) => call.action === 'MeterValues' && call.payload.evseId === 1);
    expect((await csms.command('TriggerMessage', { requestedMessage: 'BootNotification' })).status).toBe('Rejected');
    expect((await csms.command('ClearCache', {})).status).toBe('Accepted');
    expect((await csms.command('DataTransfer', { vendorId: 'Other' })).status).toBe('UnknownVendorId');
    expect(await csms.command('CostUpdated', { totalCost: 1, transactionId })).toEqual({ error: 'NotImplemented' });
    // Reset when idle: scheduled until the session ends, then reboot
    expect((await csms.command('Reset', { type: 'OnIdle' })).status).toBe('Scheduled');
    expect((await csms.command('RequestStopTransaction', { transactionId })).status).toBe('Accepted');
    await csms.waitFor((call) => call.action === 'BootNotification' && call.payload.reason === 'ScheduledReset');
    expect(csms.connections).toBe(2);
  });

  it('should end the sessions on an immediate reset and boot again', async () => {
    await startStation();
    const transactionId = await startTransaction(1);
    expect((await csms.command('Reset', { type: 'Immediate' })).status).toBe('Accepted');
    const ended = (await csms.waitFor((call) => call.action === 'TransactionEvent' && call.payload.eventType === 'Ended')).payload;
    expect(ended).toMatchObject({ triggerReason: 'ResetCommand', transactionInfo: { transactionId, stoppedReason: 'ImmediateReset' } });
    await csms.waitFor((call) => call.action === 'BootNotification' && call.payload.reason === 'RemoteReset');
  });

  it('should reconnect and boot again when the connection is lost, keeping its meters', async () => {
    await startStation({}, 5000);
    csms.dropConnection();
    await csms.waitFor((call) => call.action === 'BootNotification' && csms.connections === 2, 5000);
    await csms.waitFor(() => csms.statuses(2).length === 2);
    const transactionId = await startTransaction(1);
    expect(energyOf(csms.transactionEvents(transactionId)[0])).toBe(5000);
  });
});
