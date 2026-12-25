#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const program = require('commander');
const {findConfigPath} = require('../lib/LanGroupDiscovery');
const {selectGateway, discoverGateway, inventory, parseMetadata, planImport, mergeImport, writeConfig} = require('../lib/LanGatewayDiscovery');
const count = s => {
    if (!/^\d+$/.test(s) || !Number.isSafeInteger(Number(s))) throw new Error('Invalid --expect-new count.');
    return Number(s);
};
async function main() {
    program.name('tuya-lan-gateway-find').description('Discover local 3.4 and 3.5 gateway children and optionally import selected lights.')
        .option('--config <path>', 'Homebridge config.json')
        .option('--gateway <id or IP>', 'Select a configured gateway')
        .option('--profile <type>', 'Explicit profile: jbdusn, rgbtw or simple')
        .option('--metadata <file>', 'Tuya sub-device API JSON for actual IDs and names')
        .option('--local-ids', 'Use stable local gateway/CID IDs')
        .option('--all-new', 'Select all new online children (confirm they are the chosen light type)')
        .option('--cid <CID>', 'Select a new CID (repeatable)', (v, a) => [...a, v], [])
        .option('--expect-new <count>', 'Require exactly this many selected new devices', count)
        .option('--name-prefix <text>', 'Local device name prefix')
        .option('--apply', 'Append the selected devices with a private config backup')
        .option('--json', 'Machine-readable inventory and proposed entries')
        .parse(process.argv);
    const configPath = program.config ? path.resolve(program.config) : findConfigPath();
    if (!configPath) throw new Error('Could not find config.json. Pass --config.');
    const original = fs.readFileSync(configPath, 'utf8');
    const config = JSON.parse(original);
    const target = selectGateway(config, program.gateway);
    const report = await discoverGateway(target.gateway);
    const state = inventory(config, target, report);
    const metadata = program.metadata ? parseMetadata(JSON.parse(fs.readFileSync(path.resolve(program.metadata), 'utf8'))) : undefined;
    let devices = [];
    if (program.profile || program.allNew || program.cid.length || program.apply || program.localIds || program.metadata) {
        devices = planImport(config, target, report, {profile: program.profile, metadata, localIds: program.localIds,
            allNew: program.allNew, cids: program.cid, expectNew: program.expectNew, namePrefix: program.namePrefix}).devices;
    } else if (program.expectNew !== undefined && state.online.filter(r => !r.configured).length !== program.expectNew) {
        throw new Error('Expected new count does not match discovery.');
    }
    const backup = program.apply && devices.length ? writeConfig(configPath, original, mergeImport(config, target, devices)) : undefined;
    if (program.json) {
        console.log(JSON.stringify({...state, proposedDevices: devices, applied: !!backup, ...(backup ? {backup} : {})}, null, 2));
        return;
    }
    console.log('Gateway: ' + state.gatewayId);
    console.log('Online: ' + state.online.length + '; offline: ' + state.offline.length +
        '; new online: ' + state.online.filter(r => !r.configured).length);
    for (const r of state.online) console.log('  ' + r.cid + '  ' + (r.configured ? 'configured: ' + (r.name || r.id) : 'NEW'));
    for (const r of state.offline) console.log('  ' + r.cid + '  offline (not imported)');
    for (const r of state.configuredNotReported) console.log('  ' + r.cid + '  configured, not reported: ' + (r.name || r.id));
    if (devices.length) console.log('\n' + (backup ? 'Imported ' : 'Preview of ') + devices.length + ' lights:\n' + JSON.stringify(devices, null, 2));
    console.log(backup ? '\nConfiguration updated. Private backup: ' + backup + '\nRestart the affected Tuya child bridge. Keep device IDs unchanged.' :
        '\nRead-only discovery/preview. No configuration changed.');
}
main().catch(error => {
    console.error('Error: ' + (error instanceof SyntaxError ? 'Invalid JSON input.' : error.message));
    process.exitCode = 1;
});
