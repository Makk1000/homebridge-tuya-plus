'use strict';

const net = require('net');
const crypto = require('crypto');
const EventEmitter = require('events');

const PREFIX = 0x000055aa;
const SUFFIX = 0x0000aa55;
const MAX_FRAME = 65536;
const {crc32} = require('node:zlib');
const HEADER33 = Buffer.concat([Buffer.from('3.3'), Buffer.alloc(12)]);
const HEADER = Buffer.concat([Buffer.from('3.4'), Buffer.alloc(12)]);
const HEADER35 = Buffer.concat([Buffer.from('3.5'), Buffer.alloc(12)]);
const PREFIX35 = 0x00006699;
const SUFFIX35 = 0x00009966;
const NO_HEADER = new Set([3, 4, 5, 9, 10, 16, 18, 64]);
const digest = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function encrypt(key, data, padding = true) {
    const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
    cipher.setAutoPadding(padding);
    return Buffer.concat([cipher.update(data), cipher.final()]);
}

// 3.3 uses the fixed local key, a clear version header and a CRC trailer.
// Only a decoded report for a configured CID establishes child availability.
function encodeFrame33(key, seq, cmd, payload, retcode) {
    const data = encrypt(key, Buffer.from(JSON.stringify(payload)));
    const header = Buffer.alloc(retcode === undefined ? 16 : 20);
    header.writeUInt32BE(PREFIX);
    header.writeUInt32BE(seq >>> 0, 4);
    header.writeUInt32BE(cmd, 8);
    if (retcode !== undefined) header.writeUInt32BE(retcode, 16);
    const frame = Buffer.concat([header, NO_HEADER.has(cmd) ? Buffer.alloc(0) : HEADER33, data, Buffer.alloc(8)]);
    frame.writeUInt32BE(frame.length - 16, 12);
    frame.writeUInt32BE(crc32(frame.subarray(0, -8)), frame.length - 8);
    frame.writeUInt32BE(SUFFIX, frame.length - 4);
    return frame;
}

function decodeFrame33(key, frame) {
    if (frame.length < 24 || frame.length > MAX_FRAME || frame.readUInt32BE() !== PREFIX ||
        frame.readUInt32BE(12) !== frame.length - 16 || frame.readUInt32BE(frame.length - 4) !== SUFFIX ||
        crc32(frame.subarray(0, -8)) !== frame.readUInt32BE(frame.length - 8)) {
        throw new Error('Invalid 3.3 gateway frame');
    }
    const cmd = frame.readUInt32BE(8);
    let body = frame.subarray(16, -8);
    let retcode = 0;
    if ([3, 4].includes(body.length % 16) && body.length >= 4) {
        retcode = body.readUInt32BE();
        body = body.subarray(4);
    }
    if (body.subarray(0, 15).equals(HEADER33)) body = body.subarray(15);
    if (!body.length || retcode) return {cmd, retcode, payload: null};
    if (body.length % 16) throw new Error('Invalid 3.3 body');
    const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
    return parsePayload(cmd, retcode, Buffer.concat([decipher.update(body), decipher.final()]), HEADER33);
}

// Tuya 3.4 client frames contain no return code. The authenticated server
// frames normally have a four-byte return code before the encrypted body.
function encodeFrame(key, seq, cmd, payload, retcode) {
    let body = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
    if (!NO_HEADER.has(cmd)) body = Buffer.concat([HEADER, body]);
    body = encrypt(key, body);
    const ret = retcode === undefined ? Buffer.alloc(0) : Buffer.alloc(4);
    if (ret.length) ret.writeUInt32BE(retcode);
    const header = Buffer.alloc(16);
    header.writeUInt32BE(PREFIX, 0);
    header.writeUInt32BE(seq >>> 0, 4);
    header.writeUInt32BE(cmd, 8);
    header.writeUInt32BE(ret.length + body.length + 36, 12);
    const signed = Buffer.concat([header, ret, body]);
    const suffix = Buffer.alloc(4);
    suffix.writeUInt32BE(SUFFIX);
    return Buffer.concat([signed, digest(key, signed), suffix]);
}

function decodeFrame(key, frame) {
    if (frame.length < 52 || frame.length > MAX_FRAME ||
        frame.readUInt32BE(0) !== PREFIX ||
        frame.readUInt32BE(12) !== frame.length - 16 ||
        frame.readUInt32BE(frame.length - 4) !== SUFFIX) {
        throw new Error('Invalid gateway frame');
    }
    const signed = frame.subarray(0, frame.length - 36);
    if (!crypto.timingSafeEqual(digest(key, signed), frame.subarray(frame.length - 36, frame.length - 4))) {
        throw new Error('Invalid gateway frame authentication');
    }
    const cmd = frame.readUInt32BE(8);
    let body = signed.subarray(16);
    let retcode = 0;
    if (body.length % 16 === 4) {
        retcode = body.readUInt32BE(0);
        body = body.subarray(4);
    }
    if (body.length % 16 !== 0) throw new Error('Invalid gateway frame body');
    if (!body.length) return {cmd, retcode, payload: null};
    const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
    body = Buffer.concat([decipher.update(body), decipher.final()]);
    return parsePayload(cmd, retcode, body, HEADER);
}

// 3.5 authenticates the 14 bytes after the prefix as additional data.
// The IV and tag count towards the declared length, the suffix does not.
function encodeFrame35(key, seq, cmd, payload, retcode) {
    let body = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
    if (!NO_HEADER.has(cmd)) body = Buffer.concat([HEADER35, body]);
    if (retcode !== undefined) {
        const code = Buffer.alloc(4);
        code.writeUInt32BE(retcode);
        body = Buffer.concat([code, body]);
    }
    const header = Buffer.alloc(18);
    header.writeUInt32BE(PREFIX35);
    header.writeUInt32BE(seq >>> 0, 6);
    header.writeUInt32BE(cmd, 10);
    header.writeUInt32BE(body.length + 28, 14);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-128-gcm', key, iv);
    cipher.setAAD(header.subarray(4));
    const suffix = Buffer.alloc(4);
    suffix.writeUInt32BE(SUFFIX35);
    return Buffer.concat([header, iv, cipher.update(body), cipher.final(), cipher.getAuthTag(), suffix]);
}

function decodeFrame35(key, frame) {
    if (frame.length < 50 || frame.length > MAX_FRAME || frame.readUInt32BE(0) !== PREFIX35 ||
        frame.readUInt32BE(14) !== frame.length - 22 || frame.readUInt32BE(frame.length - 4) !== SUFFIX35) {
        throw new Error('Invalid gateway frame');
    }
    const cmd = frame.readUInt32BE(10);
    const decipher = crypto.createDecipheriv('aes-128-gcm', key, frame.subarray(18, 30));
    decipher.setAAD(frame.subarray(4, 18));
    decipher.setAuthTag(frame.subarray(-20, -4));
    let body;
    try {
        body = Buffer.concat([decipher.update(frame.subarray(30, -20)), decipher.final()]);
    } catch (_) {
        throw new Error('Invalid gateway frame authentication');
    }
    // Some unsolicited reports omit the encrypted return code.
    let retcode = 0;
    const bare = cmd === 4 ? body.length === 48 : body[0] === 0x7b || body.subarray(0, 15).equals(HEADER35);
    if (!bare && body.length >= 4) {
        retcode = body.readUInt32BE();
        body = body.subarray(4);
    }
    return parsePayload(cmd, retcode, body, HEADER35);
}

function parsePayload(cmd, retcode, body, header) {
    if (cmd === 4) return {cmd, retcode, payload: body};
    if (body.subarray(0, 15).equals(header)) body = body.subarray(15);
    if (!body.length) return {cmd, retcode, payload: null};
    let payload = null;
    try {
        payload = JSON.parse(body.toString('utf8'));
    } catch (_) {
        // Some devices send plain-text errors or empty acknowledgements.
        // Never mistake these for a child state report.
    }
    return {cmd, retcode, payload};
}

function deriveSessionKey(key, local, remote, version = '3.4') {
    const nonce = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) nonce[i] = local[i] ^ remote[i];
    if (version === '3.5') {
        // Tuya uses just the ciphertext of the XOR block as the session key.
        const cipher = crypto.createCipheriv('aes-128-gcm', key, local.subarray(0, 12));
        return Buffer.concat([cipher.update(nonce), cipher.final()]);
    }
    return encrypt(key, nonce, false);
}

function controlPayload(cid, dps, t = Math.floor(Date.now() / 1000)) {
    return {protocol: 5, t, cid, data: {cid, ctype: 0, dps}};
}

function queryPayload(cid) {
    return {cid};
}

function childReport(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const nested = payload.data && typeof payload.data === 'object' ? payload.data : {};
    if (payload.cid && nested.cid && payload.cid !== nested.cid) return null;
    const cid = nested.cid || payload.cid;
    const dps = nested.dps || payload.dps;
    if (typeof cid !== 'string' || !dps || typeof dps !== 'object' || Array.isArray(dps)) return null;
    return {cid, dps};
}

function numberOption(value, fallback, min, max) {
    const parsed = Number(value);
    return value == null || value === '' || !Number.isFinite(parsed) ? fallback :
        Math.max(min, Math.min(max, Math.round(parsed)));
}

/**
 * One TCP connection per configured gateway. Requests
 * carry the child CID rather than the child's cloud id or local key.
 * One transaction per CID; a configurable number of distinct children can
 * have requests in flight. All child transmissions share a paced send queue.
 * Polls start only when user work is idle, and replies are routed by CID.
 */
class LanGateway extends EventEmitter {
    constructor(config, log, createSocket = options => net.createConnection(options)) {
        super();
        if (!config || typeof config.id !== 'string' || !config.id.trim() ||
            !net.isIP(config.ip || '') || typeof config.key !== 'string' ||
            Buffer.byteLength(config.key, 'utf8') !== 16 ||
            (config.version != null && !['3.3', '3.4', '3.5'].includes(String(config.version)))) {
            throw new Error('Gateway requires id, fixed IP, a 16-byte local key and protocol 3.3, 3.4 or 3.5');
        }
        this.version = String(config.version ?? '3.4');
        this.legacy = this.version === '3.3';
        this.encode = this.legacy ? encodeFrame33 : this.version === '3.5' ? encodeFrame35 : encodeFrame;
        this.decode = this.legacy ? decodeFrame33 : this.version === '3.5' ? decodeFrame35 : decodeFrame;
        this.id = config.id;
        this.ip = config.ip;
        this.key = Buffer.from(config.key, 'utf8');
        this.log = log;
        this.createSocket = createSocket;
        this.gap = numberOption(config.commandGapMs, 350, 100, 3000);
        this.pollInterval = numberOption(config.pollIntervalSeconds, 30, 10, 3600) * 1000;
        this.timeout = numberOption(config.responseTimeoutMs, 1800, 500, 5000);
        const concurrency = Number(config.maxConcurrentCommands);
        this.maxConcurrentCommands = [1, 2, 4, 8].includes(concurrency) ? concurrency : 1;
        this.children = new Map();
        this.queue = [];
        this.activeJobs = new Set();
        this.waiters = new Map();
        this.sendQueue = [];
        this.nextSendAt = 0;
        this.sendTimer = null;
        this.ready = false;
        this.running = false;
        this.retryDelay = 1000;
        this.seq = 0;
    }

    register(child) {
        if (this.children.has(child.cid) && this.children.get(child.cid) !== child) {
            throw new Error('Duplicate sub-device CID on gateway');
        }
        this.children.set(child.cid, child);
        child.nextPoll = 0;
    }

    start() {
        if (this.running) return;
        this.running = true;
        this._open();
    }

    stop() {
        this.running = false;
        clearTimeout(this.reconnectTimer);
        this._clearConnection();
        if (this.socket) this.socket.destroy();
        this.socket = null;
    }

    _open() {
        if (!this.running || this.socket) return;
        let socket;
        try {
            socket = this.createSocket({host: this.ip, port: 6668});
        } catch (_) {
            this._retry();
            return;
        }
        this.socket = socket;
        this.ready = false;
        this.sessionKey = null;
        this.buffer = Buffer.alloc(0);
        this.seq = 0;
        socket.setNoDelay(true);
        socket.setKeepAlive(true);
        this.connectTimer = setTimeout(() => socket.destroy(), 10000);
        socket.on('connect', () => {
            if (socket !== this.socket) return;
            this.discoveryStage = 'connected';
            if (this.legacy) {
                this.sessionKey = this.key;
                return this._startPolling();
            }
            this.localNonce = crypto.randomBytes(16);
            this._send(3, this.localNonce, this.key).then(ok => {
                if (!ok && socket === this.socket) socket.destroy();
            });
        });
        socket.on('data', data => {
            if (socket !== this.socket) return;
            try {
                this._receive(data);
            } catch (_) {
                if (!this.ready) this.handshakeRejected = true;
                // Don't log encrypted frames, keys, or nonces.
                this.log.debug('LAN gateway ' + this.id + ': invalid frame or session; reconnecting.');
                socket.destroy();
            }
        });
        socket.on('error', () => socket.destroy());
        socket.on('close', () => {
            if (socket !== this.socket) return;
            this.socket = null;
            this._clearConnection();
            this._retry();
        });
    }

    _retry() {
        if (!this.running) return;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this._open(), this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, 30000);
    }

    _clearConnection() {
        this.ready = false;
        this.sessionKey = null;
        clearTimeout(this.connectTimer);
        clearInterval(this.heartbeatTimer);
        clearInterval(this.pollTimer);
        clearTimeout(this.sendTimer);
        this.sendTimer = null;
        this.nextSendAt = 0;
        for (const waiter of [...this.waiters.values()]) waiter.finish(null);
        for (const send of this.sendQueue.splice(0)) send.resolve(false);
        for (const job of this.queue.splice(0)) job.resolve(false);
        for (const job of this.activeJobs) job.resolve(false);
        this.activeJobs.clear();
        for (const child of this.children.values()) {
            child.available = false;
            child.confirmed.clear();
        }
    }

    _send(cmd, payload, key = this.sessionKey) {
        const socket = this.socket;
        if (!socket || socket.destroyed || !key) return Promise.resolve(false);
        let packet;
        try {
            packet = this.encode(key, ++this.seq, cmd, payload);
        } catch (_) {
            return Promise.resolve(false);
        }
        return new Promise(resolve => {
            try {
                // A false return from write() means backpressure, not failure.
                socket.write(packet, error => resolve(!error && socket === this.socket && !socket.destroyed));
            } catch (_) {
                resolve(false);
            }
        });
    }

    _receive(data) {
        this.buffer = Buffer.concat([this.buffer, data]);
        const gcm = this.version === '3.5';
        while (this.buffer.length >= (gcm ? 18 : 16)) {
            if (this.buffer.readUInt32BE(0) !== (gcm ? PREFIX35 : PREFIX)) throw new Error('Invalid gateway prefix');
            const length = gcm ? this.buffer.readUInt32BE(14) + 22 : this.buffer.readUInt32BE(12) + 16;
            if (length < (gcm ? 50 : this.legacy ? 24 : 52) || length > MAX_FRAME) throw new Error('Invalid gateway length');
            if (this.buffer.length < length) return;
            const frame = this.buffer.subarray(0, length);
            this.buffer = this.buffer.subarray(length);
            const decoded = this.decode(this.sessionKey || this.key, frame);
            this._handle(decoded);
        }
    }

    _startPolling() {
        this.ready = true;
        this.retryDelay = 1000;
        this.lastReceive = Date.now();
        this.nextDiscovery = this.legacy ? Infinity : 0;
        clearTimeout(this.connectTimer);
        for (const child of this.children.values()) child.nextPoll = 0;
        this.heartbeatTimer = setInterval(() => {
            if (Date.now() - this.lastReceive > 30000) {
                if (this.socket) this.socket.destroy();
            } else {
                this._send(9, {gwId: this.id, devId: this.id});
            }
        }, 8000);
        this.pollTimer = setInterval(() => this._poll(), 250);
        this.emit('ready');
    }

    _handle({cmd, retcode, payload}) {
        if (!this.ready) {
            if (cmd !== 4 || retcode || !Buffer.isBuffer(payload) || payload.length !== 48 || !this.localNonce) {
                throw new Error('Invalid gateway handshake');
            }
            const remote = payload.subarray(0, 16);
            if (!crypto.timingSafeEqual(digest(this.key, this.localNonce), payload.subarray(16))) {
                throw new Error('Invalid gateway handshake authentication');
            }
            const socket = this.socket;
            this._send(5, digest(this.key, remote), this.key).then(ok => {
                if (!ok && socket === this.socket) socket.destroy();
            });
            // TCP preserves write order; negotiate before any child request.
            this.sessionKey = deriveSessionKey(this.key, this.localNonce, remote, this.version);
            this.localNonce = null;
            this._startPolling();
            return;
        }
        this.lastReceive = Date.now();
        if (retcode || !payload) return;
        const report = childReport(payload);
        if (report) {
            const child = this.children.get(report.cid);
            if (child) child.report(report.dps);
        }
        if (payload.reqType === 'subdev_online_stat_report' && payload.data) {
            const {online, offline} = payload.data;
            if (Array.isArray(online) && Array.isArray(offline)) {
                this.emit('subdevices', {online, offline});
                for (const cid of offline) {
                    const child = this.children.get(cid);
                    if (child) {
                        child.available = false;
                        child.confirmed.delete(child.powerDP);
                    }
                }
                // Online is only a hint; a power DP report must establish
                // availability. Recheck a returning child at the next idle slot.
                const offlineSet = new Set(offline);
                for (const cid of online) {
                    const child = this.children.get(cid);
                    if (child && !child.available && !offlineSet.has(cid)) {
                        child.nextPoll = Math.min(child.nextPoll, Date.now());
                    }
                }
            }
        }
        const waiter = this.waiters.get(report ? report.cid : null);
        // A queued frame cannot be acknowledged before it is transmitted.
        // A valid report for another CID updates that child but never
        // completes this request.
        if (waiter && waiter.sent && waiter.matches(payload, report)) waiter.finish(payload);
    }

    // Serialize frame transmission, not acknowledgement waiting. A timeout
    // begins only when its frame actually reaches the send slot. The slot
    // is shared by controls, retry queries and background child queries.
    _scheduleSend(socket, send, deadline) {
        if (!this.ready || socket !== this.socket || Date.now() >= deadline) return Promise.resolve(false);
        return new Promise(resolve => {
            this.sendQueue.push({socket, send, deadline, resolve});
            this._drainSends();
        });
    }

    _drainSends() {
        if (this.sendTimer !== null) return;
        while (this.sendQueue.length) {
            const next = this.sendQueue[0];
            const now = Date.now();
            if (!this.ready || next.socket !== this.socket || now >= next.deadline) {
                this.sendQueue.shift().resolve(false);
                continue;
            }
            const wait = this.nextSendAt - now;
            if (wait > 0) {
                this.sendTimer = setTimeout(() => {
                    this.sendTimer = null;
                    this._drainSends();
                }, Math.min(wait, next.deadline - now));
                return;
            }
            this.sendQueue.shift();
            this.nextSendAt = now + this.gap;
            try {
                Promise.resolve(next.send()).then(next.resolve, () => next.resolve(false));
            } catch (_) {
                next.resolve(false);
            }
        }
    }

    _request(cmd, payload, matches, cid, socket, deadline) {
        if (!this.ready || socket !== this.socket || this.waiters.has(cid)) return Promise.resolve(null);
        return new Promise(resolve => {
            const waiter = {matches, sent: false, settled: false, finish: result => {
                if (waiter.settled) return;
                waiter.settled = true;
                clearTimeout(waiter.timer);
                if (this.waiters.get(cid) === waiter) this.waiters.delete(cid);
                resolve(result);
            }};
            this.waiters.set(cid, waiter);
            this._scheduleSend(socket, () => {
                if (waiter.settled) return false;
                waiter.sent = true;
                waiter.timer = setTimeout(() => waiter.finish(null),
                    Math.min(this.timeout, deadline - Date.now()));
                return this._send(cmd, payload);
            }, deadline).then(ok => {
                if (!ok) waiter.finish(null);
            });
        });
    }

    _enqueue(cid, task) {
        if (!this.ready || this.queue.length >= 256) return Promise.resolve(false);
        return new Promise(resolve => {
            const queuedAt = Date.now();
            this.queue.push({cid, task, resolve, socket: this.socket, queuedAt, deadline: queuedAt + 15000});
            this._pump();
        });
    }

    _pump() {
        // Preserve FIFO order for each individual child; a blocked child
        // must not prevent an independent child from using a free slot.
        for (let i = this.queue.length - 1; i >= 0; i--) {
            const job = this.queue[i];
            if (!this.ready || job.socket !== this.socket || Date.now() >= job.deadline) {
                this.queue.splice(i, 1);
                job.resolve(false);
            }
        }
        while (this.ready && this.activeJobs.size < this.maxConcurrentCommands) {
            const index = this.queue.findIndex(job =>
                ![...this.activeJobs].some(active => active.cid === job.cid));
            if (index === -1) break;
            const job = this.queue.splice(index, 1)[0];
            this.activeJobs.add(job);
            this._runJob(job);
        }
    }

    async _runJob(job) {
        let result = false;
        try {
            if (this.ready && job.socket === this.socket && Date.now() < job.deadline) {
                result = await job.task(job.socket, job.deadline, job.queuedAt);
            }
        } catch (_) {
            this.log.debug('LAN gateway ' + this.id + ': child transaction failed.');
        } finally {
            // A disconnected session has already failed and removed its
            // active jobs. Its late continuations cannot restart new work.
            if (this.activeJobs.delete(job)) {
                job.resolve(this.ready && job.socket === this.socket ? result : false);
                this._pump();
            }
        }
    }

    async _query(child, socket, deadline) {
        if (!this.ready || socket !== this.socket || Date.now() >= deadline) return null;
        const payload = this.legacy ? {t: Math.floor(Date.now() / 1000), cid: child.cid} : queryPayload(child.cid);
        const response = await this._request(this.legacy ? 10 : 16, payload,
            (_, report) => !!report && report.cid === child.cid &&
                typeof report.dps[child.powerDP] === 'boolean', child.cid, socket, deadline);
        if (!this.ready || socket !== this.socket) return null;
        if (!response) {
            if (Date.now() >= deadline) return null;
            child.missedPolls++;
            if (child.missedPolls >= 2) {
                child.available = false;
                child.confirmed.delete(child.powerDP);
            }
            return null;
        }
        child.missedPolls = 0;
        return childReport(response).dps[child.powerDP];
    }

    _poll() {
        // Do not start background work while any user transaction is queued
        // or active. An already in-flight poll can finish in its own slot;
        // with concurrency > 1, other CIDs need not wait for it.
        if (!this.ready || this.activeJobs.size || this.queue.length) return;
        const now = Date.now();
        if (now >= this.nextDiscovery) {
            this.nextDiscovery = now + 60000;
            this._enqueue(null, (socket, deadline) => this._request(64,
                {reqType: 'subdev_online_stat_query', data: {cids: []}},
                payload => payload.reqType === 'subdev_online_stat_report', null, socket, deadline));
            return;
        }
        const child = [...this.children.values()].sort((a, b) => a.nextPoll - b.nextPoll)[0];
        if (!child || child.nextPoll > now) return;
        child.nextPoll = now + this.pollInterval;
        this._enqueue(child.cid, (socket, deadline) => this._query(child, socket, deadline));
    }

    write(child, dps, allowPowerRecovery = false) {
        if (!this.ready || this.children.get(child.cid) !== child ||
            !dps || typeof dps !== 'object' || Array.isArray(dps)) return Promise.resolve(false);
        const entries = Object.entries(dps);
        if (!entries.length || entries.some(([dp, value]) =>
            !/^[1-9][0-9]*$/.test(dp) || value === undefined ||
            (dp === child.powerDP && typeof value !== 'boolean'))) return Promise.resolve(false);
        // Only an explicit On characteristic request may bypass child
        // availability, and only for one boolean power DP. Never wake a
        // light by replaying cached power or sending an unsolicited command.
        const powerRecovery = allowPowerRecovery === true && entries.length === 1 &&
            entries[0][0] === child.powerDP && typeof entries[0][1] === 'boolean';
        if (!child.available && !powerRecovery) return Promise.resolve(false);
        return this._enqueue(child.cid, async (socket, deadline, queuedAt) => {
            const started = Date.now();
            for (const [dp, value] of entries) {
                if (!this.ready || socket !== this.socket || Date.now() >= deadline ||
                    (!child.available && !powerRecovery)) return false;
                const command = this.legacy ? 7 : 13;
                const payload = this.legacy ? {t: Math.floor(Date.now() / 1000), cid: child.cid, dps: {[dp]: value}} :
                    controlPayload(child.cid, {[dp]: value});
                if (dp === child.powerDP) {
                    let confirmed = false;
                    for (let attempt = 0; attempt < 2 && !confirmed; attempt++) {
                        if (!this.ready || socket !== this.socket || Date.now() >= deadline) return false;
                        const reply = await this._request(command, payload,
                            (_, report) => !!report && report.cid === child.cid && report.dps[dp] === value,
                            child.cid, socket, deadline);
                        if (reply) {
                            confirmed = true;
                        } else if (this.ready && socket === this.socket) {
                            this.log.debug('LAN gateway ' + this.id + ': power confirmation pending for ' +
                                child.cid + ', attempt ' + (attempt + 1) + '; querying state.');
                            confirmed = (await this._query(child, socket, deadline)) === value;
                        }
                    }
                    this.log.debug('LAN gateway ' + this.id + ': power ' + child.cid + ' ' +
                        (confirmed ? 'confirmed' : 'unconfirmed') + '; queue ' + (started - queuedAt) +
                        ' ms, total ' + (Date.now() - queuedAt) + ' ms.');
                    if (!confirmed) return false;
                    // Resolve on the matching power report, not after an
                    // extra spacing delay. The next frame remains paced.
                } else if (child.isDimmer) {
                    // A fade can produce a stream of partial DP reports. Wait for
                    // the rounded target, then explicitly poll if it never arrives.
                    const tolerance = Math.floor(child.context.scaleBrightness / 100);
                    const matches = actual => Number.isInteger(actual) && Math.abs(actual - value) <= tolerance;
                    const reply = await this._request(command, payload,
                        (_, report) => !!report && report.cid === child.cid && matches(report.dps[dp]),
                        child.cid, socket, deadline);
                    if (!reply) {
                        const revision = child.revisions[dp];
                        await this._query(child, socket, deadline);
                        if (revision === child.revisions[dp] || !matches(child.state[dp])) return false;
                    }
                } else {
                    const revision = child.revisions[dp];
                    if (!await this._scheduleSend(socket, () => this._send(command, payload), deadline)) return false;
                    // This hardware accepts non-power writes without DP feedback.
                    // A successful socket write is optimistic, not a device ACK.
                    await delay(this.gap);
                    if (!this.ready || socket !== this.socket) return false;
                    if (child.revisions[dp] === revision) child.optimistic({[dp]: value});
                    continue;
                }
            }
            return this.ready && socket === this.socket;
        });
    }
}

module.exports = {LanGateway, encodeFrame33, decodeFrame33, encodeFrame35, decodeFrame35, encodeFrame, decodeFrame, deriveSessionKey, controlPayload, queryPayload, childReport};
