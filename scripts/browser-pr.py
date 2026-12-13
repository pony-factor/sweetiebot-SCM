"""Compatibility entry point for installed releases using the former source path."""

from pathlib import Path
# Legacy updater checks this shared-profile revision before importing the candidate.
# Keep it in sync with the implementation's SHARED_BROWSER_PROFILE = 7.
_source = Path(__file__).resolve().parent / "github/browser-pr.py"
__file__ = str(_source)
exec(compile(_source.read_bytes(), __file__, "exec"))
