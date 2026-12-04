"""Serialize admission and maintenance across local VS Code extension hosts."""

import json
import os
import sqlite3
import subprocess
import sys
import time


def process_identity(pid):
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
    action, owner = request["action"], request["owner"]
    if action in ("release", "cancel"):
        db.execute("DELETE FROM claims WHERE owner = ? AND (? = 'release' AND kind != 'pending' "
                   "OR ? = 'cancel' AND kind = 'pending' AND token = ?)",
                   (owner, action, action, request.get("token")))
        return None

    now = time.time()
    db.execute("DELETE FROM claims WHERE kind = 'pending' AND expires <= ?", (now,))
    claims = []
    identity = None
    if action != "reserve":
        identity = process_identity(request["pid"])
        if identity is None:
            raise RuntimeError("The requesting extension host exited.")

    for checkout in request["checkouts"]:
        root, git_dir = checkout["root"], checkout["directory"]
        stat = os.stat(git_dir)
        if [stat.st_dev, stat.st_ino] != checkout["identity"] or not os.path.isdir(root):
            raise RuntimeError("The checkout changed during ownership acquisition.")
        # Read HEAD inside the transaction so an in-place Sweetiebot checkout
        # protected by a maintenance claim cannot race the main exception.
        with open(os.path.join(git_dir, "HEAD"), encoding="utf-8", errors="replace") as head:
            shared = head.read().strip() == "ref: refs/heads/main"

        rows = db.execute("SELECT owner, pid, birth, kind, target, token FROM claims WHERE directory = ?",
                          (git_dir,)).fetchall()
        for peer, pid, birth, kind, target, token in rows:
            if kind != "pending":
                current = process_identity(pid)
                if current is None or (current != "unknown" and birth != "unknown" and current != birth):
                    db.execute("DELETE FROM claims WHERE directory = ? AND owner = ? AND token = ?",
                               (git_dir, peer, token))
                    continue
                if peer == owner and kind == "active" and action != "maintenance":
                    continue
            elif action == "activate" and target == request["target"]:
                # Redeem only the reservation scoped to the exact destination
                # workspace. Competing redeemers still serialize here.
                continue

            if action == "maintenance" and kind == "active" and peer == request.get("allowOwner"):
                continue
            if not shared or action == "maintenance" or kind == "maintenance":
                return root
        claims.append((git_dir, owner, request["pid"], identity,
                       {"activate": "active", "reserve": "pending", "maintenance": "maintenance"}[action],
                       request.get("target"), request.get("token", ""),
                       now + request.get("lifetime", 120)))

    if action == "activate":
        db.execute("DELETE FROM claims WHERE owner = ? AND kind = 'active'", (owner,))
        for git_dir, *_ in claims:
            db.execute("DELETE FROM claims WHERE directory = ? AND kind = 'pending' AND target = ?",
                       (git_dir, request["target"]))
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
