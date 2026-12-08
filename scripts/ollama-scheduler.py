"""One account-wide Ollama request queue shared by all Sweetiebot runtimes."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import pwd
import re
import select
import stat
import sys
import time
import uuid

WAIT_SECONDS = 300
MODEL_KEEP_ALIVE = "10m"
INFERENCE_ENDPOINTS = frozenset({"/api/generate", "/api/chat", "/api/embed", "/api/embeddings"})
AGING_NS = 30 * 10**9
TICKET = re.compile(r"^ticket-([01])-(\d+)-([0-9a-f]{32})$")


def inference_payload(endpoint, payload):
    """Apply shared idle retention without changing model identity or options."""
    if endpoint not in INFERENCE_ENDPOINTS or not isinstance(payload, dict) or not payload.get("model"):
        return payload
    return {"keep_alive": MODEL_KEEP_ALIVE, **payload}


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


def try_lock(fd):
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def next_ticket(directory, mine):
    """Called under the queue guard; reclaim unlocked stale tickets."""
    now = time.monotonic_ns()
    pending = []
    for entry in directory.iterdir():
        match = TICKET.fullmatch(entry.name)
        if not match:
            continue
        if entry != mine:
            fd = open_lock(entry)
            try:
                if try_lock(fd):
                    entry.unlink(missing_ok=True)
                    continue
            finally:
                os.close(fd)
        priority, arrival = int(match[1]), int(match[2])
        effective = 0 if now - arrival >= AGING_NS else priority
        pending.append((effective, arrival, entry.name, entry))
    return min(pending)[-1] if pending else None


def workload_priority():
    return "background" if os.environ.get("SWEETIEBOT_BACKGROUND_JOB") else "interactive"


@contextmanager
def request_slot(priority="interactive", *, wait_timeout=WAIT_SECONDS,
                 cancelled=lambda: False, directory=None):
    """Hold one request lease until its HTTP response is consumed.

    Only arrival and priority metadata are persisted; no prompt, model,
    repository path, or response is written to the queue.
    """
    if priority not in ("interactive", "background"):
        raise ValueError("Unknown Ollama request priority.")
    directory = Path(directory) if directory is not None else scheduler_directory()
    private_directory(directory)
    ticket = None
    ticket_fd = active_fd = None
    started = time.monotonic_ns()
    deadline = started + int(wait_timeout * 10**9)
    waited = False
    try:
        with guard(directory):
            arrival = time.monotonic_ns()
            rank = 0 if priority == "interactive" else 1
            ticket = directory / f"ticket-{rank}-{arrival}-{uuid.uuid4().hex}"
            ticket_fd = open_lock(ticket, exclusive=True)
            fcntl.flock(ticket_fd, fcntl.LOCK_EX)
        while True:
            if cancelled():
                raise InterruptedError("Ollama request was cancelled while queued.")
            if time.monotonic_ns() >= deadline:
                raise TimeoutError("Timed out waiting for the shared Ollama request scheduler.")
            with guard(directory):
                if next_ticket(directory, ticket) == ticket:
                    active_fd = open_lock(directory / "active.lock")
                    if try_lock(active_fd):
                        ticket.unlink()
                        os.close(ticket_fd)
                        ticket_fd = None
                        ticket = None
                        break
                    os.close(active_fd)
                    active_fd = None
            waited = True
            time.sleep(0.1)
        yield (time.monotonic_ns() - started) / 10**9 if waited else 0.0
    finally:
        if active_fd is not None:
            os.close(active_fd)
        if ticket_fd is not None:
            try:
                with guard(directory):
                    ticket.unlink(missing_ok=True)
            finally:
                os.close(ticket_fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lease", choices=("interactive", "background"), required=True)
    args = parser.parse_args()
    # The extension holds stdin open during its HTTP request. Parent exit
    # closes the pipe even if its request was still queued.
    cancelled = lambda: bool(select.select([sys.stdin], [], [], 0)[0])
    try:
        with request_slot(args.lease, cancelled=cancelled):
            print("ready", flush=True)
            sys.stdin.buffer.read(1)
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
