"""Resolve and validate all local Python dependencies shipped with the Git wrapper."""
from __future__ import annotations

import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break


import ast
from importaliases import GROUPED_SOURCES, source_path
import os
from pathlib import Path
import subprocess
import sys

ENTRYPOINTS = (
    "ai_commit", "background_commit", "cloud_repo_sync", "coreml_backend",
    "inference_manager", "merged_branch", "ollama_concurrency", "post_commit_spellcheck",
    "sweetiebot_async_commit",
    "sweetiebot_diagnostics",
)
RESOURCE_FILES = {
    "ollama_scheduler": "model-keep-alive.json",
    "branch_names": "branch-name-packs.json",
    "sensitive_scan": "bip39-english.json",
    "sensitive_media": "sensitive-media.swift",
}


def runtime_sources(directory):
    """Discover the complete sibling-import closure and its required resources."""
    directory = Path(directory)
    candidates = {path.stem.replace("-", "_"): path for path in directory.glob("*.py") if path.is_file()}
    for filename in GROUPED_SOURCES:
        if not filename.endswith(".py"):
            continue
        source = source_path(directory, filename)
        if source.is_file():
            candidates[filename[:-3].replace("-", "_")] = source
    modules = {}
    pending = list(ENTRYPOINTS)
    while pending:
        name = pending.pop()
        if name in modules:
            continue
        source = candidates.get(name)
        if source is None:
            raise RuntimeError(f"Git wrapper source is missing: {name}.py")
        modules[name] = source
        tree = ast.parse(source.read_text(encoding="utf-8"), filename=str(source))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports = (alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.level == 0:
                imports = (node.module or "",)
            else:
                continue
            for imported in imports:
                local = imported.partition(".")[0]
                if local in candidates and local not in modules:
                    pending.append(local)
    sources = {name.replace("_", "-") + ".py": source for name, source in modules.items()}
    for module, filename in RESOURCE_FILES.items():
        if module in modules:
            resource = source_path(directory, filename)
            if not resource.is_file():
                raise RuntimeError(f"Git wrapper resource is missing: {filename}")
            sources[filename] = resource
    if "sensitive_media" in modules:
        helper = source_path(directory, "sensitive-media.ps1")
        if helper.is_file():
            sources["sensitive-media.ps1"] = helper
        elif os.name == "nt":
            raise RuntimeError("Windows media helper is missing.")
    return dict(sorted(sources.items()))


def wrapper_files(directory, executable):
    """Return canonical source mapping for every managed installation file."""
    directory, executable = Path(directory), Path(executable)
    files = {executable.with_name(name): source
             for name, source in runtime_sources(directory).items()}
    files[executable] = source_path(directory, "ai-commit.py")
    files[executable.with_name(executable.name + "-spellcheck.py")] = (
        source_path(directory, "post-commit-spellcheck.py"))
    files[executable.with_name("pony-git-publish.js")] = (
        directory.parent / "extension/commits/pony/publish.js")
    files[executable.with_name("push-protection.js")] = (
        directory.parent / "extension/commits/push-protection.js")
    files[executable.with_name("sensitive-review.js")] = (
        directory.parent / "extension/commits/sensitive-review.js")
    for source in files.values():
        if not source.is_file():
            raise RuntimeError(f"Git wrapper source is missing: {source.name}")
    return files


def validate_imports(directory):
    """Exercise runtime imports isolated from the checkout, user site and PYTHONPATH."""
    directory = Path(directory).resolve()
    modules = sorted(name[:-3].replace("-", "_") for name in runtime_sources(directory)
                     if name.endswith(".py"))
    code = """
import importlib
from pathlib import Path
import sys
root = Path(sys.argv[1])
sys.path.insert(0, str(root))
import importaliases
importaliases.install()
for name in sys.argv[2:]:
    module = importlib.import_module(name)
    if Path(module.__file__).resolve() != importaliases.source_path(root, name.replace("_", "-") + ".py"):
        raise RuntimeError("Module resolved outside the toolkit: " + name)
"""
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-c", code, str(directory), *modules],
        cwd=directory, env={**os.environ, "PYTHONPATH": ""},
        capture_output=True, text=True, timeout=30,
    )
    if result.returncode:
        failure = result.stderr.strip().splitlines()[-1] if result.stderr.strip() else "unknown import failure"
        raise RuntimeError(f"Git wrapper dependencies cannot load: {failure}")
