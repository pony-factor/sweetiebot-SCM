"""Adapt immutable Git snapshots and optional Gitleaks output to redacted findings."""

from __future__ import annotations

from dataclasses import asdict, replace
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
from platform_paths import background_process_options
import sys
import tempfile

from sensitive_context import TOTAL_SECONDS, classify
from sensitive_cache import ObjectScanner, ScanCache, object_fingerprint, path_fingerprint
from sensitive_local import detector_command
from sensitive_media import MEDIA_BYTES, MEDIA_SECONDS, VISION_SECONDS, media_extension, media_kind, scan_media, scan_visuals
from sensitive_scan import Finding, Location, MAX_BYTES, Report, RULE_ID, binary_key, custom_rules, text_content
from sensitive_policy import ScanPolicy


REPORT_FILE = 'sweetiebot-sensitive-scan.json'
SCAN_TIMEOUT = 60
MAX_FILES = 1000
MAX_TOTAL_BYTES = 40 * 1024 * 1024
MAX_GITLEAKS_REPORT = 4 * 1024 * 1024
GITLEAKS_TEMPLATE = r'{{range .}}{{printf "%x\t%x\t%d\t%d\n" .RuleID .File .StartLine .StartColumn}}{{end}}'
GITLEAKS_HISTORY_TEMPLATE = r'{{range .}}{{printf "%x\t%x\t%d\t%d\t%x\n" .RuleID .File .StartLine .StartColumn .Commit}}{{end}}'
OID = re.compile(r'(?:[0-9a-f]{40}|[0-9a-f]{64})\Z')
SAFE_ENV = {'GIT_NO_LAZY_FETCH': '1', 'GIT_NO_REPLACE_OBJECTS': '1',
            'GIT_TERMINAL_PROMPT': '0', 'GIT_ALLOW_PROTOCOL': ''}


def scan_git(executable, env, *args, input=None):
    result = subprocess.run([executable, *args], input=input, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, env=env, timeout=12, check=False, **background_process_options())
    if result.returncode:
        raise RuntimeError('Git snapshot unavailable.')
    return result.stdout


def snapshot_entries(executable, env, parent, sha):
    revision = (parent, sha) if parent else ('--root', sha)
    args = ('diff-tree', '--raw', '--no-abbrev', '--no-commit-id', '--no-renames',
            '--no-ext-diff', '--no-textconv', '-r', '-z', '--diff-filter=AMT', *revision)
    fields = scan_git(executable, env, *args).split(b'\x00')
    for header, path in zip(fields[::2], fields[1::2]):
        _, mode, _, oid, _ = header.split()
        if mode in (b'100644', b'100755', b'120000'):
            yield path, oid


def read_blob_batch(executable, env, entries, report):
    oids = list(dict.fromkeys(oid for _, oid in entries))
    media_oids = {oid for path, oid in entries if media_extension(path)}
    if not oids:
        return {}
    checked = scan_git(executable, env, 'cat-file', '--batch-check',
                       input=b'\n'.join(oids) + b'\n')
    rows = checked.splitlines()
    if len(rows) != len(oids):
        raise RuntimeError('Git blob inventory was incomplete.')
    sizes = {}
    total = 0
    for expected, row in zip(oids, rows):
        fields = row.split()
        if len(fields) != 3 or fields[0] != expected or fields[1] != b'blob':
            report.issues.add('missing-blob')
            continue
        oid, _, size = fields
        size = int(size)
        if size > (MEDIA_BYTES if oid in media_oids else MAX_BYTES):
            report.issues.add('file-size-limit')
        elif total + size > MAX_TOTAL_BYTES:
            report.issues.add('snapshot-size-limit')
        else:
            total += size
            sizes[oid] = size
    if not sizes:
        return {}
    output = BytesIO(scan_git(executable, env, 'cat-file', '--batch',
                              input=b'\n'.join(sizes) + b'\n'))
    blobs = {}
    for oid, size in sizes.items():
        if output.readline().split() != [oid, b'blob', str(size).encode('ascii')]:
            raise RuntimeError('Git blob batch did not match the snapshot.')
        blobs[oid] = output.read(size)
        if len(blobs[oid]) != size or output.read(1) != b'\n':
            raise RuntimeError('Git blob batch was incomplete.')
    return blobs


def read_rules(filename):
    if not filename:
        return ()
    with Path(filename).expanduser().open('rb') as stream:
        data = stream.read(65537)
    if len(data) > 65536:
        raise ValueError('Sensitive scan rules exceed the size limit.')
    return custom_rules(json.loads(data))


def scan_gitleaks(binary, config, root, sha, entries, env, report, *, revisions=None, locate=None):
    """Delegate Gitleaks config, default rules and allowlists to the native CLI."""
    executable = Path(binary).expanduser()
    if not executable.is_absolute():
        report.issues.add('gitleaks-unavailable')
        return
    log_range = '--root -m ' + ' '.join(revisions) if revisions is not None else '-1 ' + sha
    args = [str(executable), 'git', '--redact=100', '--no-banner', '--no-color', '--log-level=error',
            '--exit-code=42', '--report-format=template',
            '--max-target-megabytes=2', '--max-decode-depth=2',
            f'--log-opts=--no-ext-diff --no-textconv {log_range}', root]
    try:
        # Use an isolated cwd and explicit config precedence. Repository contents
        # cannot select an executable, diagnostics destination or rule file.
        gitleaks_env = {key: value for key, value in env.items() if key in SAFE_ENV or key in ('PATH', 'SYSTEMROOT')}
        gitleaks_env['GITLEAKS_CONFIG_TOML'] = '[extend]\nuseDefault = true\n'
        if config:
            args.extend(('--config', str(Path(config).expanduser().resolve())))
        with tempfile.TemporaryDirectory(prefix='sweetiebot-gitleaks-') as directory:
            gitleaks_env['HOME'] = directory
            template = Path(directory) / 'metadata.template'
            template.write_text(GITLEAKS_HISTORY_TEMPLATE if locate else GITLEAKS_TEMPLATE, encoding='ascii')
            output = Path(directory) / 'metadata.tsv'
            args.extend(('--report-template', str(template), '--report-path', str(output)))
            result = subprocess.run(detector_command(args), cwd=directory, env=gitleaks_env, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.PIPE, timeout=20, check=False, **background_process_options())
            if result.stderr and result.returncode in (0, 42):
                # Some Gitleaks versions exit successfully after a Git source error.
                report.issues.add('gitleaks-incomplete')
            if result.returncode == 0:
                return
            if result.returncode != 42:
                raise ValueError
            with output.open('rb') as stream:
                contents = stream.read(MAX_GITLEAKS_REPORT + 1)
        if not contents or len(contents) > MAX_GITLEAKS_REPORT:
            raise ValueError
        paths = {path: index for index, (path, _) in enumerate(entries, 1)}
        for row in contents.decode('ascii').splitlines():
            rule_hex, path_hex, line_text, column_text, *revision = row.split('\t')
            rule = bytes.fromhex(rule_hex).decode('ascii')
            path = bytes.fromhex(path_hex)
            line, column = int(line_text), int(column_text)
            if RULE_ID.fullmatch(rule) and (path in paths or revisions is not None) and line > 0 and column >= 0:
                source = locate(bytes.fromhex(revision[0]), path) if locate and revision else paths.get(path, 0)
                report.add(Finding('gitleaks.' + rule, 'secret', 'medium',
                                   Location(source, line, max(column, 1)), 'gitleaks'))
            else:
                report.issues.add('gitleaks-location-unavailable')
    except (OSError, ValueError, subprocess.TimeoutExpired):
        report.issues.add('gitleaks-unavailable')


def scan_snapshot(executable, sha, parent, *, rules_path='', gitleaks='', gitleaks_config='',
                  contextual_model='', endpoint='', recover=None, checkpoint=None,
                  vision_model='', media_cache=None, policy=None,
                  evidence_cache=None):
    if not OID.fullmatch(sha) or (parent and not OID.fullmatch(parent)):
        raise ValueError('Invalid snapshot revision.')
    policy = policy or ScanPolicy(textModel=contextual_model, visionModel=vision_model)
    contextual_model, vision_model = policy.textModel, policy.visionModel
    report = Report(accept=policy.accepts)
    env = {**os.environ, **SAFE_ENV}
    try:
        rules = read_rules(rules_path)
    except (OSError, ValueError, RecursionError, OverflowError):
        rules = ()
        report.issues.add('custom-rules-unavailable')
    entries, blobs = [], {}
    try:
        entries = list(snapshot_entries(executable, env, parent, sha))
        if len(entries) > MAX_FILES:
            entries = entries[:MAX_FILES]
            report.issues.add('file-count-limit')
        blobs = read_blob_batch(executable, env, entries, report)
    except (OSError, RuntimeError, ValueError, RecursionError, subprocess.TimeoutExpired):
        report.issues.add('snapshot-unavailable')

    fingerprints = {oid: object_fingerprint(oid, blob) for oid, blob in blobs.items()}
    with ScanCache(evidence_cache) as evidence:
        scanner = ObjectScanner(policy.scanner(rules), policy, evidence)

        def collect():
            return inspect_snapshot(sha, entries, blobs, fingerprints, report, scanner, policy, env=env,
                                    gitleaks=gitleaks, gitleaks_config=gitleaks_config, endpoint=endpoint,
                                    recover=recover, checkpoint=checkpoint,
                                    media_cache=media_cache)

        if report.issues or (gitleaks and policy.credentials):
            return collect()
        signature = [sha, parent, policy.fingerprint, scanner.signature, policy.images, policy.documents,
                     [(path_fingerprint(path).decode('ascii'), fingerprints[oid].decode('ascii'))
                      for path, oid in entries]]
        return evidence.reuse_plan('snapshot', signature, collect, (contextual_model, vision_model), endpoint)


def inspect_snapshot(sha, entries, blobs, fingerprints, report, scanner, policy, *, env, gitleaks,
                     gitleaks_config, endpoint, recover, checkpoint, media_cache):
    contextual_model, vision_model = policy.textModel, policy.visionModel
    scanned = 0
    documents = []
    media = []
    media_detected = any(media_extension(path) for path, _ in entries)
    try:
        for source, (path, oid) in enumerate(entries, 1):
            path_report = scanner.scan_path(path, source)
            for finding in path_report.findings:
                report.add(replace(finding, location=replace(finding.location, encoding='path')))
            if oid in blobs:
                blob = blobs[oid]
                if blob.startswith(b'version https://git-lfs.github.com/spec/v1\n'):
                    report.issues.add('unsupported-lfs')
                    continue
                scanned += 1
                kind = media_kind(path, blob)
                if kind:
                    media_detected = True
                    if policy.scans_media(kind):
                        media.append((source, kind, blob, fingerprints[oid]))
                    if len(blob) <= MAX_BYTES and (text_content(blob) is not None or binary_key(blob)):
                        report.extend(scanner.scan(blob, source, fingerprints[oid]))
                    continue
                report.extend(scanner.scan(blob, source, fingerprints[oid]))
                if contextual_model:
                    content = text_content(blob)
                    if content:
                        documents.append((source, content))
        if gitleaks and policy.credentials:
            scan_gitleaks(gitleaks, gitleaks_config, os.getcwd(), sha, entries, env, report)
    except (OSError, RuntimeError, ValueError, RecursionError, subprocess.TimeoutExpired):
        report.issues.add('snapshot-unavailable')

    def save_progress(stage):
        if checkpoint is not None:
            snapshot = serialize_report(sha, scanned, report, bool(contextual_model), media_detected)
            checkpoint({**snapshot, 'scanStage': stage})

    extracted_text, visuals = [], []
    if media:
        save_progress('media')
        extracted_text, visuals = scan_media(media, scanner, report, vision=bool(vision_model),
                                            contextual=bool(contextual_model), cache=media_cache, evidence=scanner.cache)
    if contextual_model:
        save_progress('contextual')
        locations = {MAX_FILES + index: item.location for index, item in enumerate(extracted_text, 1)}
        documents.extend((MAX_FILES + index, item.text) for index, item in enumerate(extracted_text, 1))
        # The actual local transport acquires a shared lease per request.
        findings, issues = classify(documents, contextual_model, endpoint, recover, evidence=scanner.cache)
        corrected = []
        for finding in findings:
            location = locations.get(finding.location.source)
            if location is not None:
                finding = replace(finding, location=replace(location, line=finding.location.line))
            corrected.append(finding)
        report = report.with_contextual_findings(corrected)
        report.issues.update(issues)
    if vision_model and visuals:
        save_progress('vision')
        scan_visuals(visuals, vision_model, endpoint, recover, report, evidence=scanner.cache)
    return serialize_report(sha, scanned, report, bool(contextual_model), media_detected)


def serialize_report(sha, scanned, report, contextual, media_detected):
    findings = sorted(report.findings, key=lambda item: (
        item.location.source, item.location.page or 0, item.location.line, item.location.column, item.rule))
    rows = [asdict(item) for item in findings]
    for row in rows:
        del row['location']['length']
    return {'commit': sha, 'filesScanned': scanned, 'findings': rows,
            'issues': sorted(report.issues), 'contextualEnabled': contextual, 'mediaDetected': media_detected}


def scan_in_subprocess(script, sha, parent, model='', vision_model='', *, scopes=()):
    output = b''
    issue = 'scanner-unavailable'
    try:
        result = subprocess.run([sys.executable, str(script), '--scan-sensitive-snapshot', sha, parent, model, vision_model, *scopes],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=SCAN_TIMEOUT + MEDIA_SECONDS + TOTAL_SECONDS + VISION_SECONDS, check=False, **background_process_options())
        if result.returncode == 0:
            return json.loads(result.stdout.splitlines()[-1])
        output = result.stdout
    except subprocess.TimeoutExpired as error:
        output = error.stdout or b''
        issue = 'time-limit'
    except (OSError, ValueError, IndexError):
        pass
    for line in reversed(output.split(b'\n')[:-1]):
        try:
            snapshot = json.loads(line)
            stage = snapshot.pop('scanStage', 'contextual' if model else 'media')
            snapshot['issues'].append(f'{stage}-time-limit' if issue == 'time-limit' else f'{stage}-unavailable')
            return snapshot
        except (TypeError, KeyError, ValueError):
            continue
    return {'commit': sha, 'filesScanned': 0, 'findings': [], 'issues': ['scanner-unavailable'],
            'contextualEnabled': bool(model)}
