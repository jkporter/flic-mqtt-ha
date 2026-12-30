// Uploads main.js and mqttclient.js to the module on a Flic Hub and restarts it.
// If the new version crashes at start, the old files are put back.
//
// Usage: FLIC_HUB_IP=192.168.1.20 FLIC_HUB_PASSWORD=... node tools/deploy.js
//
//   FLIC_HUB_IP        IP address or host name of the hub
//   FLIC_HUB_PASSWORD  password on the hub's label
//   FLIC_MODULE        name of the module in Flic Hub Studio (default flic-mqtt-ha)
//   FLIC_DEBUG         set to 1 to log the connection in detail
//
// config.js is never touched: the one on the hub holds your broker settings.
"use strict";
const fs = require("fs"), path = require("path");
const { HubClient } = require("./hubclient");

const FILES = ["mqttclient.js", "main.js"];
const ROOT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// watchTime: how long the new version must run without crashing, in ms.
async function deploy({ module = "flic-mqtt-ha", root = ROOT, watchTime = 10000, log = console.log, ...connection }) {
  const files = FILES.map((name) => ({ name: `${module}/${name}`, contents: fs.readFileSync(path.join(root, name), "utf8") }));
  const hub = new HubClient();

  const must = async (req, what) => {
    const res = await hub.request(req);
    if (!res.success) throw new Error(`The hub could not ${what}`);
    return res;
  };
  const save = async (list) => {
    for (const f of list) await must({ op: "save", filename: f.name, contents: f.contents }, `save ${f.name}`);
  };
  const event = (name, ms) => new Promise((resolve) => {
    const done = (msg) => { clearTimeout(timer); hub.off(name, check); resolve(msg); };
    const check = (msg) => { if (msg.package === module) done(msg); };
    const timer = setTimeout(done, ms);
    hub.on(name, check);
  });
  const restart = async () => {
    // Stop the old version first, so that its exit isn't mistaken for a crash.
    const exited = event("exited", 2000);
    const { success } = await hub.request({ op: "kill", package: module });
    if (success) await exited;
    // Listen from before the start, but count watchTime from the hub's answer.
    let onExit;
    const crashed = new Promise((resolve) => { onExit = (msg) => { if (msg.package === module) resolve(true); }; });
    hub.on("exited", onExit);
    try {
      await must({ op: "run", package: module, forceRestart: true, restartAfterCrash: true }, "start the module");
      const lost = new Promise((_, reject) => hub.once("closed", reject));
      if (await Promise.race([crashed, lost, sleep(watchTime)])) throw new Error("The module stopped right after it was started");
    } finally {
      hub.off("exited", onExit);
    }
  };

  try {
    const init = await hub.connect(connection);
    log(`Connected to hub ${init.hubSerialNumber}, firmware ${init.hubFirmwareVersion}`);
    hub.on("print", (msg) => { if (msg.package === module) log(`  [hub] ${msg.text}`); });

    const list = (dir) => Object.values((dir && dir.files) || {});
    const dir = list(init.tree).find((f) => f.type === "dir" && f.name === module);
    if (!dir) throw new Error(`There is no module "${module}" on the hub. Install it once by hand, see README.md.`);
    const names = list(dir).map((f) => f.name);
    if (!names.includes("config.js")) throw new Error(`Module "${module}" has no config.js on the hub. Add it by hand, see README.md.`);

    const old = [];
    for (const f of files) {
      if (!names.includes(path.posix.basename(f.name))) continue;
      const res = await must({ op: "getFile", filename: f.name }, `read ${f.name}`);
      old.push({ name: f.name, contents: res.contents });
    }

    try {
      await save(files);
      log(`Uploaded ${files.map((f) => f.name).join(", ")}`);
      await restart();
    } catch (err) {
      if (hub.closed) throw err;
      log(`${err.message}. Putting the old version back.`);
      try {
        await save(old);
        await restart();
      } catch (e) {
        throw new Error(`${err.message}, and the old version could not be restored: ${e.message}`);
      }
      throw new Error(`${err.message}. The old version is running again.`);
    }
    log(`Module "${module}" is running the new version`);
  } finally {
    hub.close();
    await sleep(200);   // let the hub hear that the connection is closed
  }
}

module.exports = { deploy };

if (require.main === module) {
  const { FLIC_HUB_IP: host, FLIC_HUB_PASSWORD: password, FLIC_MODULE } = process.env;
  if (!host || !password) {
    console.error("Set FLIC_HUB_IP and FLIC_HUB_PASSWORD");
    process.exit(2);
  }
  if (process.env.FLIC_DEBUG) require("node-datachannel").initLogger("Verbose", (level, text) => console.log(`${level} ${text}`));
  deploy({ host, password, module: FLIC_MODULE || undefined }).then(
    () => process.exit(0),
    (err) => { console.error(`Deploy failed: ${err.message}`); process.exit(1); });
}
