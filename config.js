// Settings for the Flic -> MQTT 5.0 -> Home Assistant module.
// Edit these, then restart the module in Flic Hub Studio.

module.exports = {
  mqtt: {
    // IP address or host name of your MQTT broker. It must support MQTT 5.0
    // (e.g. Mosquitto 1.6 or later). Leave empty to find it with
    // mDNS (works if the broker advertises "_mqtt._tcp", or "_secure-mqtt._tcp" with TLS).
    host: "192.168.1.10",
    port: 0,                 // 0 = default: 1883, or 8883 with TLS
    username: "",            // leave empty for an anonymous broker
    password: "",
    keepAlive: 60,           // seconds

    // Give up on a connection attempt (TCP, TLS and the broker's answer) after
    // this many seconds and try again. Reconnect if the broker has not
    // acknowledged a message for ackTimeout seconds.
    connectTimeout: 10,
    ackTimeout: 30,

    // TLS: set tls to true. For a self-signed broker certificate, paste the CA
    // certificate (PEM) into ca. rejectUnauthorized: false skips certificate checks.
    tls: false,
    ca: "",
    rejectUnauthorized: true
  },

  // Unique ID of this hub in topics and in Home Assistant. Empty = derived from
  // the hub's serial number.
  hubId: "",
  hubName: "Flic Hub",

  // Topic layout: <baseTopic>/<hubId>/...
  baseTopic: "flic",

  // Must match the discovery prefix of Home Assistant's MQTT integration.
  discoveryPrefix: "homeassistant",

  // "full": single_press, double_press and long_press. A single press is reported
  //         about 0.5 s late, because the hub waits to see if a second press follows.
  // "fast": single_press and long_press only, reported immediately.
  clickMode: "full",

  // Also send raw "press" (button down) and "release" (button up) events.
  pressRelease: false,

  // Add device triggers (Automations > Device trigger) as well as the event entities.
  deviceTriggers: true,

  // A button that was out of range sends its stored presses when it reconnects.
  // The hub drops presses older than this many seconds (0 = keep all).
  maxQueuedAge: 15,

  // Flic Twist: expose virtual devices of the Flic app's "Flic Hub Studio"
  // provider as Home Assistant number entities, and Flic app message actions
  // as an event entity. Uses the hub's flicapp module, which is still in beta.
  flicApp: true,

  // How often to re-check battery level and connection state, in minutes.
  refreshMinutes: 10
};
