"""Read-only historical audit adapter for the canonical sensitive-content engine."""

from __future__ import annotations

from dataclasses import replace
import base64
import json
import os
from pathlib import Path
import re
import sys

_script_dir = Path(__file__).resolve().parent
if _script_dir.name == 'sensitive' and (_script_dir.parent / 'importaliases.py').is_file():
    _script_dir = _script_dir.parent
sys.path.insert(0, str(_script_dir))
import importaliases
importaliases.install()

from ai_commit import commit_jobs_directory, configured_ollama_endpoint
from sensitive_cache import ObjectScanner, ScanCache, object_fingerprint, path_fingerprint
from sensitive_context import ContextUnavailable, LocalOllama, classify
from sensitive_media import MEDIA_BYTES, media_kind, scan_media, scan_visuals
from sensitive_policy import configured_policy
from sensitive_scan import MAX_BYTES, Report, binary_key, text_content


def require_local_only(endpoint):
    client = LocalOllama(endpoint)
    try:
        status = client.request('/api/status').get('cloud')
        if not isinstance(status, dict) or type(status.get('disabled')) is not bool:
            raise ValueError
    except (ContextUnavailable, OSError, ValueError, TypeError):
        status = client.request('/api/v1/cloud')
    if status.get('disabled') is not True:
        raise ContextUnavailable('audit-cloud-not-disabled')
    return client


def available_models(endpoint):
    client = require_local_only(endpoint)
    text_models = client.models('completion')
    vision_models = set(client.models('vision'))
    return [{'name': name, 'vision': name in vision_models} for name in text_models]


def audit_object(data, path, kind, model, vision_model, endpoint, cache, media_cache, oid=''):
    # Audits require contextual inference and never inherit disabled detection
    # switches. Local allowlists and custom deterministic rules still apply.
    if not model:
        raise ValueError('A local text model is required.')
    policy = replace(configured_policy(), credentials=True, pii=True, images=True, documents=True,
                     textModel=model, visionModel=vision_model)
    scanner = ObjectScanner(policy.scanner(), policy, cache)
    report = Report(accept=policy.accepts)
    fingerprint = (object_fingerprint(oid.encode('ascii'), data) if oid
                   else path_fingerprint(data))
    fmt = media_kind(os.fsencode(path), data) if kind == 'blob' else ''
    plain = text_content(data) if len(data) <= MAX_BYTES else None
    def classify_batch(documents, visuals):
        try:
            require_local_only(endpoint)
            # LocalOllama.request already holds the shared inference lease.
            if documents:
                findings, issues = classify(documents, model, endpoint, evidence=cache)
                for finding in findings:
                    report.add(finding)
                report.issues.update(issues)
            if visuals:
                scan_visuals(visuals, vision_model, endpoint, None, report, evidence=cache)
        except (ContextUnavailable, OSError, RuntimeError, ValueError, TypeError):
            report.issues.add('audit-local-ai-unavailable')

    def consume(extracted, previews):
        classify_batch([(index, item.text) for index, item in enumerate(extracted, 1)], previews)

    if kind == 'blob' and data.startswith(b'version https://git-lfs.github.com/spec/v1\n'):
        report.issues.add('unsupported-lfs')
    else:
        # Media extensions cannot hide a text or binary signing key.
        if not fmt or plain is not None or binary_key(data):
            report.extend(scanner.scan(data, 1, fingerprint))
        if fmt:
            if len(data) > MEDIA_BYTES:
                report.issues.add('media-size-limit')
            else:
                scan_media([(1, fmt, data, fingerprint)], scanner, report,
                           vision=bool(vision_model), contextual=True,
                           cache=media_cache, evidence=cache, exhaustive=True, consume=consume)
                if not vision_model and fmt in ('image', 'pdf', 'office'):
                    report.issues.add('audit-vision-model-unavailable')
        else:
            classify_batch([(1, plain)] if plain is not None else [], [])
    return {'rules': sorted({item.rule for item in report.findings}),
            'issues': sorted(report.issues)}


def request(value, endpoint, cache, media_cache):
    if value.get('action') == 'models':
        return {'models': available_models(endpoint)}
    if value.get('action') != 'scan':
        raise ValueError
    kind = value['kind']
    if kind not in ('blob', 'path', 'ref', 'commit-metadata'):
        raise ValueError
    data = base64.b64decode(value['data'], validate=True)
    path = value.get('path', '')
    oid = value.get('oid', '')
    if not isinstance(path, str) or not isinstance(oid, str) or (oid and not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', oid)):
        raise ValueError
    return audit_object(data, path, kind, value['model'], value.get('visionModel', ''),
                        endpoint, cache, media_cache, oid)


def main():
    endpoint = configured_ollama_endpoint()
    home = commit_jobs_directory()
    with ScanCache(home / 'sensitive-cache') as cache:
        for line in sys.stdin.buffer:
            try:
                result = request(json.loads(line), endpoint, cache, home / 'sensitive-media')
            except Exception:
                # Never serialize exceptions containing historical bytes, paths,
                # model responses, or Git configuration.
                result = {'error': 'audit-shared-scanner-unavailable'}
            print(json.dumps(result, ensure_ascii=True), flush=True)


if __name__ == '__main__':
    main()
