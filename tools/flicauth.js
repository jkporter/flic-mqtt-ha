// The login and encryption Flic Hub Studio uses, run from Flic's own code.
//
// The code is not part of this repository. It is downloaded from Flic once, and
// only used if its SHA-256 matches the version this tool was written against.
"use strict";
const fs = require("fs"), os = require("os"), path = require("path"), vm = require("vm");
const crypto = require("crypto");

const BASE_URL = "https://hubsdk.flic.io/js/";
const FILES = {
  "jssdkauth.js": "62449c946883d2436c48320f8a3c0f21e37d7785ef6e0d262cc92c21629c2cb0",
  "jssdkauth.wasm": "05121e55c626f116b0bb7b01006edffbd125605bdc78247c89e703cff56f1a9d"
};
const CACHE = path.join(os.homedir(), ".cache", "flic-mqtt-ha");

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

async function getFile(name) {
  const cached = path.join(CACHE, name);
  try {
    const data = fs.readFileSync(cached);
    if (sha256(data) === FILES[name]) return data;
  } catch (e) { /* not downloaded yet */ }

  const res = await fetch(BASE_URL + name, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Could not download ${BASE_URL + name}: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  if (sha256(data) !== FILES[name]) {
    throw new Error(`${BASE_URL + name} has changed since this tool was written. ` +
      "Check that Flic Hub Studio still logs in the same way before updating the hash in tools/flicauth.js.");
  }
  try {
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(cached, data);
  } catch (e) { /* the cache is optional */ }
  return data;
}

// Returns Flic's compiled module, with helpers to copy bytes in and out of it.
async function loadAuth() {
  const [js, wasmBinary] = await Promise.all(Object.keys(FILES).map(getFile));
  // Look like a browser: in Node.js mode the code installs process-wide handlers.
  const context = vm.createContext({
    window: {}, document: {}, console: { log() {}, warn() {} }, WebAssembly, Uint8Array, TextDecoder, setTimeout
  });
  vm.runInContext(js.toString("utf8"), context);
  const m = await new Promise((resolve) => {
    // The module has a then() that never settles as a promise, so remove it.
    context.JsSDKAuth({ wasmBinary }).then((mod) => { delete mod.then; resolve({ mod }); });
  }).then((r) => r.mod);

  const read = (ptr, len) => Buffer.from(m.HEAPU8.slice(ptr, ptr + len));
  // Calls a function with buffers copied into the module's memory.
  const call = (name, ...args) => {
    const ptrs = [];
    try {
      return m["_" + name](...args.map((a) => {
        if (typeof a === "number") return a;
        const p = m._malloc(a.length);
        ptrs.push(p);
        m.HEAPU8.set(a, p);
        return p;
      }));
    } finally {
      ptrs.forEach((p) => m._free(p));
    }
  };

  // One direction of the encrypted channel. The message counter is the nonce.
  class Cipher {
    constructor(sharedSecret, keyId, macId) {
      const derive = (c) => read(call("derive_key", c.charCodeAt(0), sharedSecret), 32);
      this.key = Buffer.concat([derive(keyId), derive(macId).subarray(0, 16)]);
      this.counter = 0n;
    }
    run(name, data, room) {
      const nonce = Buffer.alloc(16);
      nonce.writeBigUInt64LE(this.counter++, 8);
      const p = m._malloc(data.length + room);
      try {
        m.HEAPU8.set(data, p);
        const ok = call(name, this.key, nonce, p, data.length);
        return { ok, data: read(p, data.length + room) };
      } finally {
        m._free(p);
      }
    }
    encrypt(data) { return this.run("encrypt_and_sign", data, 16).data; }
    decrypt(data) {
      if (data.length < 16) return null;
      const r = this.run("verify_and_decrypt", data, 0);
      return r.ok ? r.data.subarray(0, -16) : null;
    }
  }

  return { m, read, call, Cipher };
}

function hashPassword(password, salt) {
  const w = crypto.scryptSync(password, salt, 64, { N: 8192, r: 8, p: 1 });
  w[63] &= 0x7f;
  return w;
}

module.exports = { loadAuth, hashPassword };
