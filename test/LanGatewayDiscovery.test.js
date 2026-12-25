'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const {cidKey, selectGateway, validReport, discoverGateway, inventory, parseMetadata, planImport, mergeImport, writeConfig} = require('../lib/LanGatewayDiscovery');
const fixture = () => ({platforms: [{platform: 'TuyaLan', _bridge: {username: 'AA:00:00:00:00:01'},
    lanGateways: [{id: 'parent1', ip: '192.0.2.10', key: '0123456789abcdef'}],
    devices: Array.from({length: 5}, (_, i) => ({id: 'existing' + i, name: 'Light ' + i, type: 'RGBTWLight',
        lanSubDevice: {gatewayId: 'parent1', cid: 'aabbccddee' + String(i + 1).padStart(2, '0')}}))},
    {platform: 'Other', data: 'unchanged'}]});
const report = {online: Array.from({length: 12}, (_, i) => 'aabbccddee' + String(i + 1).padStart(2, '0')), offline: ['aabbccddee13']};
const opts = {profile: 'jbdusn', localIds: true, allNew: true, expectNew: 7};
test('discovers seven new online lights; preserves five existing devices and is idempotent', () => {
    const config = fixture(), target = selectGateway(config), before = JSON.stringify(config);
    const plan = planImport(config, target, report, opts);
    expect(plan.devices).toHaveLength(7);
    expect(new Set(plan.devices.map(d => d.id)).size).toBe(7);
    expect(plan.devices.every(d => d.colorCalibration === 'jbdusn' && !d.key)).toBe(true);
    const updated = mergeImport(config, target, plan.devices);
    expect(updated.platforms[0].devices).toHaveLength(12);
    expect(updated.platforms[0].devices.slice(0, 5)).toEqual(config.platforms[0].devices);
    expect(updated.platforms[0]._bridge).toEqual(config.platforms[0]._bridge);
    expect(updated.platforms[1]).toEqual(config.platforms[1]);
    expect(JSON.stringify(config)).toBe(before);
    expect(planImport(updated, selectGateway(updated), report, {...opts, expectNew: 0}).devices).toEqual([]);
    expect(JSON.stringify(inventory(config, target, report))).not.toContain('0123456789abcdef');
});
test('normalizes MACs, excludes offline or conflicting entries, rejects bad selections', () => {
    const config = fixture(), target = selectGateway(config);
    expect(cidKey('AA:BB:CC:DD:EE:01')).toBe('aabbccddee01');
    expect(cidKey('Node-AB')).toBe('Node-AB');
    expect(validReport({online: ['aabbccddee01'], offline: ['AA:BB:CC:DD:EE:01']}).online).toEqual([]);
    expect(() => planImport(config, target, report, {...opts, expectNew: 6})).toThrow('Expected count');
    expect(() => planImport(config, target, report, {...opts, allNew: false, cids: ['aabbccddee13']})).toThrow('offline');
    expect(() => planImport(config, target, report, {...opts, allNew: false, cids: ['aabbccddee01']})).toThrow('already configured');
    expect(() => planImport(config, target, report, {...opts, profile: 'unknown'})).toThrow('Choose --profile');
});
test('preserves real Tuya IDs and names when metadata is supplied; rejects missing or duplicate IDs', () => {
    const config = fixture(), target = selectGateway(config);
    const metadata = parseMetadata({success: true, result: [{node_id: 'aabbccddee06', id: 'real6', name: 'Sixth light', category: 'dj', local_key: 'secret'}]});
    const args = {profile: 'rgbtw', metadata, cids: ['aabbccddee06']};
    const plan = planImport(config, target, report, args);
    expect(plan.devices[0]).toMatchObject({id: 'real6', name: 'Sixth light', type: 'RGBTWLight'});
    expect(plan.devices[0].colorCalibration).toBeUndefined();
    expect(JSON.stringify(plan)).not.toContain('secret');
    expect(() => planImport(config, target, report, {...args, cids: ['aabbccddee07']})).toThrow('Missing Tuya metadata');
    metadata.set('aabbccddee06', {id: 'existing0', category: 'dj'});
    expect(() => planImport(config, target, report, args)).toThrow('already in use');
});
test('discovery closes its read-only session after receiving a report', async () => {
    class Stub extends EventEmitter {
        start() { this.emit('subdevices', report); }
        stop() { this.stopped = true; }
    }
    const stub = new Stub();
    expect(await discoverGateway({}, {createGateway: () => stub})).toEqual(report);
    expect(stub.stopped).toBe(true);
});
test('writes private backup, appends entries and refuses stale config', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-import-test-'));
    try {
        const file = path.join(dir, 'config.json'), config = fixture(), original = JSON.stringify(config);
        fs.writeFileSync(file, original, {mode: 0o600});
        const target = selectGateway(config);
        const updated = mergeImport(config, target, planImport(config, target, report, opts).devices);
        const backup = writeConfig(file, original, updated);
        expect(fs.readFileSync(backup, 'utf8')).toBe(original);
        expect(fs.statSync(backup).mode & 0o777).toBe(0o600);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(updated);
        expect(() => writeConfig(file, original, config)).toThrow('changed since discovery');
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test.each([
    [{}, /No TCP connection/],
    [{discoveryStage: 'connected'}, /handshake did not complete/],
    [{handshakeRejected: true}, /Invalid handshake response/],
    [{ready: true}, /Handshake succeeded/]
])('discovery distinguishes connection stages %j', async (state, message) => {
    const stub = Object.assign(new EventEmitter(), state);
    stub.start = () => { if (stub.ready) stub.emit('ready'); };
    stub.stop = jest.fn();
    await expect(discoverGateway({}, {createGateway: () => stub, timeoutMs: 5})).rejects.toThrow(message);
    expect(stub.stop).toHaveBeenCalledTimes(1);
});
