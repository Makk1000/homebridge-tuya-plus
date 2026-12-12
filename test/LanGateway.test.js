'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');
const {LanGateway, encodeFrame, decodeFrame, deriveSessionKey, controlPayload, queryPayload, childReport} = require('../lib/LanGateway');
const LanGatewayDevice = require('../lib/LanGatewayDevice');
const BaseAccessory = require('../lib/BaseAccessory');

const KEY = Buffer.from('0123456789abcdef');
const GATEWAY = 'example-gateway';
const CID1 = '001122334455';
const CID2 = '001122334466';

class SocketStub extends EventEmitter {
    constructor() {
        super();
        this.written = [];
        this.destroyed = false;
    }
    setNoDelay() {}
    setKeepAlive() {}
    write(packet, callback) {
        this.written.push(packet);
        callback();
        return true;
    }
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.emit('close');
    }
}

const makeLog = () => ({debug: jest.fn()});
const setup = () => {
    const sockets = [];
    const gateway = new LanGateway({id: GATEWAY, ip: '192.0.2.10', key: KEY.toString(),
        version: '3.4', commandGapMs: 350}, makeLog(), () => {
        const socket = new SocketStub();
        sockets.push(socket);
        return socket;
    });
    const makeChild = (id, cid) => new LanGatewayDevice({
        id, type: 'RGBTWLight', name: id,
        lanSubDevice: {gatewayId: GATEWAY, cid}
    }, gateway, makeLog());
    const child1 = makeChild('light1', CID1);
    const child2 = makeChild('light2', CID2);
    child1._connect();
    child2._connect();
    return {gateway, sockets, child1, child2};
};

const connect = (gateway, socket) => {
    socket.emit('connect');
    const remote = Buffer.alloc(16, 42);
    const nonce = Buffer.from(gateway.localNonce);
    const mac = crypto.createHmac('sha256', KEY).update(nonce).digest();
    const frame = encodeFrame(KEY, 1, 4, Buffer.concat([remote, mac]), 0);
    // Real TCP connections may split frames at any byte boundary.
    socket.emit('data', frame.subarray(0, 3));
    socket.emit('data', frame.subarray(3, 26));
    socket.emit('data', frame.subarray(26));
    expect(gateway.ready).toBe(true);
    expect(gateway.sessionKey).toEqual(deriveSessionKey(KEY, nonce, remote));
    expect(socket.written.map(packet => packet.readUInt32BE(8))).toEqual([3, 5]);
};

const receive = (gateway, socket, cid, dps, cmd = 8) => {
    socket.emit('data', encodeFrame(gateway.sessionKey, 12, cmd,
        {protocol: 4, t: 1, data: {cid, dps}}, 0));
};
const latest = (gateway, socket) => decodeFrame(gateway.sessionKey, socket.written.at(-1));

describe('Tuya 3.4 gateway framing', () => {
    test('child control and query envelopes match the verified CID transport', () => {
        expect(controlPayload(CID1, {'1': true}, 123)).toEqual({
            protocol: 5, t: 123, cid: CID1, data: {cid: CID1, ctype: 0, dps: {'1': true}}
        });
        expect(queryPayload(CID2)).toEqual({cid: CID2});
        const data = controlPayload(CID1, {'11': 'APBkUA=='}, 123);
        expect(decodeFrame(KEY, encodeFrame(KEY, 1, 13, data))).toEqual({cmd: 13, retcode: 0, payload: data});
        expect(decodeFrame(KEY, encodeFrame(KEY, 1, 13, data, 0))).toEqual({cmd: 13, retcode: 0, payload: data});
    });

    test('rejects tampered authenticated frame and conflicting CIDs', () => {
        const frame = encodeFrame(KEY, 1, 16, {cid: CID1}, 0);
        frame[25] ^= 1;
        expect(() => decodeFrame(KEY, frame)).toThrow('authentication');
        expect(childReport({cid: CID1, data: {cid: CID2, dps: {'1': true}}})).toBeNull();
        expect(childReport({cid: CID1, dps: {'1': false}})).toEqual({cid: CID1, dps: {'1': false}});
    });

    test('does not start with invalid configuration', () => {
        expect(() => new LanGateway({id: GATEWAY, ip: '192.0.2.10', key: 'short'}, makeLog())).toThrow();
        expect(() => new LanGateway({id: GATEWAY, ip: '192.0.2.10', key: KEY.toString(), version: '3.5'}, makeLog())).toThrow();
    });
});

describe('shared gateway connection', () => {
    let fixture;
    beforeEach(() => {
        jest.useFakeTimers();
        fixture = setup();
    });
    afterEach(() => {
        fixture.gateway.stop();
        jest.useRealTimers();
    });

    test('routes power acknowledgements by CID and serializes two child writes', async () => {
        const {gateway, sockets, child1, child2} = fixture;
        const socket = sockets[0];
        expect(sockets).toHaveLength(1);
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': true});
        receive(gateway, socket, CID2, {'1': false});
        const first = child1.update({'1': false});
        const second = child2.update({'1': true});
        expect(latest(gateway, socket).payload.data).toMatchObject({cid: CID1, dps: {'1': false}});
        receive(gateway, socket, CID2, {'1': false});
        expect(latest(gateway, socket).payload.data.cid).toBe(CID1);
        receive(gateway, socket, CID1, {'1': false}, 13);
        await jest.advanceTimersByTimeAsync(350);
        expect(await first).toBe(true);
        expect(latest(gateway, socket).payload.data).toMatchObject({cid: CID2, dps: {'1': true}});
        receive(gateway, socket, CID2, {'1': true}, 13);
        await jest.advanceTimersByTimeAsync(350);
        expect(await second).toBe(true);
        expect(child1.state['1']).toBe(false);
        expect(child2.state['1']).toBe(true);
    });

    test('concurrent power sends are paced and complete on independent matching CID reports', async () => {
        const {gateway, sockets, child1, child2} = fixture;
        const socket = sockets[0];
        gateway.maxConcurrentCommands = 2;
        gateway.gap = 100;
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': true});
        receive(gateway, socket, CID2, {'1': true});
        let firstDone = false;
        const first = child1.setPower(false).then(ok => { firstDone = true; return ok; });
        const second = child2.setPower(false);
        expect(latest(gateway, socket).payload.data.cid).toBe(CID1);
        // A report received before transmission must not complete the queued write.
        receive(gateway, socket, CID2, {'1': false}, 13);
        await jest.advanceTimersByTimeAsync(99);
        expect(latest(gateway, socket).payload.data.cid).toBe(CID1);
        await jest.advanceTimersByTimeAsync(1);
        expect(latest(gateway, socket).payload.data.cid).toBe(CID2);
        receive(gateway, socket, CID2, {'1': true}, 13);
        expect(gateway.waiters.has(CID2)).toBe(true);
        receive(gateway, socket, CID2, {'1': false}, 13);
        expect(await second).toBe(true);
        expect(firstDone).toBe(false);
        receive(gateway, socket, CID1, {'1': false}, 13);
        expect(await first).toBe(true);
    });

    test('same CID remains ordered while an independent child uses another slot', async () => {
        const {gateway, sockets, child1, child2} = fixture;
        const socket = sockets[0];
        gateway.maxConcurrentCommands = 2;
        gateway.gap = 100;
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': true});
        receive(gateway, socket, CID2, {'1': true});
        const first = child1.setPower(false);
        const later = child1.setPower(true);
        const independent = child2.setPower(false);
        await jest.advanceTimersByTimeAsync(100);
        expect(latest(gateway, socket).payload.data.cid).toBe(CID2);
        receive(gateway, socket, CID2, {'1': false}, 13);
        expect(await independent).toBe(true);
        await jest.advanceTimersByTimeAsync(100);
        expect(latest(gateway, socket).payload.data.cid).toBe(CID2);
        receive(gateway, socket, CID1, {'1': false}, 13);
        expect(await first).toBe(true);
        await jest.advanceTimersByTimeAsync(0);
        expect(latest(gateway, socket).payload.data).toMatchObject({cid: CID1, dps: {'1': true}});
        receive(gateway, socket, CID1, {'1': true}, 13);
        expect(await later).toBe(true);
    });

    test('a slow child retries independently and does not block other confirmations', async () => {
        const {gateway, sockets, child1, child2} = fixture;
        const socket = sockets[0];
        gateway.maxConcurrentCommands = 2;
        gateway.gap = 100;
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': true});
        receive(gateway, socket, CID2, {'1': true});
        const first = child1.setPower(false);
        const second = child2.setPower(false);
        await jest.advanceTimersByTimeAsync(100);
        receive(gateway, socket, CID2, {'1': false}, 13);
        expect(await second).toBe(true);
        await jest.advanceTimersByTimeAsync(1700);
        expect(latest(gateway, socket)).toEqual({cmd: 16, retcode: 0, payload: {cid: CID1}});
        receive(gateway, socket, CID1, {'1': true}, 16);
        await jest.advanceTimersByTimeAsync(100);
        expect(latest(gateway, socket).payload.data).toMatchObject({cid: CID1, dps: {'1': false}});
        receive(gateway, socket, CID1, {'1': false}, 13);
        expect(await first).toBe(true);
    });

    test('disconnect cancels outstanding and paced commands without replay', async () => {
        const {gateway, sockets, child1, child2} = fixture;
        const socket = sockets[0];
        gateway.maxConcurrentCommands = 2;
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': true});
        receive(gateway, socket, CID2, {'1': true});
        const first = child1.setPower(false);
        const second = child2.setPower(false);
        expect(socket.written.map(packet => packet.readUInt32BE(8))).toEqual([3, 5, 13]);
        socket.destroy();
        expect(await first).toBe(false);
        expect(await second).toBe(false);
        expect(gateway.waiters.size).toBe(0);
        expect(gateway.activeJobs.size).toBe(0);
        await jest.advanceTimersByTimeAsync(1000);
        connect(gateway, sockets[1]);
        expect(sockets[1].written.map(packet => packet.readUInt32BE(8))).toEqual([3, 5]);
    });

    test('an explicit power request can recover a child that stopped answering polls', async () => {
        const {gateway, sockets, child1, child2} = fixture;
        const socket = sockets[0];
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': false});
        child1.available = false;
        child1.confirmed.delete('1');

        expect(await child1.update({'1': true})).toBe(false);
        expect(await child1.update({'11': 'AHhkMg=='})).toBe(false);
        expect(await gateway.write(child1, {'1': true, '11': 'AHhkMg=='}, true)).toBe(false);
        expect(socket.written.map(packet => packet.readUInt32BE(8))).toEqual([3, 5]);

        const recovery = child1.setPower(true);
        expect(latest(gateway, socket).payload.data).toMatchObject({cid: CID1, dps: {'1': true}});
        receive(gateway, socket, CID2, {'1': true}, 13);
        expect(child1.connected).toBe(false);
        receive(gateway, socket, CID1, {'1': true}, 13);
        await jest.advanceTimersByTimeAsync(350);
        expect(await recovery).toBe(true);
        expect(child1.connected).toBe(true);
        expect(child1.state['1']).toBe(true);
        expect(child2.state['1']).toBe(true);
    });

    test('a child can be initialized by an explicit power request before its first report', async () => {
        const {gateway, sockets, child1} = fixture;
        const socket = sockets[0];
        connect(gateway, socket);
        expect(child1.registered).toBe(false);
        expect(child1.state['1']).toBeUndefined();
        expect(await child1.setPower('true')).toBe(false);
        const recovery = child1.setPower(false);
        expect(latest(gateway, socket).payload.data).toMatchObject({cid: CID1, dps: {'1': false}});
        receive(gateway, socket, CID1, {'1': false}, 13);
        await jest.advanceTimersByTimeAsync(350);
        expect(await recovery).toBe(true);
        expect(child1.registered).toBe(true);
        expect(child1.state['1']).toBe(false);
    });

    test('online reports prioritize read-only polling without assuming the power state', () => {
        const {gateway, sockets, child1} = fixture;
        const socket = sockets[0];
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': true});
        child1.nextPoll = Date.now() + 10000;
        gateway._handle({cmd: 64, retcode: 0, payload: {reqType: 'subdev_online_stat_report',
            data: {online: [], offline: [CID1]}}});
        expect(child1.connected).toBe(false);
        expect(child1.confirmed.has('1')).toBe(false);
        gateway._handle({cmd: 64, retcode: 0, payload: {reqType: 'subdev_online_stat_report',
            data: {online: [CID1], offline: []}}});
        expect(child1.connected).toBe(false);
        expect(child1.nextPoll).toBeLessThanOrEqual(Date.now());
        expect(socket.written.map(packet => packet.readUInt32BE(8))).toEqual([3, 5]);
    });

    test('queries power when the write acknowledgement is absent', async () => {
        const {gateway, sockets, child1} = fixture;
        const socket = sockets[0];
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': false});
        const write = child1.update({'1': true});
        await jest.advanceTimersByTimeAsync(1800);
        expect(latest(gateway, socket)).toEqual({cmd: 16, retcode: 0, payload: {cid: CID1}});
        receive(gateway, socket, CID1, {'1': true}, 16);
        await jest.advanceTimersByTimeAsync(350);
        expect(await write).toBe(true);
    });

    test('unacknowledged non-power writes are cached separately from confirmed reports', async () => {
        const {gateway, sockets, child1, child2} = fixture;
        const socket = sockets[0];
        const accessory = {context: {}};
        const api = {updatePlatformAccessories: jest.fn()};
        child1.attachCache(accessory, api);
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': true});
        receive(gateway, socket, CID2, {'1': false});
        const command = child1.update({'2': 'colour', '11': 'APBkUA=='});
        expect(latest(gateway, socket).payload.data.dps).toEqual({'2': 'colour'});
        await jest.advanceTimersByTimeAsync(350);
        expect(latest(gateway, socket).payload.data.dps).toEqual({'11': 'APBkUA=='});
        await jest.advanceTimersByTimeAsync(350);
        expect(await command).toBe(true);
        expect(child1.state).toMatchObject({'1': true, '2': 'colour', '11': 'APBkUA=='});
        expect(child1.confirmed.has('1')).toBe(true);
        expect(child1.confirmed.has('11')).toBe(false);
        expect(child2.state['11']).toBe('AABkMg==');
        expect(accessory.context.lanGatewayState.dps).toEqual({'2': 'colour', '11': 'APBkUA=='});
        expect(JSON.stringify(accessory.context)).not.toContain(KEY.toString());
        receive(gateway, socket, CID1, {'11': 'AHhkMg=='});
        expect(child1.confirmed.has('11')).toBe(true);
        expect(child1.state['11']).toBe('AHhkMg==');
        expect(api.updatePlatformAccessories).toHaveBeenCalled();
    });

    test('reconnects with a fresh session and never replays pending commands', async () => {
        const {gateway, sockets, child1, child2} = fixture;
        const socket = sockets[0];
        connect(gateway, socket);
        receive(gateway, socket, CID1, {'1': true});
        receive(gateway, socket, CID2, {'1': false});
        const first = child1.update({'1': false});
        const second = child2.update({'1': true});
        socket.destroy();
        expect(await first).toBe(false);
        expect(await second).toBe(false);
        expect(child1.connected).toBe(false);
        expect(child2.connected).toBe(false);
        await jest.advanceTimersByTimeAsync(1000);
        expect(sockets).toHaveLength(2);
        connect(gateway, sockets[1]);
        expect(child1.connected).toBe(false);
        expect(child1.confirmed.has('1')).toBe(false);
        receive(gateway, sockets[1], CID1, {'1': true});
        expect(child1.connected).toBe(true);
        expect(sockets[1].written.map(packet => packet.readUInt32BE(8))).toEqual([3, 5]);
    });
});

describe('explicit gateway power handler', () => {
    test('bypasses the disconnected guard only for an explicit power request', async () => {
        const instance = Object.create(BaseAccessory.prototype);
        instance.device = {context: {lanSubDevice: {gatewayId: GATEWAY, cid: CID1}},
            powerDP: '1', connected: false, setPower: jest.fn().mockResolvedValue(true)};
        instance.log = makeLog();
        instance._commError = () => new Error('No Response');
        await expect(instance.setPowerStateAsync('1', true)).resolves.toBeUndefined();
        expect(instance.device.setPower).toHaveBeenCalledWith(true);
        await expect(instance.setStateAsync('11', 'AHhkMg==')).rejects.toThrow('No Response');
        instance.device.setPower.mockResolvedValue(false);
        await expect(instance.setPowerStateAsync('1', false)).rejects.toThrow('No Response');
    });

    test('keeps the original setter for non-gateway devices', async () => {
        const instance = Object.create(BaseAccessory.prototype);
        instance.device = {context: {}, connected: true};
        instance.setStateAsync = jest.fn().mockResolvedValue(undefined);
        await instance.setPowerStateAsync('1', true);
        expect(instance.setStateAsync).toHaveBeenCalledWith('1', true);
    });
});

describe('gateway cache and RGB conversion', () => {
    test('restores only safe settings, not power, and does not confuse another CID', () => {
        const gateway = {id: GATEWAY, ready: true, register: jest.fn(), start: jest.fn()};
        const child = new LanGatewayDevice({id: 'light', type: 'RGBTWLight', name: 'Light',
            lanSubDevice: {gatewayId: GATEWAY, cid: CID1}}, gateway, makeLog());
        child.attachCache({context: {lanGatewayState: {gatewayId: GATEWAY, cid: CID1,
            dps: {'1': true, '2': 'colour', '3': 800, '4': 0, '11': 'APBkUA=='}}}}, {});
        expect(child.state).toMatchObject({'2': 'colour', '3': 800, '4': 0, '11': 'APBkUA=='});
        expect(child.state['1']).toBeUndefined();
        expect(child.connected).toBe(false);
        expect(child.confirmed.size).toBe(0);
        child.report({'1': false});
        expect(child.connected).toBe(true);
        expect(child.state['1']).toBe(false);
    });

    test('encodes exact verified four-byte HSV samples and preserves unmodified channels', () => {
        const accessory = Object.create(BaseAccessory.prototype);
        accessory.dpColor = '11';
        accessory.device = {context: {colorFunction: 'HSVBASE64', minBrightness: 10,
            scaleBrightness: 1000, scaleWhiteColor: 1000}, state: {'11': 'APBkMg=='}};
        expect(accessory.convertColorFromHomeKitToTuya({h: 0, s: 100, b: 50})).toBe('AABkMg==');
        expect(accessory.convertColorFromHomeKitToTuya({h: 120, s: 100, b: 50})).toBe('AHhkMg==');
        expect(accessory.convertColorFromHomeKitToTuya({b: 80})).toBe('APBkUA==');
        expect(accessory.convertColorFromTuyaToHomeKit('APBkFA==')).toEqual({h: 240, s: 100, b: 20});
        expect(accessory.convertColorFromTuyaToHomeKit('bad')).toEqual({h: 0, s: 100, b: 50});
        expect(accessory.convertBrightnessFromHomeKitToTuya(1)).toBe(10);
        expect(accessory.convertBrightnessFromHomeKitToTuya(100)).toBe(1000);
        expect(accessory.convertColorTemperatureFromHomeKitToTuya(400)).toBe(0);
        expect(accessory.convertColorTemperatureFromHomeKitToTuya(140)).toBe(1000);
        expect(accessory.convertColorTemperatureFromTuyaToHomeKit(0)).toBe(400);
    });
});
