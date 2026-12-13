"""Compatibility entry point for installed releases using the former source path."""

from pathlib import Path

_source = Path(__file__).resolve().parent / "installation/assets.py"
__file__ = str(_source)
exec(compile(_source.read_bytes(), __file__, "exec"))
