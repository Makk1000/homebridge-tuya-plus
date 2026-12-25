const BaseAccessory = require('../lib/BaseAccessory');
const calibrateHue = require('../lib/JbdusnHueCalibration');

function light(profile, overrides = {}) {
    const accessory = Object.create(BaseAccessory.prototype);
    accessory.dpColor = '11';
    accessory.device = {
        context: {
            type: 'RGBTWLight', colorFunction: 'HSVBASE64',
            lanSubDevice: {gatewayId: 'gateway', cid: 'child'},
            colorCalibration: profile, ...overrides
        },
        state: {'11': 'AIliZA=='}
    };
    return accessory;
}

function wireHue(payload) {
    return Buffer.from(payload, 'base64').readUInt16BE(0);
}

describe('optional JBdusn gateway hue calibration', () => {
    test('maps all empirical anchors in both directions', () => {
        const points = [[0, 0], [30, 15], [60, 30], [90, 60], [120, 120],
            [137, 123], [150, 127], [180, 130], [210, 180], [240, 240],
            [270, 270], [300, 330], [360, 360]];
        for (const [home, wire] of points) {
            expect(calibrateHue(home)).toBe(wire);
            expect(calibrateHue(wire, true)).toBe(home);
        }
    });

    test('is monotonic and bounded across both hue ranges', () => {
        for (const inverse of [false, true]) {
            let last = 0;
            for (let h = 0; h <= 360; h++) {
                const result = calibrateHue(h, inverse);
                expect(Number.isInteger(result) && result >= last && result <= 360).toBe(true);
                last = result;
            }
        }
    });

    test('corrects the reported green to cyan problem on the enabled light only', () => {
        expect(light('jbdusn').convertColorFromHomeKitToTuya({h: 137, s: 98, b: 100})).toBe('AHtiZA==');
        expect(light(undefined).convertColorFromHomeKitToTuya({h: 137, s: 98, b: 100})).toBe('AIliZA==');
        expect(light('standard').convertColorFromHomeKitToTuya({h: 137, s: 98, b: 100})).toBe('AIliZA==');
    });

    test('is scoped to HSVBASE64 RGBTWLight gateway children', () => {
        expect(wireHue(light('jbdusn', {lanSubDevice: undefined}).convertColorFromHomeKitToTuya({h: 137}))).toBe(137);
        expect(wireHue(light('jbdusn', {type: 'RGBTWOutlet'}).convertColorFromHomeKitToTuya({h: 137}))).toBe(137);
        expect(light('jbdusn', {colorFunction: 'HSB'}).convertColorFromHomeKitToTuya({h: 137, s: 98, b: 100})).toBe('008903d403e8');
        expect(wireHue(light('unknown').convertColorFromHomeKitToTuya({h: 137}))).toBe(137);
    });

    test('decodes the corrected payload to the requested hue', () => {
        const enabled = light('jbdusn');
        expect(enabled.convertColorFromTuyaToHomeKit('AHtiZA==')).toEqual({h: 137, s: 98, b: 100});
        expect(light('standard').convertColorFromTuyaToHomeKit('AHtiZA==')).toEqual({h: 123, s: 98, b: 100});
        expect(enabled.convertColorFromTuyaToHomeKit('invalid')).toEqual({h: 0, s: 100, b: 50});
    });

    test('never remaps a cached hue on brightness/saturation-only updates', () => {
        const enabled = light('jbdusn');
        for (let h = 0; h <= 360; h++) {
            const raw = Buffer.alloc(4);
            raw.writeUInt16BE(h, 0);
            raw[2] = 98;
            raw[3] = 100;
            enabled.device.state['11'] = raw.toString('base64');
            const dim = Buffer.from(enabled.convertColorFromHomeKitToTuya({b: 40}), 'base64');
            const sat = Buffer.from(enabled.convertColorFromHomeKitToTuya({s: 50}), 'base64');
            expect([dim.readUInt16BE(0), dim[2], dim[3]]).toEqual([h, 98, 40]);
            expect([sat.readUInt16BE(0), sat[2], sat[3]]).toEqual([h, 50, 100]);
        }
    });

    test('does not transform standard hue, saturation or brightness at any hue', () => {
        const standard = light('standard');
        for (let h = 0; h <= 360; h++) {
            expect(standard.convertColorFromTuyaToHomeKit(
                standard.convertColorFromHomeKitToTuya({h, s: 98, b: 50}))).toEqual({h, s: 98, b: 50});
        }
    });
});
