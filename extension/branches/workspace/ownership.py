"""Serialize admission and maintenance across local VS Code extension hosts."""

import json
import os
import sqlite3
import subprocess
import sys
import time


def process_identity(pid):
    # Python's Windows os.kill(pid, 0) can terminate the process.
    if sys.platform == "win32":
        import ctypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return None if ctypes.get_last_error() == 87 else "unknown"
        try:
            created, exited, kernel_time, user_time = (ctypes.c_uint64() for _ in range(4))
            if not kernel.GetProcessTimes(ctypes.c_void_p(handle), ctypes.byref(created),
                                          ctypes.byref(exited), ctypes.byref(kernel_time),
                                          ctypes.byref(user_time)):
                return "unknown"
            return None if exited.value else str(created.value)
        finally:
            kernel.CloseHandle(ctypes.c_void_p(handle))
    try:
        result = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(pid)],
            capture_output=True, text=True, check=False, timeout=3,
            env={**os.environ, "LC_ALL": "C"},
        )
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        pass
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return None
    except PermissionError:
        pass
    # A suspended or inaccessible live process must retain its claim.
    return "unknown"


def transact(db, request):
    action = request["action"]
    if action == "acknowledged":
        return bool(db.execute("SELECT 1 FROM claims WHERE directory = ? AND kind = 'active' AND target = ?",
                               (request["directory"], request["target"])).fetchone())
    owner = request["owner"]
    if action == "restart":
        # An accepted workspace switch already reserves the new roots. Only
        # retain the old roots when there was no outgoing switch.
        db.execute("DELETE FROM claims WHERE owner = ? AND kind = 'active' AND EXISTS "
                   "(SELECT 1 FROM claims WHERE owner = ? AND kind = 'pending' AND token != '')",
                   (owner, owner))
        db.execute("UPDATE claims SET kind = 'pending', expires = ? "
                   "WHERE owner = ? AND kind = 'active'", (time.time() + 30, owner))
        return None
    if action == "dispatch":
        cursor = db.execute("UPDATE claims SET kind = 'pending', expires = ? "
                            "WHERE owner = ? AND token = ? AND kind = 'preparing'",
                            (time.time() + 120, owner, request["token"]))
        if not cursor.rowcount:
            raise RuntimeError("The worktree opening reservation was lost.")
        return None
    if action in ("release", "cancel"):
        db.execute("DELETE FROM claims WHERE owner = ? AND (? = 'release' AND kind IN ('active', 'maintenance') "
                   "OR ? = 'cancel' AND kind IN ('preparing', 'pending') AND token = ?)",
                   (owner, action, action, request.get("token")))
        return None

    now = time.time()
    db.execute("DELETE FROM claims WHERE kind = 'pending' AND expires <= ?", (now,))
    claims = []
    identity = process_identity(request["pid"])
    if identity is None:
        raise RuntimeError("The requesting extension host exited.")

    identities = {request["pid"]: identity}
    incoming = set()
    if action == "activate":
        requested = {checkout["directory"] for checkout in request["checkouts"]}
        by_token = {}
        for directory, peer, token in db.execute(
            "SELECT directory, owner, token FROM claims WHERE kind = 'pending' AND target = ? AND token != ''",
            (request["target"],),
        ):
            by_token.setdefault((peer, token), set()).add(directory)
        incoming = {claim for claim, directories in by_token.items() if directories <= requested}
    handoff_owners = {peer for peer, _ in incoming}
    for checkout in request["checkouts"]:
        root, git_dir = checkout["root"], checkout["directory"]
        stat = os.stat(git_dir)
        # Node exposes the low 32 bits of the volume serial on Windows.
        identity_parts = [stat.st_dev, stat.st_ino]
        if sys.platform == "win32":
            identity_parts = [stat.st_dev & 0xffffffff, str(stat.st_ino)]
        if identity_parts != checkout["identity"] or not os.path.isdir(root):
            raise RuntimeError("The checkout changed during ownership acquisition.")
        # Read HEAD inside the transaction so an in-place Sweetiebot checkout
        # protected by a maintenance claim cannot race the main exception.
        with open(os.path.join(git_dir, "HEAD"), encoding="utf-8", errors="replace") as head:
            shared = head.read().strip() == "ref: refs/heads/main"

        rows = db.execute("SELECT owner, pid, birth, kind, target, token FROM claims WHERE directory = ?",
                          (git_dir,)).fetchall()
        for peer, pid, birth, kind, target, token in rows:
            if kind != "pending":
                if pid not in identities:
                    identities[pid] = process_identity(pid)
                current = identities[pid]
                if current is None or (current != "unknown" and birth != "unknown" and current != birth):
                    db.execute("DELETE FROM claims WHERE directory = ? AND owner = ? AND token = ?",
                               (git_dir, peer, token))
                    continue
                if kind == "active" and peer in handoff_owners:
                    continue
                if peer == owner and (kind == "active" and action != "maintenance"
                                      or kind == "preparing" and action == "activate"):
                    continue
            elif action == "activate" and target == request["target"]:
                if not token or (peer, token) in incoming or peer == owner:
                    continue

            if action == "maintenance" and kind == "active" and peer == request.get("allowOwner"):
                continue
            if not shared or action == "maintenance" or kind == "maintenance":
                return root
        claims.append((git_dir, owner, request["pid"], identity,
                       {"activate": "active", "reserve": "preparing", "maintenance": "maintenance"}[action],
                       request.get("target"), request.get("token", ""), 0))

    if action == "activate":
        db.executemany("DELETE FROM claims WHERE owner = ? AND kind = 'active'",
                       [(peer,) for peer in handoff_owners | {owner}])
        for git_dir, *_ in claims:
            db.execute("DELETE FROM claims WHERE directory = ? AND kind = 'pending' "
                       "AND target = ? AND token = ''", (git_dir, request["target"]))
        db.executemany("DELETE FROM claims WHERE owner = ? AND token = ? AND kind = 'pending'", incoming)
    db.executemany("INSERT INTO claims VALUES (?, ?, ?, ?, ?, ?, ?, ?)", claims)
    return None


def main():
    os.umask(0o077)
    file = sys.argv[1]
    os.makedirs(os.path.dirname(file), mode=0o700, exist_ok=True)
    request = json.load(sys.stdin)
    with sqlite3.connect(file, timeout=10, isolation_level=None) as db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS claims (
            directory TEXT, owner TEXT, pid INTEGER, birth TEXT, kind TEXT,
            target TEXT, token TEXT, expires REAL, PRIMARY KEY (directory, owner, token)
        )""")
        result = transact(db, request)
        db.execute("COMMIT")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
