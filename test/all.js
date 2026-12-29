// Runs every test case in its own process (each starts its own broker).
"use strict";
const { spawnSync } = require("child_process");
const path = require("path");

const CASES = ["plain", "tls", "mdns", "receive-max", "max-qos", "no-retain", "packet-size", "server-keepalive", "mqtt311", "connect-timeout", "connack-timeout", "ack-timeout"];
const only = process.argv.slice(2);
let failed = 0;
for (const c of only.length ? only : CASES) {
  const r = spawnSync(process.execPath, [path.join(__dirname, "run.js"), c], { encoding: "utf8", timeout: 60000 });
  const out = (r.stdout || "") + (r.stderr || "");
  if (r.status === 0) {
    console.log(`ok    ${c}`);
  } else {
    failed++;
    console.log(`FAIL  ${c}\n${out.replace(/^/gm, "      ")}`);
  }
}
console.log(failed ? `\n${failed} case(s) failed` : "\nAll cases passed");
process.exit(failed ? 1 : 0);
