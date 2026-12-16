import { afterEach, describe, expect, it } from '@jest/globals';
import VirtualChargingStation, { VirtualChargingStationConfig, VirtualOpenTransaction } from '../../src/integration/virtual-charger/VirtualChargingStation';
import WebSocket, { WebSocketServer } from 'ws';

import { AddressInfo } from 'net';

type ResultHandler = (payload: unknown) => void;

// A fake central system: answers the station's messages and sends it commands, over a real WebSocket
class FakeCentralSystem {
  public readonly calls: { action: string; payload: Record<string, any> }[] = [];
  public protocol: string;
  public url: string;
  public answers: Record<string, (payload: Record<string, any>) => Record<string, unknown>> = {
    BootNotification: () => ({ status: 'Accepted', currentTime: new Date().toISOString(), interval: 60 }),
    StartTransaction: () => ({ transactionId: 77, idTagInfo: { status: 'Accepted' } }),
  };

  private readonly server: WebSocketServer;
  private socket: WebSocket;
  private readonly results = new Map<string, ResultHandler>();
  private counter = 0;

  public constructor() {
    this.server = new WebSocketServer({ port: 0, handleProtocols: (protocols) => protocols.values().next().value });
    this.server.on('connection', (socket, request) => {
      this.socket = socket;
      this.protocol = socket.protocol;
      this.url = request.url;
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as unknown[];
        if (message[0] === 2) {
          const action = message[2] as string;
          const payload = message[3] as Record<string, any>;
          this.calls.push({ action, payload });
          const answer = this.answers[action] ? this.answers[action](payload) : {};
          socket.send(JSON.stringify([3, message[1], answer]));
        } else if (message[0] === 3 || message[0] === 4) {
          this.results.get(message[1] as string)?.(message[0] === 3 ? message[2] : { error: message[2] });
        }
      });
    });
  }

  public get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  public async command(action: string, payload: Record<string, unknown>): Promise<Record<string, any>> {
    const id = `cs-${++this.counter}`;
    return new Promise((resolve) => {
      this.results.set(id, resolve);
      this.socket.send(JSON.stringify([2, id, action, payload]));
    });
  }

  public dropConnection(): void {
    this.socket?.terminate();
  }

  public async waitFor(predicate: (call: { action: string; payload: Record<string, any> }) => boolean, timeoutMillis = 8000): Promise<{ action: string; payload: Record<string, any> }> {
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

  public statuses(connectorId: number): string[] {
    return this.calls.filter((call) => call.action === 'StatusNotification' && call.payload.connectorId === connectorId).map((call) => call.payload.status as string);
  }

  public async close(): Promise<void> {
    for (const client of this.server.clients) {
      client.terminate();
    }
    await new Promise((resolve) => this.server.close(resolve));
  }
}

const buildConfig = (port: number, fields: Partial<VirtualChargingStationConfig> = {}): VirtualChargingStationConfig => ({
  url: `ws://127.0.0.1:${port}/OCPP16/TENANT/TOKEN/VIRTUAL-1`,
  chargingStationID: 'VIRTUAL-1',
  vendor: 'Virtual',
  model: 'Prepaid Simulator',
  serialNumber: 'VIRTUAL-1',
  firmwareVersion: '1.0.0',
  numberOfConnectors: 2,
  connectorMaxPowerWatts: 80000,
  stationMaxPowerWatts: 160000,
  voltage: 400,
  batteryCapacityWh: 60000,
  initialStateOfChargePercent: 20,
  heartbeatIntervalSecs: 60,
  meterValueIntervalSecs: 1,
  // 80 kW at 45x: 1 kWh per second
  speedFactor: 45,
  replugDelaySecs: 1,
  reconnectDelaySecs: 1,
  requestTimeoutSecs: 5,
  ...fields,
});

let centralSystem: FakeCentralSystem;
let station: VirtualChargingStation;

const startStation = async (fields: Partial<VirtualChargingStationConfig> = {}, openTransactions: VirtualOpenTransaction[] = [], initialMeterWh = 1000000) => {
  centralSystem = new FakeCentralSystem();
  station = new VirtualChargingStation(buildConfig(centralSystem.port, fields), {
    getInitialMeterWh: async () => Promise.resolve(initialMeterWh),
    getOpenTransactions: async () => Promise.resolve(openTransactions),
  });
  station.start();
  await centralSystem.waitFor((call) => call.action === 'StatusNotification' && call.payload.connectorId === 2);
};

afterEach(async () => {
  station?.stop();
  await centralSystem?.close();
});

describe('Virtual charging station', () => {
  it('should boot like an OCPP 1.6 charging station with a car plugged into each gun', async () => {
    await startStation();
    expect(centralSystem.protocol).toBe('ocpp1.6');
    expect(centralSystem.url).toBe('/OCPP16/TENANT/TOKEN/VIRTUAL-1');
    expect(centralSystem.calls[0]).toEqual({ action: 'BootNotification', payload: expect.objectContaining({ chargePointVendor: 'Virtual', chargePointModel: 'Prepaid Simulator' }) });
    expect(centralSystem.statuses(0)).toEqual(['Available']);
    expect(centralSystem.statuses(1)).toEqual(['Preparing']);
    expect(centralSystem.statuses(2)).toEqual(['Preparing']);
    expect(station.isBooted()).toBe(true);
  });

  it('should run a whole remote session: start, meter values, remote stop, next car', async () => {
    await startStation();
    await expect(centralSystem.command('RemoteStartTransaction', { connectorId: 1, idTag: 'PEVABCD1234' })).resolves.toEqual({ status: 'Accepted' });
    const start = await centralSystem.waitFor((call) => call.action === 'StartTransaction');
    expect(start.payload).toMatchObject({ connectorId: 1, idTag: 'PEVABCD1234', meterStart: 1000000 });
    await centralSystem.waitFor((call) => call.action === 'StatusNotification' && call.payload.status === 'Charging');
    // Periodic meter values with energy, power, voltage, current and state of charge
    const sample = await centralSystem.waitFor((call) => call.action === 'MeterValues' &&
      call.payload.meterValue[0].sampledValue[0].context === 'Sample.Periodic' && Number(call.payload.meterValue[0].sampledValue[0].value) > 1000000);
    expect(sample.payload.transactionId).toBe(77);
    expect(sample.payload.meterValue[0].sampledValue.map((value) => value.measurand)).toEqual(
      ['Energy.Active.Import.Register', 'Power.Active.Import', 'Voltage', 'Current.Import', 'SoC']);
    expect(sample.payload.meterValue[0].sampledValue[1].value).toBe('80000');
    // Busy gun
    await expect(centralSystem.command('RemoteStartTransaction', { connectorId: 1, idTag: 'OTHER' })).resolves.toEqual({ status: 'Rejected' });
    await expect(centralSystem.command('RemoteStopTransaction', { transactionId: 999 })).resolves.toEqual({ status: 'Rejected' });
    await expect(centralSystem.command('RemoteStopTransaction', { transactionId: 77 })).resolves.toEqual({ status: 'Accepted' });
    const stop = await centralSystem.waitFor((call) => call.action === 'StopTransaction');
    expect(stop.payload).toMatchObject({ transactionId: 77, idTag: 'PEVABCD1234', reason: 'Remote' });
    expect(stop.payload.meterStop).toBeGreaterThan(1000000);
    expect(stop.payload.transactionData[0].sampledValue[0]).toMatchObject({ value: String(stop.payload.meterStop), context: 'Transaction.End' });
    // The car leaves, the next one is plugged in
    await centralSystem.waitFor((call) => call.action === 'StatusNotification' && call.payload.connectorId === 1 && call.payload.status === 'Preparing' &&
      centralSystem.calls.indexOf(call) > centralSystem.calls.indexOf(stop));
    expect(centralSystem.statuses(1)).toEqual(['Preparing', 'Charging', 'Finishing', 'Preparing']);
  });

  it('should share the station power between the guns', async () => {
    await startStation({ connectorMaxPowerWatts: 120000, speedFactor: 1 });
    centralSystem.answers.StartTransaction = (payload) => ({ transactionId: 100 + Number(payload.connectorId), idTagInfo: { status: 'Accepted' } });
    await centralSystem.command('RemoteStartTransaction', { connectorId: 1, idTag: 'TAG1' });
    await centralSystem.command('RemoteStartTransaction', { connectorId: 2, idTag: 'TAG2' });
    await centralSystem.waitFor((call) => call.action === 'StartTransaction' && call.payload.connectorId === 2);
    // A periodic sample sent once both guns charge
    const bothCharging = (call: { action: string; payload: Record<string, any> }) => centralSystem.calls.some((other) =>
      other.action === 'StartTransaction' && other.payload.connectorId === 2 && centralSystem.calls.indexOf(other) < centralSystem.calls.indexOf(call));
    const powerOf = async (transactionId: number) => centralSystem.waitFor((call) => call.action === 'MeterValues' && call.payload.transactionId === transactionId &&
      call.payload.meterValue[0].sampledValue[0].context === 'Sample.Periodic' && bothCharging(call));
    expect((await powerOf(101)).payload.meterValue[0].sampledValue[1].value).toBe('80000');
    expect((await powerOf(102)).payload.meterValue[0].sampledValue[1].value).toBe('80000');
  });

  it('should stop drawing power when the car is full', async () => {
    // 2 kWh of room in the battery
    await startStation({ batteryCapacityWh: 10000, initialStateOfChargePercent: 80 });
    await centralSystem.command('RemoteStartTransaction', { connectorId: 1, idTag: 'TAG1' });
    await centralSystem.waitFor((call) => call.action === 'StatusNotification' && call.payload.status === 'SuspendedEV');
    const full = await centralSystem.waitFor((call) => call.action === 'MeterValues' && call.payload.meterValue[0].sampledValue[4].value === '100');
    expect(Number(full.payload.meterValue[0].sampledValue[0].value)).toBe(1002000);
    expect(full.payload.meterValue[0].sampledValue[1].value).toBe('0');
  });

  it('should end the session when the server refuses the tag', async () => {
    await startStation();
    centralSystem.answers.StartTransaction = () => ({ transactionId: 78, idTagInfo: { status: 'Invalid' } });
    await centralSystem.command('RemoteStartTransaction', { connectorId: 2, idTag: 'UNKNOWN' });
    const stop = await centralSystem.waitFor((call) => call.action === 'StopTransaction');
    expect(stop.payload).toMatchObject({ transactionId: 78, reason: 'DeAuthorized' });
  });

  it('should end the transactions left open by a restart', async () => {
    await startStation({}, [{ connectorId: 1, transactionId: 55, tagID: 'PEVOLD00001', meterStopWh: 1003500 }]);
    const stop = centralSystem.calls.find((call) => call.action === 'StopTransaction');
    expect(stop.payload).toMatchObject({ transactionId: 55, idTag: 'PEVOLD00001', meterStop: 1003500, reason: 'Reboot' });
    // Before the guns are announced
    expect(centralSystem.calls.indexOf(stop)).toBeLessThan(centralSystem.calls.findIndex((call) => call.action === 'StatusNotification'));
    // The meter carries on from there
    await centralSystem.command('RemoteStartTransaction', { connectorId: 1, idTag: 'TAG1' });
    expect((await centralSystem.waitFor((call) => call.action === 'StartTransaction')).payload.meterStart).toBe(1003500);
  });

  it('should answer the other commands of the server', async () => {
    await startStation();
    await expect(centralSystem.command('GetConfiguration', { key: ['HeartbeatInterval', 'Unknown'] })).resolves.toEqual({
      configurationKey: [{ key: 'HeartbeatInterval', readonly: false, value: '60' }], unknownKey: ['Unknown'],
    });
    await expect(centralSystem.command('ChangeConfiguration', { key: 'MeterValueSampleInterval', value: '5' })).resolves.toEqual({ status: 'Accepted' });
    await expect(centralSystem.command('ChangeConfiguration', { key: 'NumberOfConnectors', value: '5' })).resolves.toEqual({ status: 'Rejected' });
    await expect(centralSystem.command('ChangeAvailability', { connectorId: 2, type: 'Inoperative' })).resolves.toEqual({ status: 'Accepted' });
    await centralSystem.waitFor((call) => call.action === 'StatusNotification' && call.payload.connectorId === 2 && call.payload.status === 'Unavailable');
    await expect(centralSystem.command('RemoteStartTransaction', { connectorId: 2, idTag: 'TAG2' })).resolves.toEqual({ status: 'Rejected' });
    await expect(centralSystem.command('ChangeAvailability', { connectorId: 2, type: 'Operative' })).resolves.toEqual({ status: 'Accepted' });
    await expect(centralSystem.command('UnlockConnector', { connectorId: 1 })).resolves.toEqual({ status: 'Unlocked' });
    await expect(centralSystem.command('ClearCache', {})).resolves.toEqual({ status: 'Accepted' });
    await expect(centralSystem.command('TriggerMessage', { requestedMessage: 'Heartbeat' })).resolves.toEqual({ status: 'Accepted' });
    await centralSystem.waitFor((call) => call.action === 'Heartbeat');
    await expect(centralSystem.command('Foo', {})).resolves.toEqual({ error: 'NotImplemented' });
  });

  it('should reconnect and boot again when the connection drops', async () => {
    await startStation();
    centralSystem.dropConnection();
    const bootCount = () => centralSystem.calls.filter((call) => call.action === 'BootNotification').length;
    const start = Date.now();
    while (bootCount() < 2 && Date.now() - start < 8000) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(bootCount()).toBe(2);
  });
});
