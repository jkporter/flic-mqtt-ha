// Talks to a Flic Hub the way the Flic Hub Studio web page does: a WebRTC data
// channel to UDP port 1111, a password login, then encrypted JSON messages.
// Flic does not document this protocol, so a hub firmware update may change it.
"use strict";
const dns = require("dns").promises;
const crypto = require("crypto");
const EventEmitter = require("events");
const rtc = require("node-datachannel");
const { loadAuth, hashPassword } = require("./flicauth");

const PORT = 1111;
// Every hub uses this certificate. The password login is what proves identity.
const FINGERPRINT = "17:51:FC:8A:81:9F:E9:52:18:23:81:91:5B:02:1A:A4:17:DA:51:1A:53:16:82:75:BD:16:99:A8:D2:A5:77:46";

const answer = (fingerprint) => [
  "v=0", "o=- 2513433120397212212 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0", "a=msid-semantic: WMS",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0", "b=AS:30", "a=ice-lite", "a=ice-ufrag:hubsdk",
  "a=ice-pwd:aaaaaaaaaaaaaaaaaaaaaa", "a=ice-options:trickle", `a=fingerprint:sha-256 ${fingerprint}`, "a=setup:passive",
  "a=mid:0", "a=sctp-port:5000", "a=max-message-size:8388608", ""
].join("\r\n");

// Emits every message from the hub that is not the answer to a request, by its
// "op" (print, exited, processStarted, ...), and "closed" if the connection is lost.
class HubClient extends EventEmitter {
  constructor() {
    super();
    this.waiting = [];   // the hub answers requests in order
    this.closed = null;
  }

  // Resolves with the hub's "init" message: serial number, firmware and files.
  async connect({ host, password, port = PORT, fingerprint = FINGERPRINT, timeout = 15000 }) {
    const auth = await loadAuth();
    const { address } = await dns.lookup(host, 4);

    this.pc = new rtc.PeerConnection("deploy", { iceServers: [], maxMessageSize: 8388608 });
    let step = "waiting-for-hub", reached = false, secret, decryptor, timer;

    return new Promise((resolve, reject) => {
      this.fail = (err) => {
        if (this.closed) return;
        this.closed = err;
        clearTimeout(timer);
        reject(err);
        this.waiting.splice(0).forEach((w) => { clearTimeout(w.timer); w.reject(err); });
        this.emit("closed", err);
      };
      const lost = () => this.fail(new Error(step === "ready" ? "The connection to the hub was lost"
        : step === "checking-password" ? "The hub closed the connection during login. Is the password right?"
        : reached ? `The hub at ${address} answered, but the encrypted connection failed. Its firmware may be out of date`
        : `No answer from ${address}, UDP port ${port}. Check the IP address, that "Enable SDK Access" is on for the hub ` +
          "in the Flic app, that this computer is on the same network, and that no firewall or VPN is in the way"));
      timer = setTimeout(lost, timeout);

      const onMessage = (data) => {
        if (step === "waiting-for-hub") {
          if (data.length !== 48) throw new Error("Unexpected login message from the hub");
          const w = hashPassword(password, data.subarray(0, 16));
          const p = auth.call("crypto_cpake_client1", crypto.randomBytes(32), w, data.subarray(16), crypto.randomBytes(64));
          const reply = auth.read(p, 96);
          secret = auth.read(p + 96, 32);
          step = "checking-password";
          this.dc.sendMessageBinary(reply);
        } else if (step === "checking-password") {
          const p = data.length === 16 && auth.call("crypto_cpake_client2", secret, data);
          if (!p) throw new Error("Login failed: wrong hub password");
          const shared = auth.read(p, 32);
          decryptor = new auth.Cipher(shared, "A", "C");
          this.encryptor = new auth.Cipher(shared, "B", "D");
          step = "waiting-for-init";
        } else {
          const plain = decryptor.decrypt(data);
          if (!plain) throw new Error("Could not decrypt a message from the hub");
          const msg = JSON.parse(plain.toString("utf8"));
          if (msg.op === "init") {
            step = "ready";
            clearTimeout(timer);
            resolve(msg);
          } else if (msg.op === "result") {
            const w = this.waiting.shift();
            if (w) { clearTimeout(w.timer); w.resolve(msg); }
          } else {
            this.emit(msg.op, msg);
          }
        }
      };

      this.pc.onIceStateChange((s) => { if (s === "connected" || s === "completed") reached = true; });
      this.pc.onStateChange((s) => { if (s === "failed" || s === "closed" || s === "disconnected") lost(); });
      this.pc.onLocalDescription(() => {
        try {
          this.pc.setRemoteDescription(answer(fingerprint), "answer");
          this.pc.addRemoteCandidate(`candidate:4051717925 1 udp 2113937151 ${address} ${port} typ host`, "0");
        } catch (e) { this.fail(e); }
      });
      this.dc = this.pc.createDataChannel("channel");
      this.dc.onClosed(lost);
      this.dc.onError((e) => this.fail(new Error(`Connection error: ${e}`)));
      this.dc.onMessage((data) => {
        if (this.closed) return;
        try { onMessage(Buffer.from(data)); } catch (e) { this.fail(e); }
      });
    });
  }

  // Sends a request and resolves with the hub's answer, whether or not it succeeded.
  request(req, timeout = 15000) {
    if (this.closed) return Promise.reject(this.closed);
    return new Promise((resolve, reject) => {
      // Answers carry no ID, so after a missing one they can't be matched any more.
      const timer = setTimeout(() => this.fail(new Error(`The hub did not answer "${req.op}"`)), timeout);
      this.waiting.push({ resolve, reject, timer });
      this.dc.sendMessageBinary(this.encryptor.encrypt(Buffer.from(JSON.stringify(req))));
    });
  }

  close() {
    if (!this.closed) this.closed = new Error("The connection to the hub is closed");
    if (this.pc) this.pc.close();
  }
}

module.exports = { HubClient };
