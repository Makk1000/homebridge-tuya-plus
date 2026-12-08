# Local gateway sub-devices (experimental)

This is a separate, opt-in LAN transport for individually addressed Tuya
gateway children. It is not the same as [Galaxy Link LAN groups](Galaxy-Link-LAN-Groups.md).
It does not require Tuya Cloud credentials or the child's local key during
normal operation.

## Scope and hardware evidence

The reference SENCKIT multi-mode gateway (Tuya 3.4, product ID keym557nqw3p8p7m)
and two Bluetooth lights (product ID heflj0rj) were verified with TinyTuya:

- Gateway online list includes both independent child CIDs.
- Eight sequential power writes/readbacks with internet access and eight
  without gateway WAN access passed; original power states were restored.
- Nine physical brightness/white temperature/RGB/dimming observations passed.
- RGB uses DP 11, four-byte HSV (big-endian 16-bit hue, 8-bit saturation,
  8-bit value), Base64 encoded. White brightness uses 10–1000; white
  temperature uses 0–1000. The lights' limited minimum dimming is native.

Those are **proof-of-concept hardware tests**, not tests of this Node/Homebridge
implementation. This branch initially supports protocol 3.4 only and
SimpleLight and RGBTWLight (HSVBASE64). Other gateways, Zigbee, 3.3/3.5,
32-light performance, gateway restart recovery on hardware and full HomeKit
operation are not established. The transport is separate from the existing
direct-device and Galaxy Link transports.

## Obtain identifiers

1. Pair each light to the gateway in Tuya Smart / Smart Life.
2. Turn off phone Bluetooth and confirm the gateway controls each light.
3. Obtain the gateway ID and **gateway** local key via the usual Tuya key
   procedure. Reserve its IP address in your router.
4. In Tuya API Explorer use Industry Basic Service → Industry Devices
   Management → Get the list of sub-devices (GET
   /v1.0/iot-03/devices/{device_id}/sub-devices). For each light, note its
   cloud device ID (id) and node_id (CID). The child ID preserves its
   accessory identity; the CID routes LAN commands. The gateway reports CIDs
   but not enough metadata to construct HomeKit accessories automatically.

## Select a parent gateway in Homebridge Settings

Add each gateway in **Local 3.4 gateways**. An optional **Gateway name**
makes it easier to distinguish hubs in the dropdown. In the **Gateway lights**
panel at the top of plugin Settings, choose an existing light or **Add a new
gateway light**, then open the editor. **Parent gateway ID** is a dropdown
populated from the current in-modal configuration (name, IP and ID where
available). A new light defaults to the sole gateway when only one exists.
Existing assignments are preselected; a deleted parent must be chosen again.

Enter the child's Tuya ID and CID for a new light, or change the parent/CID of
an existing light. Click **Apply light**, then Homebridge's regular **Save**
button to persist the configuration. Cancel discards the current edit.
The ordinary schema form is retained for all advanced device settings and
manual gateway-ID entry. The editor does not change existing light IDs,
bridge identities, keys, or datapoint mappings, or contact Tuya Cloud.

## Example platform configuration

Merge these properties into the existing TuyaLan platform. Do not create a
second TuyaLan platform or remove existing devices. All examples use fictitious
IDs and an example IP. Replace the gateway key locally; do not share it in
issues or logs.

    {
      "platform": "TuyaLan",
      "name": "Tuya LAN",
      "lanGateways": [
        {
          "id": "example_gateway_id",
          "ip": "192.0.2.10",
          "key": "0123456789abcdef",
          "version": "3.4",
          "commandGapMs": 350,
          "pollIntervalSeconds": 30
        }
      ],
      "devices": [
        {
          "name": "Bluetooth Downlight 1",
          "type": "RGBTWLight",
          "id": "example_light_1",
          "lanSubDevice": {
            "gatewayId": "example_gateway_id",
            "cid": "001122334455"
          }
        },
        {
          "name": "Bluetooth Downlight 2",
          "type": "RGBTWLight",
          "id": "example_light_2",
          "lanSubDevice": {
            "gatewayId": "example_gateway_id",
            "cid": "001122334466"
          }
        }
      ]
    }

The gateway is configured once. Each accessory gets its own ID and CID.
Do not set key, ip, lanGroup or fake on a child, or separately configure the
gateway as a normal accessory. Cloud fallback does not apply to gateway
children, even when configured for other devices.

The default RGBTWLight profile uses dpPower 1, dpMode 2, dpBrightness 3,
dpColorTemperature 4 and dpColor 11, colorFunction HSVBASE64, minBrightness
10, scaleBrightness 1000 and scaleWhiteColor 1000. It supports the configured
HomeKit mired range (defaults 140–400). The actual bulb Kelvin endpoints may
need calibration. Adaptive Lighting is disabled for this experimental
transport to avoid frequent unconfirmed writes.

## State reporting and performance

The tested gateway returns power DP 1 and the online list. It did not return
other DPs from ordinary or extended queries or unsolicited monitoring.
Brightness, colour and mode commands physically worked but returned no
explicit DP acknowledgement. The Tuya app did not update following LAN
writes even when the gateway had internet access.

- A power write waits for a matching CID/state report or a power query, with
  one bounded retry. Child power is obtained from the gateway, not fabricated
  from a cache. External app power reconciliation remains unverified.
- Non-power values are **optimistic** after an accepted socket write, not
  confirmed physical states. The last commanded/reported values persist in
  Homebridge accessory context, without credentials. Received valid reports
  take precedence. First-start defaults are assumptions (white mode, midpoint
  brightness/temperature and a red HSV sample); no settings are sent simply
  to initialize the cache. External Tuya app changes may leave HomeKit stale.
- One connection per parent, one transaction at a time, CID validation,
  staggered power polling and online-list queries. The default 350 ms
  command spacing and 30 s poll interval are starting points, not
  performance guarantees. Large HomeKit scenes may take longer; tune
  commandGapMs only after testing. Queued writes expire after 15 s rather
  than replay stale commands. On disconnect, pending writes fail; reconnect
  uses a fresh session and queries children. No cached settings are replayed.
- responseTimeoutMs defaults to 1800; commandGapMs and pollIntervalSeconds are
  configurable. A reserved gateway IP is required; the children have no IP.

## Beta acceptance checklist

Use an isolated Homebridge test instance or back up configuration and
accessory persistence before installing this development branch. Keep
existing devices and HomeKit pairings untouched.

1. Run npm ci, npm run lint and npm test. Check the draft PR CI.
2. Add only two verified lights; exercise power, white brightness,
   temperature, RGB and RGB dimming from Apple Home.
3. Repeat with WAN blocked at the router (keep local connectivity).
4. Restart the gateway and Homebridge; check power re-polling, reconnection
   and cached non-power settings. Confirm no unexpected commands are sent.
5. Test Tuya Smart changes and document which characteristics reconcile.
6. Increase the number of lights gradually; test simultaneous room/scene
   commands, queue latency, offline devices, retries and HomeKit timeouts.

Do not merge to main or publish a stable build until regression and hardware
tests pass. Never post real keys, device IDs, CIDs, or private IPs publicly.
