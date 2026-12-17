"use strict";
const assert = require("node:assert/strict");
const { appearanceSettings, readAppearance } = require("../../../components/codex/appearance");
const { sidebarHtml } = require("../../../components/codex/view");

const configured = readAppearance((command, args) => {
  assert.equal(command, "git");
  assert.deepEqual(args.slice(0, 4), ["config", "--global", "--null", "--get-regexp"]);
  assert(!args[4].includes("token"));
  return "scm-toolkit.codex-flat-composer\nfalse\0sweetiebot.codex-flat-composer\ntrue\0sweetiebot.codex-send-wing\nyes\0sweetiebot.codex-send-background\n#43AF49\0sweetiebot.codex-send-foreground\n#fff\0sweetiebot.codex-composer-label-color\n#abc\0";
});
assert.deepEqual(appearanceSettings(configured), {
  flat: true, wing: true,
  css: "--codex-send-background:#43AF49;--codex-send-foreground:#000000;--codex-composer-accent:#abc",
});
assert.deepEqual(readAppearance(() => { throw new Error("offline"); }), {});
assert.equal(appearanceSettings({ "send-background": "#fff}</style><script>" }).css, "");
assert.match(sidebarHtml(configured), /<body class="flat-composer">/);
assert.match(sidebarHtml(configured), /id="send" type="submit"><svg aria-hidden="true"[^]*?<\/svg>Send<\/button>/);
assert.match(sidebarHtml(), /id="send" type="submit">Send<\/button>/);
assert.match(sidebarHtml(configured), /id="permissions">Read-only<\/button>/);
console.log("Standalone Codex appearance checks passed");
