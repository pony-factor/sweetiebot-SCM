"""Local, size-bounded diagnostics shared by Sweetiebot's Python commands.

This log records allowlisted operational metadata. Validated generated commit
titles and short explanations are included only after an explicit opt-in.
Never record prompts, staged source code or diffs, chat context, commit
descriptions/bodies, credentials, raw model responses, or exception strings.
"""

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


from datetime import datetime, timezone
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import re

MAX_LOG_BYTES = 1024 * 1024
BACKUP_COUNT = 3
FIELDS = frozenset({
    "model", "attempt", "attempts", "reason", "outcome", "error_type",
    "http_status", "duration_ms", "rule", "title", "explanation",
    "repository", "job_id", "commit_sha",
    "ollama_num_ctx", "input_budget_tokens", "estimated_input_tokens", "context_bytes",
    "context_source", "context_age_ms", "context_redactions", "context_truncated",
})
GENERATED_CONTENT_FIELDS = frozenset({"title", "explanation"})
SAFE_REASONS = frozenset({
    "commit_hook_changed_branch", "commit_rewrite_failed", "deadline_exceeded",
    "finalization_timeout", "filename_only", "generation_failed",
    "git_commit_rejected", "interrupted_provisional_commit", "invalid_message",
    "journal_mismatch", "model_not_installed", "ollama_missing",
    "ollama_unreachable", "preferred_backends_failed",
    "priority_validation_failed", "request_failed", "spawn_failed",
    "spawn_fallback_finalization_failed", "truncated_response",
    "unsupported_claim", "worker_stopped",
})


def log_path() -> Path:
    """Keep runtime logs outside Git checkouts and installed source directories."""
    return Path(os.environ.get(
        "SWEETIEBOT_LOG_FILE", "~/Library/Logs/Sweetiebot/sweetiebot.log"
    )).expanduser()


def _repository_name() -> str | None:
    """Record only the name of the nearest Git checkout, never its full path."""
    try:
        current = Path.cwd()
        for directory in (current, *current.parents):
            marker = directory / ".git"
            if marker.is_file() or marker.is_dir():
                return directory.name[:100]
    except OSError:
        pass
    return None


def _job_id(value: object) -> str | None:
    """Reject paths, control characters and arbitrary environment contents."""
    if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{8,64}", value):
        return value
    return None


def log_event(
    component: str, event: str, *, include_generated_content: bool = False,
    **details: object,
) -> bool:
    """Append safe operational metadata; generated content requires explicit opt-in."""
    record = {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "component": component,
        "event": event,
    }
    repository = _repository_name()
    job_id = _job_id(os.environ.get("SWEETIEBOT_BACKGROUND_JOB"))
    if repository:
        record["repository"] = repository
    if job_id:
        record["job_id"] = job_id
    for key, value in details.items():
        if key not in FIELDS or value is None or not isinstance(value, (str, int, bool)):
            continue
        if key in GENERATED_CONTENT_FIELDS and include_generated_content is not True:
            continue
        if key == "reason" and value not in SAFE_REASONS:
            continue
        if key == "context_source" and value not in {"staged-only", "reviewed-codex-excerpt"}:
            continue
        if key in {"ollama_num_ctx", "input_budget_tokens", "estimated_input_tokens", "context_bytes",
                   "context_age_ms", "context_redactions", "context_truncated"} and (type(value) is not int or value < 0):
            continue
        if key == "job_id":
            value = _job_id(value)
            if value is None:
                continue
        elif key == "repository":
            if not isinstance(value, str) or not value or Path(value).name != value or "\\" in value:
                continue
            value = value[:100]
        elif key == "commit_sha":
            if not isinstance(value, str) or not re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", value):
                continue
        record[key] = value[:240 if key in {'title', 'explanation'} else 120] if isinstance(value, str) else value

    handler = None
    try:
        path = log_path()
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Do not allow a configured or preexisting symlink to redirect diagnostics.
        if path.is_symlink():
            return False
        fd = os.open(
            path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        os.close(fd)
        os.chmod(path, 0o600)
        handler = RotatingFileHandler(
            path, maxBytes=MAX_LOG_BYTES, backupCount=BACKUP_COUNT, encoding="utf-8"
        )
        handler.setFormatter(logging.Formatter("%(message)s"))
        logger = logging.Logger("sweetiebot.diagnostics", level=logging.WARNING)
        logger.addHandler(handler)
        logger.warning("%s", json.dumps(record, ensure_ascii=False))
        return True
    except (OSError, ValueError, TypeError):
        return False
    finally:
        if handler is not None:
            handler.close()
