# flic-mqtt-ha

A Flic Hub Studio module (Flic Hub LR / Flic Hub 2) that sends Flic button presses and button status to an MQTT broker over **MQTT 5.0**. Home Assistant finds the buttons by itself through MQTT device discovery.

The module is written against the [Flic Hub Studio JS API](https://hubsdk.flic.io/static/documentation/): the QuickJS runtime and the `buttons`, `net`, `tls`, `mdns`, `datastore`, `hubinfo` and `flicapp` modules.

## What you get in Home Assistant

One device per Flic button. Each is linked to a "Flic Hub" device and has:

| Entity | Type | Notes |
|---|---|---|
| *(button name)* | `event`, device class `button` | `event_type`: `single_press`, `multi_press` (a double press, with `press_count: 2`), `long_press`, `press_start` (button down), `press_end` (button up) |
| Battery | `sensor`, device class `battery`, % | diagnostic |
| Connected | `binary_sensor`, device class `connectivity` | diagnostic; its attributes hold the full button state (colour, passive mode, firmware, …) |
| Device triggers | `device_automation` | "First button short pressed / double pressed / long pressed", if `deviceTriggers` is on |

**Flic Duo:** the first time a Duo's small button is pressed or a gesture is made, the device changes to a Duo. It then gets a "Big button" and a "Small button" event entity. Both add `swipe_left`, `swipe_right`, `swipe_up` and `swipe_down`, and get matching device triggers ("First button" and "Second button"). The module remembers which buttons are Duos across restarts.

**Flic Twist:** a virtual device that you set up in the Flic app under the Flic Hub Studio provider becomes a Home Assistant device the first time the Twist controls it. It has `number` entities from 0 to 100 %:
- Light: Brightness. Colour temperature, Hue and Saturation are also created but turned off by default.
- Blind: Position.
- Speaker: Volume.

Turning the Twist updates the number. Setting the number in Home Assistant sends the new value back to the Twist, so its LEDs match. To control a real light, use an automation that copies the number to it, and one that copies the light's brightness back.

**Flic app messages:** the "Flic Hub Studio message" action in the Flic app fires the hub's **Flic app message** event entity. The message text is in its `message` attribute.

The hub device also has an **MQTT bridge** connectivity sensor. All entities become *unavailable* when the hub loses its broker connection. This works through the MQTT Last Will message. A button's event entity is also unavailable while the button is disconnected, unless the button is in passive mode, where disconnecting is normal.

## Install

1. Open Flic Hub Studio and connect to your hub.
2. Create a new module, for example `flic-mqtt-ha`.
3. Add `mqttclient.js` and `config.js`, and replace the generated `main.js` with this one.
4. In `config.js`, set the broker `host`, plus `username` and `password` if your broker needs them. For the Mosquitto add-on, create a Home Assistant user for the hub. Leave `host` empty to find the broker with mDNS.
5. Turn on **Restart after crash** for the module and start it.

The buttons appear under **Settings → Devices & services → MQTT**.

### Broker requirements

The module speaks MQTT 5.0 only. Mosquitto 1.6 or later (including the Home Assistant Mosquitto add-on), EMQX, HiveMQ and VerneMQ all support it. A broker that only speaks 3.1.1 is refused, and the hub's console says so.

Home Assistant's own MQTT connection can stay on any version; to move it to 5 as well, go to **Settings → Devices & services → MQTT → Configure → Re-configure MQTT** and set the MQTT protocol to 5.

### TLS

Set `tls: true`; the port then defaults to 8883. For a broker with a self-signed certificate, paste the CA certificate (PEM) into `ca`. The certificate's name must match `host`. `rejectUnauthorized: false` turns off certificate checks, which is only meant for testing.

## Automatic deploy

`tools/deploy.js` uploads `main.js` and `mqttclient.js` to the hub and restarts the module. The workflow in `.forgejo/workflows/deploy.yml` runs it after the tests on every push to `main` that changes the module. Install the module by hand once first, as described above.

- **`config.js` is never uploaded**, because the one on the hub holds your broker settings. When a new version adds a setting, add it to the hub's copy yourself.
- **If the new version stops within 10 seconds**, or an upload fails, the old files are put back, the module is started again and the workflow fails. A broker that can't be reached doesn't count as a failure.
- **"Restart after crash"** is turned on for the module at every deploy.

### Forgejo setup

1. Register a [Forgejo runner](https://forgejo.org/docs/latest/admin/actions/) with the label `docker` on a machine that can reach the hub on UDP port 1111. It also needs internet access.
2. Push this repository to Forgejo, or add it as a pull mirror of GitHub. Turn on **Actions** in the repository's settings.
3. Under **Settings → Actions**, add:
   - the variable `FLIC_HUB_IP`: the hub's IP address (give the hub a fixed one in your router)
   - the secret `FLIC_HUB_PASSWORD`: the password on the hub's label
   - the variable `FLIC_MODULE`, only if your module isn't called `flic-mqtt-ha`
4. Start the workflow once by hand from the **Actions** tab.

Only let people you trust push to the Forgejo repository: workflows run on your network and can read the hub's password. Don't connect a runner on your network to a public GitHub repository, because a pull request from a stranger could then run code on it.

### From your own computer

```bash
npm ci
FLIC_HUB_IP=192.168.1.20 FLIC_HUB_PASSWORD=... npm run deploy
```

### How it talks to the hub

It uses the same connection as the Flic Hub Studio web page: a WebRTC data channel with a password login. Flic doesn't document this, so a hub firmware update may break it. The login code is Flic's own. It is downloaded from `hubsdk.flic.io` and only used if its checksum matches the version this tool was written against.

## Automations

Using the event entity:

```yaml
triggers:
  - trigger: button.pressed
    target:
      entity_id: event.kitchen
    options:
      press_count: 2   # omit for a single press
actions:
  - action: light.toggle
    target:
      entity_id: light.kitchen
```

`button.pressed` needs Home Assistant 2026.12 or later. For an instant reaction, use `event.received` with `event_type: press_start`. For a long press or a swipe, use it with `event_type: long_press`, `swipe_left` and so on.

Every press fires several events (`press_start`, `press_end`, then the kind of press), so don't use a plain `state` trigger on the event entity.

**Upgrading from 4.x:**

- All buttons now share the topic `<base>/event`, which carries Flic's own event objects. The `<button>/event`, `<button>/action`, `small/event` and `small/action` topics are gone.
- `press` and `release` are now `press_start` and `press_end`, Home Assistant's standard names, and are always sent.
- The entity attributes are now Flic's: `wasQueued` instead of `queued`, and `buttonNumber` (0 = big, 1 = small) instead of `button`.
- The `clickMode` and `pressRelease` settings are gone. They are ignored if they are still in the hub's `config.js`.

**Upgrading from 3.x:** also change automations that look for `double_press` in `event_type`. It is now `multi_press` with `press_count: 2`.

Device triggers can also be picked in the automation editor: **Device → Kitchen → "First button" double pressed**.

## MQTT topics

`<base>` is `<baseTopic>/<hubId>`, for example `flic/lr12-345678`; the hub ID comes from the hub's serial number unless you set `hubId`. `<button>` is the Bluetooth address in lower case without colons.

| Topic | Payload | Retained |
|---|---|---|
| `<base>/status` | `online` / `offline` (Last Will) | yes |
| `<base>/<button>/state` | `{"connected":true,"ready":true,"battery":87,"battery_updated":"…","name":"Kitchen","serial_number":"…","color":"white","firmware":10,"passive_mode":false,"bdaddr":"…"}` | yes |
| `<base>/event` | Flic's event object plus the event's name, for every button: `{"event":"buttonSingleOrDoubleClickOrHold","bdaddr":"80:e4:…","isSingleClick":false,"isDoubleClick":true,"isHold":false,"wasQueued":false,"age":0,"buttonNumber":0,…}`. `event` can also be `buttonDown` or `buttonUp` | no |
| `<base>/availability` | `{"80:e4:…":"online","90:88:…":"offline"}`: every button, updated on `buttonReady` and `buttonDisconnected` | yes |
| `<base>/virtual/<id>/state` | `{"type":"Light","id":"Living Room","brightness":0.42,"last_button":"…"}` (values 0–1) | yes |
| `<base>/virtual/<id>/set` | `{"brightness":0.7}`: sets the Twist's value (0–1) | — |
| `<base>/virtual/<id>/remove` | any payload: forget a virtual device you deleted in the Flic app | — |
| `<base>/message` | `{"event_type":"message","message":"…"}` | no |
| `homeassistant/device/<device>/config` | device discovery payloads | yes |

These topics can also be used from Node-RED or other tools.

## Behaviour notes

- **Discovery** uses the device-based format (`homeassistant/device/<id>/config` with `dev`, `o` and `cmps`). The payload is retained. It is also sent again a short random time after Home Assistant publishes `online` on `homeassistant/status`.
- **Renaming** a button in the Flic app updates the device name in Home Assistant, unless you renamed the device in Home Assistant yourself.
- **Removing** a button from the hub removes its device from Home Assistant. Buttons removed while the module was stopped are cleaned up at the next start.
- **Queued presses:** a button that was out of range, or is in passive mode, sends its stored presses when it reconnects. `maxQueuedAge` sets the hub's `buttons.maxAge`, so the hub drops older presses (default 15 s).
- **One event topic for all buttons:** the discovery message gives each entity and device trigger a `value_template` that picks out its own button by `bdaddr` and `buttonNumber`, and translates Flic's event to a Home Assistant event type. Other events render to `{}`, which Home Assistant ignores.
- **Single presses** are reported about 0.5 s late, because the hub waits to see if a double press follows. `press_start` is instant.
- **MQTT 5 message properties:** every message is marked as UTF-8 text (Payload Format Indicator). JSON messages also carry `Content-Type: application/json`. Press events and app messages expire at the broker after 60 seconds (Message Expiry Interval), so a client that reconnects to an old session never gets a stale press. Retained state never expires.
- **Broker limits:** the module follows the limits the broker sends when it connects: Receive Maximum (extra QoS 1 messages wait in a queue), Maximum QoS, Retain Available, Maximum Packet Size and Server Keep Alive. If the broker refuses the Last Will's QoS or retain flag, the module lowers them and connects again. The broker's reason codes and reason strings are written to the hub's console.
- If the broker is unreachable, presses are not stored. The module reconnects with back-off, from 2 s up to 60 s.
- **The module never waits forever.** A connection attempt (TCP, TLS and the broker's answer) is given up after `connectTimeout` seconds (default 10). If the broker hasn't acknowledged a message after `ackTimeout` seconds (default 30), the module reconnects. Without these, a reconnect attempt made while the broker's machine was rebooting could hang, and presses would silently stop.
- **"Online" can be stale after a broker crash.** If the broker itself dies (power cut, forced reboot), it can't send the hub's Last Will, so the stored `online` status survives the restart even before the hub reconnects. The hub's console shows `[mqtt] connected …` once it is really back.

## Limitations

- The `flicapp` module (Twist virtual devices, app messages) is marked beta in the Flic docs, so its API may change.
- A Duo is only recognised after its first small-button press or gesture. The SDK's button object doesn't say which model it is.
- QoS 1 is used for publishes, but they are not resent if the connection drops before the broker acknowledges them. QoS 2, topic aliases and enhanced authentication (the AUTH packet) are not used.
- If the broker doesn't allow retained messages, Home Assistant only gets discovery and state when it (re)starts or when something changes.
- The battery level is only as fresh as the button's last report to the hub. `battery_updated` says when that was.

## Why not the official flic-hub-sdk-mqtt-js library

[flic-hub-sdk-mqtt-js](https://github.com/50ButtonsEach/flic-hub-sdk-mqtt-js) does not fit this module:

- **No Last Will:** Home Assistant needs one to show entities as unavailable when the hub disconnects.
- **No UTF-8:** text is sent one character code at a time. A button named "Küche" becomes invalid JSON, and Home Assistant then rejects the discovery message.
- **No TLS.**
- **Side effects:** it adds `on` and `emit` to `Object.prototype` and replaces `Uint8Array.prototype.charCodeAt`.
- **No built-in reconnect.**

It also only speaks MQTT 3.1.1. `mqttclient.js` is a small MQTT 5.0 client with Last Will, TLS, UTF-8, message properties, flow control, reason codes, keep-alive and automatic reconnect, and no global side effects.

## Development and tests

Only `main.js`, `mqttclient.js` and `config.js` go on the hub. The rest of the repository is for testing.

The tests run the module in Node.js against a real MQTT 5 broker (Mosquitto). The hub's `buttons`, `datastore`, `hubinfo`, `flicapp` and `mdns` modules are replaced by fakes shaped like the Flic Hub Studio documentation. The tests need Node.js 18 or later, plus `mosquitto`, `mosquitto_passwd` and `openssl` on the PATH, and Python 3 with Jinja2 to check the templates (on Debian or Ubuntu: `apt install mosquitto mosquitto-clients openssl python3-jinja2`).

```bash
npm install
npm test
```

Each case starts its own broker with a throwaway CA, certificate and password file in a temp folder, on ports 18830–18835, plus 18840–18848 for the deploy tests (set `TEST_PORT_BASE` to move them):

| Case | Checks |
|---|---|
| `plain`, `tls`, `mdns` | Discovery, state, presses, Duo, Twist, app messages, MQTT 5 message properties, cleanup of removed buttons, Home Assistant birth message, Last Will and reconnect, over a plain, TLS or mDNS-found connection |
| `receive-max`, `max-qos`, `no-retain`, `packet-size`, `server-keepalive` | The client follows each broker limit announced in CONNACK |
| `mqtt311` | A broker that only speaks MQTT 3.1.1 is refused with a clear message |
| `connect-timeout`, `connack-timeout`, `ack-timeout` | The first connection hangs (TCP never opens, the broker never answers, or its acknowledgements are lost); the module reconnects by itself and presses get through again |

`test/deploy.js` tests the deploy script against a fake hub that uses the server side of Flic's own login code. It needs internet access to download that code.

Run a single module case with `node test/all.js <case>`, or `node test/run.js <case>` to see its full output.

## License

MIT. See [LICENSE](LICENSE).
