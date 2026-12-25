"use strict";

// Each Windows assertion belongs to a short-lived thread. Expiration or
// termination releases it even if the extension host stops renewing.
function spawnWindowsAwake(spawn) {
  const program = [
    "import ctypes, time",
    "state = ctypes.windll.kernel32.SetThreadExecutionState",
    "if not state(0x80000003): raise SystemExit(1)",
    "try: time.sleep(30)",
    "finally: state(0x80000000)"
  ].join("\n");
  return spawn(process.env.SWEETIEBOT_PYTHON || "python", ["-I", "-c", program],
    { stdio: "ignore", windowsHide: true });
}

module.exports = { spawnWindowsAwake };
