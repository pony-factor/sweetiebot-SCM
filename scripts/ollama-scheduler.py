"""One account-wide inference request queue shared by all Sweetiebot runtimes."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import json
from http.client import HTTPConnection, HTTPException
import fcntl
import os
from pathlib import Path
import pwd
import re
import select
import stat
import subprocess
import sys
import time
import uuid

WAIT_SECONDS = 300
MODEL_KEEP_ALIVE = "30m"
MAX_ACTIVE = 4
HEADROOM_MIB = 4096
BASE_RESERVATION_MIB = 8192
ACTIVE = re.compile(r"^active-(\d+)-([0-9a-f]{32})$")
INFERENCE_ENDPOINTS = frozenset({"/api/generate", "/api/chat", "/api/embed", "/api/embeddings"})
AGING_NS = 30 * 10**9
RESIDENCY_HINT_NS = 2 * 10**9
RESIDENCY_PROBE_SECONDS = 1
RESIDENCY_OPTIONS = frozenset({"num_ctx", "num_predict", "temperature", "seed", "stop",
                               "top_k", "top_p", "min_p", "repeat_penalty", "repeat_last_n",
                               "presence_penalty", "frequency_penalty", "mirostat",
                               "mirostat_tau", "mirostat_eta", "tfs_z"})
PRIORITY_ORDER = ("interactive", "normal", "background")
# Keep legacy ticket codes stable while inserting normal between existing classes.
TICKET_PRIORITIES = ("interactive", "background", "normal")
TICKET = re.compile(r"^ticket-([012])-(\d+)-([0-9a-f]{32})$")


DIAGNOSTIC_BYTES = 1024 * 1024
DIAGNOSTIC_SOURCES = frozenset({"unknown", "commit", "coreml", "privacy", "search", "review", "settings", "picker"})
DIAGNOSTIC_OPERATIONS = INFERENCE_ENDPOINTS | frozenset({"/api/tags", "/api/show", "/api/ps", "/api/pull", "unknown"})
DIAGNOSTIC_EVENTS = frozenset({"inference_admitted", "inference_finished"})
DIAGNOSTIC_OUTCOMES = frozenset({"admitted", "completed", "failed", "queue_timeout", "cancelled", "abandoned"})
DIAGNOSTIC_NUMBERS = ("queue_ms", "duration_ms", "reserve_mib", "available_mib", "active_count")


class ClientFailed(Exception):
    pass


class ClientAbandoned(Exception):
    pass


def diagnostic_record(item):
    """Strict schema: never accept arbitrary strings, model tags or paths."""
    if not isinstance(item, dict):
        return None
    if (item.get("event") not in DIAGNOSTIC_EVENTS or item.get("source") not in DIAGNOSTIC_SOURCES
            or item.get("operation") not in DIAGNOSTIC_OPERATIONS or item.get("outcome") not in DIAGNOSTIC_OUTCOMES
            or item.get("priority") not in PRIORITY_ORDER):
        return None
    stamp = item.get("timestamp")
    request_id = item.get("request_id")
    if not isinstance(stamp, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+00:00", stamp):
        return None
    if not isinstance(request_id, str) or not re.fullmatch(r"[a-f0-9]{32}", request_id):
        return None
    result = {key: item[key] for key in ("timestamp", "event", "source", "operation", "priority", "outcome", "request_id")}
    result["component"] = "inference"
    for key in DIAGNOSTIC_NUMBERS:
        value = item.get(key)
        if type(value) is int and 0 <= value <= 2**53 - 1:
            result[key] = value
    return result


def write_diagnostic(directory, **fields):
    """Best-effort bounded JSONL with cross-process rotation, outside queue lock."""
    try:
        record = diagnostic_record({**fields, "timestamp": datetime.now(timezone.utc).isoformat(timespec="milliseconds")})
        if record is None:
            return
        data = (json.dumps(record, separators=(",", ":")) + "\n").encode("utf-8")
        fd = open_lock(directory / "diagnostics.lock")
        try:
            # Diagnostics must not block inference behind another writer.
            if not try_lock(fd):
                return
            path = directory / "inference.jsonl"
            handle = open_lock(path)
            try:
                if os.fstat(handle).st_size + len(data) > DIAGNOSTIC_BYTES:
                    os.replace(path, directory / "inference.jsonl.1")
                    os.close(handle)
                    handle = None
                    handle = open_lock(path)
                os.lseek(handle, 0, os.SEEK_END)
                os.write(handle, data)
            finally:
                if handle is not None:
                    os.close(handle)
        finally:
            os.close(fd)
    except (OSError, ValueError, TypeError):
        pass


def read_inference_diagnostics(directory=None):
    """Read only bounded, validated local inference records for the dashboard."""
    directory = Path(directory) if directory is not None else scheduler_directory()
    records = []
    try:
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            return records
    except OSError:
        return records
    for path in (directory / "inference.jsonl", directory / "inference.jsonl.1"):
        try:
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
            with os.fdopen(fd, "rb") as handle:
                info = os.fstat(handle.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > DIAGNOSTIC_BYTES:
                    continue
                data = handle.read(DIAGNOSTIC_BYTES + 1)
            if len(data) > DIAGNOSTIC_BYTES:
                continue
            for line in data.splitlines():
                try:
                    record = diagnostic_record(json.loads(line))
                except (ValueError, TypeError, UnicodeError):
                    continue
                if record is not None:
                    records.append(record)
        except OSError:
            continue
    return records


def warm_context(required):
    """Use stable context tiers so small prompt changes do not reload a runner."""
    return 1 << (max(4096, required) - 1).bit_length()


def inference_payload(endpoint, payload):
    """Apply shared idle retention without changing model identity or options."""
    if endpoint not in INFERENCE_ENDPOINTS or not isinstance(payload, dict) or not payload.get("model"):
        return payload
    prepared = {"keep_alive": MODEL_KEEP_ALIVE, **payload}
    if endpoint in ("/api/generate", "/api/chat") and ("prompt" in payload or "messages" in payload):
        options = dict(payload.get("options") or {})
        if "num_ctx" not in options:
            text_bytes = input_bytes(payload)
            output = options.get("num_predict", 1024)
            output = output if type(output) is int and output > 0 else 1024
            # UTF-8 byte count is a conservative token proxy, not tokenization.
            # Stable power-of-two tiers reduce runner reconfiguration between
            # features. Never shrink an explicit context or truncate input.
            options["num_ctx"] = warm_context(text_bytes + output + 512)
            prepared["options"] = options
    return prepared


def input_bytes(payload):
    def size(value):
        if isinstance(value, str):
            return len(value.encode("utf-8"))
        if isinstance(value, list):
            return sum(size(item) for item in value)
        if isinstance(value, dict):
            return sum(size(item) for key, item in value.items() if key != "images")
        return 0
    return sum(size(payload.get(key)) for key in ("prompt", "messages", "input", "system"))


def reservation_mib(endpoint, payload):
    """Conservative admission weight, not an exact model memory estimate."""
    if endpoint not in INFERENCE_ENDPOINTS or not isinstance(payload, dict) or not payload.get("model"):
        return 0  # Exclusive compatibility lane for unknown/non-inference operations.
    options = payload.get("options") or {}
    context = options.get("num_ctx", 4096)
    if type(context) is not int or context <= 0:
        return 0
    # Charge a model-size-independent base plus 1 MiB per context token.
    # Large batches also contribute their aggregate input size. Ollama
    # remains responsible for actual weight/KV allocation and eviction.
    return min(2**31 - 1, BASE_RESERVATION_MIB + max(context, input_bytes(payload)))


def available_memory_bytes():
    """Single macOS memory-pressure probe for inference and model selection."""
    try:
        result = subprocess.run(["/usr/bin/memory_pressure", "-Q"], capture_output=True,
                                text=True, timeout=2, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode:
        return None
    output = result.stdout + "\n" + result.stderr
    total = re.search(r"The system has\s+(\d+)", output)
    free = re.search(r"System-wide memory free percentage:\s*([0-9]+(?:\.[0-9]+)?)%", output)
    if not total or not free:
        return None
    percentage = float(free.group(1))
    if not 0 <= percentage <= 100:
        return None
    return int(int(total.group(1)) * percentage / 100)


def available_memory_mib():
    available = available_memory_bytes()
    return available // 1024**2 if available is not None else None


def active_reservations(directory):
    """Read live kernel leases under the queue guard; reclaim crashed ones."""
    weights = []
    for entry in directory.iterdir():
        match = ACTIVE.fullmatch(entry.name)
        if not match:
            continue
        fd = open_lock(entry)
        try:
            if try_lock(fd):
                entry.unlink(missing_ok=True)
            else:
                weights.append(int(match[1]))
        finally:
            os.close(fd)
    return weights


def can_admit(weights, requested, available):
    if not weights:
        return True  # Ollama may evict idle models to fit a single request.
    return (available is not None and len(weights) < MAX_ACTIVE
            and sum(weights) + requested + HEADROOM_MIB <= available)


def scheduler_directory():
    # Resolve the OS account rather than a repository, window, or job path.
    return Path(pwd.getpwuid(os.getuid()).pw_dir) / "Library/Application Support/Sweetiebot/ollama-scheduler"


def private_directory(directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError("Sweetiebot's Ollama scheduler directory must be private and owned by the current user.")


def open_lock(path, exclusive=False):
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    if exclusive:
        flags |= os.O_EXCL
    fd = os.open(path, flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError("Invalid Sweetiebot Ollama scheduler lock.")
        return fd
    except BaseException:
        os.close(fd)
        raise


@contextmanager
def guard(directory):
    fd = open_lock(directory / "queue.lock")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def try_lock(fd, shared=False):
    try:
        fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def local_model_name(name):
    if not isinstance(name, str) or len(name) > 256 or not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?", name):
        return None
    tag = name.rsplit(":", 1)[-1].lower()
    if ":" in name and (tag in {"cloud", "local"} or tag.endswith("-cloud")):
        return None
    return name if ":" in name else name + ":latest"


def residency_key(endpoint, payload):
    """A conservative local-model hint; never substitute a different model."""
    if endpoint not in INFERENCE_ENDPOINTS or not isinstance(payload, dict):
        return None
    if not any(key in payload for key in ("prompt", "messages", "input")):
        return None  # Model-only loading and unloading are not inference.
    model = local_model_name(payload.get("model"))
    options = payload.get("options", {})
    if not model or not isinstance(options, dict) or options.keys() - RESIDENCY_OPTIONS:
        return None  # Unknown runner options may require a reload.
    context = options.get("num_ctx")
    if "num_ctx" in options and (type(context) is not int or context <= 0):
        return None
    if endpoint in {"/api/generate", "/api/chat"} and context is None:
        return None
    return model, context


def resident_matches(inventory, key):
    if not isinstance(inventory, dict) or not isinstance(inventory.get("models"), list):
        return False
    model, context = key
    return any(
        isinstance(item, dict) and not item.get("remote_host") and not item.get("remote_model")
        and local_model_name(item.get("name") or item.get("model")) == model
        and (context is None or item.get("context_length") == context)
        for item in inventory["models"]
    )


def probe_residency(key):
    """Consult the actual shared server, never installed tags or stale guesses."""
    connection = HTTPConnection("127.0.0.1", 11434, timeout=.25)
    try:
        connection.request("GET", "/api/ps")
        with connection.getresponse() as response:
            if response.status != 200:
                return False
            data = response.read(262145)
            return len(data) <= 262144 and resident_matches(json.loads(data), key)
    except (OSError, ValueError, HTTPException):
        return False
    finally:
        connection.close()


def write_residency_hint(fd, stamp):
    # Tickets retain only a short-lived monotonic timestamp, never model names.
    try:
        os.ftruncate(fd, 0)
        if stamp:
            os.pwrite(fd, str(stamp).encode("ascii"), 0)
    except OSError:
        pass


def read_residency_hint(fd, now):
    try:
        raw = os.pread(fd, 32, 0)
        if not raw.isdigit():
            return False
        stamp = int(raw)
        return 0 <= now - stamp <= RESIDENCY_HINT_NS
    except (OSError, ValueError):
        return False


def next_ticket(directory, mine):
    """Called under the queue guard; reclaim unlocked stale tickets."""
    now = time.monotonic_ns()
    pending = []
    for entry in directory.iterdir():
        match = TICKET.fullmatch(entry.name)
        if not match:
            continue
        fd = open_lock(entry)
        try:
            if entry != mine and try_lock(fd):
                entry.unlink(missing_ok=True)
                continue
            warm = read_residency_hint(fd, now)
        finally:
            os.close(fd)
        priority, arrival = TICKET_PRIORITIES[int(match[1])], int(match[2])
        aged = now - arrival >= AGING_NS
        effective = 0 if aged else PRIORITY_ORDER.index(priority)
        # Never let affinity override priority or an aged ticket. Unknown and
        # cold models retain FIFO ordering; resident requests are FIFO too.
        preference = 0 if aged else 1 if warm else 2
        pending.append((effective, preference, arrival, entry.name, entry))
    return min(pending)[-1] if pending else None


def workload_priority():
    return "background" if os.environ.get("SWEETIEBOT_BACKGROUND_JOB") else "interactive"


@contextmanager
def request_slot(priority="interactive", *, wait_timeout=WAIT_SECONDS,
                 cancelled=lambda: False, directory=None, reserve_mib=0,
                 memory_probe=available_memory_mib, source="unknown", operation="unknown",
                 resident_key=None, residency_probe=probe_residency):
    """Hold a request lease and optional conservative memory reservation.

    Persist only priority, arrival, numeric reservation metadata, and an
    expiring numeric residency hint. A
    legacy/exclusive request still conflicts with every adaptive lease.
    """
    if priority not in PRIORITY_ORDER:
        raise ValueError("Unknown Ollama request priority.")
    if type(reserve_mib) is not int or not 0 <= reserve_mib <= 2**31 - 1:
        raise ValueError("Invalid Ollama memory reservation.")
    directory = Path(directory) if directory is not None else scheduler_directory()
    private_directory(directory)
    ticket = None
    ticket_fd = active_fd = reservation_fd = None
    reservation = None
    available = None
    next_probe = 0.0
    next_residency_probe = 0.0
    started = time.monotonic_ns()
    deadline = started + int(wait_timeout * 10**9)
    waited = False
    request_id = uuid.uuid4().hex
    admitted = None
    active_count = None
    outcome = "failed"
    source = source if source in DIAGNOSTIC_SOURCES else "unknown"
    operation = operation if operation in DIAGNOSTIC_OPERATIONS else "unknown"

    def report(event, outcome):
        now = time.monotonic_ns()
        write_diagnostic(directory, event=event, outcome=outcome, source=source,
                         operation=operation, priority=priority, request_id=request_id,
                         queue_ms=((admitted if admitted is not None else now) - started) // 10**6,
                         duration_ms=(now - admitted) // 10**6 if admitted is not None else None,
                         reserve_mib=reserve_mib, available_mib=available, active_count=active_count)

    try:
        with guard(directory):
            arrival = time.monotonic_ns()
            rank = TICKET_PRIORITIES.index(priority)
            ticket = directory / f"ticket-{rank}-{arrival}-{uuid.uuid4().hex}"
            ticket_fd = open_lock(ticket, exclusive=True)
            fcntl.flock(ticket_fd, fcntl.LOCK_EX)
        while True:
            if cancelled():
                raise InterruptedError("Ollama request was cancelled while queued.")
            if time.monotonic_ns() >= deadline:
                raise TimeoutError("Timed out waiting for the shared Ollama request scheduler.")
            # Never hold the queue guard during a potentially slow OS probe.
            if reserve_mib and time.monotonic() >= next_probe:
                available = memory_probe()
                next_probe = time.monotonic() + 1
            # Only queued requests need a preference. Probe outside the queue
            # guard, and expire hints when a client stops refreshing them.
            refresh_residency = bool(resident_key and waited and
                                     time.monotonic() >= next_residency_probe)
            if refresh_residency:
                resident = residency_probe(resident_key)
                stamp = time.monotonic_ns() if resident else 0
                next_residency_probe = time.monotonic() + RESIDENCY_PROBE_SECONDS
            with guard(directory):
                if refresh_residency:
                    write_residency_hint(ticket_fd, stamp)
                if next_ticket(directory, ticket) == ticket:
                    weights = active_reservations(directory)
                    shared = bool(reserve_mib)
                    if not shared or can_admit(weights, reserve_mib, available):
                        active_fd = open_lock(directory / "active.lock")
                        if try_lock(active_fd, shared=shared):
                            if shared:
                                reservation = directory / f"active-{reserve_mib}-{uuid.uuid4().hex}"
                                reservation_fd = open_lock(reservation, exclusive=True)
                                fcntl.flock(reservation_fd, fcntl.LOCK_EX)
                            active_count = len(weights) + 1
                            ticket.unlink()
                            os.close(ticket_fd)
                            ticket_fd = None
                            ticket = None
                            break
                        os.close(active_fd)
                        active_fd = None
            waited = True
            time.sleep(0.1)
        admitted = time.monotonic_ns()
        report("inference_admitted", "admitted")
        yield (admitted - started) / 10**9 if waited else 0.0
        outcome = "completed"
    except ClientAbandoned:
        outcome = "abandoned"
        raise
    except InterruptedError:
        outcome = "cancelled"
        raise
    except TimeoutError:
        outcome = "queue_timeout" if admitted is None else "failed"
        raise
    finally:
        # Closing kernel leases must not depend on successfully removing
        # their metadata. The next admission reclaims unlocked files.
        if reservation_fd is not None:
            try:
                with guard(directory):
                    reservation.unlink(missing_ok=True)
            except OSError:
                pass
            finally:
                os.close(reservation_fd)
        if active_fd is not None:
            os.close(active_fd)
        if ticket_fd is not None:
            try:
                with guard(directory):
                    ticket.unlink(missing_ok=True)
            finally:
                os.close(ticket_fd)
        report("inference_finished", outcome)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lease", choices=PRIORITY_ORDER, required=True)
    parser.add_argument("--reserve-mib", type=int, default=0)
    parser.add_argument("--source", choices=sorted(DIAGNOSTIC_SOURCES), default="unknown")
    parser.add_argument("--operation", choices=sorted(DIAGNOSTIC_OPERATIONS), default="unknown")
    args = parser.parse_args()
    try:
        metadata = json.loads(os.environ.get("SWEETIEBOT_OLLAMA_RESIDENCY", "null"))
    except (ValueError, TypeError):
        metadata = None
    # The extension holds stdin open during its HTTP request. Parent exit
    # closes the pipe even if its request was still queued.
    cancelled = lambda: bool(select.select([sys.stdin], [], [], 0)[0])
    try:
        with request_slot(args.lease, cancelled=cancelled, reserve_mib=args.reserve_mib,
                          source=args.source, operation=args.operation,
                          resident_key=residency_key(args.operation, metadata)):
            print("ready", flush=True)
            status = sys.stdin.buffer.read(1)
            if status == b"0":
                raise ClientFailed()
            if status != b"1":
                raise ClientAbandoned()
    except (ClientFailed, ClientAbandoned):
        return 0
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
