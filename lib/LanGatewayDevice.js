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
        if (!['rgbtwlight', 'simplelight'].includes(type)) {
            throw new Error('Experimental gateway transport currently supports RGBTWLight and SimpleLight');
        }
        this.gateway = gateway;
        this.log = log;
        this.cid = config.lanSubDevice.cid;
        this.context = {...config, version: '3.4'};
        this.powerDP = normalizeDp(config.dpPower, 1);
        this.context.dpPower = this.powerDP;
        this.available = false;
        this.missedPolls = 0;
        this.revisions = {};
        this.registered = false;
        this.started = false;
        this.nextPoll = 0;
        this.state = {};
        this.assumed = {};
        this.cacheKeys = [];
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
            ctx.minBrightness = ctx.minBrightness || 10;
            ctx.scaleBrightness = ctx.scaleBrightness || 1000;
            ctx.scaleWhiteColor = ctx.scaleWhiteColor || 1000;
            // Don't run Adaptive Lighting against an unconfirmed cached mode.
            ctx.adaptiveLighting = false;
            this.cacheKeys = [ctx.dpMode, ctx.dpBrightness, ctx.dpColorTemperature, ctx.dpColor];
            this.state = {
                [ctx.dpMode]: ctx.cmdWhite || 'white',
                [ctx.dpBrightness]: Math.round(ctx.scaleBrightness / 2),
                [ctx.dpColorTemperature]: Math.round(ctx.scaleWhiteColor / 2),
                [ctx.dpColor]: 'AABkMg=='
            };
            for (const dp of this.cacheKeys) this.assumed[dp] = true;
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
                if (this._validCache(dp, value)) this.state[dp] = value;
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
            if (this._validCache(dp, this.state[dp]) &&
                (!this.assumed[dp] || (previous && previous.dps && Object.hasOwn(previous.dps, dp)))) {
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
            if (dp === this.powerDP && typeof value === 'boolean' || this._validCache(dp, value)) {
                accepted[dp] = value;
                this.revisions[dp] = (this.revisions[dp] || 0) + 1;
                delete this.assumed[dp];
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
                delete this.assumed[dp];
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
        if (!this.registered && this.available && typeof this.state[this.powerDP] === 'boolean') {
            this.registered = true;
            this.emit('connect');
            this.emit('change', {...this.state}, this.state);
        } else if (this.registered && Object.keys(changes).length) {
            this.emit('change', changes, this.state);
        }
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
