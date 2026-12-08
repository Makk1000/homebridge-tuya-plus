'use strict';

const {gatewayOptions, gatewayLights, editorForm, applyGatewayLight} =
    require('../homebridge-ui/public/gateway-editor');

const fixture = () => [
    {platform: 'TuyaLan', _bridge: {username: 'test', hap: {enabled: true}},
        debug: {logStateChanges: true}, lanGateways: [
            {id: 'parent1', name: 'Living room', ip: '192.0.2.10', key: 'example-key-1234'},
            {id: 'parent2', ip: '192.0.2.11', key: 'another-key-1234'}
        ], devices: [
            {id: 'direct1', type: 'RGBTWLight', key: 'direct-key-12345', name: 'Wi-Fi light', dpColor: 24},
            {id: 'child1', type: 'RGBTWLight', name: 'Downlight 1', dpColor: 11,
                lanSubDevice: {gatewayId: 'parent1', cid: '001122334455'}},
            {id: 'group1', type: 'RGBTWLight', name: 'Mesh group', lanGroup: {cid: '1234', mbid: '5678'}}
        ]},
    {platform: 'Other', keep: true}
];
describe('gateway light settings editor', () => {
    test('uses configured names, IPs and exact IDs, without exposing keys', () => {
        const [config] = fixture();
        expect(gatewayOptions(config)).toEqual([
            {value: 'parent1', label: 'Living room · 192.0.2.10 (parent1)'},
            {value: 'parent2', label: '192.0.2.11 (parent2)'}
        ]);
        expect(JSON.stringify(gatewayOptions(config))).not.toContain('example-key');
        expect(gatewayLights(config).map(light => light.value)).toEqual(['child1']);
    });

    test('populates the actual parent dropdown and preselects an existing assignment', () => {
        const [config] = fixture();
        const form = editorForm(config, 'child1');
        expect(form.schema.schema.properties.gatewayId.oneOf.map(item => item.enum[0])).toEqual(['parent1', 'parent2']);
        expect(form.data).toEqual({gatewayId: 'parent1', cid: '001122334455'});
        expect(form.schema.schema.properties.id).toBeUndefined();
    });

    test('new light preselects a sole gateway; removed gateway is not silently reassigned', () => {
        const [config] = fixture();
        config.lanGateways.pop();
        expect(editorForm(config, '').data.gatewayId).toBe('parent1');
        config.lanGateways[0].id = 'new-parent';
        expect(editorForm(config, 'child1').data.gatewayId).toBeUndefined();
        config.lanGateways = [];
        expect(() => editorForm(config, '')).toThrow('Enter a gateway');
    });

    test('does not offer duplicate gateway IDs', () => {
        const [config] = fixture();
        config.lanGateways.push({...config.lanGateways[0]});
        expect(gatewayOptions(config).map(option => option.value)).toEqual(['parent2']);
    });

    test('adds a light and leaves existing bridge identity, devices and credentials intact', () => {
        const blocks = fixture();
        const original = JSON.stringify(blocks);
        const updated = applyGatewayLight(blocks, '', {
            id: 'child2', name: 'Downlight 2', type: 'RGBTWLight', gatewayId: 'parent2', cid: '001122334466',
            manufacturer: 'Example', model: 'Model A'
        });
        expect(updated[0].devices.at(-1)).toEqual({
            id: 'child2', name: 'Downlight 2', type: 'RGBTWLight',
            lanSubDevice: {gatewayId: 'parent2', cid: '001122334466'}, manufacturer: 'Example', model: 'Model A'
        });
        expect(updated[0]._bridge).toEqual(blocks[0]._bridge);
        expect(updated[0].lanGateways).toEqual(blocks[0].lanGateways);
        expect(updated[0].devices.slice(0, -1)).toEqual(blocks[0].devices);
        expect(updated[1]).toEqual(blocks[1]);
        expect(JSON.stringify(blocks)).toBe(original);
    });

    test('edits only the existing child reference and preserves custom datapoints', () => {
        const blocks = fixture();
        const updated = applyGatewayLight(blocks, 'child1', {gatewayId: 'parent2', cid: '001122334477'});
        expect(updated[0].devices[1]).toEqual({
            ...blocks[0].devices[1], lanSubDevice: {gatewayId: 'parent2', cid: '001122334477'}
        });
        expect(updated[0].devices[0]).toEqual(blocks[0].devices[0]);
    });

    test('rejects missing parent, duplicate ID, duplicate CID and conflicting settings', () => {
        const blocks = fixture();
        const input = {id: 'child2', name: 'Downlight 2', type: 'RGBTWLight', gatewayId: 'parent1', cid: '001122334466'};
        expect(() => applyGatewayLight(blocks, '', {...input, gatewayId: 'missing'})).toThrow('Select a configured gateway');
        expect(() => applyGatewayLight(blocks, '', {...input, id: 'direct1'})).toThrow('already configured');
        expect(() => applyGatewayLight(blocks, '', {...input, cid: '001122334455'})).toThrow('already assigned');
        expect(() => applyGatewayLight(blocks, '', {...input, cid: 'bad cid'})).toThrow('valid child node ID');
        blocks[0].devices[1].key = 'conflicting';
        expect(() => applyGatewayLight(blocks, 'child1', input)).toThrow('Clear conflicting');
    });

    test('allows the same CID on distinct gateways and rejects a removed selection', () => {
        const blocks = fixture();
        const input = {id: 'child2', name: 'Downlight 2', type: 'RGBTWLight', gatewayId: 'parent2', cid: '001122334455'};
        expect(applyGatewayLight(blocks, '', input)[0].devices).toHaveLength(4);
        blocks[0].lanGateways.pop();
        expect(() => applyGatewayLight(blocks, '', input)).toThrow('Select a configured gateway');
    });
});
