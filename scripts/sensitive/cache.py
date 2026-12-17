"""Private, bounded cache for redacted sensitive-content evidence."""

from contextlib import contextmanager
from dataclasses import asdict, replace
import fcntl
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import time

from importaliases import script_directory, source_path
from sensitive_scan import MAX_BYTES, Finding, Location, Report

MAX_ENTRY_BYTES = 512 * 1024
MAX_CACHE_BYTES = 32 * 1024 * 1024
MAX_ENTRIES = 8192
TTL = 24 * 60 * 60
LOCK_TIMEOUT = 300
LOCK_BUCKETS = 256
ENGINE_FILES = ('sensitive-cache.py', 'sensitive-scan.py', 'sensitive-policy.py', 'sensitive-context.py',
                'sensitive-media.py', 'sensitive-media.swift', 'sensitive-commit-scan.py', 'push-protection.py',
                'sensitive-local.py', 'bip39-english.json')


def key_for(*values):
    return hashlib.sha256(json.dumps(values, ensure_ascii=True, separators=(',', ':')).encode()).hexdigest()


def object_fingerprint(oid, data):
    return oid + b':' + hashlib.sha256(data).hexdigest().encode('ascii')


def path_fingerprint(path):
    return b'path-' + hashlib.sha256(path).hexdigest().encode('ascii')


@lru_cache(maxsize=1)
def engine_revision():
    root = script_directory(__file__)
    files = tuple(hashlib.sha256(source_path(root, name).read_bytes()).hexdigest() for name in ENGINE_FILES)
    return key_for(os.uname().sysname, os.uname().release, *files)


def evidence_rows(report):
    return [asdict(finding) for finding in report.findings]


def evidence_report(rows, source):
    return Report([Finding(row['rule'], row['category'], row['confidence'],
                           Location(**{**row['location'], 'source': source}), row['origin']) for row in rows])


class ScanCache:
    def __init__(self, root, *, refresh=False):
        self.root = Path(root) if root is not None else None
        self.refresh = refresh
        self.db = None
        self.revision = None
        self.writes = 0

    def __enter__(self):
        if self.root is None:
            return self
        try:
            revision = engine_revision()
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
            info = self.root.lstat()
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or
                    stat.S_IMODE(info.st_mode) & 0o077):
                return self
            filename = self.root / 'evidence.sqlite'
            descriptor = os.open(filename, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
            with os.fdopen(descriptor, 'rb') as file:
                info = os.fstat(file.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    return self
            self.db = sqlite3.connect(filename, timeout=2)
            self.db.execute('PRAGMA journal_mode=WAL')
            self.db.execute('PRAGMA journal_size_limit=2097152')
            page_size = self.db.execute('PRAGMA page_size').fetchone()[0]
            self.db.execute(f'PRAGMA max_page_count={MAX_CACHE_BYTES // page_size}')
            self.db.execute('''CREATE TABLE IF NOT EXISTS evidence
                (key TEXT PRIMARY KEY, updated INTEGER NOT NULL, payload TEXT NOT NULL)''')
            self.db.execute('CREATE INDEX IF NOT EXISTS evidence_expiry ON evidence(updated)')
            self.revision = revision
        except (OSError, sqlite3.Error):
            self.__exit__()
        return self

    def __exit__(self, *_):
        if self.db is not None:
            self.db.close()
            self.db = None

    def read(self, key):
        try:
            row = self.db.execute('SELECT payload FROM evidence WHERE key = ? AND updated > ?',
                                  (key, int(time.time()) - TTL)).fetchone()
            return json.loads(row[0]) if row else None
        except (sqlite3.Error, ValueError):
            return None

    def discard(self, key):
        try:
            with self.db:
                self.db.execute('DELETE FROM evidence WHERE key = ?', (key,))
        except sqlite3.Error:
            pass

    def write(self, key, value):
        if value is None:
            return
        payload = json.dumps(value, ensure_ascii=True, separators=(',', ':'))
        if len(payload) > MAX_ENTRY_BYTES:
            return
        try:
            with self.db:
                now = int(time.time())
                self.db.execute('INSERT OR REPLACE INTO evidence VALUES (?, ?, ?)', (key, now, payload))
                self.writes += 1
                if self.writes % 64 != 1:
                    return
                self.db.execute('DELETE FROM evidence WHERE updated <= ?', (now - TTL,))
                # Reclaim in batches to keep ordinary writes inexpensive once the cache fills.
                self.db.execute('''DELETE FROM evidence WHERE key IN (
                    SELECT key FROM evidence ORDER BY updated DESC, rowid DESC LIMIT -1 OFFSET ?)
                    AND (SELECT COUNT(*) FROM evidence) > ?''', (MAX_ENTRIES - 256, MAX_ENTRIES))
        except sqlite3.Error as error:
            if getattr(error, 'sqlite_errorcode', None) == sqlite3.SQLITE_FULL:
                try:
                    with self.db:
                        self.db.execute('''DELETE FROM evidence WHERE key IN (
                            SELECT key FROM evidence ORDER BY updated, rowid LIMIT 256)''')
                except sqlite3.Error:
                    pass

    @contextmanager
    def lock(self, lane, key):
        try:
            bucket = int(key[:4], 16) % LOCK_BUCKETS
            descriptor = os.open(self.root / f'{lane}-{bucket:03}.lock',
                                 os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        except OSError:
            yield False
            return
        with os.fdopen(descriptor, 'rb') as handle:
            deadline = time.monotonic() + LOCK_TIMEOUT
            while True:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        yield False
                        return
                    time.sleep(0.05)
                except OSError:
                    yield False
                    return
            yield True

    def reuse(self, lane, inputs, compute, save=lambda value: value):
        """Read shared evidence, or let one process compute and publish it."""
        if self.db is None:
            return compute()
        key = key_for(self.revision, lane, inputs)
        if not self.refresh:
            result = self.read(key)
            if result is not None:
                return result
        with self.lock(lane, key) as acquired:
            if not acquired:
                return compute()
            result = None if self.refresh else self.read(key)
            if result is not None:
                return result
            if self.refresh:
                self.discard(key)
            result = compute()
            self.write(key, save(result))
            return result

    def reuse_plan(self, lane, inputs, compute, models, endpoint):
        if self.db is None:
            return compute()
        from sensitive_context import ContextUnavailable, LocalOllama

        identities = []
        if any(models):
            try:
                client = LocalOllama(endpoint)
                for model, capability in zip(models, ('completion', 'vision')):
                    if model:
                        reference = client.verified_model(model, capability)
                        digest = client.model_digest(reference)
                        if not digest:
                            break
                        identities.append((client.endpoint, reference, digest))
            except (ContextUnavailable, OSError, ValueError, TypeError):
                identities.clear()
            if len(identities) != sum(map(bool, models)):
                return compute()

        def complete(result):
            if result['issues']:
                return None
            for index, (_, reference, digest) in enumerate(identities):
                if client.model_digest(reference, refresh=index == 0) != digest:
                    return None
            return result

        return self.reuse(lane, (inputs, identities), compute, save=complete)


class ObjectScanner:
    """Reuse deterministic evidence by immutable object ID and effective rules."""

    def __init__(self, scanner, policy, cache):
        self.scanner = scanner
        self.cache = cache
        self.signature = key_for(policy.credentials, policy.pii, policy.strict_public,
                                 sorted(policy.public_emails), sorted(policy.contributor_identities),
                                 [(rule.id, rule.pattern.pattern, rule.pattern.flags, rule.category, rule.confidence,
                                   rule.group, rule.minimum_entropy) for rule in scanner.rules])

    def scan(self, data, source, oid=None, *, max_bytes=MAX_BYTES):
        options = {} if max_bytes == MAX_BYTES else {'max_bytes': max_bytes}
        if oid is None or self.cache.db is None:
            return self.scanner.scan(data, source, **options)
        result = self.cache.reuse('object', (self.signature, oid.decode('ascii'), options),
                                  lambda: self._scan(data, options),
                                  save=lambda value: value if not value['issues'] else None)
        report = evidence_report(result['findings'], source)
        report.issues.update(result['issues'])
        return report

    def scan_path(self, path, source):
        return self.scan(path, source, path_fingerprint(path))

    def _scan(self, data, options):
        report = self.scanner.scan(data, 0, **options)
        return {'findings': evidence_rows(report), 'issues': sorted(report.issues)}
