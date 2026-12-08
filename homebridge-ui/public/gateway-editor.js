'use strict';

// Shared by the settings iframe and the unit tests. No server-side UI
// process, network discovery, credential export or runtime transport changes.
(function () {
    const TYPES = ['SimpleLight', 'RGBTWLight'];
    const CID = /^[A-Za-z0-9:_-]{1,64}$/;
    const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
    const text = value => typeof value === 'string' ? value.trim() : '';

    function platformIndex(blocks) {
        if (!Array.isArray(blocks)) throw new Error('Could not read plugin configuration.');
        const matches = blocks.map((block, index) => isObject(block) && block.platform === 'TuyaLan' ? index : -1).filter(index => index >= 0);
        if (matches.length === 1) return matches[0];
        if (!matches.length && blocks.length === 1 && isObject(blocks[0]) && !blocks[0].platform) return 0;
        throw new Error('Configure the TuyaLan platform in ordinary settings first.');
    }

    function gatewayOptions(config) {
        const entries = Array.isArray(config.lanGateways) ? config.lanGateways : [];
        const counts = new Map();
        for (const gateway of entries) {
            if (!isObject(gateway) || !text(gateway.id) || gateway.id !== text(gateway.id)) continue;
            counts.set(gateway.id, (counts.get(gateway.id) || 0) + 1);
        }
        return entries.filter(gateway => isObject(gateway) && counts.get(gateway.id) === 1)
            .map(gateway => {
                const label = [text(gateway.name), text(gateway.ip)].filter(Boolean).join(' · ');
                return {value: gateway.id, label: label ? label + ' (' + gateway.id + ')' : gateway.id};
            });
    }

    function gatewayLights(config) {
        const devices = Array.isArray(config.devices) ? config.devices : [];
        return devices.filter(device => isObject(device) && TYPES.includes(device.type) &&
            text(device.id) && isObject(device.lanSubDevice) &&
            devices.filter(other => isObject(other) && other.id === device.id).length === 1)
            .map(device => ({value: device.id, label: (text(device.name) || device.id) + ' (' + device.id + ')'}));
    }

    function editorForm(config, existingId) {
        const options = gatewayOptions(config);
        if (!options.length) throw new Error('Enter a gateway with a unique device ID in ordinary settings first.');
        const devices = Array.isArray(config.devices) ? config.devices : [];
        const existing = existingId ? devices.find(device => isObject(device) && device.id === existingId) : null;
        if (existingId && !gatewayLights(config).some(light => light.value === existingId)) {
            throw new Error('The selected gateway light no longer exists or has a duplicate ID.');
        }
        const properties = {};
        const required = ['gatewayId', 'cid'];
        const data = {};
        if (!existing) {
            properties.type = {
                type: 'string', title: 'Type',
                oneOf: [{title: 'White and Color Light Bulb', enum: ['RGBTWLight']},
                    {title: 'Simple Light Bulb / Socket', enum: ['SimpleLight']}]
            };
            properties.name = {type: 'string', title: 'Name', minLength: 1};
            properties.id = {type: 'string', title: 'Tuya ID', minLength: 1};
            properties.manufacturer = {type: 'string', title: 'Manufacturer (optional)'};
            properties.model = {type: 'string', title: 'Model (optional)'};
            required.push('type', 'name', 'id');
            data.type = 'RGBTWLight';
        }
        properties.gatewayId = {
            type: 'string', title: 'Parent gateway ID',
            description: 'Select an already configured gateway. The exact ID is saved automatically.',
            oneOf: options.map(option => ({title: option.label, enum: [option.value]}))
        };
        properties.cid = {type: 'string', title: 'Child node ID / CID', pattern: CID.source};
        if (existing) {
            // Never silently reassign a light whose old parent has been deleted.
            if (options.some(option => option.value === existing.lanSubDevice.gatewayId)) {
                data.gatewayId = existing.lanSubDevice.gatewayId;
            }
            if (typeof existing.lanSubDevice.cid === 'string') data.cid = existing.lanSubDevice.cid;
        } else if (options.length === 1) {
            data.gatewayId = options[0].value;
        }
        return {schema: {schema: {type: 'object', properties, required}}, data};
    }

    function applyGatewayLight(blocks, existingId, input) {
        if (!isObject(input)) throw new Error('Invalid light configuration.');
        const index = platformIndex(blocks);
        const config = blocks[index];
        const gateways = gatewayOptions(config);
        const gatewayId = input.gatewayId;
        const cid = text(input.cid);
        if (!gateways.some(option => option.value === gatewayId)) {
            throw new Error('Select a configured gateway with a unique device ID.');
        }
        if (!CID.test(cid)) throw new Error('Enter a valid child node ID / CID.');
        if (config.devices != null && !Array.isArray(config.devices)) throw new Error('Invalid existing devices list.');
        const devices = Array.isArray(config.devices) ? config.devices.slice() : [];
        if (devices.some(device => isObject(device) && device.id === gatewayId && !device.fake)) {
            throw new Error('The parent gateway cannot also be configured as an ordinary accessory.');
        }
        const id = existingId || text(input.id);
        if (!id) throw new Error('Enter the light Tuya ID.');
        if (gateways.some(option => option.value === id)) throw new Error('A light cannot use a parent gateway ID as its own Tuya ID.');
        const matches = devices.map((device, i) => isObject(device) && text(device.id) === id ? i : -1).filter(i => i >= 0);
        if (existingId ? matches.length !== 1 : matches.length !== 0) {
            throw new Error('The light Tuya ID is missing or already configured.');
        }
        const existingIndex = existingId ? matches[0] : -1;
        if (devices.some((device, i) => i !== existingIndex && isObject(device) &&
            isObject(device.lanSubDevice) && device.lanSubDevice.gatewayId === gatewayId &&
            device.lanSubDevice.cid === cid)) {
            throw new Error('This CID is already assigned to another light on the selected gateway.');
        }
        if (existingIndex >= 0) {
            const device = devices[existingIndex];
            if (!TYPES.includes(device.type) || !isObject(device.lanSubDevice) ||
                device.fake || device.lanGroup || device.key || device.ip) {
                throw new Error('Clear conflicting direct-device or Galaxy Link settings in ordinary settings before editing this gateway light.');
            }
            // Preserve all other fields, including custom DPs, name and stable ID.
            devices[existingIndex] = {...device, lanSubDevice: {...device.lanSubDevice, gatewayId, cid}};
        } else {
            const name = text(input.name);
            if (!name || !TYPES.includes(input.type)) throw new Error('Enter a name and select a supported light type.');
            const device = {type: input.type, name, id, lanSubDevice: {gatewayId, cid}};
            if (text(input.manufacturer)) device.manufacturer = text(input.manufacturer);
            if (text(input.model)) device.model = text(input.model);
            devices.push(device);
        }
        // Keep other devices, gateway credentials, child bridge, debug settings
        // and any other platform blocks exactly as supplied by Homebridge.
        return blocks.map((block, i) => i === index ? {...block, devices} : block);
    }

    function mount(api, doc) {
        const picker = doc.getElementById('gateway-light-picker');
        const open = doc.getElementById('gateway-light-open');
        const notice = doc.getElementById('gateway-light-status');
        let editor = null;
        let busy = false;
        function message(value) {
            notice.textContent = value;
            if (typeof api.fixScrollHeight === 'function') api.fixScrollHeight();
        }
        function render(blocks) {
            if (editor || busy) return;
            const selected = picker.value;
            picker.replaceChildren();
            const add = doc.createElement('option');
            add.value = '';
            add.textContent = 'Add a new gateway light';
            picker.appendChild(add);
            try {
                const config = blocks[platformIndex(blocks)];
                for (const light of gatewayLights(config)) {
                    const option = doc.createElement('option');
                    option.value = light.value;
                    option.textContent = light.label;
                    picker.appendChild(option);
                }
                if (Array.from(picker.options).some(option => option.value === selected)) picker.value = selected;
                const count = gatewayOptions(config).length;
                message(count ? count + ' configured gateway' + (count === 1 ? '' : 's') + '. Select a light or add a new one.' :
                    'Add a gateway in the ordinary settings below, then open the editor.');
            } catch (_) {
                message('Configure a gateway in the ordinary settings below first.');
            }
            open.disabled = false;
        }
        async function refresh() {
            try {
                render(await api.getPluginConfig());
            } catch (_) {
                message('Could not refresh gateway choices. Ordinary settings remain available.');
                open.disabled = false;
            }
        }
        function finish() {
            if (editor) editor.end();
            editor = null;
            busy = false;
            picker.disabled = false;
            open.disabled = false;
            api.showSchemaForm();
            api.enableSaveButton();
            void refresh();
        }
        open.addEventListener('click', async () => {
            if (editor || busy) return;
            busy = true;
            open.disabled = true;
            picker.disabled = true;
            const existingId = picker.value;
            try {
                // Read the latest in-modal config, including gateways added
                // moments ago. Do not build the dropdown from a stale snapshot.
                const blocks = await api.getPluginConfig();
                const config = blocks[platformIndex(blocks)];
                const form = editorForm(config, existingId);
                api.disableSaveButton();
                editor = api.createForm(form.schema, form.data, 'Apply light', 'Cancel');
                message(existingId ? 'Editing the selected light. Its Tuya ID and all other settings are retained.' :
                    'Add a gateway light. Select its parent from the dropdown.');
                busy = false;
                editor.onCancel(() => {
                    if (!busy) finish();
                });
                editor.onSubmit(async input => {
                    if (busy || !editor) return;
                    busy = true;
                    try {
                        const latest = await api.getPluginConfig();
                        const updated = applyGatewayLight(latest, existingId, input);
                        await api.updatePluginConfig(updated);
                    } catch (error) {
                        busy = false;
                        // Validation errors contain only fixed text; never print
                        // arbitrary host errors or configuration objects.
                        const msg = error instanceof Error ? error.message : '';
                        message(/^((Select|Enter|Clear|The |This |A light|Invalid|Configure|Could not read))/.test(msg) ?
                            msg : 'Could not apply the light. Check its configuration and try again.');
                        return;
                    }
                    finish();
                    api.toast.success('Light staged. Click Save to write the configuration.');
                });
            } catch (_) {
                if (editor) editor.end();
                editor = null;
                busy = false;
                picker.disabled = false;
                open.disabled = false;
                api.showSchemaForm();
                api.enableSaveButton();
                message('Could not open the editor. Add a gateway with a unique ID in ordinary settings first.');
            }
        });
        api.addEventListener('configChanged', event => render(event.data));
        api.showSchemaForm();
        void refresh();
    }

    if (typeof module === 'object' && module.exports) {
        module.exports = {gatewayOptions, gatewayLights, editorForm, applyGatewayLight, platformIndex};
    } else {
        window.homebridge.addEventListener('ready', () => mount(window.homebridge, document));
    }
}());
