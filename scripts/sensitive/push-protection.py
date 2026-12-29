"""Fail-closed publication gate for Sweetiebot Git transports."""

from __future__ import annotations

from collections import defaultdict
from contextlib import contextmanager, nullcontext
from dataclasses import asdict, replace
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import shlex
import shutil
import subprocess
import sys
import time
import tempfile
import unicodedata

_script_dir = Path(__file__).resolve().parent
if _script_dir.name == 'sensitive' and (_script_dir.parent / 'importaliases.py').is_file():
    _script_dir = _script_dir.parent
sys.path.insert(0, str(_script_dir))
import importaliases
importaliases.install()
import file_lock as fcntl

from sensitive_commit_scan import SAFE_ENV, read_rules, scan_gitleaks
from platform_paths import pipe_readable, background_process_options
from sensitive_cache import ObjectScanner, ScanCache, object_fingerprint
from sensitive_context import classify
from sensitive_media import MEDIA_BYTES, media_kind, scan_media, scan_visuals
from sensitive_scan import Finding, Location, MAX_BYTES, MAX_FINDINGS, Report, binary_key, source_text, text_content
from sensitive_policy import configured_policy, destination_scopes


BLOCK_PREFIX = 'Sweetiebot sensitive content protection blocked publication'
HOOK_HEADER = '#!/bin/sh\n# Sweetiebot managed push protection\n'
MAX_OBJECTS = 16000
MAX_BYTES_TOTAL = 40 * 1024 * 1024
MAX_UPDATES = 256
MAX_PATH_OUTPUT = 8 * 1024 * 1024
MAX_PATH_RECORDS = 24000
REVIEW_NAME = "sweetiebot-push-review.json"
REVIEW_TTL = 15 * 60
REVIEW_ID = re.compile(r"[0-9a-f]{64}\Z")
REVIEW_ATTEMPT = re.compile(r"[0-9a-f]{32}\Z")
OID = re.compile(rb'(?:[0-9a-f]{40}|[0-9a-f]{64})\Z')
IDENTITY = re.compile(rb'^(?:author|committer|tagger) [^<>\n]* <[^<>\n]+> \d+ [+-]\d{4}$')
ATTRIBUTION_TRAILER = re.compile(rb'^(?i:co-authored-by|signed-off-by): [^<>\n]* <[^<>\n]+>$')
GIT_TRAILER = re.compile(rb'^[a-zA-Z][a-zA-Z0-9-]*: .+$')
# Exact synthetic test vectors from tests/commits/sensitive-scan.py. A new blob
# must be reviewed before it can be added, regardless of its path or comments.
SELF_TEST_SCOPES = destination_scopes('https://github.com/pony-factor/sweetiebot-SCM.git')
SELF_TEST_BLOBS = frozenset({b'8fad661fc081f3fcfc61502613fb2be00cf11f47'})
FIXTURE_HEADER = re.compile(rb'(?:\xef\xbb\xbf)?(?:\#![^\r\n]*\r?\n)?'
                            rb'(?:(?:\#|//|--)[ \t]*sweetiebot/artificial-stable'
                            rb'|/\*[ \t]*sweetiebot/artificial-stable[ \t]*\*/'
                            rb'|<!--[ \t]*sweetiebot/artificial-stable[ \t]*-->'
                            rb'|sweetiebot/artificial-stable)[ \t]*(?:\r?\n|\Z)')


class ProtectionIncomplete(RuntimeError):
    """An error message from this module can be safely displayed."""

    def __init__(self, message, review_id=None):
        super().__init__(message)
        self.review_id = review_id


def git_read(real_git, args, env, *, input=None, timeout=15, cwd=None):
    result = subprocess.run([real_git, *args], env=env, cwd=cwd, input=input, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, check=False, timeout=timeout, **background_process_options())
    if result.returncode:
        raise ProtectionIncomplete('could not read the outgoing Git objects')
    return result.stdout


def parse_updates(payload):
    updates = []
    for line in payload.splitlines():
        fields = line.split()
        if len(fields) != 4:
            raise ProtectionIncomplete('Git returned an invalid publication plan')
        _, local, _, remote = fields
        if not OID.fullmatch(local) or not OID.fullmatch(remote) or len(local) != len(remote):
            raise ProtectionIncomplete('Git returned an invalid publication plan')
        if local != b'0' * len(local) and local != remote:
            updates.append((local, remote))
    if len(updates) > MAX_UPDATES:
        raise ProtectionIncomplete('too many refs to inspect in one push')
    return updates


def known_remote_objects(real_git, url, updates, env, local_env):
    # The old tips come from this push's negotiation. Other advertised tips
    # can reduce the scan for new branches when their graphs exist locally.
    old = [remote for _, remote in updates if remote.strip(b'0')]
    try:
        resolved = git_read(real_git, ['ls-remote', '--get-url', '--', url], env)
        advertised = (git_read(real_git, ['ls-remote', '--refs', '--', url], env, timeout=12)
                      if resolved.rstrip(b'\n') == os.fsencode(url) else b'')
    except (ProtectionIncomplete, OSError, subprocess.TimeoutExpired):
        advertised = b''  # Scan a superset when remote inventory is unavailable.
    candidates = set(old)
    size = len(updates[0][0])
    for line in advertised.splitlines():
        oid, separator, ref = line.partition(b'\t')
        if separator and len(oid) == size and OID.fullmatch(oid) and ref.startswith(b'refs/'):
            candidates.add(oid)
    if not candidates or len(candidates) > MAX_OBJECTS:
        return ()
    present = git_read(real_git, ['cat-file', '--batch-check'], local_env,
                       input=b'\n'.join(sorted(candidates)) + b'\n')
    return tuple(line.split()[0] for line in present.splitlines() if len(line.split()) == 3)


def outgoing_inventory(real_git, roots, exclusions, env):
    listing = b'\n'.join((*dict.fromkeys(roots), *(b'^' + sha for sha in exclusions))) + b'\n'
    objects = git_read(real_git, ['rev-list', '--objects', '--no-object-names', '--stdin'], env,
                       input=listing, timeout=30).splitlines()
    if len(objects) > MAX_OBJECTS:
        raise ProtectionIncomplete('the outgoing object count exceeds the scan limit')
    if not objects:
        return
    if any(not OID.fullmatch(sha) for sha in objects):
        raise ProtectionIncomplete('Git returned an invalid object inventory')
    inventory = git_read(real_git, ['cat-file', '--batch-check'], env,
                         input=b'\n'.join(objects) + b'\n').splitlines()
    if len(objects) != len(inventory):
        raise ProtectionIncomplete('the outgoing object inventory is incomplete')
    for oid, record in zip(objects, inventory):
        fields = record.split()
        if len(fields) != 3 or fields[0] != oid or fields[1] not in (b'commit', b'tag', b'tree', b'blob'):
            raise ProtectionIncomplete('an outgoing Git object is missing or unsupported')
        yield oid, fields[1], int(fields[2])


def outgoing_objects(real_git, inventory, env):
    if any(size > MEDIA_BYTES for _, kind, size in inventory if kind != b'blob'):
        raise ProtectionIncomplete('an outgoing object exceeds the per-object scan limit')
    if sum(size for _, _, size in inventory) > MAX_BYTES_TOTAL:
        raise ProtectionIncomplete('the outgoing object data exceeds the scan limit')
    objects = [oid for oid, _, _ in inventory]
    stream = BytesIO(git_read(real_git, ['cat-file', '--batch'], env, input=b'\n'.join(objects) + b'\n'))
    for oid, kind, size in inventory:
        if stream.readline().split() != [oid, kind, str(size).encode('ascii')]:
            raise ProtectionIncomplete('the outgoing Git object data is incomplete')
        data = stream.read(size)
        if len(data) != size or stream.read(1) != b'\n':
            raise ProtectionIncomplete('the outgoing Git object data is incomplete')
        yield oid, kind, data


def git_paths(real_git, args, env, revisions=()):
    """Bound the expansion of compact trees containing many repeated subtrees."""
    with tempfile.TemporaryFile() as input:
        input.write(b''.join(oid + b'\n' for oid in revisions))
        input.seek(0)
        with subprocess.Popen([real_git, *args], env=env, stdin=input, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, **background_process_options()) as process, (
                                  nullcontext() if os.name == "nt" else selectors.DefaultSelector()) as selector:
            if selector is not None:
                selector.register(process.stdout, selectors.EVENT_READ)
            deadline = time.monotonic() + 30
            output = bytearray()
            try:
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or (selector is not None and not selector.select(remaining)):
                        raise ProtectionIncomplete('the outgoing path scan timed out')
                    if selector is None and not pipe_readable(process.stdout.fileno()):
                        time.sleep(min(0.01, remaining))
                        continue
                    block = os.read(process.stdout.fileno(), 65536)
                    if not block:
                        break
                    output.extend(block)
                    if len(output) > MAX_PATH_OUTPUT:
                        raise ProtectionIncomplete('the outgoing path scan exceeds the output limit')
                if process.wait(timeout=max(0.1, deadline - time.monotonic())):
                    raise ProtectionIncomplete('could not read the outgoing Git paths')
            finally:
                if process.poll() is None:
                    process.kill()
    if output and not output.endswith(b'\0'):
        raise ProtectionIncomplete('Git returned an incomplete path inventory')
    return bytes(output).split(b'\0')[:-1]


def outgoing_paths(real_git, roots, objects, env):
    commits = [oid for oid, (kind, _) in objects.items() if kind == b'commit']
    if commits:
        entries = iter(git_paths(real_git, ['diff-tree', '--stdin', '--root', '-r', '-t', '--raw',
                           '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv',
                           '--no-color', '--no-relative', '--diff-filter=AMT',
                           '--diff-merges=first-parent', '-z'], env, commits))
        revision = None
        for entry in entries:
            if OID.fullmatch(entry):
                revision = entry
                continue
            fields = entry.split()
            name = next(entries, None)
            if not revision or not entry.startswith(b':') or len(fields) != 5 or not name:
                raise ProtectionIncomplete('Git returned an invalid outgoing path')
            yield revision, fields[1], fields[3], name
    tag_roots = [oid for oid in roots if objects.get(oid, (None,))[0] == b'tag']
    peeled = (git_read(real_git, ['rev-parse', *(oid.decode('ascii') + '^{}' for oid in tag_roots)], env).splitlines()
              if tag_roots else [])
    if len(peeled) != len(tag_roots) or any(not OID.fullmatch(oid) for oid in peeled):
        raise ProtectionIncomplete('Git returned an invalid publication root')
    for tree in dict.fromkeys((*roots, *peeled)):
        if objects.get(tree, (None,))[0] != b'tree':
            continue
        for entry in git_paths(real_git, ['ls-tree', '-r', '-t', '-z', '--full-tree', tree.decode('ascii')], env):
            header, separator, name = entry.partition(b'\t')
            fields = header.split()
            if not separator or not name or len(fields) != 3:
                raise ProtectionIncomplete('Git returned an invalid outgoing tree path')
            yield tree, fields[0], fields[2], name


def file_policy_findings(real_git, roots, inventory, env, policy):
    objects = {oid: (kind, size) for oid, kind, size in inventory}
    paths = {}
    missing = set()
    for index, (revision, mode, oid, path) in enumerate(outgoing_paths(real_git, roots, objects, env)):
        if index >= MAX_PATH_RECORDS:
            raise ProtectionIncomplete('the outgoing path count exceeds the scan limit')
        if not OID.fullmatch(oid) or mode not in (b'040000', b'100644', b'100755', b'120000', b'160000'):
            raise ProtectionIncomplete('Git returned an invalid outgoing path object')
        directory = mode in (b'040000', b'160000')
        paths.setdefault((path, oid, directory), revision)
        if not directory and oid not in objects:
            missing.add(oid)
    if missing:
        expected = sorted(missing)
        metadata = git_read(real_git, ['cat-file', '--batch-check'], env, input=b'\n'.join(expected) + b'\n').splitlines()
        if len(metadata) != len(expected):
            raise ProtectionIncomplete('the outgoing file sizes are incomplete')
        for oid, row in zip(expected, metadata):
            fields = row.split()
            if len(fields) != 3 or fields[:2] != [oid, b'blob']:
                raise ProtectionIncomplete('an outgoing file size is unavailable')
            objects[oid] = (b'blob', int(fields[2]))

    extensions = tuple(extension.encode('ascii') for extension in policy.prohibitedExtensions)
    directories = {directory.encode('ascii') for directory in policy.prohibitedDirectories}
    rows = []
    truncated = False

    def add(rule, oid, *, path=b'', revision=b'', directory=False, actual=None, limit=None):
        nonlocal truncated
        if len(rows) == MAX_FINDINGS:
            truncated = True
            return
        row = asdict(Finding(rule, 'file-policy', 'high', Location(len(rows) + 1, 1, 1, 'path'), 'file-policy'))
        row['target'] = {'commit': revision.decode('ascii'), 'oid': oid.decode('ascii'),
                         'kind': 'directory' if directory else 'blob',
                         'pathId': hashlib.sha256(path).hexdigest() if path else ''}
        if limit is not None:
            row.update(actualBytes=actual, limitBytes=limit)
        rows.append(row)

    located_sizes = set()
    for (path, oid, directory), revision in paths.items():
        components = [component.rstrip(b' .').lower() for component in path.split(b'/')]
        if directories.intersection(components if directory else components[:-1]):
            add('prohibited-directory', oid, path=path, revision=revision, directory=directory)
        if len(path) > policy.maxPathBytes:
            add('maximum-file-path-length', oid, path=path, revision=revision, directory=directory,
                actual=len(path), limit=policy.maxPathBytes)
        if directory:
            continue
        name = components[-1]
        env_file = name.endswith(b'.env') or name.startswith(b'.env.')
        if env_file or name.endswith(extensions):
            add('prohibited-file-extension', oid, path=path, revision=revision)
        kind, size = objects[oid]
        if kind != b'blob':
            raise ProtectionIncomplete('Git returned an invalid outgoing file type')
        if size > policy.maxFileBytes:
            located_sizes.add(oid)
            add('maximum-file-size', oid, path=path, revision=revision, actual=size, limit=policy.maxFileBytes)
    for oid, kind, size in inventory:
        if kind == b'blob' and size > policy.maxFileBytes and oid not in located_sizes:
            add('maximum-file-size', oid, actual=size, limit=policy.maxFileBytes)
    return rows, ['file-policy-finding-limit'] if truncated else []


def size_findings_only(findings):
    return bool(findings) and all(row['origin'] == 'file-policy' and row['rule'] == 'maximum-file-size'
                                  for row in findings)


def tree_entries(oid, data):
    offset = 0
    oid_bytes = len(oid) // 2
    while offset < len(data):
        separator = data.find(b'\x00', offset)
        mode, space, name = data[offset:separator].partition(b' ')
        end = separator + 1 + oid_bytes
        if separator < offset or not space or not name or end > len(data):
            raise ProtectionIncomplete('an outgoing Git tree is invalid')
        yield mode, name, data[separator + 1:end].hex().encode('ascii')
        offset = end


def attribution_lines(data):
    headers, separator, message = data.partition(b'\n\n')
    attributed = {line for line, value in enumerate(headers.split(b'\n'), 1) if IDENTITY.fullmatch(value)}
    if separator:
        body, blank, trailers = message.rstrip(b'\n').rpartition(b'\n\n')
        lines = trailers.split(b'\n')
        if blank and all(GIT_TRAILER.fullmatch(value) for value in lines):
            start = headers.count(b'\n') + body.count(b'\n') + 5
            attributed.update(line for line, value in enumerate(lines, start)
                              if ATTRIBUTION_TRAILER.fullmatch(value))
    return attributed


def review_targets(objects):
    """Map objects to a relevant outgoing revision without persisting filenames."""
    by_oid = {oid: (kind, data) for oid, kind, data in objects}
    targets = {}
    path_targets = {}
    visited = set()

    def target(commit, object_id, path, kind):
        return {'commit': commit.decode('ascii'), 'oid': object_id.decode('ascii'), 'kind': kind,
                'pathId': hashlib.sha256(path).hexdigest() if path else ''}

    heads = []
    for oid, kind, data in reversed(objects):
        if kind == b'commit' and data.startswith(b'tree '):
            heads.append((oid, data.split(b'\n', 1)[0][5:]))
    heads.extend((oid, oid) for oid, kind, _ in objects if kind == b'tree')
    for commit, root_tree in heads:
        pending = [(root_tree, b'')]
        while pending:
            tree, prefix = pending.pop()
            if tree in visited or by_oid.get(tree, (None,))[0] != b'tree':
                continue
            visited.add(tree)
            for mode, name, child in tree_entries(tree, by_oid[tree][1]):
                path = prefix + name
                path_kind = 'directory' if mode in (b'40000', b'040000', b'160000') else 'path'
                path_targets[(tree, name)] = target(commit, child, path, path_kind)
                if mode in (b'40000', b'040000'):
                    pending.append((child, path + b'/'))
                elif mode != b'160000' and child in by_oid:
                    targets.setdefault(child, target(commit, child, path, 'blob'))
    return targets, path_targets


def scan_graph(objects, *, scanner, policy, endpoint, cache, targets, path_targets, fingerprints,
               fixture_blobs=(), oversized_blobs=()):
    report = Report(accept=policy.accepts)
    paths, media, documents = {}, [], []
    object_locations = {}
    path_number = len(objects)
    text_model, vision_model = policy.textModel, policy.visionModel
    for index, (oid, kind, data) in enumerate(objects, 1):
        if oid in targets:
            object_locations[index] = targets[oid]
        else:
            object_locations[index] = {'commit': oid.decode('ascii') if kind == b'commit' else '',
                                       'oid': oid.decode('ascii'), 'kind': kind.decode('ascii'), 'pathId': ''}
        if kind == b'tree':
            for mode, name, child in tree_entries(oid, data):
                path_number += 1
                path_result = scanner.scan_path(name, path_number)
                if path_result.findings:
                    object_locations[path_number] = path_targets.get((oid, name), object_locations[index])
                report.extend(path_result)
                if mode in (b'100644', b'100755', b'120000'):
                    paths.setdefault(child, []).append(name)

    for index, (oid, kind, data) in enumerate(objects, 1):
        if kind == b'tree':
            continue
        max_bytes = max(MAX_BYTES, len(data)) if oid in oversized_blobs else MAX_BYTES
        if kind == b'blob':
            if data.startswith(b'version https://git-lfs.github.com/spec/v1\n'):
                report.issues.add('unsupported-lfs')
                continue
            formats = {media_kind(name, data) for name in paths.get(oid, (b'',)) if name}
            if not formats:
                formats = {media_kind(b'', data)}
            if formats - {''}:
                for media_type in sorted(kind for kind in formats if kind and policy.scans_media(kind)):
                    media.append((index, media_type, data, fingerprints[oid]))
                if '' not in formats and not binary_key(data) and (text_content(data) is None or len(data) > max_bytes):
                    continue
        result = scanner.scan(data, index, fingerprints[oid], max_bytes=max_bytes)
        if kind == b'blob' and oid in fixture_blobs:
            result.findings[:] = [finding for finding in result.findings if finding.rule.startswith('custom.')]
        if kind in (b'commit', b'tag') and not policy.strict_public:
            attributed = attribution_lines(data)
            result.findings[:] = [finding for finding in result.findings
                                  if finding.rule != 'private-email' or finding.location.line not in attributed]
        report.extend(result)
        if text_model:
            text = text_content(data)
            if text:
                if kind in (b'commit', b'tag'):
                    text = text.partition('\n\n')[2]
                if text.strip():
                    documents.append((index, text))

    extracted, previews = scan_media(media, scanner, report, vision=bool(vision_model),
                                     contextual=bool(text_model), cache=cache, evidence=scanner.cache)
    if (text_model and (documents or extracted)) or (vision_model and previews):
        import ai_commit as core
        recover = (lambda address: core.ollama_concurrency.recover(address, 15)
                   if core.ollama_concurrency else None)
        if text_model:
            media_locations = {path_number + i: item.location for i, item in enumerate(extracted, 1)}
            documents.extend((path_number + i, item.text) for i, item in enumerate(extracted, 1))
            findings, issues = classify(documents, text_model, endpoint, recover, evidence=scanner.cache)
            for finding in findings:
                location = media_locations.get(finding.location.source)
                report.add(replace(finding, location=replace(location, line=finding.location.line))
                           if location is not None else finding)
            report.issues.update(issues)
        if vision_model and previews:
            scan_visuals(previews, vision_model, endpoint, recover, report, evidence=scanner.cache)
    return report, object_locations


def publication_environment():
    env = {**os.environ, 'GIT_TERMINAL_PROMPT': '0'}
    return env, {**env, **SAFE_ENV, 'GIT_GRAFT_FILE': os.devnull}


def publication_policy(scopes):
    from ai_commit import git_config_string

    return configured_policy(scopes,
        text_model=git_config_string('sweetiebot.sensitive-scan-model', ''),
        vision_model=git_config_string('sweetiebot.sensitive-scan-vision-model', ''))


def assess(real_git, roots, excluded, env, scopes=(), *, refresh=False):
    from ai_commit import commit_jobs_directory, configured_ollama_endpoint, git_config_string

    inventory_rows = list(outgoing_inventory(real_git, roots, excluded, env))
    if not inventory_rows:
        # A verified empty inventory introduces no content to this destination.
        # Detector and policy configuration is only needed for outgoing objects.
        return {'inventory': hashlib.sha256(b'').hexdigest(), 'findings': [], 'issues': []}
    policy = publication_policy(scopes)
    details = {'enforcement': policy.enforcement, 'policy': policy.fingerprint}
    inventory = hashlib.sha256(b'\n'.join(sorted(oid for oid, _, _ in inventory_rows))).hexdigest()
    file_findings, file_issues = file_policy_findings(real_git, roots, inventory_rows, env, policy)
    if file_issues or (file_findings and not size_findings_only(file_findings)):
        return {'inventory': inventory, **details, 'findings': file_findings,
                'issues': file_issues, 'enforcement': 'block'}
    oversized_blobs = {oid for oid, kind, size in inventory_rows
                       if kind == b'blob' and size > policy.maxFileBytes}
    try:
        objects = list(outgoing_objects(real_git, inventory_rows, env))
    except ProtectionIncomplete as error:
        return {'inventory': inventory, **details, 'findings': file_findings,
                'issues': [str(error)], 'enforcement': 'block'}
    rules = read_rules(git_config_string('sweetiebot.sensitive-scan-rules', ''))
    binary = git_config_string('sweetiebot.sensitive-scan-gitleaks', '')
    home = commit_jobs_directory()
    endpoint = configured_ollama_endpoint()
    fingerprints = {oid: object_fingerprint(oid, data) for oid, _, data in objects}
    fixture_blobs = set()
    if tuple(scopes) == SELF_TEST_SCOPES:
        fixture_blobs.update(SELF_TEST_BLOBS.intersection(fingerprints))
    if policy.fixture_digests:
        fixture_blobs.update(oid for oid, kind, data in objects if kind == b'blob' and FIXTURE_HEADER.match(data)
                             and fingerprints[oid].partition(b':')[2] in policy.fixture_digests)
    with ScanCache(home / 'sensitive-cache', refresh=refresh) as cache:
        scanner = ObjectScanner(policy.scanner(rules), policy, cache)

        def collect():
            report, locations = scan_outgoing(roots, excluded, env, objects, scanner, policy,
                                              endpoint, home / 'media-runtime', fingerprints, binary, fixture_blobs,
                                              oversized_blobs)
            rows = []
            for finding in report.findings:
                row = asdict(finding)
                if finding.location.length is None:
                    del row['location']['length']
                row['target'] = locations.get(finding.location.source)
                rows.append(row)
            return {'findings': rows, 'issues': sorted(report.issues)}

        if binary and policy.credentials:
            evidence = collect()
        else:
            signature = [policy.fingerprint, scanner.signature, sorted(oid.decode('ascii') for oid in fixture_blobs),
                         [fingerprint.decode('ascii') for fingerprint in fingerprints.values()]]
            evidence = cache.reuse_plan('push', signature, collect, (policy.textModel, policy.visionModel), endpoint)
    if file_findings:
        # File size still blocks under audit. Mixed findings and strict policy
        # cannot use either kind of publication approval.
        details['enforcement'] = ('block' if evidence['findings'] or evidence['issues']
                                  or policy.enforcement == 'block' else 'review')
        evidence = {**evidence, 'findings': file_findings + evidence['findings']}
    return {'inventory': inventory, **evidence, **details}


def scan_outgoing(roots, excluded, env, objects, scanner, policy, endpoint, media_cache, fingerprints, binary,
                  fixture_blobs, oversized_blobs):
    from ai_commit import git_config_string

    targets, path_targets = review_targets(objects)
    report, locations = scan_graph(objects, scanner=scanner, policy=policy, endpoint=endpoint,
                                   cache=media_cache, targets=targets, path_targets=path_targets,
                                   fingerprints=fingerprints, fixture_blobs=fixture_blobs,
                                   oversized_blobs=oversized_blobs)
    if binary and policy.credentials:
        if any(oid in oversized_blobs and len(data) >= 2_000_000 for oid, _, data in objects):
            report.issues.add('gitleaks-file-size-limit')
        tree_by_commit = {oid: data.split(b'\n', 1)[0][5:] for oid, kind, data in objects
                          if kind == b'commit' and data.startswith(b'tree ')}
        trees = {}
        blobs = {oid for oid, kind, _ in objects if kind == b'blob'}
        for oid, kind, data in objects:
            if kind == b'tree':
                trees[oid] = {name: child for _, name, child in tree_entries(oid, data)}
        source_by_revision = {}
        next_source = max(locations, default=0) + 1

        def locate(commit, path):
            key = (commit, path)
            if key in source_by_revision:
                return source_by_revision[key]
            node = tree_by_commit.get(commit)
            for part in path.split(b'/'):
                node = trees.get(node, {}).get(part)
                if node is None:
                    break
            if node not in blobs:
                return 0
            source = next_source + len(source_by_revision)
            locations[source] = {'commit': commit.decode('ascii'), 'oid': node.decode('ascii'), 'kind': 'blob',
                                 'pathId': hashlib.sha256(path).hexdigest()}
            source_by_revision[key] = source
            return source

        scan_gitleaks(binary, git_config_string('sweetiebot.sensitive-scan-gitleaks-config', ''),
                      os.getcwd(), roots[0].decode('ascii'), [], env, report,
                      revisions=[oid.decode('ascii') for oid in roots]
                      + ['^' + oid.decode('ascii') for oid in excluded], locate=locate)
    return report, locations


def review_path(real_git):
    root = git_read(real_git, ['rev-parse', '--absolute-git-dir'], os.environ).strip()
    return Path(os.fsdecode(root)) / REVIEW_NAME


@contextmanager
def review_lock(path):
    fd = fcntl.open_file(path.with_suffix('.lock'), os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    with os.fdopen(fd, 'r+b') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield


def read_review(path):
    try:
        descriptor = fcntl.open_file(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
        with os.fdopen(descriptor, encoding='utf-8') as stream:
            data = stream.read(2 * 1024 * 1024 + 1)
        if len(data) <= 2 * 1024 * 1024:
            record = json.loads(data)
            if isinstance(record, dict):
                return record
    except (OSError, ValueError):
        pass
    return None


def write_review(path, record):
    handle, temporary = tempfile.mkstemp(prefix='.sweetiebot-push-review-', dir=path.parent)
    try:
        with os.fdopen(handle, 'w', encoding='utf-8') as output:
            json.dump(record, output)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def review_record(plan, roots, excluded, assessment, scopes=()):
    # Preview geometry is derived from evidence already pinned by the inventory.
    # Adding it to existing reports must not invalidate their authorization IDs.
    findings = [{**row, 'location': {key: value for key, value in row['location'].items() if key != 'length'}}
                for row in assessment['findings']]
    identity = hashlib.sha256(json.dumps([plan, {**assessment, 'findings': findings}],
                                         sort_keys=True).encode()).hexdigest()
    return {'id': identity, 'plan': plan, 'roots': [oid.decode('ascii') for oid in roots],
            'excluded': [oid.decode('ascii') for oid in excluded], 'scannedAt': int(time.time()), 'scopes': scopes,
            **assessment}


def public_review(record):
    if not record:
        return None
    return {**{key: record[key] for key in ('id', 'findings', 'issues', 'scannedAt')},
            'presentation': record.get('presentation'),
            'enforcement': record.get('enforcement', 'review')}


def checkout_identity(real_git, *, options=(), cwd=None, env=None):
    local_env = {**(os.environ if env is None else env), **SAFE_ENV, 'GIT_GRAFT_FILE': os.devnull}
    # HEAD's symbolic ref distinguishes branches pointing at the same object.
    head = git_read(real_git, [*options, 'rev-parse', '--verify', 'HEAD'], local_env, cwd=cwd).strip()
    ref = git_read(real_git, [*options, 'rev-parse', '--symbolic-full-name', 'HEAD'], local_env, cwd=cwd).rstrip(b'\n')
    return [head.decode('ascii'), destination_digest(ref)]


def destination_digest(value):
    return hashlib.sha256(os.fsencode(value)).hexdigest()


def push_urls(real_git, remote):
    _, env = publication_environment()
    return [destination_digest(os.fsdecode(url)) for url in
            git_read(real_git, ['remote', 'get-url', '--push', '--all', '--', remote], env).splitlines()]


def current_review(real_git, record):
    presentation = (record or {}).get('presentation')
    if not presentation:
        return None
    try:
        if checkout_identity(real_git) != presentation['checkout']:
            return None
        _, env = publication_environment()
        local_refs = presentation.get('localRefs', {})
        if local_refs:
            refs = git_read(real_git, ['for-each-ref', '--format=%(refname) %(objectname)'], env)
            actual = {destination_digest(ref): oid.decode('ascii') for ref, _, oid in
                      (line.partition(b' ') for line in refs.splitlines())}
            if any(actual.get(ref) != oid for ref, oid in local_refs.items()):
                return None
        remote = presentation.get('remote')
        if remote:
            remotes = git_read(real_git, ['remote'], env).splitlines()
            name = next((os.fsdecode(name) for name in remotes if destination_digest(name) == remote), None)
            if not name or presentation['destination'] not in push_urls(real_git, name):
                return None
    except (ProtectionIncomplete, OSError, subprocess.SubprocessError):
        return None
    return record


def save_scan_review(path, record):
    write_review(path, record)
    # Retain scan evidence separately from the active, consumable authorization.
    try:
        history = path.parent / 'sweetiebot-push-review-history'
        history.mkdir(mode=0o700, exist_ok=True)
        if not history.is_symlink():
            write_review(history / (record['id'] + '.json'),
                         {key: value for key, value in record.items()
                          if key not in ('authorizedUntil', 'authorizedAttempt')})
    except OSError:
        pass


def hold_review_panel(real_git, identifier, attempt, mode):
    if not REVIEW_ID.fullmatch(identifier) or not REVIEW_ATTEMPT.fullmatch(attempt) or mode not in ('auto', 'explicit'):
        return
    path = review_path(real_git)
    ui = path.with_name('sweetiebot-push-review-ui')
    ui.mkdir(mode=0o700, exist_ok=True)
    if ui.is_symlink():
        return
    fd = fcntl.open_file(ui / 'panel.lock', os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    token = attempt.encode('ascii')

    def is_active():
        record = read_review(path) or {}
        return (record.get('presentation') or {}).get('attempt') == attempt

    selector = nullcontext() if os.name == "nt" else selectors.DefaultSelector()
    with os.fdopen(fd, 'r+b') as lease, selector as host:
        if host is not None:
            host.register(sys.stdin.buffer, selectors.EVENT_READ)

        def disconnected(delay):
            if host is not None:
                return bool(host.select(delay))
            time.sleep(delay)
            return pipe_readable(sys.stdin.fileno())
        while True:
            try:
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if fcntl.pread(fd, len(token), 0) == token or disconnected(0.1) or not is_active():
                    return
        try:
            info = path.stat()
        except FileNotFoundError:
            return
        stamp = (info.st_ino, info.st_mtime_ns)
        record = current_review(real_git, read_review(path))
        if not record or record['id'] != identifier or record['presentation']['attempt'] != attempt:
            return
        fcntl.pwrite(fd, token, 0)
        # Claim before presentation. Closing a tab or losing its host never
        # refunds the automatic presentation for this publication attempt.
        try:
            marker = fcntl.open_file(ui / attempt, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            if mode == 'auto':
                return
        else:
            os.close(marker)
        print('claimed', flush=True)
        while not disconnected(0.5):
            # The report is atomically replaced when another attempt takes over.
            # Release before a second window can render the replacement.
            try:
                info = path.stat()
                updated = (info.st_ino, info.st_mtime_ns)
            except FileNotFoundError:
                return
            if updated != stamp:
                if not is_active():
                    return
                stamp = updated


def verify_outgoing(real_git, url, payload, *, expected_review=None, request_fingerprint=None, remote=None,
                    originating_checkout=None):
    updates = parse_updates(payload)
    if not updates and not expected_review:
        return
    path = review_path(real_git)
    env, local_env = publication_environment()
    plan_bytes = os.fsencode(url) + b'\x00' + payload
    if request_fingerprint:
        plan_bytes += b'\x00' + request_fingerprint.encode('ascii')
    plan = hashlib.sha256(plan_bytes).hexdigest()
    scopes = destination_scopes(url)
    roots = tuple(local for local, _ in updates)
    checkout = originating_checkout
    if checkout is None:
        try:
            checkout = checkout_identity(real_git)
        except (ProtectionIncomplete, OSError, subprocess.SubprocessError):
            checkout = None
    excluded = ()
    try:
        if not updates:
            raise ProtectionIncomplete('the authorized review no longer matches this push')
        shallow = git_read(real_git, ['rev-parse', '--is-shallow-repository'], local_env).strip()
        if shallow != b'false':
            raise ProtectionIncomplete('a shallow or unverifiable repository cannot provide complete history')
        excluded = known_remote_objects(real_git, url, updates, env, local_env)
        result = assess(real_git, roots, excluded, local_env, scopes)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        issue = str(error) if isinstance(error, ProtectionIncomplete) else 'required scanning could not complete'
        result = {'inventory': '', 'findings': [], 'issues': [issue]}

    record = review_record(plan, roots, excluded, result, scopes)
    background = os.environ.get('SWEETIEBOT_BACKGROUND_PUSH_ATTEMPT', '')
    native = os.environ.get('SWEETIEBOT_NATIVE_PUSH_ATTEMPT', '')
    attempt = next((value for value in (background, native) if REVIEW_ATTEMPT.fullmatch(value)), None)
    if checkout:
        transfers = [fields for line in payload.splitlines()
                     if len(fields := line.split()) == 4 and fields[1] != fields[3] and fields[1].strip(b'0')]
        record['presentation'] = {
            'attempt': attempt or secrets.token_hex(16), 'checkout': checkout,
            'background': bool(REVIEW_ATTEMPT.fullmatch(background)), 'destination': destination_digest(url),
            'refs': [destination_digest(fields[2]) for fields in transfers],
            'localRefs': {destination_digest(ref): oid.decode('ascii') for ref, oid, _, _ in transfers
                          if ref.startswith(b'refs/') and destination_digest(ref) != checkout[1]}
        }
        # Git passes the URL as the remote argument for an explicit URL push.
        if remote and remote != url:
            try:
                if record['presentation']['destination'] in push_urls(real_git, remote):
                    record['presentation']['remote'] = destination_digest(remote)
            except (ProtectionIncomplete, OSError, subprocess.SubprocessError):
                pass
    with review_lock(path):
        previous = read_review(path)
        size_only = size_findings_only(result['findings'])
        authorized = (result.get('enforcement') == 'review' and result['findings'] and not result['issues']
                      and (not size_only or expected_review == record['id'])
                      and previous and previous.get('id') == record['id']
                      and (not previous.get('authorizedAttempt') or
                           (previous['authorizedAttempt'] == attempt and expected_review == record['id']
                            and current_review(real_git, previous) and checkout == previous['presentation']['checkout']))
                      and previous.get('authorizedUntil', 0) > time.time())
        if expected_review and (expected_review != record['id'] or not authorized):
            old_scope = (previous or {}).get('presentation') or {}
            this_scope = record.get('presentation') or {}
            same_attempt = bool(attempt and old_scope.get('attempt') == attempt and
                                old_scope.get('checkout', [])[1:] == this_scope.get('checkout', [])[1:] and
                                this_scope.get('checkout') and all(old_scope.get(key) == this_scope.get(key) for key in
                                    ('attempt', 'background', 'destination', 'remote', 'refs')))
            shown_review = None
            if previous and previous.get('id') == expected_review:
                if same_attempt and (result['findings'] or result['issues']):
                    # Keep this invocation blocked, but let the owning checkout
                    # review the exact new scan. New records carry no approval.
                    save_scan_review(path, record)
                    shown_review = record['id']
                elif expected_review != record['id'] and size_findings_only(previous['findings']):
                    save_scan_review(path, record)
            detail = 'open Review Sensitive Push to review the current publication' if shown_review else 'retry to scan the current publication'
            raise ProtectionIncomplete('the authorized review no longer matches this push; ' + detail,
                                       shown_review)
        if not result['findings'] and not result['issues']:
            if previous and previous.get('plan') == plan:
                path.unlink(missing_ok=True)
            return
        if authorized:
            path.unlink(missing_ok=True)  # Consume before Git can send objects.
            return
        save_scan_review(path, record)
    if result['issues']:
        raise ProtectionIncomplete('required scanning could not complete (' + ', '.join(result['issues']) + ')',
                                   record['id'])
    if result['enforcement'] == 'audit':
        return
    file_findings = [finding for finding in result['findings'] if finding['origin'] == 'file-policy']
    sensitive_count = len(result['findings']) - len(file_findings)
    messages = []
    if file_findings:
        label = 'file-size policy' if size_findings_only(file_findings) else 'file policy'
        messages.append(f'{len(file_findings)} {label} violation(s) in outgoing Git history')
    if sensitive_count:
        messages.append(f'{sensitive_count} sensitive-content finding(s) in outgoing Git objects')
    raise ProtectionIncomplete(' and '.join(messages), record['id'])


def review_action(real_git, action, identifier, attempt=None):
    if not REVIEW_ID.fullmatch(identifier):
        raise ProtectionIncomplete('the review no longer matches this push')
    path = review_path(real_git)
    with review_lock(path):
        record = read_review(path)
        if attempt is not None and (not current_review(real_git, record)
                                    or record['presentation']['attempt'] != attempt):
            raise ProtectionIncomplete('the publication attempt is no longer current')
        if not record or record.get('id') != identifier:
            raise ProtectionIncomplete('the review no longer matches this push')
        if action == 'authorize':
            if record.get('enforcement', 'review') != 'review' or record['issues'] or not record['findings']:
                raise ProtectionIncomplete('only complete scans with findings can be authorized')
            record['authorizedUntil'] = int(time.time()) + REVIEW_TTL
            if attempt is not None:
                record['authorizedAttempt'] = attempt
            write_review(path, record)
            return public_review(record)

    _, env = publication_environment()
    roots = tuple(value.encode('ascii') for value in record['roots'])
    excluded = tuple(value.encode('ascii') for value in record['excluded'])
    scopes = record.get('scopes', ())
    try:
        if git_read(real_git, ['rev-parse', '--is-shallow-repository'], env).strip() != b'false':
            raise ProtectionIncomplete('a shallow or unverifiable repository cannot provide complete history')
        result = assess(real_git, roots, excluded, env, scopes, refresh=True)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        issue = str(error) if isinstance(error, ProtectionIncomplete) else 'required scanning could not complete'
        result = {'inventory': '', 'findings': [], 'issues': [issue]}
    updated = review_record(record['plan'], roots, excluded, result, scopes)
    if 'presentation' in record:
        updated['presentation'] = record['presentation']
    with review_lock(path):
        current = read_review(path)
        if not current or current.get('id') != identifier or (attempt is not None and
                (not current_review(real_git, current) or current['presentation']['attempt'] != attempt)):
            raise ProtectionIncomplete('the review no longer matches this push')
        save_scan_review(path, updated)
    return public_review(updated)


def matching_review(real_git, identifier):
    record = read_review(review_path(real_git))
    if not REVIEW_ID.fullmatch(identifier) or not record or record['id'] != identifier:
        raise ProtectionIncomplete('the review no longer matches this push')
    return record


def review_paths(real_git, env, targets):
    wanted = defaultdict(set)
    for target in targets:
        if target and target.get('pathId') and OID.fullmatch(target['commit'].encode('ascii')):
            wanted[target['commit']].add((target['oid'], target['pathId']))

    paths = {}
    for revision, entries in wanted.items():
        try:
            tree = git_paths(real_git, ['ls-tree', '-r', '-t', '-z', '--full-tree', revision], env)
        except (ProtectionIncomplete, OSError, subprocess.SubprocessError):
            continue
        oids = {oid.encode('ascii') for oid, _ in entries}
        for entry in tree:
            header, separator, name = entry.partition(b'\t')
            fields = header.split()
            if not separator or len(fields) != 3 or fields[2] not in oids:
                continue
            key = (fields[2].decode('ascii'), hashlib.sha256(name).hexdigest())
            if key in entries:
                paths[(revision, *key)] = os.fsdecode(name)
                entries.remove(key)
                if not entries:
                    break
    return paths


def review_path_key(target):
    return target['commit'], target['oid'], target['pathId']


def navigate_review(real_git, identifier, index):
    record = matching_review(real_git, identifier)
    if not 0 <= index < len(record['findings']):
        raise ProtectionIncomplete('the review no longer matches this push')
    target = record['findings'][index]['target']
    if not target or not target['pathId']:
        return target
    _, env = publication_environment()
    name = review_paths(real_git, env, [target]).get(review_path_key(target))
    return {**target, 'path': name} if name is not None else target


def review_source_kind(finding):
    target = finding.get('target') or {}
    encoding = finding['location'].get('encoding', 'plain')
    if 'metadata' in encoding:
        return 'metadata'
    if any(signal in encoding for signal in ('vision', 'ocr', 'barcode', 'pdf', 'document-text', 'embedded')):
        return 'media'
    if finding['origin'] == 'file-policy' or 'path' in encoding or target.get('kind') in ('directory', 'path'):
        return 'path'
    if finding['rule'] == 'binary-private-key' and encoding == 'plain':
        return 'binary'
    if target.get('kind') not in ('blob', 'commit', 'tag'):
        return 'snapshot'
    return None


def review_source_span(line, location):
    length = location.get('length')
    column = location.get('column')
    if type(length) is not int or length <= 0 or type(column) is not int or column <= 0:
        return None
    start = column - 1
    normalized = unicodedata.normalize('NFKC', line)
    if start >= len(normalized):
        return None
    end = min(start + length, len(normalized))
    if normalized != line:
        # Expand boundaries inside a compatibility character to include its original spelling.
        def prefix_length(index):
            return len(unicodedata.normalize('NFKC', line[:index]))

        def preceding_boundary(offset):
            low, high = 0, len(line) + 1
            while low < high:
                middle = (low + high) // 2
                if prefix_length(middle) <= offset:
                    low = middle + 1
                else:
                    high = middle
            return low - 1

        start = preceding_boundary(start)
        boundary = preceding_boundary(end)
        end = boundary if prefix_length(boundary) == end else boundary + 1
    if end <= start:
        return None
    # The webview slices JavaScript strings using UTF-16 code units.
    column = start + 1
    if not line.isascii():
        start, end = (len(line[:offset].encode('utf-16-le', errors='surrogatepass')) // 2
                      for offset in (start, end))
    return [start, end], column


def review_previews(real_git, identifier):
    """Transient local IPC for the review panel. Keep source out of review records and scan caches."""
    record = matching_review(real_git, identifier)
    _, env = publication_environment()
    findings = record['findings']
    paths = review_paths(real_git, env, [finding.get('target') for finding in findings])
    objects = defaultdict(list)
    previews, lines = [], []
    for index, finding in enumerate(findings):
        target = finding.get('target')
        reason = review_source_kind(finding)
        preview = {'reason': reason or 'snapshot'}
        if target:
            name = paths.get(review_path_key(target))
            if name is not None:
                preview['path'] = name
        previews.append(preview)
        if reason is None:
            oid = target['oid'].encode('ascii')
            if OID.fullmatch(oid):
                objects[oid].append(index)

    if not objects:
        return {'findings': previews, 'lines': lines}

    try:
        metadata = git_read(real_git, ['cat-file', '--batch-check'], env,
                            input=b'\n'.join(objects) + b'\n').splitlines()
        inventory = []
        for oid, row in zip(objects, metadata):
            fields = row.split()
            expected = findings[objects[oid][0]]['target']['kind'].encode('ascii')
            if len(fields) != 3 or fields[:2] != [oid, expected]:
                continue
            size = int(fields[2])
            if size <= MEDIA_BYTES:
                inventory.append((oid, expected, size))
            else:
                for index in objects[oid]:
                    previews[index]['reason'] = 'size'

        if inventory:
            for oid, kind, data in outgoing_objects(real_git, inventory, env):
                raw = source_text(data)
                if raw is None or binary_key(data):
                    for index in objects[oid]:
                        previews[index]['reason'] = 'binary'
                    continue
                source_lines = raw.split('\n')
                header, separator, _ = raw.partition('\n\n') if kind != b'blob' else ('', '', '')
                message_offset = header.count('\n') + 2 if separator else 0
                line_ids = {}
                for index in objects[oid]:
                    finding = findings[index]
                    location = finding['location']
                    line_number = location['line']
                    if finding['origin'] == 'contextual' and kind != b'blob':
                        if not message_offset:
                            continue
                        line_number += message_offset
                    preview = previews[index]
                    preview['reason'] = 'line'
                    if not 1 <= line_number <= len(source_lines):
                        continue
                    if line_number not in line_ids:
                        line_ids[line_number] = len(lines)
                        lines.append(source_lines[line_number - 1].removesuffix('\r'))
                    preview.update(line=line_number, lineId=line_ids[line_number])
                    span = review_source_span(lines[line_ids[line_number]], location)
                    if span is not None:
                        preview['span'], preview['column'] = span
                    del preview['reason']
    except (ProtectionIncomplete, OSError, subprocess.SubprocessError):
        pass  # Retain any filenames and previews already resolved.
    return {'findings': previews, 'lines': lines}


def protected_arguments(real_git, args, directory, env, cwd=None):
    from ai_commit import git_command_index, git_config_bool

    command = git_command_index(args)
    if not command or command[1] != 'push':
        raise ProtectionIncomplete('expected a Git push command')
    index = command[0]
    options = args[index + 1:]
    delimiter = options.index('--') if '--' in options else len(options)
    leading = options[:delimiter]
    skip = git_config_bool('sweetiebot.skip-git-hooks', False)
    # Git permits unambiguous long-option abbreviations. Strip those as
    # well as --no-verify, while preserving values of push options.
    safe = []
    pending_value = False
    recurse = None
    for option in leading:
        name, _, value = option.partition('=')
        if pending_value:
            safe.append(option)
            pending_value = False
        elif not value and (option == '-o' or (name.startswith('--') and any(
                candidate.startswith(name) for candidate in
                ('--push-option', '--receive-pack', '--exec', '--repo')) and not option.endswith('='))):
            safe.append(option)
            pending_value = True
        elif name.startswith('--no-v') and '--no-verify'.startswith(name):
            skip = True
        elif name.startswith('--rec') and '--recurse-submodules'.startswith(name):
            recurse = value
            if recurse not in ('no', 'check'):
                raise ProtectionIncomplete('recursive submodule publication requires separate protected pushes')
            safe.append(option)
        elif name.startswith('--no-rec') and '--no-recurse-submodules'.startswith(name):
            recurse = 'no'
            safe.append(option)
        else:
            safe.append(option)
    if pending_value:
        raise ProtectionIncomplete('a push option is missing its value')
    if recurse is None:
        for name, boolean in (('push.recurseSubmodules', ()), ('submodule.recurse', ('--type=bool',))):
            configured = subprocess.run([real_git, *args[:index], 'config', *boolean, '--get', name],
                                        cwd=cwd, env=env, capture_output=True, text=True, timeout=10, **background_process_options())
            if configured.returncode == 0:
                recurse = configured.stdout.strip().lower()
                break
            if configured.returncode != 1:
                raise ProtectionIncomplete('could not verify the Git submodule push policy')
        if recurse not in (None, 'false', 'no', 'check'):
            raise ProtectionIncomplete('recursive submodule publication requires separate protected pushes')
    directory = Path(directory)
    hook = directory / 'pre-push'
    # Pin the checkout at dispatch, even if the user switches branches before
    # Git finishes negotiating and invokes the hook.
    try:
        checkout = checkout_identity(real_git, options=args[:index], cwd=cwd, env=env)
    except (ProtectionIncomplete, OSError, subprocess.SubprocessError):
        checkout = []
    launcher = ' '.join(shlex.quote(str(value)) for value in
                        (sys.executable, Path(__file__).resolve(), '--hook', real_git, str(directory),
                         'skip' if skip else 'run', json.dumps(checkout)))
    hook.write_text(f'{HOOK_HEADER}exec {launcher} "$@"\n', encoding='utf-8', newline='')
    hook.chmod(0o700)
    # On-demand pushes can publish submodules before the superproject hook.
    return [*args[:index], '-c', 'core.hooksPath=' + str(directory), 'push', '--verify',
            '--recurse-submodules=' + ('check' if recurse == 'check' else 'no'),
            *safe, *options[delimiter:]]


def run_git_push(real_git, args, **kwargs):
    env = kwargs.get('env', os.environ)
    with tempfile.TemporaryDirectory(prefix='sweetiebot-protected-push-') as directory:
        protected = protected_arguments(real_git, args, directory, env, kwargs.get('cwd'))
        return subprocess.run([real_git, *protected], **kwargs)


@contextmanager
def git_adapter(real_git):
    with tempfile.TemporaryDirectory(prefix='sweetiebot-git-adapter-') as directory:
        executable = Path(directory) / 'git'
        launcher = ' '.join(shlex.quote(str(value)) for value in
                            (sys.executable, Path(__file__).resolve(), '--git', real_git))
        executable.write_text(f'#!/bin/sh\nexec {launcher} "$@"\n', encoding='utf-8', newline='')
        executable.chmod(0o700)
        yield executable


def hook(real_git, directory, original_policy, remote, url, originating_checkout=None):
    payload = sys.stdin.buffer.read(128 * 1024 + 1)
    if len(payload) > 128 * 1024:
        raise ProtectionIncomplete('the publication plan exceeds the scan limit')
    verify_outgoing(real_git, url, payload, expected_review=os.environ.get('SWEETIEBOT_EXPECTED_PUSH_REVIEW'),
                    remote=remote, originating_checkout=originating_checkout)
    if original_policy == 'run':
        # Git exports command-scope config to the hook and appends our
        # temporary hooksPath last. Preserve the preceding effective value.
        env = os.environ.copy()
        paths = subprocess.run([real_git, 'config', '--null', '--get-all', 'core.hooksPath'], env=env,
                               capture_output=True, check=False, timeout=10, **background_process_options())
        values = [part for part in paths.stdout.split(b'\0') if part]
        while values:
            candidate = Path(os.fsdecode(values[-1]))
            if str(candidate) != directory:
                if not candidate.name.startswith('sweetiebot-protected-push-'):
                    break
                try:
                    with (candidate / 'pre-push').open('rb') as managed:
                        if managed.read(len(HOOK_HEADER)) != HOOK_HEADER.encode():
                            break
                except OSError:
                    break
            values.pop()
        if values:
            original = Path(os.fsdecode(values[-1])).expanduser() / 'pre-push'
        else:
            original = Path(os.fsdecode(git_read(
                real_git, ['rev-parse', '--git-common-dir'], env, timeout=10).strip())) / 'hooks/pre-push'
        if original.is_file() and os.access(original, os.X_OK):
            command = [str(original.resolve()), remote, url]
            if os.name == "nt":
                git = shutil.which(real_git)
                if not git:
                    raise ProtectionIncomplete("Git for Windows could not be located")
                shell = next((root / "bin/sh.exe" for root in Path(git).parents
                              if (root / "bin/sh.exe").is_file()), None)
                if not shell:
                    raise ProtectionIncomplete("The Git for Windows hook shell is unavailable")
                command.insert(0, str(shell))
            return subprocess.run(command, input=payload, check=False).returncode
    return 0



def inspect_plan(real_git, url, local, remote, local_ref, remote_ref, request_fingerprint=None):
    if request_fingerprint is not None and not REVIEW_ID.fullmatch(request_fingerprint):
        raise ProtectionIncomplete('the local publication request is invalid')
    github_url = re.fullmatch(r'https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\.git', url, re.IGNORECASE)
    if not (github_url or os.path.isabs(url) or url.startswith('file://')):
        raise ProtectionIncomplete('the inspection destination is not a GitHub repository')
    if (not OID.fullmatch(os.fsencode(local)) or not OID.fullmatch(os.fsencode(remote)) or
            len(local) != len(remote) or local == remote):
        raise ProtectionIncomplete('the local publication plan has invalid commit IDs')
    if not local_ref.startswith('refs/sweetiebot/merge-plan/') or not remote_ref.startswith('refs/heads/'):
        raise ProtectionIncomplete('the local publication plan has invalid refs')
    _, local_env = publication_environment()
    git_read(real_git, ['check-ref-format', local_ref], local_env)
    git_read(real_git, ['check-ref-format', remote_ref], local_env)
    payload = f'{local_ref} {local} {remote_ref} {remote}\n'.encode('utf-8')
    verify_outgoing(real_git, url, payload,
                    expected_review=os.environ.get('SWEETIEBOT_EXPECTED_PUSH_REVIEW'),
                    request_fingerprint=request_fingerprint)


def main():
    if sys.argv[1:2] == ['--hook'] and len(sys.argv) == 7:
        return hook(*sys.argv[2:])
    if sys.argv[1:2] == ['--hook'] and len(sys.argv) == 8:
        real_git, directory, policy, checkout, remote, url = sys.argv[2:]
        return hook(real_git, directory, policy, remote, url, json.loads(checkout))
    if sys.argv[1:2] == ['--prepare'] and len(sys.argv) >= 5:
        print(json.dumps(protected_arguments(sys.argv[2], sys.argv[4:], sys.argv[3], os.environ)))
        return 0
    if sys.argv[1:2] == ['--inspect-plan'] and len(sys.argv) in (8, 9):
        inspect_plan(*sys.argv[2:])
        return 0
    if sys.argv[1:2] == ['--push'] and len(sys.argv) >= 4:
        return run_git_push(sys.argv[2], sys.argv[3:]).returncode
    if sys.argv[1:2] == ['--review'] and len(sys.argv) == 3:
        print(json.dumps(public_review(read_review(review_path(sys.argv[2])))))
        return 0
    if sys.argv[1:2] == ['--current-review'] and len(sys.argv) == 3:
        print(json.dumps(public_review(current_review(sys.argv[2], read_review(review_path(sys.argv[2]))))))
        return 0
    if sys.argv[1:2] == ['--hold-review-panel'] and len(sys.argv) == 6:
        hold_review_panel(*sys.argv[2:])
        return 0
    if sys.argv[1:2] in (['--authorize'], ['--rescan']) and len(sys.argv) == 4:
        print(json.dumps(review_action(sys.argv[2], sys.argv[1][2:], sys.argv[3])))
        return 0
    if sys.argv[1:2] in (['--authorize-current'], ['--rescan-current']) and len(sys.argv) == 5:
        print(json.dumps(review_action(sys.argv[2], sys.argv[1][2:].removesuffix('-current'), *sys.argv[3:])))
        return 0
    if sys.argv[1:2] == ['--navigate'] and len(sys.argv) == 5:
        print(json.dumps(navigate_review(sys.argv[2], sys.argv[3], int(sys.argv[4]))))
        return 0
    if sys.argv[1:2] == ['--review-previews'] and len(sys.argv) == 4:
        print(json.dumps(review_previews(sys.argv[2], sys.argv[3])))
        return 0
    if sys.argv[1:2] == ['--git'] and len(sys.argv) >= 3:
        from ai_commit import git_command_index
        real_git, *args = sys.argv[2:]
        found = git_command_index(args)
        if found and found[1] == 'push':
            return run_git_push(real_git, args).returncode
        if found and found[1] in {'send-pack', 'http-push'}:
            raise ProtectionIncomplete('use Git push so the outgoing objects can be inspected')
        os.execvp(real_git, [real_git, *args])
    raise ProtectionIncomplete('could not initialize the publication guard')


if __name__ == '__main__':
    try:
        sys.exit(main())
    except ProtectionIncomplete as error:
        print(f'{BLOCK_PREFIX}: {error}.', file=sys.stderr)
        if error.review_id:
            print(f'Sweetiebot push review: {error.review_id}', file=sys.stderr)
        sys.exit(1)
    except Exception:
        print(f'{BLOCK_PREFIX}: required scanning could not complete.', file=sys.stderr)
        sys.exit(1)
