"""Require the multiprocess suite to detect removal of the ownership check."""

from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
TEST = "tests/branches/worktree-ownership.js"
HELPER = "extension/branches/workspace/ownership.py"
GUARD = "if not shared or action == \"maintenance\" or kind == \"maintenance\":"
DEPENDENCIES = [
    TEST, HELPER, "extension/ui/python-runtime.js", "extension/ui/platform-paths.js",
    *("extension/branches/workspace/" + file for file in ("ownership.js", "layout.js", "trust.js", "prune.js")),
]

with tempfile.TemporaryDirectory(prefix="sweetiebot-ownership-mutation-") as temporary:
    copy = Path(temporary)
    for relative in DEPENDENCIES:
        target = copy / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / relative, target)
    helper = copy / HELPER
    source = helper.read_text()
    if source.count(GUARD) != 1:
        raise SystemExit("Ownership guard moved. Update the mutation and verify the regression still catches it.")
    helper.write_text(source.replace(GUARD, "if False:"))
    result = subprocess.run(["node", str(copy / TEST)], capture_output=True, text=True, timeout=100)
    expected = (
        result.returncode == 1
        and "AssertionError" in result.stderr
        and "exactly one simultaneous topic owner" in result.stderr
        and "Passed worktree ownership regression suite" not in result.stdout
    )
    if not expected:
        raise SystemExit(f"Expected the simultaneous-owner assertion to fail (exit {result.returncode}).\n"
                         f"{result.stdout}{result.stderr}")
    print("Mutation rejected: disabling ownership admits two simultaneous topic owners.")
