"""Compatibility entry point for installed releases using the former source path."""

from pathlib import Path
import importaliases
importaliases.install()
# The older updater checks this import and the runtime inventory marker.
from extension_assets import runtime_files
_source = Path(__file__).resolve().parent / "search/workspace.py"
__file__ = str(_source)
exec(compile(_source.read_bytes(), __file__, "exec"))
