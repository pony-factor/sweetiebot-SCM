"use strict";

const { execFileSync } = require("node:child_process");

const keys = ["flat-composer", "send-wing", "send-background", "send-foreground", "composer-label-color"];
const color = value => /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(value ?? "") ? value : "";
const active = value => /^(1|true|on|yes)$/i.test(value ?? "");

function readAppearance(run = execFileSync) {
  try {
    const raw = run("git", ["config", "--global", "--null", "--get-regexp",
      "^(sweetiebot|scm-toolkit)\\.codex-(" + keys.join("|") + ")$"],
    { encoding: "utf8", timeout: 750, maxBuffer: 8192, stdio: ["ignore", "pipe", "ignore"] });
    const pairs = new Map(raw.split("\0").map(line => line.split("\n", 2)));
    return Object.fromEntries(keys.map(key => [key, pairs.get("sweetiebot.codex-" + key) ?? pairs.get("scm-toolkit.codex-" + key)]));
  } catch { return {}; }
}

function luminance(hex) {
  const rgb = hex.length === 4 ? [...hex.slice(1)].map(char => char + char) : hex.slice(1).match(/../g);
  const bytes = rgb.map(value => Number.parseInt(value, 16) / 255);
  const linear = bytes.map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
  return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
}

function appearanceSettings(settings = {}) {
  const background = color(settings["send-background"]);
  let foreground = color(settings["send-foreground"]);
  if (background) {
    const bg = luminance(background);
    const fg = foreground ? luminance(foreground) : null;
    if (fg === null || (Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05) < 4.5)
      foreground = bg >= .179 ? "#000000" : "#ffffff";
  }
  return {
    flat: active(settings["flat-composer"]),
    wing: active(settings["send-wing"]),
    css: [
      ["--codex-send-background", background], ["--codex-send-foreground", foreground],
      ["--codex-composer-accent", color(settings["composer-label-color"])],
    ].filter(([, value]) => value).map(([key, value]) => key + ":" + value).join(";"),
  };
}

// Same decorative feather silhouette as the stock patch; buttons keep their text.
const wing = '<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 21c3.4-2.1 4.7-5.6 6.4-9.2C12 5.6 16.7 3.5 22 3c-.9 3.8-3.4 6.8-7.2 8.7 2.8-.5 5.2-1.6 6.7-3.1-1.1 4.1-4.4 7.5-9.6 8.6-3.1.7-6.2 1.7-9.4 3.8Z"/><path d="M5.7 18.2c3.7-4 8.3-9.1 14.8-12.9M10.3 13.9l.7 3.3M13.9 10.4l1 4.1M17.6 7.4l1.1 3.4"/></svg>';

module.exports = { readAppearance, appearanceSettings, wing };
