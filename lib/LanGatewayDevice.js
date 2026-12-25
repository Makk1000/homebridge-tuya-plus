'use strict';

const EventEmitter = require('events');

function normalizeDp(value, fallback) {
    const dp = String(value == null ? fallback : value);
    if (!/^[1-9][0-9]*$/.test(dp)) throw new Error('Invalid gateway sub-device DP');
    return dp;
}

/**
 * Accessory-facing adapter for a CID addressed gateway child.
 * The power DP is never fabricated from the cache. For RGBTW lights the
 * other initial values are assumptions until reported or set by HomeKit.
 */
class LanGatewayDevice extends EventEmitter {
    constructor(config, gateway, log) {
        super();
        if (!config.lanSubDevice || typeof config.lanSubDevice.cid !== 'string' ||
            !/^[A-Za-z0-9:_-]{1,64}$/.test(config.lanSubDevice.cid)) {
            throw new Error('Gateway sub-device requires a valid CID');
        }
        const type = String(config.type).toLowerCase();
        if (!['rgbtwlight', 'simplelight', 'simpledimmer'].includes(type)) {
            throw new Error('Experimental gateway transport currently supports RGBTWLight, SimpleLight and SimpleDimmer');
        }
        this.gateway = gateway;
        this.log = log;
        this.cid = config.lanSubDevice.cid;
        this.context = {...config, version: gateway.version || '3.4'};
        this.powerDP = normalizeDp(config.dpPower, 1);
        this.context.dpPower = this.powerDP;
        this.available = false;
        this.missedPolls = 0;
        this.revisions = {};
        this.registered = false;
        this.started = false;
        this.nextPoll = 0;
        this.state = {};
        this.cached = new Set();
        this.confirmed = new Set();
        this.cacheKeys = [];
        this.isDimmer = type === 'simpledimmer';
        if (this.isDimmer) {
            const ctx = this.context;
            ctx.dpBrightness = normalizeDp(ctx.dpBrightness ?? ctx.dp, 3);
            ctx.minBrightness = Number(ctx.minBrightness ?? 10);
            ctx.scaleBrightness = Number(ctx.scaleBrightness ?? 1000);
            if (![ctx.minBrightness, ctx.scaleBrightness].every(Number.isSafeInteger) ||
                ctx.minBrightness < 1 || ctx.scaleBrightness <= ctx.minBrightness) {
                throw new Error('Invalid dimmer brightness range');
            }
            this.cacheKeys = [ctx.dpBrightness];
        }
        if (type === 'rgbtwlight') {
            const ctx = this.context;
            ctx.colorFunction = String(ctx.colorFunction || 'HSVBASE64').toUpperCase();
            if (ctx.colorFunction !== 'HSVBASE64') {
                throw new Error('Experimental gateway RGB support requires HSVBASE64 colorFunction');
            }
            ctx.dpMode = normalizeDp(ctx.dpMode, 2);
            ctx.dpBrightness = normalizeDp(ctx.dpBrightness, 3);
            ctx.dpColorTemperature = normalizeDp(ctx.dpColorTemperature, 4);
            ctx.dpColor = normalizeDp(ctx.dpColor, 11);
            ctx.minBrightness = Number(ctx.minBrightness ?? 10);
            ctx.scaleBrightness = Number(ctx.scaleBrightness ?? 1000);
            ctx.scaleWhiteColor = Number(ctx.scaleWhiteColor ?? 1000);
            if (![ctx.minBrightness, ctx.scaleBrightness, ctx.scaleWhiteColor].every(Number.isInteger) ||
                ctx.minBrightness < 1 || ctx.scaleBrightness <= ctx.minBrightness || ctx.scaleWhiteColor < 1) {
                throw new Error('Invalid light brightness or temperature range');
            }
            // Don't run Adaptive Lighting against an unconfirmed cached mode.
            ctx.adaptiveLighting = false;
            this.cacheKeys = [ctx.dpMode, ctx.dpBrightness, ctx.dpColorTemperature, ctx.dpColor];
            this.state = {
                [ctx.dpMode]: ctx.cmdWhite || 'white',
                [ctx.dpBrightness]: Math.max(ctx.minBrightness, Math.round(ctx.scaleBrightness / 2)),
                [ctx.dpColorTemperature]: Math.round(ctx.scaleWhiteColor / 2),
                [ctx.dpColor]: 'AABkMg=='
            };
        }
        if (new Set([this.powerDP, ...this.cacheKeys]).size !== 1 + this.cacheKeys.length) {
            throw new Error('Gateway sub-device DPs must be distinct');
        }
    }

    get connected() {
        return this.gateway.ready && this.available;
    }

    attachCache(accessory, api) {
        this.cacheAccessory = accessory;
        this.api = api;
        const cached = accessory.context && accessory.context.lanGatewayState;
        if (cached && cached.gatewayId === this.gateway.id && cached.cid === this.cid && cached.dps) {
            for (const dp of this.cacheKeys) {
                const value = cached.dps[dp];
                if (this._validCache(dp, value)) {
                    this.state[dp] = value;
                    this.cached.add(dp);
                }
            }
        }
    }

    _validCache(dp, value) {
        const ctx = this.context;
        if (dp === ctx.dpMode) return value === (ctx.cmdWhite || 'white') || value === (ctx.cmdColor || ctx.cmdColour || 'colour');
        if (dp === ctx.dpBrightness) return Number.isInteger(value) && value >= ctx.minBrightness && value <= ctx.scaleBrightness;
        if (dp === ctx.dpColorTemperature) return Number.isInteger(value) && value >= 0 && value <= ctx.scaleWhiteColor;
        if (dp === ctx.dpColor) {
            if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{6}==$/.test(value)) return false;
            const bytes = Buffer.from(value, 'base64');
            return bytes.length === 4 && bytes.readUInt16BE(0) <= 360 && bytes[2] <= 100 && bytes[3] <= 100;
        }
        return false;
    }

    _persist() {
        if (!this.cacheAccessory) return;
        const context = this.cacheAccessory.context || (this.cacheAccessory.context = {});
        const previous = context.lanGatewayState;
        const dps = {};
        for (const dp of this.cacheKeys) {
            if (this.cached.has(dp) && this._validCache(dp, this.state[dp])) {
                dps[dp] = this.state[dp];
            }
        }
        // Store only DP values, not gateway credentials.
        const entry = {gatewayId: this.gateway.id, cid: this.cid, dps};
        if (JSON.stringify(previous) === JSON.stringify(entry)) return;
        context.lanGatewayState = entry;
        try {
            if (typeof this.api.updatePlatformAccessories === 'function') this.api.updatePlatformAccessories([this.cacheAccessory]);
        } catch (_) {
            this.log.debug(this.context.name + ': could not persist gateway state cache.');
        }
    }

    _connect() {
        if (this.started) return;
        this.started = true;
        this.gateway.register(this);
        this.gateway.start();
    }

    report(dps) {
        const accepted = {};
        for (const [dp, value] of Object.entries(dps)) {
            if ((dp === this.powerDP && typeof value === 'boolean') || this._validCache(dp, value)) {
                accepted[dp] = value;
                this.revisions[dp] = (this.revisions[dp] || 0) + 1;
                this.confirmed.add(dp);
                if (dp !== this.powerDP) this.cached.add(dp);
            }
        }
        if (typeof accepted[this.powerDP] === 'boolean') {
            this.available = true;
            this.missedPolls = 0;
        }
        this._apply(accepted);
    }

    optimistic(dps) {
        const accepted = {};
        for (const [dp, value] of Object.entries(dps)) {
            if (this._validCache(dp, value)) {
                accepted[dp] = value;
                this.cached.add(dp);
                this.confirmed.delete(dp);
            }
        }
        this._apply(accepted);
    }

    _apply(dps) {
        const changes = {};
        for (const [dp, value] of Object.entries(dps)) {
            if (this.state[dp] !== value) changes[dp] = value;
        }
        Object.assign(this.state, dps);
        this._persist();
        if (!this.registered && this.available && (!this.isDimmer || this.confirmed.has(this.context.dpBrightness)) &&
            typeof this.state[this.powerDP] === 'boolean') {
            this.registered = true;
            this.emit('connect');
            this.emit('change', {...this.state}, this.state);
        } else if (this.registered && Object.keys(changes).length) {
            this.emit('change', changes, this.state);
        }
    }

    // The gateway can accept an explicit power command before a child
    // answers state queries after a physical power cycle. Keep ordinary
    // updates gated on confirmed reachability; this path is only used by On.
    setPower(value) {
        if (!this.gateway.ready || typeof value !== 'boolean') return Promise.resolve(false);
        return this.gateway.write(this, {[this.powerDP]: value}, true);
    }

    update(dps) {
        if (!this.connected) return Promise.resolve(false);
        if (Object.entries(dps || {}).some(([dp, value]) =>
            dp === this.powerDP ? typeof value !== 'boolean' : !this._validCache(dp, value))) {
            return Promise.resolve(false);
        }
        return this.gateway.write(this, dps);
    }
}

module.exports = LanGatewayDevice;
