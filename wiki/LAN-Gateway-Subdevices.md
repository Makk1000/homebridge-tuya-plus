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
implementation. Select the protocol advertised by each gateway in Local gateways.
The default is 3.4. A 3.5 gateway with the same product ID reported two online
children through TinyTuya. Verify discovery with the child bridge stopped using
`tuya-lan-gateway-find --gateway <IP> --json` before adding lights. Restart the
bridge afterwards. Keep existing accessory IDs when moving lights.
This branch supports SimpleDimmer, SimpleLight and RGBTWLight (HSVBASE64).
32-light performance, gateway restart recovery on hardware and full HomeKit
operation are not established. The transport is separate from the existing
direct-device and Galaxy Link transports.

## ZemiSmart 3.3 Zigbee dimmers

TinyTuya 1.22.0 hardware tests with the gateway offline from the internet
confirmed power, retained brightness and levels of 251, 502, 749 and 996.
The Node plugin needs separate hardware validation. The minimum of 10 is
a configurable scaling assumption. The lowest tested setting was 25%.

Back up Homebridge. Add one entry to the existing TuyaLan **lanGateways**
array, substituting the gateway details locally.

    {"id":"example_hub","ip":"192.0.2.50","key":"0123456789abcdef","version":"3.3"}

Append only the desired dimmer to **devices**. Preserve existing entries.

    {
      "name":"Example Dimmer","type":"SimpleDimmer","id":"example_child",
      "lanSubDevice":{"gatewayId":"example_hub","cid":"0011223344556677"},
      "dpPower":1,"dpBrightness":3,"minBrightness":10,"scaleBrightness":1000
    }

Enter node_id manually. Online-list discovery timed out on this hub, so
3.3 skips that query. Leave the child's key and IP empty. Each dimmer
needs a boolean power and numeric brightness report to initialise.
Reports merge by CID and DP. A brightness write waits for a matching
report within 1% of scale or polls for a fresh reading. Unsolicited
reports update HomeKit, with polling as a fallback (30 seconds by default).

Keep the existing bridge pairing. Avoid exposing a second copy of the
same dimmer through another plugin. Record any scene and automation
references before migrating. Restart the Tuya child bridge and check power,
brightness and physical changes. To revert, remove only the new child
and any unused gateway entry, then restore the original accessory route.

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

## Local discovery and batch import (3.4 and 3.5)

Stop the Tuya child bridge to avoid simultaneous gateway connections. Run
the following as the owner of Homebridge's config, without sudo. Do not edit
the Homebridge configuration in the UI concurrently.

    tuya-lan-gateway-find --config "$HOME/.homebridge/config.json"

If multiple gateways are configured, add `--gateway <id-or-IP>`. This
read-only command distinguishes configured, new online, offline and missing
CIDs. The gateway report does not identify device types or Tuya names/IDs.

For seven new online children known to be JBdusn RGB lights, preview:

    tuya-lan-gateway-find --config "$HOME/.homebridge/config.json" \
      --profile jbdusn --local-ids --all-new --expect-new 7

Choose `rgbtw` for standard HSVBASE64 lights or `simple` for on/off-only
lights. On a mixed gateway select individual children with repeatable
`--cid <CID>` instead of all-new. Never assume an unknown CID is a light.
Local IDs derive deterministically from gateway ID and CID, with names
based on the CID suffix. Keep IDs unchanged after HomeKit pairing; names
can be edited. Alternatively save Get list of sub-devices JSON from Tuya
API Explorer and replace `--local-ids` with `--metadata <file>` to use the
real Tuya IDs and names. Metadata is optional and no cloud session is needed.

Review the preview, then repeat the command with `--apply` to append the
selected new entries, create a private backup and atomically replace the
config file. The expected-count guard aborts when discovery does not match.
The backup contains credentials and must be kept private. Restart the
Tuya child bridge. Existing devices, bridge identities and other settings
are not changed. Discovery does not send power or colour commands or
automatically add unknown devices in the background. Hardware testing of
the new CLI is required.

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

## Optional JBdusn Bluetooth hue calibration

Two JBdusn Bluetooth lights showed matching non-linear hue response in
direct LAN testing: input 15 produced orange, 30 yellow, 120 green, 125–127
bluish green, 130–137 cyan, 180 light blue, 240 blue and 330 magenta.
In particular a HomeKit hue of 137 (normally green) produced cyan. The
packet encoding itself was verified; this is an empirical correction of
the observed hardware response, not a different colour packet format.

For each affected RGBTWLight gateway child, choose **JBdusn Bluetooth
(experimental)** in its individual **Colour calibration** setting, or add
`"colorCalibration": "jbdusn"` to that device's configuration. Keep
`"colorFunction": "HSVBASE64"` (or omit colorFunction). Leave the setting
unset or select Standard (`"colorCalibration": "standard"`) on any other
device. The setting is not shared by the gateway and never inferred from
a manufacturer name. It applies only to the opt-in gateway RGBTWLight with
HSVBASE64. It does not change the white mode, saturation or brightness
scales, the cached wire format, other light types or Galaxy Link.

The piecewise linear forward map includes requested 137 → wire 123,
requested 150 → wire 127, requested 180 → wire 130 and requested 210 →
wire 180. The reverse map approximates the HomeKit hue from the wire value.
Several requested hues may quantize to the same transmitted hue. Dimming
and saturation-only changes keep the cached wire hue unchanged. Colours
were described by eye, not measured; the intermediate hues, especially
pink and the magenta-to-red region, are provisional. No correction is sent
on startup merely because this setting is enabled. Test on two lights before
rolling out to more; switch back to Standard if the calibration is unsuitable.

## Recovery after a light loses mains power

In a direct LAN test, both Bluetooth children appeared in the gateway's
online list after a power cut but individual status queries returned no
power state. An extended DP refresh did not help. A deliberately requested
power-on command to one child was acknowledged and restored subsequent
power polling. Operating the other light through Tuya Smart also restored
polling for that light only. The cause within the light or gateway firmware
has not been established.

If a child is unavailable but the gateway LAN session is connected, the
plugin permits an explicit HomeKit On/Off request to the correct CID even
before that child reports power. This uses the existing bounded retry and
requires a matching power acknowledgement or query result before declaring
success. Other writes still require availability. A returning online CID
triggers a read-only power query at the next idle polling slot. The online
list alone does not count as a power report. The On handler is installed
even if the first power query has not succeeded after a Homebridge restart.

No automatic power-on/off or restoration command is sent when mains power
returns, and no cached power value is fabricated. HomeKit may display
No Response until a child returns a power report. If the Apple Home app
does not allow an On/Off request while an accessory is unavailable, the
plugin cannot recover it through that app until a report or an external
explicit command arrives. The direct power-on workaround was verified
with TinyTuya; end-to-end HomeKit recovery and power-off recovery remain
unverified on the hardware.

## State reporting and performance

The tested SENCKIT gateway returns power DP 1 and the online list. It did not return
other DPs from ordinary or extended queries or unsolicited monitoring.
Brightness, colour and mode commands physically worked but returned no
explicit DP acknowledgement. The Tuya app did not update following LAN
writes even when the gateway had internet access.

- A power write waits for a matching CID/state report or a power query, with
  one bounded retry. Child power is obtained from the gateway, not fabricated
  from a cache. External app power reconciliation remains unverified.
- For RGBTWLight, non-power values are **optimistic** after an accepted socket write, not
  confirmed physical states. The last commanded/reported values persist in
  Homebridge accessory context, without credentials. Received valid reports
  take precedence. First-start defaults are assumptions (white mode, midpoint
  brightness/temperature and a red HSV sample); no settings are sent simply
  to initialize the cache. External Tuya app changes may leave HomeKit stale.
- One connection per parent, with CID validation, staggered power polling
  and online-list queries on 3.4/3.5. The optional `maxConcurrentCommands` setting
  accepts 1 (default), 2, 4 or 8 distinct active CIDs; transactions for the
  same child remain serialized. Every child frame shares the configured
  minimum command spacing (100–3000 ms, default 350); the next child can
  transmit before the previous child's acknowledgement arrives. A power
  response resolves only for a matching CID and requested power value.
  The response timeout starts on actual transmission. Retries and readbacks
  are independent per CID. Polls start only while user work is idle;
  already-running polls can occupy a slot until completion. The default
  30 s poll interval and spacing are starting points, not performance
  guarantees. Requests expire after 15 s from enqueue; pending writes
  fail on disconnect and are never replayed into a new session.
- For a five-light room experiencing Siri timeouts, first try
  `maxConcurrentCommands: 2`, `commandGapMs: 100`,
  `pollIntervalSeconds: 30` and `responseTimeoutMs: 1800`. Repeat on/off
  commands and inspect physical behavior and Siri responses before trying
  4, then 8 only if justified. Set concurrency back to 1 if the gateway
  drops commands or destabilizes. Debug logging includes per-CID queue
  and total power-confirmation times. These settings do not guarantee
  HomeKit deadlines; the gateway's concurrent capacity and 32-light
  performance are not verified.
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
