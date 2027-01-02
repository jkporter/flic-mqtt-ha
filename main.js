// Flic Hub Studio module: publishes Flic button events and status over MQTT 5.0, with
// Home Assistant MQTT device discovery.
//
// Each Flic button becomes a Home Assistant device with an event entity,
// optional device triggers, a battery sensor and a connectivity sensor. A Flic
// Duo gets a second event entity for its small button, and its swipe gestures.
// Flic Twist virtual devices (Flic app > Flic Hub Studio provider) become
// number entities that work both ways.
//
// Topics, with <base> = <baseTopic>/<hubId> and <button> = the Bluetooth
// address in lower case without colons:
//   <base>/status                 online | offline                      retained, Last Will
//   <base>/<button>/state         {"connected":true,"battery":87,...}   retained
//   <base>/event                  {"event":"buttonDown","bdaddr":"...",...}  Flic's own event objects, all buttons
//   <base>/availability           {"<bdaddr>":"online",...}            retained, all buttons
//   <base>/virtual/<id>/state     {"brightness":0.5,...}                retained
//   <base>/virtual/<id>/set       {"brightness":0.7}                    from Home Assistant
//   <base>/virtual/<id>/remove    any payload: forget the virtual device
//   <base>/message                {"event_type":"message","message":"..."}
//   <discoveryPrefix>/device/<device id>/config                         retained discovery

const buttons = require("buttons");
const datastore = require("datastore");
const hubinfo = require("hubinfo");
const config = require("./config");
const { Client } = require("./mqttclient");

const VERSION = "5.0.0";
const ORIGIN = { name: "flic-mqtt-ha", sw: VERSION };

let flicapp = null;
if (config.flicApp) {
  try { flicapp = require("flicapp"); } catch (e) { console.log(`flicapp module not available: ${e}`); }
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9_-]/g, "_");
const hubId = config.hubId || slug(hubinfo.serialNumber || "flichub");
const base = `${config.baseTopic}/${hubId}`;
const statusTopic = `${base}/status`;
const eventTopic = `${base}/event`;
const availabilityTopic = `${base}/availability`;
const birthTopic = `${config.discoveryPrefix}/status`;
const hubIdent = `flic_hub_${hubId}`;
const avty = [{ t: statusTopic }];

const lastState = {};      // id -> last published state JSON
const lastDiscovery = {};  // id -> last published discovery JSON
const ready = {};          // bdaddr -> true if the button can deliver presses
let lastAvailability = null;
let duoButtons = [];       // ids of buttons seen to be a Flic Duo
let virtualDevices = {};   // vid -> {type, id, values}
let cleanupUntil = 0;

const idOf = (bdaddr) => String(bdaddr).replace(/:/g, "").toLowerCase();
const stateTopic = (bdaddr) => `${base}/${idOf(bdaddr)}/state`;
const discoveryTopic = (objectId) => `${config.discoveryPrefix}/device/${objectId}/config`;
const isDuo = (bdaddr) => duoButtons.includes(idOf(bdaddr));
const displayName = (b) => b.name || `Flic ${b.serialNumber || idOf(b.bdaddr)}`;

function eventTypes(duo) {
  const t = ["single_press", "multi_press", "long_press", "press_start", "press_end"];
  if (duo) t.push("swipe_left", "swipe_right", "swipe_up", "swipe_down");
  return t;
}

// ----------------------------------------------------------------- templates
//
// All buttons share one event topic, which carries Flic's event objects as they
// are. These templates run in Home Assistant: each one picks out the events of
// its own button and translates them to Home Assistant's event types.

const isMine = (b, small) =>
  `e.bdaddr == '${b.bdaddr}' and e.buttonNumber | default(0) ${small ? "==" : "!="} 1`;

// Sets t to the event type, or to '' for a gesture that Flic did not recognize.
const SET_TYPE =
  "{% set g = e.gesture | default(none) %}" +
  "{% set t = 'press_start' if e.event == 'buttonDown' else 'press_end' if e.event == 'buttonUp'" +
  " else '' if g == 'unrecognized' else 'swipe_' ~ g if g" +
  " else 'long_press' if e.isHold else 'multi_press' if e.isDoubleClick else 'single_press' %}";

// Home Assistant ignores an event that renders to {}.
const eventTemplate = (b, small) =>
  `{% set e = value_json %}{% set t = '' %}{% if ${isMine(b, small)} %}${SET_TYPE}{% endif %}` +
  "{% if not t %}{}{% elif t == 'multi_press' %}{{ dict(e, event_type=t, press_count=2) | to_json }}" +
  "{% else %}{{ dict(e, event_type=t) | to_json }}{% endif %}";

const triggerTemplate = (b, small) =>
  `{% set e = value_json %}{% if ${isMine(b, small)} %}${SET_TYPE}{{ t }}{% endif %}`;

// ----------------------------------------------------------------- persistence

function load(key, fallback, cb) {
  datastore.get(key, (err, value) => {
    let v = fallback;
    if (err) console.log(`datastore read error for ${key}: ${err}`);
    else if (value) { try { v = JSON.parse(value); } catch (e) { /* ignore corrupt value */ } }
    cb(v);
  });
}

function save(key, value) {
  datastore.put(key, JSON.stringify(value), (err) => { if (err) console.log(`datastore write error for ${key}: ${err}`); });
}

// ----------------------------------------------------------------- MQTT client

const mqtt = new Client({
  host: config.mqtt.host,
  port: config.mqtt.port || (config.mqtt.tls ? 8883 : 1883),
  username: config.mqtt.username,
  password: config.mqtt.password,
  keepAlive: config.mqtt.keepAlive,
  connectTimeout: (config.mqtt.connectTimeout || 10) * 1000,
  ackTimeout: (config.mqtt.ackTimeout || 30) * 1000,
  tls: config.mqtt.tls ? { ca: config.mqtt.ca, rejectUnauthorized: config.mqtt.rejectUnauthorized } : false,
  clientId: `flic-mqtt-ha-${hubId}`,
  will: { topic: statusTopic, payload: "offline", retain: true, qos: 1 }
});

// JSON payloads are marked with the MQTT 5 Content Type property.
const pub = (topic, payload, retain) => mqtt.publish(topic, payload, {
  retain: !!retain, qos: 1, contentType: payload.charAt(0) === "{" ? "application/json" : undefined
});

// A press is only useful right away: it expires at the broker after this many
// seconds, so it is never delivered late to a client that reconnects to its session.
const EVENT_EXPIRY = 60;

// ----------------------------------------------------------------- discovery

function buttonDiscovery(b) {
  const id = idOf(b.bdaddr);
  const duo = isDuo(b.bdaddr);
  const stateT = stateTopic(b.bdaddr);
  // A button in passive mode disconnects whenever it is idle and reconnects to
  // deliver a press, so it only depends on the hub.
  const buttonAvty = b.passiveMode ? { avty } : {
    avty: avty.concat({ t: availabilityTopic, val_tpl: `{{ value_json['${b.bdaddr}'] | default('offline') }}` }),
    avty_mode: "all"
  };

  const dev = {
    ids: [`flic_${id}`],
    cns: [["bluetooth", String(b.bdaddr).toLowerCase()]],
    name: displayName(b),
    mf: "Shortcut Labs",
    mdl: duo ? "Flic Duo" : b.flicVersion === 1 ? "Flic" : "Flic 2",
    via_device: hubIdent
  };
  if (b.serialNumber) dev.sn = b.serialNumber;
  if (b.firmwareVersion != null) dev.sw = String(b.firmwareVersion);

  const cmps = {};
  // name: null makes this the device's main entity, named after the device.
  cmps[`${id}_button`] = Object.assign({
    p: "event", name: duo ? "Big button" : null, uniq_id: `flic_${id}_button`,
    dev_cla: "button", evt_typ: eventTypes(duo), stat_t: eventTopic, val_tpl: eventTemplate(b, false)
  }, buttonAvty);
  if (duo) {
    cmps[`${id}_small_button`] = Object.assign({
      p: "event", name: "Small button", uniq_id: `flic_${id}_small_button`,
      dev_cla: "button", evt_typ: eventTypes(true), stat_t: eventTopic, val_tpl: eventTemplate(b, true)
    }, buttonAvty);
  }
  cmps[`${id}_battery`] = {
    p: "sensor", name: "Battery", uniq_id: `flic_${id}_battery`,
    dev_cla: "battery", unit_of_meas: "%", stat_cla: "measurement", ent_cat: "diagnostic",
    stat_t: stateT, val_tpl: "{{ value_json.battery }}", avty
  };
  cmps[`${id}_connected`] = {
    p: "binary_sensor", name: "Connected", uniq_id: `flic_${id}_connected`,
    dev_cla: "connectivity", ent_cat: "diagnostic",
    stat_t: stateT, val_tpl: "{{ 'ON' if value_json.connected else 'OFF' }}", json_attr_t: stateT, avty
  };

  // Device triggers. Entries no longer wanted are sent with only "p" once, which removes them.
  const triggerTypes = {
    single_press: "button_short_press", multi_press: "button_double_press", long_press: "button_long_press",
    swipe_left: "swipe_left", swipe_right: "swipe_right", swipe_up: "swipe_up", swipe_down: "swipe_down"
  };
  const types = eventTypes(duo);
  const subButtons = duo ? [["button_1", false], ["button_2", true]] : [["button_1", false]];
  for (const [subtype, small] of [["button_1", false], ["button_2", true]]) {
    for (const ev of Object.keys(triggerTypes)) {
      const key = `${id}_trigger_${small ? "small_" : ""}${ev === "multi_press" ? "double_press" : ev}`;
      const wanted = config.deviceTriggers && types.includes(ev) && subButtons.some(([s]) => s === subtype);
      if (wanted) {
        cmps[key] = {
          p: "device_automation", atype: "trigger", t: eventTopic, val_tpl: triggerTemplate(b, small),
          pl: ev, type: triggerTypes[ev], stype: subtype
        };
      } else if (lastDiscovery[id] && lastDiscovery[id].includes(`"${key}"`)) {
        cmps[key] = { p: "device_automation" };
      }
    }
  }

  return { dev, o: ORIGIN, cmps };
}

function hubDiscovery() {
  const dev = { ids: [hubIdent], name: config.hubName, mf: "Shortcut Labs", mdl: "Flic Hub" };
  if (hubinfo.serialNumber) dev.sn = hubinfo.serialNumber;
  if (hubinfo.firmwareVersion) dev.sw = String(hubinfo.firmwareVersion);
  const cmps = {};
  cmps[`hub_${hubId}_mqtt`] = {
    p: "binary_sensor", name: "MQTT bridge", uniq_id: `${hubIdent}_mqtt`,
    dev_cla: "connectivity", ent_cat: "diagnostic", stat_t: statusTopic, pl_on: "online", pl_off: "offline"
  };
  cmps[`hub_${hubId}_message`] = flicapp ? {
    p: "event", name: "Flic app message", uniq_id: `${hubIdent}_message`,
    evt_typ: ["message"], stat_t: `${base}/message`, avty
  } : { p: "event" };
  return { dev, o: ORIGIN, cmps };
}

const VIRTUAL_KEYS = {
  Light: [["brightness", "Brightness", true], ["colorTemperature", "Color temperature", false],
          ["hue", "Hue", false], ["saturation", "Saturation", false]],
  Blind: [["position", "Position", true]],
  Speaker: [["volume", "Volume", true]]
};

function virtualDiscovery(vid) {
  const v = virtualDevices[vid];
  const stateT = `${base}/virtual/${vid}/state`;
  const cmps = {};
  for (const [key, name, enabled] of VIRTUAL_KEYS[v.type] || []) {
    cmps[`virtual_${vid}_${key}`] = {
      p: "number", name, uniq_id: `flic_${hubId}_virtual_${vid}_${key}`,
      min: 0, max: 100, step: 1, unit_of_meas: "%", mode: "slider", en: enabled,
      stat_t: stateT,
      val_tpl: `{% if value_json.${key} is defined and value_json.${key} is not none %}{{ (value_json.${key} * 100) | round(1) }}{% else %}None{% endif %}`,
      cmd_t: `${base}/virtual/${vid}/set`,
      cmd_tpl: `{"${key}": {{ value / 100 }}}`,
      avty
    };
  }
  return {
    dev: { ids: [`flic_${hubId}_virtual_${vid}`], name: `Flic ${v.type} ${v.id}`, mf: "Shortcut Labs", mdl: `Virtual ${v.type}`, via_device: hubIdent },
    o: ORIGIN,
    cmps
  };
}

function publishDiscovery(b, force) {
  const id = idOf(b.bdaddr);
  const json = JSON.stringify(buttonDiscovery(b));
  if (!force && lastDiscovery[id] === json) return;
  if (pub(discoveryTopic(`flic_${id}`), json, true)) lastDiscovery[id] = json;
}

// ----------------------------------------------------------------- state

function publishState(b, force) {
  const id = idOf(b.bdaddr);
  const json = JSON.stringify({
    connected: !!b.connected,
    ready: !!b.ready,
    battery: typeof b.batteryStatus === "number" ? b.batteryStatus : null,
    battery_updated: typeof b.batteryTimestamp === "number" ? new Date(b.batteryTimestamp).toISOString() : null,
    name: b.name || null,
    serial_number: b.serialNumber || null,
    color: b.color || null,
    firmware: b.firmwareVersion == null ? null : b.firmwareVersion,
    passive_mode: !!b.passiveMode,
    bdaddr: b.bdaddr
  });
  if (!force && lastState[id] === json) return;
  if (pub(stateTopic(b.bdaddr), json, true)) lastState[id] = json;
}

// One retained message with every button, so that Home Assistant gets the status
// of all of them when it starts. A retained single event would only give the last one.
function publishAvailability(force) {
  const map = {};
  for (const a of Object.keys(ready).sort()) map[a] = ready[a] ? "online" : "offline";
  const json = JSON.stringify(map);
  if (!force && lastAvailability === json) return;
  if (pub(availabilityTopic, json, true)) lastAvailability = json;
}

function publishVirtual(vid, force) {
  const v = virtualDevices[vid];
  if (force) pub(discoveryTopic(`flic_${hubId}_virtual_${vid}`), JSON.stringify(virtualDiscovery(vid)), true);
  pub(`${base}/virtual/${vid}/state`, JSON.stringify(Object.assign({ type: v.type, id: v.id }, v.values)), true);
}

function publishAll(force) {
  if (!mqtt.connected) return;
  pub(discoveryTopic(hubIdent), JSON.stringify(hubDiscovery()), true);
  const all = buttons.getButtons();
  for (const a of Object.keys(ready)) delete ready[a];
  for (const b of all) ready[b.bdaddr] = !!b.ready;
  publishAvailability(force);
  for (const b of all) {
    publishDiscovery(b, force);
    publishState(b, force);
  }
  if (force) for (const vid of Object.keys(virtualDevices)) publishVirtual(vid, true);
}

function refreshButton(bdaddr) {
  const b = bdaddr && buttons.getButton(bdaddr);
  if (!b) return;
  publishDiscovery(b, false); // name or firmware may have changed
  publishState(b, false);
}

function removeButton(id) {
  console.log(`Removing button ${id} from Home Assistant`);
  pub(discoveryTopic(`flic_${id}`), "", true);
  pub(`${base}/${id}/state`, "", true);
  delete lastState[id];
  delete lastDiscovery[id];
  if (duoButtons.includes(id)) {
    duoButtons = duoButtons.filter((x) => x !== id);
    save("duo", duoButtons);
  }
}

// ----------------------------------------------------------------- button events

function markDuo(ev) {
  if (isDuo(ev.bdaddr)) return;
  if (ev.buttonNumber === 1 || (ev.gesture !== undefined && ev.gesture !== null)) {
    console.log(`${ev.bdaddr} is a Flic Duo, adding small button and gestures`);
    duoButtons.push(idOf(ev.bdaddr));
    save("duo", duoButtons);
    refreshButton(ev.bdaddr);
  }
}

// Publishes Flic's event object as it is, plus the event's name, which the object
// itself does not contain.
function sendEvent(name, ev) {
  markDuo(ev);
  if (!mqtt.connected) {
    console.log(`MQTT offline, dropped ${name} from ${ev.bdaddr}`);
    return;
  }
  mqtt.publish(eventTopic, JSON.stringify(Object.assign({ event: name }, ev)),
    { qos: 1, contentType: "application/json", expiry: EVENT_EXPIRY });
}

buttons.maxAge = config.maxQueuedAge > 0 ? config.maxQueuedAge : null;

for (const name of ["buttonDown", "buttonUp", "buttonSingleOrDoubleClickOrHold"]) {
  buttons.on(name, (ev) => sendEvent(name, ev));
}

// ----------------------------------------------------------------- discovery and availability events

for (const name of ["buttonAdded", "buttonUpdated"]) {
  buttons.on(name, (ev) => {
    const b = buttons.getButton(ev.button.bdaddr) || ev.button;
    ready[b.bdaddr] = !!b.ready;
    publishAvailability(false);
    refreshButton(b.bdaddr);
  });
}
buttons.on("buttonDeleted", (ev) => {
  removeButton(idOf(ev.bdaddr));
  delete ready[ev.bdaddr];
  publishAvailability(false);
});

// buttonConnected is not used: presses can only arrive after buttonReady.
for (const [name, isReady] of [["buttonReady", true], ["buttonDisconnected", false]]) {
  buttons.on(name, (ev) => {
    ready[ev.bdaddr] = isReady;
    publishAvailability(false);
    refreshButton(ev.bdaddr); // battery level and the Connected sensor
  });
}

// ----------------------------------------------------------------- Flic app (Twist virtual devices)

function onVirtualUpdate(a, b) {
  // Documented as (metaData, values); also accept a single {metaData, values} object.
  const meta = b === undefined && a && a.metaData ? a.metaData : a;
  const values = b === undefined && a && a.values ? a.values : b;
  if (!meta || !meta.virtualDeviceId) return;
  const vid = slug(meta.virtualDeviceId);
  const isNew = !virtualDevices[vid];
  if (isNew) virtualDevices[vid] = { type: meta.dimmableType, id: meta.virtualDeviceId, values: {} };
  const v = virtualDevices[vid];
  v.type = meta.dimmableType || v.type;
  Object.assign(v.values, values || {});
  v.values.last_button = meta.buttonId || null;
  save("virtual", virtualDevices);
  if (mqtt.connected) publishVirtual(vid, isNew);
}

function onVirtualSet(vid, payload) {
  const v = virtualDevices[vid];
  if (!v) return;
  let req;
  try { req = JSON.parse(payload); } catch (e) { console.log(`Bad JSON on virtual/${vid}/set: ${payload}`); return; }
  const allowed = (VIRTUAL_KEYS[v.type] || []).map(([k]) => k);
  const values = {};
  for (const k of Object.keys(req)) {
    const n = Number(req[k]);
    if (allowed.includes(k) && isFinite(n)) values[k] = Math.min(1, Math.max(0, n));
  }
  if (!Object.keys(values).length) return;
  try {
    flicapp.virtualDeviceUpdateState(v.type, v.id, values);
  } catch (e) {
    console.log(`virtualDeviceUpdateState failed: ${e}`);
    return;
  }
  Object.assign(v.values, values);
  save("virtual", virtualDevices);
  publishVirtual(vid, false);
}

function removeVirtual(vid) {
  if (!virtualDevices[vid]) return;
  console.log(`Removing virtual device ${vid}`);
  pub(discoveryTopic(`flic_${hubId}_virtual_${vid}`), "", true);
  pub(`${base}/virtual/${vid}/state`, "", true);
  delete virtualDevices[vid];
  save("virtual", virtualDevices);
}

if (flicapp) {
  flicapp.on("virtualDeviceUpdate", onVirtualUpdate);
  flicapp.on("actionMessage", (message) => {
    mqtt.publish(`${base}/message`, JSON.stringify({ event_type: "message", message: String(message) }),
      { qos: 1, contentType: "application/json", expiry: EVENT_EXPIRY });
  });
}

// ----------------------------------------------------------------- MQTT handlers

mqtt.on("connect", () => {
  pub(statusTopic, "online", true);
  for (const k of Object.keys(lastState)) delete lastState[k];
  publishAll(true);
  mqtt.subscribe(birthTopic, { qos: 1 });
  if (flicapp) {
    // No Local: don't receive our own messages back on these topics.
    mqtt.subscribe(`${base}/virtual/+/set`, { qos: 1, noLocal: true, retainHandling: 2 });
    mqtt.subscribe(`${base}/virtual/+/remove`, { qos: 1, noLocal: true });
  }
  // Retained state of buttons deleted while this module was not running
  // arrives now; those buttons are removed from Home Assistant.
  cleanupUntil = Date.now() + 5000;
  mqtt.subscribe(`${base}/+/state`, { qos: 0 });
});

mqtt.on("message", (topic, payload, retained) => {
  if (topic === birthTopic) {
    // Home Assistant (re)started: resend discovery and state after a short random delay.
    if (payload === "online" && !retained) setTimeout(() => publishAll(true), 500 + Math.floor(Math.random() * 2500));
    return;
  }
  const rel = topic.startsWith(`${base}/`) ? topic.slice(base.length + 1).split("/") : [];
  if (rel[0] === "virtual" && rel.length === 3) {
    if (rel[2] === "set" && !retained) onVirtualSet(rel[1], payload);
    else if (rel[2] === "remove" && payload !== "") removeVirtual(rel[1]);
    return;
  }
  if (rel.length === 2 && rel[1] === "state" && /^[0-9a-f]{12}$/.test(rel[0]) &&
      retained && payload !== "" && Date.now() < cleanupUntil) {
    if (!buttons.getButtons().some((b) => idOf(b.bdaddr) === rel[0])) removeButton(rel[0]);
  }
});

setInterval(() => publishAll(false), Math.max(1, config.refreshMinutes) * 60000);

// ----------------------------------------------------------------- start

function findBroker(cb) {
  const mdns = require("mdns");
  const regtype = config.mqtt.tls ? "_secure-mqtt._tcp" : "_mqtt._tcp";
  console.log(`No broker host set, looking for ${regtype} with mDNS...`);
  let done = false;
  const handles = [];
  const finish = (host, port) => {
    if (done) return;
    done = true;
    handles.forEach((h) => { try { h.cancel(); } catch (e) { /* ignore */ } });
    console.log(`Found MQTT broker ${host}:${port}`);
    cb(host, port);
  };
  handles.push(mdns.serviceBrowse(null, regtype, (svc) => {
    if (!svc.add || done) return;
    handles.push(mdns.serviceResolve(svc.interface, svc.serviceName, svc.regtype, (res) => {
      if (done) return;
      handles.push(mdns.getAddrInfo(res.interface, res.hosttarget, true, false, (addr) => {
        if (addr.add) finish(addr.ip, config.mqtt.port || res.port);
      }));
    }));
  }));
}

load("duo", [], (duo) => {
  duoButtons = duo;
  load("virtual", {}, (virt) => {
    virtualDevices = virt;
    console.log(`flic-mqtt-ha ${VERSION} starting on hub ${hubId}`);
    if (config.mqtt.host) {
      mqtt.start();
    } else {
      findBroker((host, port) => {
        mqtt.opt.host = host;
        mqtt.opt.port = port;
        mqtt.start();
      });
    }
  });
});
