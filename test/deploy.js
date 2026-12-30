// Tests tools/deploy.js against a fake hub: a real WebRTC peer that uses the
// server half of Flic's own login code. What the hub answers to each request is
// modelled on what the Flic Hub Studio web page expects.
//
// Needs openssl on the PATH, and internet access the first time (see tools/flicauth.js).
"use strict";
const assert = require("assert"), crypto = require("crypto"), fs = require("fs"), os = require("os"), path = require("path");
const { execFile, execFileSync } = require("child_process");
const rtc = require("node-datachannel");
const { loadAuth, hashPassword } = require("../tools/flicauth");
const { deploy } = require("../tools/deploy");

const PORT = Number(process.env.TEST_PORT_BASE || 18830) + 10 + Number(process.argv[2] || 0);
const PASSWORD = "label-pässword";
const ROOT = path.resolve(__dirname, "..");
const NEW = { "main.js": fs.readFileSync(path.join(ROOT, "main.js"), "utf8"), "mqttclient.js": fs.readFileSync(path.join(ROOT, "mqttclient.js"), "utf8") };
const OLD = { "main.js": "// old main", "mqttclient.js": "// old client", "config.js": "// my broker", "module.json": "{}" };

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "flic-deploy-test-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
const cert = path.join(TMP, "cert.pem"), key = path.join(TMP, "key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=hub"], { stdio: "pipe" });
const fingerprint = new crypto.X509Certificate(fs.readFileSync(cert)).fingerprint256;

async function fakeHub(opts = {}) {
  const auth = await loadAuth();
  const hub = { files: { ...(opts.files || OLD) }, ops: [], starts: 0 };
  const { PeerConnection } = rtc;
  const pc = hub.pc = new PeerConnection("hub", {
    iceServers: [], bindAddress: "127.0.0.1", portRangeBegin: PORT, portRangeEnd: PORT,
    certificatePemFile: cert, keyPemFile: key, disableAutoNegotiation: true, maxMessageSize: 8388608
  });
  pc.onDataChannel((dc) => { hub.dc = dc; serve(dc); });
  // A real hub never sees the client's offer, because it uses ICE-lite. This library
  // can't do that, so the test picks up the offer when the client creates it.
  rtc.PeerConnection = function (...args) {
    rtc.PeerConnection = PeerConnection;
    const client = new PeerConnection(...args);
    const onLocalDescription = (cb) => client.onLocalDescription((sdp, type) => {
      pc.setRemoteDescription(sdp.replace("setup:actpass", "setup:active"), type);   // the hub is passive
      pc.setLocalDescription("answer", { iceUfrag: "hubsdk", icePwd: "aaaaaaaaaaaaaaaaaaaaaa" });
      cb(sdp, type);
    });
    return new Proxy(client, { get: (c, name) => (name === "onLocalDescription" ? onLocalDescription : c[name].bind(c)) });
  };

  function serve(dc) {
    const { m, read, call } = auth;
    const w = hashPassword(PASSWORD, "0123456789abcdef");
    const sk = crypto.randomBytes(32), out = m._malloc(256);
    call("crypto_cpake_server1", out, out + 32, sk, w);
    const pub = read(out + 32, 32);
    let enc, dec;
    const send = (msg) => { if (dc.isOpen()) dc.sendMessageBinary(enc.encrypt(Buffer.from(JSON.stringify(msg)))); };
    const pkg = "flic-mqtt-ha";
    let running = true;

    dc.onMessage(async (raw) => {
      const data = Buffer.from(raw);
      if (!enc) {
        call("crypto_cpake_precalc", out, out + 64, w.subarray(32));
        const ok = call("crypto_cpake_server2", out + 128, out + 192, sk, pub, read(out, 32), read(out + 64, 32), data);
        if (!ok) return dc.close();
        const shared = read(out + 128, 32);
        dc.sendMessageBinary(read(out + 192, 16));
        enc = new auth.Cipher(shared, "A", "C");
        dec = new auth.Cipher(shared, "B", "D");
        const files = Object.keys(hub.files).map((name) => ({ name, type: "file" }));
        return send({ op: "init", hubSerialNumber: "TEST", hubFirmwareVersion: "1", runningPackages: [{ name: pkg }],
          tree: { files: opts.noModule ? [] : [{ name: pkg, type: "dir", files }] } });
      }
      const plain = dec.decrypt(data);
      assert(plain, "the hub could not decrypt a request");
      const req = JSON.parse(plain.toString("utf8"));
      const file = (req.filename || "").split("/")[1];
      hub.ops.push(file ? `${req.op} ${file}` : req.op);
      const result = (more) => send({ op: "result", success: true, ...more });
      if (req.op === "getFile") return result({ contents: hub.files[file] });
      if (req.op === "save") {
        if (opts.failSave === file && req.contents === NEW[file]) return send({ op: "result", success: false });
        hub.files[file] = req.contents;
        result();
        return send({ op: "updatedTree", tree: { files: [] } });
      }
      if (req.op === "kill") {
        result({ success: running });
        if (running) setTimeout(() => send({ op: "exited", package: pkg, restarting: false }), 100);
        running = false;
        return;
      }
      if (req.op === "run") {
        if (opts.dropOnRun) return pc.close();
        assert.deepStrictEqual([req.package, req.forceRestart, req.restartAfterCrash], [pkg, true, true]);
        running = true;
        hub.starts++;
        if (opts.slowRun) await new Promise((r) => setTimeout(r, 1500));   // longer than watchTime
        result();
        send({ op: "processStarted", pkg });
        send({ op: "print", package: pkg, text: "hello from the module" });
        send({ op: "exited", package: "another-module", restarting: false });
        if (opts.crash && hub.files["main.js"] === NEW["main.js"]) setTimeout(() => send({ op: "exited", package: pkg, restarting: true }), 200);
      }
    });
    dc.sendMessageBinary(Buffer.concat([Buffer.from("0123456789abcdef"), read(out, 32)]));
  }

  hub.stop = async () => { pc.close(); rtc.PeerConnection = PeerConnection; await new Promise((r) => setTimeout(r, 300)); };
  return hub;
}

const CASES = {
  async "deploys and restarts"() {
    const { hub, log } = await run();
    assert.deepStrictEqual(hub.files, { ...OLD, ...NEW });
    assert.deepStrictEqual(hub.ops, ["getFile mqttclient.js", "getFile main.js", "save mqttclient.js", "save main.js", "kill", "run"]);
    assert(log.includes("hello from the module"));
  },
  async "puts the old version back after a crash"() {
    const { hub } = await run({ crash: true }, /stopped right after.*old version is running again/);
    assert.deepStrictEqual(hub.files, OLD);
    assert.strictEqual(hub.starts, 2);
  },
  async "notices a crash when the hub is slow to answer"() {
    const { hub } = await run({ crash: true, slowRun: true }, /stopped right after.*old version is running again/);
    assert.deepStrictEqual(hub.files, OLD);
  },
  async "puts the old version back after a failed upload"() {
    const { hub } = await run({ failSave: "main.js" }, /could not save flic-mqtt-ha\/main.js.*old version is running again/);
    assert.deepStrictEqual(hub.files, OLD);
  },
  async "reports a wrong password"() {
    const { hub } = await run({}, /password/, { password: "wrong" });
    assert.deepStrictEqual(hub.ops, []);
  },
  async "refuses when the module is missing"() {
    const { hub } = await run({ noModule: true }, /no module "flic-mqtt-ha"/);
    assert.deepStrictEqual(hub.ops, []);
  },
  async "refuses when config.js is missing"() {
    const { "config.js": _, ...files } = OLD;
    const { hub } = await run({ files }, /no config.js/);
    assert.deepStrictEqual(hub.ops, []);
  },
  async "reports a lost connection"() {
    await run({ dropOnRun: true }, /connection to the hub was lost/);
  },
  async "reports an unreachable hub"() {
    await assert.rejects(deploy({ host: "127.0.0.1", port: PORT, password: PASSWORD, timeout: 1500, log() {} }), /No answer from 127.0.0.1/);
  },
  async "reports a failed encrypted connection"() {
    await run({}, /answered, but the encrypted connection failed/, { fingerprint: Array(32).fill("00").join(":") });
  }
};

async function run(hubOpts, error, deployOpts) {
  const hub = await fakeHub(hubOpts);
  let log = "";
  try {
    const p = deploy({ host: "localhost", port: PORT, fingerprint, password: PASSWORD, watchTime: 1000, log: (s) => { log += s + "\n"; }, ...deployOpts });
    if (error) await assert.rejects(p, error); else await p;
  } finally {
    await hub.stop();
  }
  return { hub, log };
}

// Every case runs in its own process with its own port, all at the same time.
async function main(only) {
  const names = Object.keys(CASES);
  if (only !== undefined) {
    await CASES[names[only]]();
    return true;
  }
  await loadAuth();   // download Flic's code once, before the cases need it
  const results = await Promise.all(names.map((name, i) => new Promise((resolve) => {
    execFile(process.execPath, [__filename, String(i)], { timeout: 30000 }, (err, stdout, stderr) => {
      console.log(err ? `FAIL  deploy: ${name}\n${(stdout + stderr).replace(/^/gm, "      ")}` : `ok    deploy: ${name}`);
      resolve(!err);
    });
  })));
  return results.every(Boolean);
}

main(process.argv[2]).then((ok) => process.exit(ok ? 0 : 1), (err) => { console.error(err); process.exit(1); });
