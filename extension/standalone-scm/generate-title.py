"""Generate a reviewable draft using the installed Sweetiebot commit engine."""
import json
import runpy
import sys
from pathlib import Path

if len(sys.argv) != 2:
    raise SystemExit("Expected the installed Sweetiebot Git wrapper path.")
wrapper = Path(sys.argv[1]).resolve(strict=True)
sys.path.insert(0, str(wrapper.parent))
engine = runpy.run_path(str(wrapper), run_name="sweetiebot_standalone_preview")
if engine["BOOTSTRAP_IMPORT_ERRORS"]:
    raise SystemExit("Sweetiebot Git wrapper is incomplete; repair it first.")
if not engine["feature_enabled"]():
    raise SystemExit("AI commit titles are disabled in Sweetiebot settings.")
stat, diff, files = engine["staged_diff"]()
if not files or not (stat or diff):
    raise SystemExit("Stage changes before generating a title.")
title, description = engine["generate_message"](
    stat, diff, files,
    include_description=engine["should_add_default_branch_description"](),
)
print(json.dumps({"title": title, "description": description}, ensure_ascii=False))
