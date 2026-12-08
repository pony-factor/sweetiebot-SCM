"""Adapt immutable Git snapshots and optional Gitleaks output to redacted findings."""

from __future__ import annotations

from contextlib import nullcontext
from dataclasses import asdict, replace
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from sensitive_context import TOTAL_SECONDS, classify
from sensitive_scan import Finding, Location, MAX_BYTES, Report, RULE_ID, Scanner, custom_rules, text_content


REPORT_FILE = 'sweetiebot-sensitive-scan.json'
SCAN_TIMEOUT = 60
MAX_FILES = 1000
MAX_TOTAL_BYTES = 16 * 1024 * 1024
MAX_GITLEAKS_REPORT = 4 * 1024 * 1024
GITLEAKS_TEMPLATE = r'{{range .}}{{printf "%x\t%x\t%d\t%d\n" .RuleID .File .StartLine .StartColumn}}{{end}}'
OID = re.compile(r'(?:[0-9a-f]{40}|[0-9a-f]{64})\Z')
SAFE_ENV = {'GIT_NO_LAZY_FETCH': '1', 'GIT_NO_REPLACE_OBJECTS': '1',
            'GIT_TERMINAL_PROMPT': '0', 'GIT_ALLOW_PROTOCOL': ''}


def scan_git(executable, env, *args, input=None):
    result = subprocess.run([executable, *args], input=input, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, env=env, timeout=12, check=False)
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
    if not oids:
        return {}
    checked = scan_git(executable, env, 'cat-file', '--batch-check',
                       input=b'\n'.join(oids) + b'\n')
    sizes = {}
    total = 0
    for row in checked.splitlines():
        fields = row.split()
        if len(fields) != 3 or fields[1] != b'blob':
            report.issues.add('missing-blob')
            continue
        oid, _, size = fields
        size = int(size)
        if size > MAX_BYTES:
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


def scan_gitleaks(binary, config, root, sha, entries, env, report):
    """Delegate Gitleaks config, default rules and allowlists to the native CLI."""
    executable = Path(binary).expanduser()
    if not executable.is_absolute():
        report.issues.add('gitleaks-unavailable')
        return
    args = [str(executable), 'git', '--redact=100', '--no-banner', '--no-color', '--log-level=error',
            '--exit-code=42', '--report-format=template',
            '--max-target-megabytes=2', '--max-decode-depth=2',
            f'--log-opts=--no-ext-diff --no-textconv -1 {sha}', root]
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
            template.write_text(GITLEAKS_TEMPLATE, encoding='ascii')
            output = Path(directory) / 'metadata.tsv'
            args.extend(('--report-template', str(template), '--report-path', str(output)))
            result = subprocess.run(args, cwd=directory, env=gitleaks_env, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.PIPE, timeout=20, check=False)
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
            rule_hex, path_hex, line_text, column_text = row.split('\t')
            rule = bytes.fromhex(rule_hex).decode('ascii')
            path = bytes.fromhex(path_hex)
            line, column = int(line_text), int(column_text)
            if RULE_ID.fullmatch(rule) and path in paths and line > 0 and column >= 0:
                report.add(Finding('gitleaks.' + rule, 'secret', 'medium',
                                   Location(paths[path], line, max(column, 1)), 'gitleaks'))
            else:
                report.issues.add('gitleaks-location-unavailable')
    except (OSError, ValueError, subprocess.TimeoutExpired):
        report.issues.add('gitleaks-unavailable')


def scan_snapshot(executable, sha, parent, *, rules_path='', gitleaks='', gitleaks_config='',
                  contextual_model='', endpoint='', recover=None, checkpoint=None,
                  inference_slot=nullcontext):
    if not OID.fullmatch(sha) or (parent and not OID.fullmatch(parent)):
        raise ValueError('Invalid snapshot revision.')
    report = Report()
    env = {**os.environ, **SAFE_ENV}
    try:
        rules = read_rules(rules_path)
    except (OSError, ValueError, RecursionError, OverflowError):
        rules = ()
        report.issues.add('custom-rules-unavailable')
    scanner = Scanner(rules)
    scanned = 0
    documents = []
    try:
        entries = list(snapshot_entries(executable, env, parent, sha))
        if len(entries) > MAX_FILES:
            entries = entries[:MAX_FILES]
            report.issues.add('file-count-limit')
        blobs = read_blob_batch(executable, env, entries, report)
        for source, (path, oid) in enumerate(entries, 1):
            path_report = scanner.scan(path, source)
            for finding in path_report.findings:
                report.add(replace(finding, location=replace(finding.location, encoding='path')))
            if oid in blobs:
                blob = blobs[oid]
                if blob.startswith(b'version https://git-lfs.github.com/spec/v1\n'):
                    report.issues.add('unsupported-lfs')
                    continue
                scanned += 1
                report.extend(scanner.scan(blob, source))
                if contextual_model:
                    content = text_content(blob)
                    if content:
                        documents.append((source, content))
        if gitleaks:
            scan_gitleaks(gitleaks, gitleaks_config, os.getcwd(), sha, entries, env, report)
    except (OSError, RuntimeError, ValueError, RecursionError, subprocess.TimeoutExpired):
        report.issues.add('snapshot-unavailable')

    if contextual_model:
        if checkpoint is not None:
            checkpoint(serialize_report(sha, scanned, report, contextual=True))
        with inference_slot():
            findings, issues = classify(documents, contextual_model, endpoint, recover)
        report = report.with_contextual_findings(findings)
        report.issues.update(issues)
    return serialize_report(sha, scanned, report, contextual=bool(contextual_model))


def serialize_report(sha, scanned, report, contextual):
    findings = sorted(report.findings, key=lambda item: (
        item.location.source, item.location.line, item.location.column, item.rule))
    return {'commit': sha, 'filesScanned': scanned, 'findings': [asdict(item) for item in findings],
            'issues': sorted(report.issues), 'contextualEnabled': contextual}


def scan_in_subprocess(script, sha, parent, model=''):
    output = b''
    issue = 'scanner-unavailable'
    try:
        result = subprocess.run([sys.executable, str(script), '--scan-sensitive-snapshot', sha, parent, model],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=SCAN_TIMEOUT + (TOTAL_SECONDS + 5 if model else 0), check=False)
        if result.returncode == 0:
            return json.loads(result.stdout.splitlines()[-1])
        output = result.stdout
    except subprocess.TimeoutExpired as error:
        output = error.stdout or b''
        issue = 'contextual-time-limit' if model else issue
    except (OSError, ValueError, IndexError):
        pass
    if model and b'\n' in output:
        try:
            deterministic = json.loads(output.split(b'\n', 1)[0])
            deterministic['issues'].append('contextual-ollama-unavailable' if issue == 'scanner-unavailable' else issue)
            return deterministic
        except (TypeError, KeyError, ValueError):
            pass
    return {'commit': sha, 'filesScanned': 0, 'findings': [], 'issues': [issue],
            'contextualEnabled': bool(model)}
