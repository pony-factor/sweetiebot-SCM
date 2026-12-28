#!/usr/bin/env python3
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


import importlib.util
from importlib.machinery import SourceFileLoader
import json
import os
import tempfile
from pathlib import Path
import re
import shutil
import subprocess
from platform_paths import background_process_options
import time
import sys
from types import ModuleType

try:
    import ollama_scheduler
except ImportError:
    ollama_scheduler = None

REAL_GIT = os.environ.get("SCM_TOOLKIT_REAL_GIT", "git" if os.name == "nt" else "/usr/bin/git")
CORE_PATH = os.path.expanduser(
    os.environ.get(
        "SCM_TOOLKIT_COMMIT_CORE",
        str(importaliases.source_path(importaliases.script_directory(__file__), "ai-commit.py")),
    )
)
SPELLCHECK_EXTENSIONS = {".md", ".mdx"}
SPELLCHECK_JOB_ENV = "SCM_TOOLKIT_SPELLCHECK_JOB"
POST_COMMIT_ARG = "--post-commit-spellcheck"
NOTICE_FILE_NAME = "sweetiebot-spellcheck-ready.json"
PUSH_GATE_NAME = "sweetiebot-post-commit-push.json"
PUSH_GATE_TIMEOUT_SECONDS = 300
HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")
DEFAULT_INKWELL_CHECKOUT = "~/GitHub/pony-factor/inkwell-SO"

# Inkwell is trusted local code, but its configured provider is not a trust
# boundary. Interpose the supported CLI's fetch transport before importing it.
# Use direct HTTP to the fixed loopback daemon, never fetch redirects or proxies.
INKWELL_LOCAL_BOOTSTRAP = r"""
import http from 'node:http';
import { pathToFileURL } from 'node:url';

function localRequest(path, method, body, signal) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port: 11434, path, method,
      agent: false, signal: signal || AbortSignal.timeout(120000),
      headers: body === undefined ? {} : {'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)}
    }, res => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error('Local Ollama request failed'));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          req.destroy(new Error('Local Ollama response exceeded its limit'));
        } else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('Local Ollama response interrupted')));
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), {
        status: res.statusCode, headers: {'Content-Type': 'application/json'}
      })));
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error('Local Ollama timed out')));
    req.end(body);
  });
}

async function cloudDisabled(signal) {
  let status;
  try {
    status = (await (await localRequest('/api/status', 'GET', undefined, signal)).json()).cloud;
    if (typeof status?.disabled !== 'boolean') throw new Error('Unknown cloud status');
  } catch {
    status = await (await localRequest('/api/v1/cloud', 'GET', undefined, signal)).json();
  }
  if (status?.disabled !== true) throw new Error('Local spellcheck requires Ollama cloud features to be disabled');
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.port !== '11434' || url.username || url.password || url.search || url.hash
      || !['/api/chat', '/api/show'].includes(url.pathname)
      || options.method !== 'POST' || typeof options.body !== 'string') {
    throw new Error('Inkwell spellcheck requires the local Ollama service');
  }
  const payload = JSON.parse(options.body);
  const model = payload?.model;
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(model)
      || (model.includes(':') && /(?:^|-)cloud$|^local$/i.test(model.split(':').at(-1)))) {
    throw new Error('Inkwell spellcheck requires an installed local model');
  }
  const metadataBody = JSON.stringify({model});
  if (url.pathname === '/api/show') {
    return localRequest('/api/show', 'POST', metadataBody, options.signal);
  }
  await cloudDisabled(options.signal);
  const metadata = await (await localRequest('/api/show', 'POST', metadataBody, options.signal)).json();
  if (!metadata || metadata.remote_host || metadata.remote_model || !metadata.model_info
      || typeof metadata.model_info !== 'object' || Array.isArray(metadata.model_info)
      || !Object.keys(metadata.model_info).length) {
    throw new Error('Inkwell spellcheck requires verified local model metadata');
  }
  return localRequest('/api/chat', 'POST', options.body, options.signal);
};
await import(pathToFileURL(process.argv[1]).href);
"""



def load_core() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "scm_toolkit_commit_core", CORE_PATH,
        loader=SourceFileLoader("scm_toolkit_commit_core", CORE_PATH),
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"could not load commit core at {CORE_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def git_run(global_args: list[str], *args: str, text: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(
        [REAL_GIT, *global_args, *args],
        check=False,
        capture_output=True,
        text=text,
        **background_process_options(),
    )


# VS Code settings.json allows comments and trailing commas. Preserve quoted
# strings so comments or commas inside a setting value are never changed.
_JSONC_COMMENTS = re.compile(r'"(?:\\.|[^"\\])*"|//[^\r\n]*|/\*[\s\S]*?\*/')
_JSONC_TRAILING_COMMAS = re.compile(r'"(?:\\.|[^"\\])*"|,(?=\s*[}\]])')


def repository_spellcheck_disabled(global_args: list[str]) -> bool:
    """Honor the opt-out in the current Git root, not a parent workspace."""
    result = git_run(global_args, "rev-parse", "--show-toplevel")
    if result.returncode != 0:
        return False
    root = Path(os.fsdecode(result.stdout).rstrip("\r\n"))
    if not root.is_absolute():
        return False
    config = root / ".vscode" / "settings.json"
    try:
        if config.stat().st_size > 512 * 1024:
            return False
        source = config.read_text(encoding="utf-8-sig")
        without_comments = _JSONC_COMMENTS.sub(
            lambda match: match.group() if match.group().startswith('"') else ' ', source
        )
        normalized = _JSONC_TRAILING_COMMAS.sub(
            lambda match: match.group() if match.group().startswith('"') else '', without_comments
        )
        settings = json.loads(normalized)
        return isinstance(settings, dict) and settings.get(
            "sweetiebot.postCommitSpellcheck", settings.get("scmToolkit.postCommitSpellcheck")
        ) is False
    except (OSError, UnicodeError, ValueError, TypeError):
        return False


def has_unstaged_changes(global_args: list[str]) -> bool:
    tracked = git_run(global_args, "diff", "--quiet", "--no-ext-diff", "--")
    if tracked.returncode != 0:
        return True
    untracked = git_run(global_args, "ls-files", "--others", "--exclude-standard", "-z", "--")
    return untracked.returncode != 0 or bool(untracked.stdout)


def staged_markdown_paths(global_args: list[str]) -> list[str]:
    result = git_run(
        global_args,
        "diff",
        "--cached",
        "--name-only",
        "--diff-filter=ACMR",
        "-z",
        "--",
    )
    if result.returncode != 0:
        return []
    paths = [os.fsdecode(raw) for raw in result.stdout.split(b"\0") if raw]
    return [path for path in paths if Path(path).suffix.lower() in SPELLCHECK_EXTENSIONS]


def head_sha(global_args: list[str]) -> str:
    result = git_run(global_args, "rev-parse", "HEAD", text=True)
    return result.stdout.strip() if result.returncode == 0 else ""


def review_head(global_args: list[str], expected_head: str, expected_branch: str = "") -> str:
    current = head_sha(global_args)
    if expected_branch and active_branch(global_args) != expected_branch:
        return ""
    if current == expected_head:
        return current
    if not expected_branch or not current:
        return ""
    # Background title generation can replace a commit without changing its
    # files. Only the same branch and identical committed tree may continue.
    before = git_run(global_args, "rev-parse", expected_head + "^{tree}", text=True)
    after = git_run(global_args, "rev-parse", current + "^{tree}", text=True)
    return current if before.returncode == after.returncode == 0 and before.stdout.strip() == after.stdout.strip() else ""


def changed_line_ranges(global_args: list[str], path: str) -> list[tuple[int, int]]:
    result = git_run(
        global_args,
        "--literal-pathspecs",
        "show",
        "--format=",
        "--unified=0",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "HEAD",
        "--",
        path,
        text=True,
    )
    if result.returncode != 0:
        return []
    ranges: list[tuple[int, int]] = []
    for line in result.stdout.splitlines():
        match = HUNK_RE.match(line)
        if not match:
            continue
        start = int(match.group(1))
        count = int(match.group(2) or "1")
        if count:
            ranges.append((start, start + count - 1))
    return ranges


def inkwell_command(core: ModuleType) -> list[str]:
    checkout = Path(core.git_config_string("sweetiebot.inkwell-checkout", DEFAULT_INKWELL_CHECKOUT)).expanduser()
    entry = checkout / "src" / "post-commit-cli.mjs"
    if not checkout.is_absolute() or not entry.is_file():
        raise RuntimeError("Inkwell post-commit entry point is missing from the configured checkout.")
    node = shutil.which("node") or next(
        (candidate for candidate in ("/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node")
         if os.access(candidate, os.X_OK)),
        None,
    )
    if not node:
        raise RuntimeError("Node.js is unavailable for Inkwell post-commit spellcheck.")
    return [node, '--input-type=module', '-e', INKWELL_LOCAL_BOOTSTRAP, str(entry)]


def request_inkwell(command: list[str], path: str, content: str, ranges: list[tuple[int, int]]) -> dict:
    if ollama_scheduler is None:
        raise RuntimeError("The shared inference scheduler is unavailable. Repair Sweetiebot.")
    request = {"version": 2, "file": path, "content": content, "ranges": ranges}
    # Inkwell owns model selection and prompt construction. Its handoff does not
    # expose trustworthy model or context metadata, so use the scheduler's
    # exclusive compatibility lane instead of guessing an affinity or reservation.
    with ollama_scheduler.request_slot(
        "background", reserve_mib=0, source="inkwell", operation="/api/chat"
    ):
        result = subprocess.run(
            command, input=json.dumps(request, ensure_ascii=False).encode("utf-8"),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, timeout=600,
            **background_process_options(),
        )
    if result.returncode != 0:
        raise RuntimeError("Inkwell could not review the Markdown.")
    payload = json.loads(result.stdout)
    if not isinstance(payload, dict) or payload.get("version") != request["version"]:
        raise ValueError("Unsupported Inkwell response.")
    return payload


def spellcheck_file(command: list[str], root: Path, global_args: list[str], path: str) -> tuple[str, bytes, bytes] | None:
    file_path = root / path
    if (Path(path).is_absolute() or ".." in Path(path).parts
            or file_path.suffix.lower() not in SPELLCHECK_EXTENSIONS
            or file_path.is_symlink() or not file_path.resolve().is_relative_to(root)):
        return None
    try:
        if not file_path.is_file() or file_path.stat().st_size > 2 * 1024 * 1024:
            return None
        original = file_path.read_bytes()
        content = original.decode("utf-8")
    except (OSError, UnicodeError):
        return None
    if "\0" in content:
        return None
    ranges = changed_line_ranges(global_args, path)
    if not ranges:
        return None

    return review_inkwell_content(command, path, original, ranges)


def review_inkwell_content(command: list[str], path: str, original: bytes,
                           ranges: list[tuple[int, int]]) -> tuple[str, bytes, bytes] | None:
    content = original.decode("utf-8")
    response = request_inkwell(command, path, content, ranges)
    corrections = response.get("corrections")
    model = response.get("model")
    if (not isinstance(corrections, list) or not isinstance(model, str)
            or not model.strip() or len(model) > 160 or re.search(r"[\r\n\0]", model)):
        raise ValueError("Invalid Inkwell review result.")

    # Apply only the explicit line replacements covered by the request.
    lines = content.split("\n")
    replacements = []
    previous_end = 0
    for edit in corrections:
        if not isinstance(edit, dict):
            raise ValueError("Invalid Inkwell correction.")
        index, before, after = (edit.get(key) for key in ("index", "before", "after"))
        if (type(index) is not int or index < previous_end or not isinstance(before, str)
                or not isinstance(after, str) or re.search(r"[\r\n\0]", after)):
            raise ValueError("Invalid Inkwell line replacement.")
        end = index + before.count("\n") + 1
        if (end > len(lines) or not all(
                any(start <= line <= stop for start, stop in ranges)
                for line in range(index + 1, end + 1)
        )):
            raise ValueError("Inkwell correction covers an unchanged line.")
        # split() retains the carriage return in CRLF input.
        suffix = "\r" if lines[end - 1].endswith("\r") and end < len(lines) else ""
        if "\n".join(lines[index:end]) != before + suffix:
            raise ValueError("Inkwell correction does not match the source.")
        replacements.append((index, end, after + suffix))
        previous_end = end
    for index, end, replacement in reversed(replacements):
        lines[index:end] = [replacement]
    updated = "\n".join(lines).encode("utf-8")
    return (model, original, updated) if updated != original else None


def index_is_clean(global_args: list[str]) -> bool:
    return git_run(global_args, "diff", "--cached", "--quiet", "--no-ext-diff", "--").returncode == 0


def apply_spellcheck(core: ModuleType, global_args: list[str], paths: list[str], expected_head: str,
                     expected_branch: str = "") -> tuple[dict[str, tuple[bytes, bytes]], str]:
    if repository_spellcheck_disabled(global_args):
        return {}, ""
    root_result = git_run(global_args, "rev-parse", "--show-toplevel")
    if root_result.returncode != 0:
        return {}, ""
    root = Path(os.fsdecode(root_result.stdout.rstrip(b"\n"))).resolve()
    command = inkwell_command(core)
    proposals = {}
    model = ""
    for path in paths:
        proposal = spellcheck_file(command, root, global_args, path)
        if proposal is not None:
            used_model, original, proposed = proposal
            if model and model != used_model:
                raise RuntimeError("The Inkwell model changed during the review.")
            model = used_model
            proposals[path] = (original, proposed)
    if (
        not proposals
        or not review_head(global_args, expected_head, expected_branch)
        or has_unstaged_changes(global_args)
        or not index_is_clean(global_args)
        or not core.git_config_bool("sweetiebot.post-commit-spellcheck", False)
        or repository_spellcheck_disabled(global_args)
    ):
        return {}, ""
    for path, (original, _) in proposals.items():
        try:
            if (root / path).is_symlink() or (root / path).read_bytes() != original:
                return {}, ""
        except OSError:
            return {}, ""
    written = []
    try:
        for path, (_, proposed) in proposals.items():
            (root / path).write_bytes(proposed)
            written.append(path)
    except OSError:
        for path in written:
            original, proposed = proposals[path]
            if (root / path).read_bytes() == proposed:
                (root / path).write_bytes(original)
        raise
    return proposals, model


def proposal_is_untouched(global_args: list[str], proposals: dict[str, tuple[bytes, bytes]]) -> bool:
    root_result = git_run(global_args, "rev-parse", "--show-toplevel")
    if root_result.returncode != 0:
        return False
    root = Path(os.fsdecode(root_result.stdout.rstrip(b"\n")))
    for path, (_, proposed) in proposals.items():
        try:
            if (root / path).read_bytes() != proposed:
                return False
        except OSError:
            return False
    return True


def write_spellcheck_notice(global_args: list[str], expected_head: str, paths: list[str], model: str = "", title: str = "", requested_at_ms: int | None = None) -> bool:
    """Hand off kept spellcheck edits to VS Code without touching tracked files."""
    result = git_run(global_args, "rev-parse", "--absolute-git-dir", text=True)
    if result.returncode != 0:
        return False
    git_directory = Path(result.stdout.strip())
    if not git_directory.is_absolute() or not git_directory.is_dir():
        return False
    notice = git_directory / NOTICE_FILE_NAME
    payload = {
        "version": 1,
        "head": expected_head,
        "paths": sorted(paths),
        **({"model": model} if model else {}),
        **({"title": title} if title else {}),
        **({"requestedAtMs": requested_at_ms} if type(requested_at_ms) is int and requested_at_ms > 0 else {}),
    }
    tree = git_run(global_args, "rev-parse", expected_head + "^{tree}", text=True)
    branch = active_branch(global_args)
    if tree.returncode == 0 and re.fullmatch(r"[a-f0-9]{40,64}", tree.stdout.strip()) and branch:
        payload.update(tree=tree.stdout.strip(), branch=branch)
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=git_directory,
            prefix=".sweetiebot-spellcheck-", suffix=".tmp", delete=False,
        ) as handle:
            temporary_path = Path(handle.name)
            json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"))
        os.replace(temporary_path, notice)
        return True
    except OSError:
        return False
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)


def active_branch(global_args: list[str]) -> str:
    result = git_run(global_args, "symbolic-ref", "--quiet", "--short", "HEAD", text=True)
    return result.stdout.strip() if result.returncode == 0 else ""


def push_gate_file(global_args: list[str]) -> Path | None:
    result = git_run(global_args, "rev-parse", "--absolute-git-dir", text=True)
    if result.returncode != 0:
        return None
    directory = Path(result.stdout.strip())
    return directory / PUSH_GATE_NAME if directory.is_absolute() and directory.is_dir() else None


def read_push_gate(global_args: list[str], previous_head: str) -> dict | None:
    file = push_gate_file(global_args)
    if file is None:
        return None
    try:
        gate = json.loads(file.read_text(encoding="utf-8"))
        if (not isinstance(gate, dict)
                or not isinstance(gate.get("token"), str) or not gate["token"]
                or gate.get("previous_head") != previous_head
                or gate.get("branch") != active_branch(global_args)
                or gate.get("state") not in {"pending", "pushed", "failed"}
                or not isinstance(gate.get("created_ms"), (int, float))
                or abs(time.time() * 1000 - gate["created_ms"]) > PUSH_GATE_TIMEOUT_SECONDS * 1000):
            return None
        return gate
    except (OSError, ValueError, TypeError):
        return None


def wait_for_push_gate(global_args: list[str], token: str, head: str, branch: str) -> bool:
    """Delay Markdown suggestions until this exact active branch has been pushed."""
    file = push_gate_file(global_args)
    if file is None:
        return False
    deadline = time.monotonic() + PUSH_GATE_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        try:
            gate = json.loads(file.read_text(encoding="utf-8"))
        except (OSError, ValueError, TypeError):
            return False
        if not isinstance(gate, dict) or gate.get("token") != token:
            return False
        if head_sha(global_args) != head or active_branch(global_args) != branch:
            return False
        if gate.get("state") == "pushed":
            return True
        if gate.get("state") != "pending":
            return False
        time.sleep(0.15)
    return False


def run_post_commit_job() -> int:
    raw = os.environ.get(SPELLCHECK_JOB_ENV, "")
    try:
        job = json.loads(raw)
        global_args = list(job["global_args"])
        paths = list(job["paths"])
        expected_head = str(job["head"])
        push_gate = str(job.get("push_gate", ""))
        expected_branch = str(job.get("branch", ""))
        requested_at_ms = job.get("requested_at_ms")
    except (KeyError, TypeError, ValueError):
        return 0

    if repository_spellcheck_disabled(global_args):
        return 0

    if push_gate and not wait_for_push_gate(global_args, push_gate, expected_head, expected_branch):
        return 0

    if not paths or not review_head(global_args, expected_head, expected_branch) or has_unstaged_changes(global_args) or not index_is_clean(global_args):
        return 0

    core = None
    try:
        core = load_core()
        core.GIT_GLOBAL_ARGS = global_args
        if not core.git_config_bool("sweetiebot.post-commit-spellcheck", False):
            return 0
        proposals, model = apply_spellcheck(core, global_args, paths, expected_head, expected_branch)
    except Exception as error:
        if core is not None and hasattr(core, "log_event"):
            core.log_event("post_commit_spellcheck", "inkwell_handoff_failed", error_type=type(error).__name__)
        return 0
    if not proposals:
        return 0

    # Keep corrected text unstaged for the native Source Control review.
    # Never accept or discard edits in an external dialog.
    if (
        review_head(global_args, expected_head, expected_branch)
        and index_is_clean(global_args)
        and proposal_is_untouched(global_args, proposals)
    ):
        # Reserve the normal commit-message generator for the approved and
        # staged changes, rather than drafting a special low-effort title now.
        current = review_head(global_args, expected_head, expected_branch)
        if current and index_is_clean(global_args) and proposal_is_untouched(global_args, proposals):
            write_spellcheck_notice(global_args, current, list(proposals), model,
                                    requested_at_ms=requested_at_ms)
    return 0


def spawn_post_commit(global_args: list[str], paths: list[str], committed_head: str, core_path: str, previous_head: str = "", wait_for_push: bool = False) -> None:
    if not paths or not committed_head or repository_spellcheck_disabled(global_args):
        return
    env = os.environ.copy()
    env["SCM_TOOLKIT_COMMIT_CORE"] = core_path
    gate = read_push_gate(global_args, previous_head) if wait_for_push else None
    job = {"global_args": global_args, "paths": paths, "head": committed_head,
           "branch": active_branch(global_args), "requested_at_ms": int(time.time() * 1000)}
    if gate:
        job.update({"push_gate": gate["token"], "branch": gate["branch"]})
    env[SPELLCHECK_JOB_ENV] = json.dumps(job, separators=(",", ":"))
    subprocess.Popen(
        [sys.executable, os.path.abspath(__file__), POST_COMMIT_ARG],
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        **background_process_options(),
    )


def review_current_file(request: dict, core: ModuleType) -> dict:
    if not isinstance(request, dict):
        raise ValueError("Invalid current-file request.")
    path, content = request.get("file"), request.get("content")
    if (not isinstance(path, str) or Path(path).name != path
            or Path(path).suffix.lower() not in SPELLCHECK_EXTENSIONS
            or not isinstance(content, str) or "\0" in content):
        raise ValueError("Expected a local Markdown document.")
    original = content.encode("utf-8")
    if len(original) > 2 * 1024 * 1024:
        raise ValueError("Markdown document exceeds the review size limit.")
    if not content.strip():
        return {"content": content}
    proposal = review_inkwell_content(inkwell_command(core), path, original,
                                     [(1, content.count("\n") + 1)])
    return {"content": proposal[2].decode("utf-8") if proposal else content}


def run_current_file_review() -> int:
    try:
        raw = sys.stdin.buffer.read(12 * 1024 * 1024 + 1)
        if len(raw) > 12 * 1024 * 1024:
            raise ValueError("Oversized request.")
        result = review_current_file(json.loads(raw), load_core())
        sys.stdout.write(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception:
        sys.stderr.write("Inkwell could not review this Markdown document. Check the local checkout and model.\n")
        return 1


if __name__ == "__main__":
    if sys.argv[1:] == ["--review-current-file"]:
        raise SystemExit(run_current_file_review())
    if sys.argv[1:] == [POST_COMMIT_ARG]:
        raise SystemExit(run_post_commit_job())
