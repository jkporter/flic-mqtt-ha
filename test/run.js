// Runs the module in Node.js against a real MQTT 5 broker (Mosquitto), with fake
// hub modules (buttons, datastore, hubinfo, flicapp, mdns) shaped like the
// Flic Hub Studio documentation.
//
// Usage: node test/run.js <case>      (node test/all.js runs every case)
//
// Cases:
//   plain, tls, mdns          full functional suite over a plain, TLS or
//                             mDNS-discovered connection
//   receive-max, max-qos, no-retain, packet-size, server-keepalive
//                             broker limits announced in CONNACK
//   mqtt311                   a broker that only speaks MQTT 3.1.1 is refused
//   connect-timeout, connack-timeout, ack-timeout
//                             the first connection hangs (TCP never opens, the
//                             broker never answers CONNECT, or PUBACKs are
//                             lost); the module must reconnect by itself
//
// Needs mosquitto, mosquitto_passwd and openssl on the PATH.
"use strict";
const fs = require("fs"), os = require("os"), path = require("path"), net = require("net"), Module = require("module");
const EventEmitter = require("events");
const { spawn, execFileSync } = require("child_process");
const assert = require("assert");
const mqttLib = require("mqtt");

const CASE = process.argv[2] || "plain";
const BASE = Number(process.env.TEST_PORT_BASE || 18830);
const PORT = { relay: BASE, plain: BASE + 2, tls: BASE + 3, extra: BASE + 4, v311: BASE + 5 };

// Broker settings and module settings for each case.
const CASES = {
  plain: {},
  tls: { tls: true },
  mdns: { mdns: true },
  "receive-max": { limits: true, mosquitto: "max_inflight_messages 2\n" },
  "max-qos": { limits: true, upstream: PORT.extra, mosquitto: `listener ${PORT.extra} 127.0.0.1\nmax_qos 0\n` },
  "no-retain": { limits: true, mosquitto: "retain_available false\n" },
  "packet-size": { limits: true, mosquitto: "max_packet_size 400\n" },
  "server-keepalive": { limits: true, keepAlive: 60, mosquitto: "max_keepalive 3\n" },
  mqtt311: { limits: true, v311: true },
  "connect-timeout": { resilience: true, connectTimeout: 2, hangFirstSocket: true },
  "connack-timeout": { resilience: true, connectTimeout: 2, swallowFirstConnection: true },
  "ack-timeout": { resilience: true, ackTimeout: 2, dropFirstPubacks: true }
};
const C = CASES[CASE];
if (!C) {
  console.error(`Unknown case ${CASE}. Cases: ${Object.keys(CASES).join(", ")}`);
  process.exit(2);
}

// ---------------------------------------------------------------- temp files

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "flic-mqtt-ha-test-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: TMP, stdio: "pipe" });

// TLS: a throwaway CA and a server certificate for "localhost".
run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=flic-mqtt-ha test CA"]);
run("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=localhost"]);
fs.writeFileSync(path.join(TMP, "san.ext"), "subjectAltName=DNS:localhost\n");
run("openssl", ["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.pem", "-days", "1", "-extfile", "san.ext"]);

// Broker users: the module ("flic", non-ASCII password) and the test observer ("ha").
run("mosquitto_passwd", ["-c", "-b", "passwd", "flic", "sëcret"]);
run("mosquitto_passwd", ["-b", "passwd", "ha", "ha"]);
fs.chmodSync(path.join(TMP, "passwd"), 0o600);

fs.writeFileSync(path.join(TMP, "mosquitto.conf"), [
  `user ${os.userInfo().username}`,
  "per_listener_settings false",
  "allow_anonymous false",
  `password_file ${path.join(TMP, "passwd")}`,
  "persistence false",
  "log_dest stdout",
  "log_type error", "log_type warning", "log_type notice",
  `listener ${PORT.plain} 127.0.0.1`,
  `listener ${PORT.tls} 127.0.0.1`,
  `cafile ${path.join(TMP, "ca.pem")}`,
  `certfile ${path.join(TMP, "server.pem")}`,
  `keyfile ${path.join(TMP, "server.key")}`,
  ""
].join("\n") + (C.mosquitto || ""));

// The module, with a test config.
const MOD = path.join(TMP, "module");
fs.mkdirSync(MOD);
for (const f of ["main.js", "mqttclient.js"]) fs.copyFileSync(path.join(ROOT, f), path.join(MOD, f));
const cfg = fs.readFileSync(path.join(ROOT, "config.js"), "utf8")
  .replace('host: "192.168.1.10"', C.mdns ? 'host: ""' : C.tls ? 'host: "localhost"' : 'host: "127.0.0.1"')
  .replace("port: 0,", C.mdns ? "port: 0," : `port: ${PORT.relay},`)
  .replace('username: ""', 'username: "flic"').replace('password: ""', 'password: "sëcret"')
  .replace("keepAlive: 60", `keepAlive: ${C.keepAlive || 2}`)
  .replace("connectTimeout: 10,", `connectTimeout: ${C.connectTimeout || 10},`)
  .replace("ackTimeout: 30,", `ackTimeout: ${C.ackTimeout || 30},`)
  .replace("tls: false", `tls: ${!!C.tls}`)
  .replace('ca: ""', `ca: ${JSON.stringify(C.tls ? fs.readFileSync(path.join(TMP, "ca.pem"), "utf8") : "")}`);
assert.notEqual(cfg, fs.readFileSync(path.join(ROOT, "config.js"), "utf8"), "config.js placeholders changed; update test/run.js");
fs.writeFileSync(path.join(MOD, "config.js"), cfg);

// ---------------------------------------------------------------- fake hub modules

const fakeButtons = new EventEmitter();
const list = [
  { bdaddr: "80:E4:DA:70:00:01", serialNumber: "BC12-A00001", color: "white", name: "Kitchen", flicVersion: 2, connected: true, ready: true, batteryStatus: 87, batteryTimestamp: 1765000000000, firmwareVersion: 10, passiveMode: false },
  { bdaddr: "80:E4:DA:70:00:02", serialNumber: "BC12-A00002", color: "black", name: "", flicVersion: 2, connected: false, ready: false, batteryStatus: null, batteryTimestamp: null, firmwareVersion: 9, passiveMode: true }
];
fakeButtons.getButtons = () => list.map((b) => Object.assign({}, b));
fakeButtons.getButton = (a) => { const b = list.find((x) => x.bdaddr === a); return b ? Object.assign({}, b) : null; };

const store = {};
const fakeDatastore = {
  get: (k, cb) => setTimeout(() => cb(null, store[k] === undefined ? null : store[k]), 5),
  put: (k, v, cb) => { store[k] = v; if (cb) setTimeout(() => cb(null), 1); }
};
const fakeHubinfo = { serialNumber: "LR12-345678", firmwareVersion: "4.3.1" };
const fakeFlicapp = new EventEmitter();
fakeFlicapp.calls = [];
fakeFlicapp.virtualDeviceUpdateState = (type, id, values) => fakeFlicapp.calls.push({ type, id, values });
const mdnsLog = [];
const fakeMdns = {
  serviceBrowse: (i, regtype, cb) => {
    mdnsLog.push("browse " + regtype);
    setTimeout(() => cb({ add: true, interface: "eth0", serviceName: "Mosquitto", regtype, replyDomain: "local." }), 20);
    return { cancel: () => mdnsLog.push("cancel") };
  },
  serviceResolve: (i, name, regtype, cb) => {
    setTimeout(() => cb({ interface: i, fullname: `${name}.${regtype}.local.`, hosttarget: "broker.local.", port: PORT.relay, txtEntries: {} }), 20);
    return { cancel: () => mdnsLog.push("cancel") };
  },
  getAddrInfo: (i, host, v4, v6, cb) => {
    setTimeout(() => cb({ add: true, interface: i, ip: "127.0.0.1" }), 20);
    return { cancel: () => mdnsLog.push("cancel") };
  }
};
const fakes = { buttons: fakeButtons, datastore: fakeDatastore, hubinfo: fakeHubinfo, flicapp: fakeFlicapp, mdns: fakeMdns };
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return fakes[req] ? req : origResolve.call(this, req, ...rest); };
for (const [k, v] of Object.entries(fakes)) require.cache[k] = { id: k, filename: k, loaded: true, exports: v };

// ---------------------------------------------------------------- brokers and relay

let mosqLog = "";
const mosq = spawn("mosquitto", ["-c", path.join(TMP, "mosquitto.conf")], { stdio: ["ignore", "pipe", "pipe"] });
mosq.stdout.on("data", (d) => { mosqLog += d; });
mosq.stderr.on("data", (d) => { mosqLog += d; });
mosq.on("error", (e) => { console.error(`Cannot start mosquitto: ${e.message}`); process.exit(1); });
process.on("exit", () => mosq.kill());

if (C.v311) {
  // aedes only speaks MQTT 3.1.1.
  const aedes = require("aedes")();
  net.createServer(aedes.handle).listen(PORT.v311, "127.0.0.1");
}

// The module connects through this relay, so the test can cut the connection
// like a network failure (which makes the broker send the Last Will).
const upstream = C.v311 ? PORT.v311 : C.upstream || (C.tls ? PORT.tls : PORT.plain);
const relaySockets = [];
let relayConnections = 0;
const relay = net.createServer((c) => {
  const first = relayConnections++ === 0;
  relaySockets.push(c);
  if (first && C.swallowFirstConnection) {
    // Accept the TCP connection, then never answer, like a broker that hangs.
    c.on("error", () => {});
    c.resume();
    return;
  }
  const up = net.connect(upstream, "127.0.0.1");
  c.pipe(up);
  if (first && C.dropFirstPubacks) up.pipe(dropPubacks()).pipe(c);
  else up.pipe(c);
  const close = () => { c.destroy(); up.destroy(); };
  c.on("error", close); up.on("error", close); c.on("close", close); up.on("close", close);
});

// Passes MQTT packets through, except PUBACK (the broker's acknowledgement of a
// QoS 1 publish), which is dropped.
function dropPubacks() {
  const { Transform } = require("stream");
  let buf = Buffer.alloc(0);
  return new Transform({
    transform(chunk, enc, done) {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) break;
        let len = 0, mult = 1, i = 1, d;
        do {
          if (i >= buf.length) return done();
          d = buf[i++];
          len += (d & 127) * mult;
          mult *= 128;
        } while (d & 128);
        if (buf.length < i + len) break;
        const pkt = buf.subarray(0, i + len);
        buf = buf.subarray(i + len);
        if (pkt[0] >> 4 !== 4) this.push(pkt);
      }
      done();
    }
  });
}

// connect-timeout: the module's first TCP connection never opens and never
// fails, like a SYN sent to a machine that is rebooting.
if (C.hangFirstSocket) {
  const real = net.createConnection;
  let hung = false;
  net.createConnection = function (opts, ...rest) {
    if (!hung && opts && opts.port === PORT.relay) {
      hung = true;
      return new net.Socket();
    }
    return real.call(this, opts, ...rest);
  };
}

const logs = [];
const origLog = console.log;
console.log = (...a) => { logs.push(a.join(" ")); origLog(...a); };
const mqttLogs = () => logs.filter((l) => l.startsWith("[mqtt]")).join("\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const msgs = [];
const find = (t) => msgs.filter((m) => m.t === t);
const last = (t) => find(t).slice(-1)[0];
const B = "flic/lr12-345678";
const B1 = list[0].bdaddr;
const CLICK = "buttonSingleOrDoubleClickOrHold";
const config = (id) => JSON.parse(last(`homeassistant/device/flic_${id}/config`).p);

// Renders discovery templates with Jinja2, like Home Assistant does.
const PY = `
import json, sys, jinja2
env = jinja2.Environment(undefined=jinja2.StrictUndefined)
env.filters["to_json"] = json.dumps
print(json.dumps([env.from_string(t).render(value_json=json.loads(p)).strip() for t, p in json.load(sys.stdin)]))`;
const render = (jobs) => JSON.parse(execFileSync("python3", ["-c", PY], { input: JSON.stringify(jobs) }));
// What an event entity makes of the payloads it receives: null = ignored.
const received = (cmp, payloads) => render(payloads.map((p) => [cmp.val_tpl, p])).map((r) => {
  const e = JSON.parse(r);
  if (!Object.keys(e).length) return null;
  assert(cmp.evt_typ.includes(e.event_type), `${e.event_type} is declared`);
  return e;
});
const press = (extra) => Object.assign({ bdaddr: B1, wasQueued: false, age: 0, buttonNumber: 0, isSingleClick: false, isDoubleClick: false, isHold: false }, extra);

async function waitForBroker() {
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise((r) => {
      const s = net.connect(PORT.plain, "127.0.0.1", () => { s.destroy(); r(true); });
      s.on("error", () => r(false));
    });
    if (ok) return;
    await sleep(100);
  }
  throw new Error(`mosquitto did not start:\n${mosqLog}`);
}

// ---------------------------------------------------------------- tests

async function main() {
  await new Promise((r) => relay.listen(PORT.relay, "127.0.0.1", r));
  await waitForBroker();
  const obs = mqttLib.connect(`mqtt://127.0.0.1:${PORT.plain}`, { username: "ha", password: "ha", protocolVersion: 5 });
  await new Promise((r, j) => { obs.on("connect", r); obs.on("error", j); });
  if (!C.limits && !C.resilience) {
    // A button deleted while the module was not running.
    obs.publish(`${B}/deadbeef0001/state`, '{"connected":false}', { retain: true });
    obs.publish("homeassistant/device/flic_deadbeef0001/config", '{"x":1}', { retain: true });
    await sleep(200);
  }
  obs.on("message", (t, p, pk) => msgs.push({ t, p: p.toString(), r: pk.retain, props: pk.properties || {} }));
  obs.subscribe("#");
  await sleep(300);
  msgs.length = 0;

  require(path.join(MOD, "main.js"));
  if (C.resilience) return resilience();
  await sleep(C.limits ? 3000 : 1500);

  if (C.limits) return limits();
  return functional(obs);
}

async function resilience() {
  const connects = () => logs.filter((l) => l.includes("with MQTT 5.0")).length;
  const wanted = C.dropFirstPubacks ? 2 : 1; // ack-timeout: the first connection works, then stalls
  const deadline = Date.now() + 25000;
  while (connects() < wanted && Date.now() < deadline) await sleep(200);
  assert(connects() >= wanted, `module did not reconnect by itself:\n${mqttLogs()}`);

  switch (CASE) {
    case "connect-timeout":
      assert.match(mqttLogs(), /could not reach 127\.0\.0\.1:\d+ within 2 s/);
      break;
    case "connack-timeout":
      assert.match(mqttLogs(), /no CONNACK from broker within 2 s/);
      break;
    case "ack-timeout":
      assert.match(mqttLogs(), /broker has not acknowledged .* reconnecting/);
      break;
  }
  // connect-timeout: the hung first socket never reaches the relay.
  assert(relayConnections >= (C.hangFirstSocket ? 1 : 2), "a new connection was opened");
  const stalls = () => logs.filter((l) => /broker has not acknowledged/.test(l)).length;
  const stallsBefore = stalls();

  // Presses work again after the recovery.
  await sleep(500);
  msgs.length = 0;
  fakeButtons.emit(CLICK, press({ isSingleClick: true, gesture: null }));
  await sleep(800);
  const events = find(`${B}/event`);
  assert.equal(events.length, 1, "press delivered after reconnecting");
  assert.equal(JSON.parse(events[0].p).isSingleClick, true);
  await sleep((C.ackTimeout || 2) * 1000 + 500);
  assert.equal(stalls(), stallsBefore, "no further stalls after reconnecting");
}

async function limits() {
  if (C.v311) {
    assert.match(mqttLogs(), /does not support MQTT 5\.0/);
    return;
  }
  fakeButtons.emit(CLICK, press({ isSingleClick: true, gesture: null }));
  await sleep(C.keepAlive ? 4000 : 500); // server-keepalive: let a few 3 s keep-alive periods pass
  const discovery = msgs.filter((m) => m.t.startsWith("homeassistant/device/") && m.p);
  const events = find(`${B}/event`);
  assert(/with MQTT 5\.0/.test(mqttLogs()), "connected with MQTT 5");
  assert.equal(events.length, 1, "press delivered");
  assert(!/exceed|protocol error|malformed/i.test(mosqLog), `broker complained:\n${mosqLog}`);

  switch (CASE) {
    case "receive-max":
      assert.match(mqttLogs(), /receive maximum 2/);
      assert.equal(discovery.length, 3, "all discovery messages delivered through the queue");
      assert(!/disconnected/.test(mqttLogs()), "never disconnected");
      break;
    case "max-qos":
      assert.match(mqttLogs(), /maximum QoS 0/);
      assert.match(mqttLogs(), /QoS not supported \(0x9b\)/, "Last Will QoS refused first");
      assert.equal(discovery.length, 3);
      assert.equal(events[0].props.messageExpiryInterval > 0, true);
      break;
    case "no-retain":
      assert.match(mqttLogs(), /retain not supported \(0x9a\)/, "retained Last Will refused first");
      assert.match(mqttLogs(), /does not allow retained messages/);
      assert.equal(discovery.length, 3, "discovery still sent, not retained");
      break;
    case "packet-size":
      assert.match(mqttLogs(), /maximum packet size 400/);
      assert.match(mqttLogs(), /larger than the broker's maximum \(400\), not sent/);
      assert(!/disconnected/.test(mqttLogs()), "too large packets skipped, not sent");
      break;
    case "server-keepalive":
      assert.match(mqttLogs(), /keep-alive 3 s/);
      assert(!/disconnected|keep-alive timeout/.test(mqttLogs()), "stayed connected with the broker's keep-alive");
      break;
  }
}

async function functional(obs) {
  // Hub ID from hubinfo, hub device info, maxAge passed to the hub
  assert.equal(last(`${B}/status`).p, "online");
  const hub = JSON.parse(last("homeassistant/device/flic_hub_lr12-345678/config").p);
  assert.equal(hub.dev.sn, "LR12-345678");
  assert.equal(hub.dev.sw, "4.3.1");
  assert.equal(hub.cmps["hub_lr12-345678_message"].p, "event");
  assert.equal(fakeButtons.maxAge, 15, "maxAge passed to hub");

  // Button discovery
  const disc = JSON.parse(last("homeassistant/device/flic_80e4da700001/config").p);
  assert.equal(disc.dev.name, "Kitchen");
  assert.equal(disc.dev.mdl, "Flic 2");
  assert.equal(disc.dev.via_device, "flic_hub_lr12-345678");
  assert.deepEqual(disc.cmps["80e4da700001_button"].evt_typ, ["single_press", "multi_press", "long_press", "press_start", "press_end"]);
  assert(!disc.cmps["80e4da700001_small_button"]);
  for (const [k, c] of Object.entries(disc.cmps)) {
    assert(c.p, k);
    if (c.p !== "device_automation") assert(c.uniq_id, k);
  }
  assert.equal(Object.values(disc.cmps).filter((c) => c.p === "device_automation").length, 3);
  assert.equal(JSON.parse(last("homeassistant/device/flic_80e4da700002/config").p).dev.name, "Flic BC12-A00002");

  // State, and cleanup of a button deleted while the module was stopped
  const st = JSON.parse(last(`${B}/80e4da700001/state`).p);
  assert.equal(st.battery, 87);
  assert.equal(st.color, "white");
  assert.equal(st.battery_updated, "2025-12-06T05:46:40.000Z");
  assert.equal(last(`${B}/deadbeef0001/state`).p, "", "stale state cleared");
  assert.equal(last("homeassistant/device/flic_deadbeef0001/config").p, "", "stale device removed");

  // Availability: one retained message for all buttons; passive buttons only depend on the hub
  const avail = () => JSON.parse(last(`${B}/availability`).p);
  assert.deepEqual(avail(), { [B1]: "online", [list[1].bdaddr]: "offline" });
  const entity = disc.cmps["80e4da700001_button"];
  assert.equal(entity.avty_mode, "all");
  assert.deepEqual(entity.avty.map((a) => a.t), [`${B}/status`, `${B}/availability`]);
  const avTpl = entity.avty[1].val_tpl;
  assert.deepEqual(render([[avTpl, last(`${B}/availability`).p], [avTpl, "{}"]]), ["online", "offline"]);
  assert.deepEqual(config("80e4da700002").cmps["80e4da700002_button"].avty.map((a) => a.t), [`${B}/status`]);
  fakeButtons.emit("buttonDisconnected", { bdaddr: B1 });
  await sleep(200);
  assert.equal(avail()[B1], "offline");
  fakeButtons.emit("buttonReady", { bdaddr: B1 });
  await sleep(200);
  assert.equal(avail()[B1], "online");

  // Presses: Flic's event objects, unchanged apart from the event name
  const native = press({ isDoubleClick: true, wasQueued: true, age: 3 });
  fakeButtons.emit("buttonDown", { bdaddr: B1, wasQueued: false, age: 0, buttonNumber: 0 });
  fakeButtons.emit("buttonUp", { bdaddr: B1, wasQueued: false, age: 0, buttonNumber: 0 });
  fakeButtons.emit(CLICK, press({ isSingleClick: true, gesture: null }));
  fakeButtons.emit(CLICK, native);
  fakeButtons.emit(CLICK, press({ isHold: true }));
  fakeButtons.emit(CLICK, press({ isSingleClick: true, bdaddr: list[1].bdaddr }));
  await sleep(300);
  const sent = () => find(`${B}/event`).map((m) => m.p);
  assert.deepEqual(JSON.parse(sent()[3]), Object.assign({ event: CLICK }, native));
  let evs = received(entity, sent());
  assert.deepEqual(evs.map((e) => e && e.event_type), ["press_start", "press_end", "single_press", "multi_press", "long_press", null]);
  assert.equal(evs[3].press_count, 2);
  assert.equal(evs[3].age, 3);
  assert.equal(evs[2].press_count, undefined);
  evs = received(config("80e4da700002").cmps["80e4da700002_button"], sent());
  assert.deepEqual(evs.map((e) => e && e.event_type), [null, null, null, null, null, "single_press"]);
  const dbl = disc.cmps["80e4da700001_trigger_double_press"];
  assert.equal(dbl.type, "button_double_press");
  assert.deepEqual(render(sent().map((p) => [dbl.val_tpl, p])).map((r) => r === dbl.pl), [false, false, false, true, false, false]);
  assert(find(`${B}/event`).every((m) => !m.r), "events not retained");

  // MQTT 5 message properties
  const evMsg = last(`${B}/event`);
  assert.equal(evMsg.props.contentType, "application/json");
  assert.equal(evMsg.props.payloadFormatIndicator, true);
  assert(evMsg.props.messageExpiryInterval > 0 && evMsg.props.messageExpiryInterval <= 60, "event expiry set");
  assert.equal(last(`${B}/80e4da700001/state`).props.contentType, "application/json");
  assert.equal(last(`${B}/80e4da700001/state`).props.messageExpiryInterval, undefined, "state does not expire");

  // Flic Duo: a small-button press turns the button into a Duo
  msgs.length = 0;
  fakeButtons.emit(CLICK, press({ isSingleClick: true, buttonNumber: 1, gesture: null, orientation: { x: 0, y: 0, z: 1 } }));
  fakeButtons.emit(CLICK, press({ isSingleClick: true, buttonNumber: 0, gesture: "left" }));
  fakeButtons.emit(CLICK, press({ isSingleClick: true, buttonNumber: 0, gesture: "unrecognized" }));
  await sleep(300);
  const duo = JSON.parse(last("homeassistant/device/flic_80e4da700001/config").p);
  assert.equal(duo.dev.mdl, "Flic Duo");
  assert.equal(duo.cmps["80e4da700001_button"].name, "Big button");
  assert(duo.cmps["80e4da700001_small_button"].evt_typ.includes("swipe_left"));
  assert.equal(duo.cmps["80e4da700001_trigger_small_single_press"].stype, "button_2");
  assert.equal(duo.cmps["80e4da700001_trigger_swipe_up"].type, "swipe_up");
  assert.equal(duo.cmps["80e4da700001_trigger_small_double_press"].pl, "multi_press");
  assert(duo.cmps["80e4da700001_small_button"].evt_typ.includes("multi_press"));
  evs = received(duo.cmps["80e4da700001_small_button"], sent());
  assert.deepEqual(evs.map((e) => e && e.event_type), ["single_press", null, null], "small button only");
  assert.deepEqual(evs[0].orientation, { x: 0, y: 0, z: 1 });
  evs = received(duo.cmps["80e4da700001_button"], sent());
  assert.deepEqual(evs.map((e) => e && e.event_type), [null, "swipe_left", null], "gesture mapped, unrecognized ignored");
  assert.equal(store.duo, '["80e4da700001"]', "Duo remembered in datastore");

  // buttonUpdated passes {button}; non-ASCII names survive
  list[0].batteryStatus = 80;
  list[0].name = "Küche 🔘";
  fakeButtons.emit("buttonUpdated", { button: Object.assign({}, list[0]) });
  await sleep(300);
  assert.equal(JSON.parse(last(`${B}/80e4da700001/state`).p).battery, 80);
  assert.equal(JSON.parse(last("homeassistant/device/flic_80e4da700001/config").p).dev.name, "Küche 🔘");

  // Flic Twist virtual device: Twist -> Home Assistant and back
  fakeFlicapp.emit("virtualDeviceUpdate", { buttonId: "twist1", dimmableType: "Light", virtualDeviceId: "Living Room" }, { brightness: 0.42 });
  await sleep(300);
  const vd = JSON.parse(last("homeassistant/device/flic_lr12-345678_virtual_living_room/config").p);
  assert.equal(vd.cmps.virtual_living_room_brightness.cmd_t, `${B}/virtual/living_room/set`);
  assert.equal(vd.cmps.virtual_living_room_hue.en, false);
  assert.equal(JSON.parse(last(`${B}/virtual/living_room/state`).p).brightness, 0.42);
  obs.publish(`${B}/virtual/living_room/set`, '{"brightness": 0.7, "volume": 1, "hue": 7}');
  await sleep(300);
  assert.deepEqual(fakeFlicapp.calls, [{ type: "Light", id: "Living Room", values: { brightness: 0.7, hue: 1 } }]);
  assert.equal(JSON.parse(last(`${B}/virtual/living_room/state`).p).brightness, 0.7);

  // Flic app message action
  fakeFlicapp.emit("actionMessage", "movie time");
  await sleep(200);
  assert.deepEqual(JSON.parse(last(`${B}/message`).p), { event_type: "message", message: "movie time" });

  // Home Assistant birth message -> discovery sent again
  const before = find("homeassistant/device/flic_80e4da700002/config").length;
  obs.publish("homeassistant/status", "online");
  await sleep(3500);
  assert(find("homeassistant/device/flic_80e4da700002/config").length > before, "rediscovery after birth");
  assert(!find(`${B}/status`).some((m) => m.p === "offline"), "keep-alive held: no offline since start");

  // Button deleted on the hub
  fakeButtons.emit("buttonDeleted", { bdaddr: list[1].bdaddr });
  await sleep(300);
  assert.equal(last("homeassistant/device/flic_80e4da700002/config").p, "");
  assert(!(list[1].bdaddr in avail()), "deleted button removed from availability");

  // Network failure -> Last Will, then reconnect
  relaySockets.forEach((c) => c.destroy());
  await sleep(500);
  assert.equal(last(`${B}/status`).p, "offline", "Last Will sent");
  await sleep(3000);
  assert.equal(last(`${B}/status`).p, "online", "reconnected");
  assert(/with MQTT 5\.0/.test(mqttLogs()), "connected with MQTT 5");
  assert(!/error|refused/i.test(mqttLogs()), "no MQTT errors logged");

  if (C.mdns) {
    assert.equal(mdnsLog[0], "browse _mqtt._tcp");
    assert.equal(mdnsLog.filter((x) => x === "cancel").length, 3, "mDNS lookups cancelled");
  }
}

main().then(
  () => { origLog(`PASS ${CASE}`); process.exit(0); },
  (e) => { origLog(`FAIL ${CASE}: ${e && e.stack ? e.stack : e}`); process.exit(1); }
);
