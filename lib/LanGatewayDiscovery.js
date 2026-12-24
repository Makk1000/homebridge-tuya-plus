'use strict';

const fs = require('fs');
const path = require('path');
const {LanGateway} = require('./LanGateway');
const profiles = {
    jbdusn: {type: 'RGBTWLight', colorFunction: 'HSVBASE64', colorCalibration: 'jbdusn'},
    rgbtw: {type: 'RGBTWLight', colorFunction: 'HSVBASE64'},
    simple: {type: 'SimpleLight'}
};
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' ? v.trim() : '';
const cidKey = v => {
    const cid = text(v);
    if (!/^[A-Za-z0-9:_-]{1,64}$/.test(cid)) return '';
    const compact = cid.replace(/[:-]/g, '');
    return /^[0-9a-f]{12}$/i.test(compact) ? compact.toLowerCase() : cid;
};
const platforms = config => {
    if (!object(config) || !Array.isArray(config.platforms)) throw new Error('Invalid Homebridge configuration.');
    return config.platforms.filter(p => object(p) && p.platform === 'TuyaLan');
};
function selectGateway(config, selector) {
    const entries = platforms(config).flatMap(platform => (Array.isArray(platform.lanGateways) ? platform.lanGateways : [])
        .filter(g => object(g) && text(g.id)).map(gateway => ({platform, gateway})));
    const matches = selector ? entries.filter(x => x.gateway.id === selector || x.gateway.ip === selector) : entries;
    if (matches.length !== 1 || entries.filter(x => x.gateway.id === matches[0].gateway.id).length !== 1) {
        throw new Error('Choose exactly one uniquely configured gateway using --gateway <id or IP>. Available: ' +
            (entries.map(x => x.gateway.id + ' (' + x.gateway.ip + ')').join(', ') || 'none'));
    }
    const target = matches[0];
    if (target.platform.devices != null && !Array.isArray(target.platform.devices)) throw new Error('Invalid devices list.');
    return target;
}
function validReport(report) {
    if (!object(report) || !Array.isArray(report.online) || !Array.isArray(report.offline) ||
        [...report.online, ...report.offline].some(v => !cidKey(v))) throw new Error('Invalid sub-device report.');
    const unique = items => [...new Map(items.map(v => [cidKey(v), v])).values()];
    const offline = unique(report.offline);
    const unavailable = new Set(offline.map(cidKey));
    return {online: unique(report.online).filter(v => !unavailable.has(cidKey(v))), offline};
}
// No registered children: this connection only performs discovery/heartbeat.
function discoverGateway(config, options = {}) {
    if (String(config.version) === '3.3') return Promise.reject(new Error('Enter the 3.3 child CID manually in Local gateway sub-device.'));
    return new Promise((resolve, reject) => {
        let gateway, timer, finished = false;
        const finish = (error, result) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (gateway) gateway.stop();
            if (error) reject(error);
            else resolve(result);
        };
        try {
            gateway = options.createGateway ? options.createGateway(config) : new LanGateway(config, {debug: () => {}});
            gateway.on('subdevices', result => {
                try { finish(null, validReport(result)); }
                catch (error) { finish(error); }
            });
            let authenticated = false;
            gateway.on('ready', () => { authenticated = true; });
            timer = setTimeout(() => {
                const reason = authenticated ? 'Handshake succeeded but no valid sub-device list arrived.' :
                    gateway.handshakeRejected ? 'Invalid handshake response. Check the gateway protocol and local key.' :
                    gateway.discoveryStage === 'connected' ? 'TCP connected but handshake did not complete. Check protocol, local key and competing connections.' :
                    'No TCP connection. Check gateway IP and LAN access on port 6668.';
                finish(new Error('No sub-device report received. ' + reason));
            }, options.timeoutMs || 20000);
            gateway.start();
        } catch (error) { finish(error); }
    });
}
function inventory(config, target, report) {
    const status = validReport(report);
    const existing = new Map();
    for (const platform of platforms(config)) {
        for (const d of Array.isArray(platform.devices) ? platform.devices : []) {
            if (object(d) && object(d.lanSubDevice) && d.lanSubDevice.gatewayId === target.gateway.id && cidKey(d.lanSubDevice.cid)) {
                existing.set(cidKey(d.lanSubDevice.cid), {id: text(d.id), name: text(d.name)});
            }
        }
    }
    const rows = list => list.map(cid => ({cid, configured: existing.has(cidKey(cid)), ...existing.get(cidKey(cid))}));
    const reported = new Set([...status.online, ...status.offline].map(cidKey));
    return {gatewayId: target.gateway.id, online: rows(status.online), offline: rows(status.offline),
        configuredNotReported: [...existing].filter(([cid]) => !reported.has(cid)).map(([cid, d]) => ({cid, ...d}))};
}
function parseMetadata(input) {
    if (object(input) && input.success === false) throw new Error('Tuya API response reports failure.');
    let rows = Array.isArray(input) ? input : input && input.result;
    if (object(rows)) rows = rows.list || rows.devices || rows.sub_devices;
    if (!Array.isArray(rows)) throw new Error('Expected Get list of sub-devices JSON.');
    const metadata = new Map();
    for (const row of rows) {
        if (!object(row)) continue;
        const cid = cidKey(row.node_id || row.cid);
        const id = text(row.id || row.device_id);
        if (!cid || !/^[A-Za-z0-9:_-]{1,128}$/.test(id)) continue;
        if (metadata.has(cid)) throw new Error('Duplicate metadata node ID.');
        metadata.set(cid, {id, name: text(row.name), category: text(row.category)});
    }
    if (!metadata.size) throw new Error('No usable Tuya IDs and node IDs in metadata.');
    return metadata;
}
function planImport(config, target, report, opts) {
    if (!Object.prototype.hasOwnProperty.call(profiles, opts.profile)) throw new Error('Choose --profile jbdusn, rgbtw or simple.');
    if (!!opts.localIds === !!opts.metadata) throw new Error('Choose exactly one identity option: --local-ids or --metadata <file>.');
    const state = inventory(config, target, report);
    const newRows = state.online.filter(r => !r.configured);
    const cids = opts.cids || [];
    if (cids.some(v => !cidKey(v)) || (!!opts.allNew === !!cids.length)) throw new Error('Choose --all-new or one or more --cid values.');
    const selected = new Set(cids.map(cidKey));
    const rows = opts.allNew ? newRows : newRows.filter(r => selected.has(cidKey(r.cid)));
    if (!opts.allNew && rows.length !== selected.size) throw new Error('Selected CID is already configured, absent, or offline.');
    if (opts.expectNew !== undefined && (!Number.isSafeInteger(opts.expectNew) || opts.expectNew !== rows.length)) {
        throw new Error('Expected count does not match: found ' + rows.length + '. No import performed.');
    }
    const ids = new Set(), names = new Set();
    for (const platform of platforms(config)) {
        for (const d of Array.isArray(platform.devices) ? platform.devices : []) {
            if (!object(d)) continue;
            if (text(d.id)) ids.add(text(d.id));
            if (text(d.name)) names.add(text(d.name).toLowerCase());
        }
    }
    if (ids.has(target.gateway.id)) throw new Error('Parent gateway is configured as an ordinary accessory. Resolve before import.');
    for (const platform of platforms(config)) {
        for (const g of Array.isArray(platform.lanGateways) ? platform.lanGateways : []) {
            if (object(g)) ids.add(text(g.id));
        }
    }
    const devices = rows.map(row => {
        const cid = cidKey(row.cid);
        const meta = opts.metadata && opts.metadata.get(cid);
        if (opts.metadata && !meta) throw new Error('Missing Tuya metadata for ' + row.cid + '.');
        if (meta && meta.category && !['dj', 'dd'].includes(meta.category)) throw new Error('Non-light or unverified category for ' + row.cid + '.');
        // Homebridge derives accessory UUIDs from IDs. Local IDs must stay
        // unchanged after pairing, even if Tuya metadata is obtained later.
        const id = meta ? meta.id : 'lan-gateway:' + target.gateway.id + ':' + cid;
        if (ids.has(id)) throw new Error('Discovered device ID already in use. No import performed.');
        ids.add(id);
        const base = meta && meta.name ? meta.name : (text(opts.namePrefix) || 'Bluetooth light') + ' ' + cid.slice(-6).toUpperCase();
        let name = base, i = 2;
        while (names.has(name.toLowerCase())) name = base + ' (' + i++ + ')';
        names.add(name.toLowerCase());
        return {id, name, ...profiles[opts.profile], lanSubDevice: {gatewayId: target.gateway.id, cid: row.cid}};
    });
    return {state, devices};
}
function mergeImport(config, target, devices) {
    return {...config, platforms: config.platforms.map(p => p === target.platform ?
        {...p, devices: [...(p.devices || []), ...devices]} : p)};
}
function writeConfig(configPath, original, updated) {
    const stat = fs.lstatSync(configPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Config must be a regular file.');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error('Run as the config owner, without sudo.');
    if (fs.readFileSync(configPath, 'utf8') !== original) throw new Error('Config changed since discovery. Run again.');
    const dir = fs.mkdtempSync(path.join(path.dirname(configPath), '.tuya-gateway-import-'));
    const temp = path.join(dir, 'config.json');
    const backup = path.join(dir, 'config.json.bak');
    let saved = false;
    try {
        fs.writeFileSync(temp, JSON.stringify(updated, null, 2) + '\n', {flag: 'wx', mode: stat.mode & 0o777});
        fs.chmodSync(temp, stat.mode & 0o777);
        fs.writeFileSync(backup, original, {flag: 'wx', mode: 0o600});
        saved = true;
        const current = fs.lstatSync(configPath);
        if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.uid !== stat.uid ||
            current.mode !== stat.mode || fs.readFileSync(configPath, 'utf8') !== original) throw new Error('Config changed during import. Not applied.');
        fs.renameSync(temp, configPath);
        return backup;
    } finally {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
        if (!saved) fs.rmdirSync(dir);
    }
}
module.exports = {cidKey, selectGateway, validReport, discoverGateway, inventory, parseMetadata, planImport, mergeImport, writeConfig};
