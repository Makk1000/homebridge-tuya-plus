// Empirical, opt-in JBdusn Bluetooth hue correction. Pairs are requested
// HomeKit hue -> transmitted hue, based on visual observations of two lights.
// Intermediate values and the magenta-to-red segment are provisional, not
// colorimeter measurements. Do not change standard HSV or Wi-Fi formats.
const JBDUSN_HUE_POINTS = [
    [0, 0], [30, 15], [60, 30], [90, 60], [120, 120],
    [137, 123], [150, 127], [180, 130], [210, 180], [240, 240],
    [270, 270], [300, 330], [360, 360]
];

function calibrateHue(hue, inverse = false) {
    const x = inverse ? 1 : 0;
    const y = inverse ? 0 : 1;
    for (let i = 1; i < JBDUSN_HUE_POINTS.length; i++) {
        const left = JBDUSN_HUE_POINTS[i - 1];
        const right = JBDUSN_HUE_POINTS[i];
        if (hue <= right[x]) {
            return Math.round(left[y] + (hue - left[x]) *
                (right[y] - left[y]) / (right[x] - left[x]));
        }
    }
    return 360;
}

module.exports = calibrateHue;
