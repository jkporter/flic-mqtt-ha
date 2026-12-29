// Small MQTT 5.0 client for Flic Hub Studio (QuickJS runtime).
//
// Speaks MQTT 5.0 only (protocol level 5). It has no global side effects and
// uses only the hub's "net" / "tls" modules, Buffer, TextEncoder, TextDecoder
// and timers.
//
// Supported:
// - CONNECT with username/password, Last Will (with will properties), TLS.
// - PUBLISH QoS 0/1 with Payload Format Indicator, Content Type and Message
//   Expiry Interval. QoS 1 publishes are sent within the broker's Receive
//   Maximum (extra ones wait in a queue) and PUBACK reason codes are logged.
//   They are not resent after a reconnect.
// - SUBSCRIBE with subscription options (No Local, Retain Handling).
// - Follows the broker's CONNACK properties: Server Keep Alive, Receive
//   Maximum, Maximum QoS, Retain Available, Maximum Packet Size, Assigned
//   Client Identifier.
// - Handles DISCONNECT from the broker, logs reason codes and reason strings,
//   keep-alive, reconnect with back-off.
// - Never waits forever: opening the connection (TCP, TLS and CONNACK) has a
//   time limit (connectTimeout), and a QoS 1 publish the broker has not
//   acknowledged within ackTimeout makes the client reconnect, so presses can
//   not pile up behind a connection that looks alive but is not.
// Not supported: QoS 2, topic aliases, enhanced authentication (AUTH).

const CONNECT = 1, CONNACK = 2, PUBLISH = 3, PUBACK = 4, SUBSCRIBE = 8,
  SUBACK = 9, PINGREQ = 12, PINGRESP = 13, DISCONNECT = 14, AUTH = 15;

// Property identifiers (MQTT 5.0 section 2.2.2.2) and their data types.
const P = {
  PAYLOAD_FORMAT: 0x01, MESSAGE_EXPIRY: 0x02, CONTENT_TYPE: 0x03, SESSION_EXPIRY: 0x11,
  ASSIGNED_CLIENT_ID: 0x12, SERVER_KEEP_ALIVE: 0x13, REASON_STRING: 0x1f, RECEIVE_MAXIMUM: 0x21,
  TOPIC_ALIAS_MAXIMUM: 0x22, MAXIMUM_QOS: 0x24, RETAIN_AVAILABLE: 0x25, USER_PROPERTY: 0x26,
  MAXIMUM_PACKET_SIZE: 0x27, SERVER_REFERENCE: 0x1c
};
const PROP_TYPE = {
  0x01: "byte", 0x02: "u32", 0x03: "str", 0x08: "str", 0x09: "bin", 0x0b: "varint", 0x11: "u32",
  0x12: "str", 0x13: "u16", 0x15: "str", 0x16: "bin", 0x17: "byte", 0x18: "u32", 0x19: "byte",
  0x1a: "str", 0x1c: "str", 0x1f: "str", 0x21: "u16", 0x22: "u16", 0x23: "u16", 0x24: "byte",
  0x25: "byte", 0x26: "pair", 0x27: "u32", 0x28: "byte", 0x29: "byte", 0x2a: "byte"
};

const REASONS = {
  0x04: "disconnect with Will message", 0x80: "unspecified error", 0x81: "malformed packet",
  0x82: "protocol error", 0x83: "implementation specific error", 0x84: "unsupported protocol version",
  0x85: "client identifier not valid", 0x86: "bad user name or password", 0x87: "not authorized",
  0x88: "server unavailable", 0x89: "server busy", 0x8a: "banned", 0x8b: "server shutting down",
  0x8c: "bad authentication method", 0x8d: "keep alive timeout", 0x8e: "session taken over (another client uses the same client ID)",
  0x8f: "topic filter invalid", 0x90: "topic name invalid", 0x93: "receive maximum exceeded",
  0x94: "topic alias invalid", 0x95: "packet too large", 0x96: "message rate too high", 0x97: "quota exceeded",
  0x98: "administrative action", 0x99: "payload format invalid", 0x9a: "retain not supported",
  0x9b: "QoS not supported", 0x9c: "use another server", 0x9d: "server moved",
  0x9e: "shared subscriptions not supported", 0x9f: "connection rate exceeded",
  0xa0: "maximum connect time", 0xa1: "subscription identifiers not supported",
  0xa2: "wildcard subscriptions not supported"
};
const reason = (code) => `${REASONS[code] || "reason"} (0x${code.toString(16).padStart(2, "0")})`;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const utf8 = (s) => Array.from(encoder.encode(String(s)));
const fromUtf8 = (bytes) => decoder.decode(new Uint8Array(bytes));
const u16 = (n) => [(n >> 8) & 255, n & 255];
const u32 = (n) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const lenPrefixed = (bytes) => [...u16(bytes.length), ...bytes];

function varint(n) {
  const out = [];
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) d |= 128;
    out.push(d);
  } while (n > 0);
  return out;
}

/** props: array of [id, value]. Returns the property length + properties. */
function encodeProps(props) {
  let body = [];
  for (const [id, value] of props) {
    if (value === undefined || value === null) continue;
    const t = PROP_TYPE[id];
    body.push(...varint(id));
    if (t === "byte") body.push(value & 255);
    else if (t === "u16") body.push(...u16(value));
    else if (t === "u32") body.push(...u32(value));
    else if (t === "varint") body.push(...varint(value));
    else if (t === "str") body.push(...lenPrefixed(utf8(value)));
    else if (t === "pair") body.push(...lenPrefixed(utf8(value[0])), ...lenPrefixed(utf8(value[1])));
  }
  return varint(body.length).concat(body);
}

/** Reads a variable byte integer at off. Returns [value, nextOffset]. */
function readVarint(bytes, off) {
  let mult = 1, value = 0, d;
  do {
    d = bytes[off++];
    value += (d & 127) * mult;
    mult *= 128;
  } while (d & 128);
  return [value, off];
}

/** Decodes a property block at off. Returns [props, nextOffset]; user properties go to props.user. */
function decodeProps(bytes, off) {
  if (off >= bytes.length) return [{}, off];
  const [len, start] = readVarint(bytes, off);
  const end = start + len;
  const props = {};
  let i = start;
  while (i < end) {
    let id;
    [id, i] = readVarint(bytes, i);
    const t = PROP_TYPE[id];
    let v;
    if (t === "byte") v = bytes[i++];
    else if (t === "u16") { v = (bytes[i] << 8) | bytes[i + 1]; i += 2; }
    else if (t === "u32") { v = ((bytes[i] << 24) >>> 0) + (bytes[i + 1] << 16) + (bytes[i + 2] << 8) + bytes[i + 3]; i += 4; }
    else if (t === "varint") [v, i] = readVarint(bytes, i);
    else if (t === "str" || t === "bin") {
      const l = (bytes[i] << 8) | bytes[i + 1];
      v = t === "str" ? fromUtf8(bytes.slice(i + 2, i + 2 + l)) : bytes.slice(i + 2, i + 2 + l);
      i += 2 + l;
    } else if (t === "pair") {
      const kl = (bytes[i] << 8) | bytes[i + 1];
      const k = fromUtf8(bytes.slice(i + 2, i + 2 + kl));
      i += 2 + kl;
      const vl = (bytes[i] << 8) | bytes[i + 1];
      (props.user = props.user || []).push([k, fromUtf8(bytes.slice(i + 2, i + 2 + vl))]);
      i += 2 + vl;
      continue;
    } else {
      break; // unknown property: stop parsing this block
    }
    props[id] = v;
  }
  return [props, end];
}

const packet = (type, flags, body) => [(type << 4) | flags, ...varint(body.length), ...body];

/**
 * options: host, port, clientId, username, password, keepAlive (s),
 *   tls: false | {ca, rejectUnauthorized},
 *   will: {topic, payload, retain, qos, contentType},
 *   reconnectMin / reconnectMax (ms),
 *   connectTimeout (ms, default 10000): limit for TCP + TLS + CONNACK,
 *   ackTimeout (ms, default 30000): limit for the broker's PUBACK
 */
class Client {
  constructor(options) {
    this.opt = options;
    this.handlers = {};
    this.connected = false;
    this.sock = null;
    this.rx = [];
    this.pid = 1;
    this.backoff = options.reconnectMin || 2000;
    this.stopped = true;
    this._resetSession();
  }

  _resetSession() {
    // Limits announced by the broker in CONNACK (MQTT 5.0 defaults until then).
    this.server = { receiveMaximum: 65535, maximumQos: 2, retainAvailable: true, maximumPacketSize: 0, keepAlive: null };
    this.inflight = {}; // pid -> {topic, sent} of an unacknowledged QoS 1 publish
    this.inflightCount = 0;
    this.queue = [];    // QoS 1 publishes waiting for room in the Receive Maximum
  }

  on(ev, fn) {
    (this.handlers[ev] = this.handlers[ev] || []).push(fn);
    return this;
  }

  emit(ev, ...args) {
    for (const fn of this.handlers[ev] || []) {
      try { fn(...args); } catch (e) { console.log(`[mqtt] error in '${ev}' handler: ${e}\n${e.stack || ""}`); }
    }
  }

  start() {
    this.stopped = false;
    this._open();
  }

  _open() {
    const o = this.opt;
    this.rx = [];
    let socketUp = false;
    const onConnect = () => {
      if (this.sock !== sock) return;
      socketUp = true;
      this._send(this._connectPacket());
    };
    // One time limit for the whole connect: TCP, TLS handshake and CONNACK.
    // Without it a connection attempt to a host that does not answer (for
    // example while the broker's machine reboots) can hang forever.
    const limit = o.connectTimeout || 10000;
    clearTimeout(this.connTimer);
    this.connTimer = setTimeout(() => {
      console.log(socketUp
        ? `[mqtt] no CONNACK from broker within ${limit / 1000} s, dropping connection`
        : `[mqtt] could not reach ${o.host}:${o.port} within ${limit / 1000} s`);
      this._drop();
    }, limit);
    let sock;
    try {
      if (o.tls) {
        const tlsOpts = { host: o.host, port: o.port || 8883, rejectUnauthorized: o.tls.rejectUnauthorized !== false };
        if (o.tls.ca) tlsOpts.ca = o.tls.ca;
        sock = require("tls").connect(tlsOpts, onConnect);
      } else {
        sock = require("net").createConnection({ host: o.host, port: o.port || 1883 }, onConnect);
        if (sock.setNoDelay) sock.setNoDelay(true);
      }
    } catch (e) {
      console.log(`[mqtt] connect failed: ${e}`);
      clearTimeout(this.connTimer);
      this._scheduleReconnect();
      return;
    }
    this.sock = sock;
    sock.on("data", (d) => { if (this.sock === sock) this._onData(d); });
    sock.on("error", (e) => {
      console.log(`[mqtt] socket error: ${e && e.message ? e.message : e}`);
      if (this.sock === sock) this._drop();
    });
    sock.on("end", () => { if (this.sock === sock) this._drop(); });
    sock.on("close", () => { if (this.sock === sock) this._drop(); });
  }

  _connectPacket() {
    const o = this.opt;
    let flags = 0x02; // Clean Start; Session Expiry Interval 0 = no session kept
    let payload = lenPrefixed(utf8(o.clientId));
    if (o.will) {
      flags |= 0x04 | ((o.will.qos || 0) << 3) | (o.will.retain ? 0x20 : 0);
      payload = payload.concat(
        encodeProps([[P.PAYLOAD_FORMAT, 1], [P.CONTENT_TYPE, o.will.contentType]]),
        lenPrefixed(utf8(o.will.topic)),
        lenPrefixed(utf8(o.will.payload)));
    }
    if (o.username) {
      flags |= 0x80;
      payload = payload.concat(lenPrefixed(utf8(o.username)));
      if (o.password) {
        flags |= 0x40;
        payload = payload.concat(lenPrefixed(utf8(o.password)));
      }
    }
    const ka = o.keepAlive || 60;
    const vh = [...lenPrefixed(utf8("MQTT")), 5, flags, ...u16(ka), ...encodeProps([])];
    return packet(CONNECT, 0, vh.concat(payload));
  }

  _send(bytes) {
    if (!this.sock) return false;
    if (this.server.maximumPacketSize && bytes.length > this.server.maximumPacketSize) {
      console.log(`[mqtt] packet of ${bytes.length} bytes is larger than the broker's maximum (${this.server.maximumPacketSize}), not sent`);
      return false;
    }
    try {
      this.sock.write(Buffer.from(bytes));
      return true;
    } catch (e) {
      console.log(`[mqtt] write failed: ${e}`);
      this._drop();
      return false;
    }
  }

  _onData(data) {
    if (typeof data === "string") data = encoder.encode(data);
    for (let i = 0; i < data.length; i++) this.rx.push(data[i]);
    while (this.rx.length >= 2) {
      let mult = 1, len = 0, i = 1, d;
      do {
        if (i >= this.rx.length) return; // length bytes incomplete
        d = this.rx[i++];
        len += (d & 127) * mult;
        mult *= 128;
      } while (d & 128);
      if (this.rx.length < i + len) return; // body incomplete
      const first = this.rx[0];
      const body = this.rx.slice(i, i + len);
      this.rx = this.rx.slice(i + len);
      this._onPacket(first >> 4, first & 15, body);
      if (!this.sock) return; // the packet closed the connection
    }
  }

  _onPacket(type, flags, body) {
    if (type === CONNACK) this._onConnack(body);
    else if (type === PUBLISH) this._onPublish(flags, body);
    else if (type === PUBACK) this._onPuback(body);
    else if (type === SUBACK) this._onSuback(body);
    else if (type === PINGRESP) this.awaitingPong = false;
    else if (type === DISCONNECT) {
      const code = body.length ? body[0] : 0;
      const [props] = decodeProps(body, 1);
      console.log(`[mqtt] broker disconnected us: ${reason(code)}` +
        (props[P.REASON_STRING] ? ` - ${props[P.REASON_STRING]}` : "") +
        (props[P.SERVER_REFERENCE] ? ` (use server ${props[P.SERVER_REFERENCE]})` : ""));
      this._drop();
    } else if (type === AUTH) {
      console.log("[mqtt] broker asked for enhanced authentication, which is not supported");
      this._drop();
    }
  }

  _onConnack(body) {
    clearTimeout(this.connTimer);
    const code = body[1];
    if (body.length === 2 && code === 0x01) {
      // A 3.1.1 broker answers an MQTT 5 CONNECT with return code 1.
      console.log("[mqtt] the broker does not support MQTT 5.0. Use a broker with MQTT 5 support (for example Mosquitto 1.6 or later).");
      this._drop();
      return;
    }
    const [props] = decodeProps(body, 2);
    if (code >= 0x80) {
      console.log(`[mqtt] broker refused connection: ${reason(code)}` +
        (props[P.REASON_STRING] ? ` - ${props[P.REASON_STRING]}` : ""));
      // Adapt the Last Will to what the broker allows, then retry.
      if (code === 0x9b && this.opt.will) this.opt.will.qos = 0;
      if (code === 0x9a && this.opt.will) this.opt.will.retain = false;
      this._drop();
      return;
    }
    const s = this.server;
    if (props[P.RECEIVE_MAXIMUM]) s.receiveMaximum = props[P.RECEIVE_MAXIMUM];
    if (props[P.MAXIMUM_QOS] !== undefined) s.maximumQos = props[P.MAXIMUM_QOS];
    if (props[P.RETAIN_AVAILABLE] === 0) {
      s.retainAvailable = false;
      console.log("[mqtt] WARNING: broker does not allow retained messages. Home Assistant discovery and state will only be sent live.");
    }
    if (props[P.MAXIMUM_PACKET_SIZE]) s.maximumPacketSize = props[P.MAXIMUM_PACKET_SIZE];
    if (props[P.SERVER_KEEP_ALIVE] !== undefined) s.keepAlive = props[P.SERVER_KEEP_ALIVE];
    if (props[P.ASSIGNED_CLIENT_ID]) console.log(`[mqtt] broker assigned client ID ${props[P.ASSIGNED_CLIENT_ID]}`);
    const limits = [];
    if (props[P.RECEIVE_MAXIMUM]) limits.push(`receive maximum ${s.receiveMaximum}`);
    if (props[P.MAXIMUM_QOS] !== undefined) limits.push(`maximum QoS ${s.maximumQos}`);
    if (s.maximumPacketSize) limits.push(`maximum packet size ${s.maximumPacketSize}`);
    if (s.keepAlive !== null) limits.push(`keep-alive ${s.keepAlive} s`);
    if (limits.length) console.log(`[mqtt] broker limits: ${limits.join(", ")}`);

    this.connected = true;
    this.backoff = this.opt.reconnectMin || 2000;
    const ka = (s.keepAlive !== null ? s.keepAlive : (this.opt.keepAlive || 60)) * 1000;
    if (ka > 0) {
      this.pingTimer = setInterval(() => {
        if (this.awaitingPong) {
          console.log("[mqtt] keep-alive timeout");
          this._drop();
          return;
        }
        this.awaitingPong = true;
        this._send([PINGREQ << 4, 0]);
      }, Math.floor(ka * 0.75));
    }
    // Watchdog for unacknowledged QoS 1 publishes.
    const ackLimit = this.opt.ackTimeout || 30000;
    this.ackTimer = setInterval(() => {
      const now = Date.now();
      for (const pid of Object.keys(this.inflight)) {
        const m = this.inflight[pid];
        if (now - m.sent > ackLimit) {
          console.log(`[mqtt] broker has not acknowledged ${m.topic} for ${Math.round((now - m.sent) / 1000)} s, reconnecting`);
          this._drop();
          return;
        }
      }
    }, Math.max(250, Math.min(5000, Math.floor(ackLimit / 4))));
    console.log(`[mqtt] connected to ${this.opt.host}:${this.opt.port}${this.opt.tls ? " (TLS)" : ""} with MQTT 5.0`);
    this.emit("connect", props);
  }

  _onPublish(flags, body) {
    const qos = (flags >> 1) & 3;
    const tlen = (body[0] << 8) | body[1];
    const topic = fromUtf8(body.slice(2, 2 + tlen));
    let off = 2 + tlen;
    let pid = null;
    if (qos > 0) {
      pid = [body[off], body[off + 1]];
      off += 2;
    }
    const [props, payloadStart] = decodeProps(body, off);
    if (qos === 1) this._send([PUBACK << 4, 2, ...pid]);
    // QoS 2 is never requested by this client, so it is not handled.
    this.emit("message", topic, fromUtf8(body.slice(payloadStart)), !!(flags & 1), props);
  }

  _onPuback(body) {
    const pid = (body[0] << 8) | body[1];
    const code = body.length > 2 ? body[2] : 0;
    const entry = this.inflight[pid];
    if (entry === undefined) return;
    const topic = entry.topic;
    delete this.inflight[pid];
    this.inflightCount--;
    // 0x10 = no matching subscribers, which is fine.
    if (code >= 0x80) {
      const [props] = decodeProps(body, 3);
      console.log(`[mqtt] broker refused publish to ${topic}: ${reason(code)}` +
        (props[P.REASON_STRING] ? ` - ${props[P.REASON_STRING]}` : ""));
    }
    this._flushQueue();
  }

  _onSuback(body) {
    const [, off] = decodeProps(body, 2);
    for (let i = off; i < body.length; i++) {
      if (body[i] >= 0x80) console.log(`[mqtt] broker refused a subscription: ${reason(body[i])}`);
    }
  }

  _flushQueue() {
    while (this.queue.length && this.inflightCount < this.server.receiveMaximum) {
      const { topic, build } = this.queue.shift();
      const pid = this.nextPid();
      if (this._send(build(pid))) {
        this.inflight[pid] = { topic, sent: Date.now() };
        this.inflightCount++;
      }
    }
  }

  _drop() {
    const was = this.connected;
    this.connected = false;
    this.awaitingPong = false;
    clearTimeout(this.connTimer);
    clearInterval(this.pingTimer);
    clearInterval(this.ackTimer);
    const s = this.sock;
    this.sock = null;
    if (s) { try { s.destroy ? s.destroy() : s.end(); } catch (e) { /* already closed */ } }
    if (this.queue.length) console.log(`[mqtt] ${this.queue.length} queued message(s) dropped`);
    this._resetSession();
    if (was) {
      console.log("[mqtt] disconnected");
      this.emit("disconnect");
    }
    if (!this.stopped) this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.reconnTimer) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, this.opt.reconnectMax || 60000);
    console.log(`[mqtt] reconnecting in ${Math.round(wait / 1000)} s`);
    this.reconnTimer = setTimeout(() => {
      this.reconnTimer = null;
      if (!this.stopped) this._open();
    }, wait);
  }

  nextPid() {
    do {
      this.pid = this.pid >= 65535 ? 1 : this.pid + 1;
    } while (this.inflight[this.pid] !== undefined);
    return this.pid;
  }

  /**
   * opts: {retain, qos: 0|1, contentType, expiry (seconds)}.
   * QoS and retain are lowered to what the broker supports.
   * Returns false when not connected.
   */
  publish(topic, payload, opts = {}) {
    if (!this.connected) return false;
    const qos = opts.qos && this.server.maximumQos >= 1 ? 1 : 0;
    const retain = !!opts.retain && this.server.retainAvailable;
    const props = encodeProps([
      [P.PAYLOAD_FORMAT, 1],
      [P.MESSAGE_EXPIRY, opts.expiry],
      [P.CONTENT_TYPE, opts.contentType]
    ]);
    const tail = props.concat(utf8(payload == null ? "" : payload));
    const t = lenPrefixed(utf8(topic));
    const build = (pid) => packet(PUBLISH, (qos << 1) | (retain ? 1 : 0), pid === null ? t.concat(tail) : t.concat(u16(pid), tail));
    if (qos === 0) return this._send(build(null));
    this.queue.push({ topic, build });
    this._flushQueue();
    return true;
  }

  /** opts: {qos: 0|1, noLocal, retainHandling: 0 send retained, 1 only for new subscriptions, 2 never} */
  subscribe(topic, opts = {}) {
    if (!this.connected) return false;
    const options = (opts.qos ? 1 : 0) | (opts.noLocal ? 0x04 : 0) | ((opts.retainHandling || 0) << 4);
    const body = [...u16(this.nextPid()), ...encodeProps([]), ...lenPrefixed(utf8(topic)), options];
    return this._send(packet(SUBSCRIBE, 2, body));
  }

  /** Normal disconnect: the broker does NOT send the Last Will. */
  stop() {
    this.stopped = true;
    clearTimeout(this.reconnTimer);
    this.reconnTimer = null;
    if (this.connected) this._send([DISCONNECT << 4, 1, 0x00]);
    this._drop();
  }
}

exports.Client = Client;
