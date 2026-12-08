"""Fail-closed publication gate for Sweetiebot Git transports."""

from __future__ import annotations

from contextlib import contextmanager
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import importaliases
importaliases.install()

from sensitive_commit_scan import SAFE_ENV, read_rules, scan_gitleaks
from sensitive_context import classify
from sensitive_media import MEDIA_BYTES, media_kind, scan_media, scan_visuals
from sensitive_scan import MAX_BYTES, Report, Scanner, text_content


BLOCK_PREFIX = 'Sweetiebot sensitive content protection blocked publication'
HOOK_HEADER = '#!/bin/sh\n# Sweetiebot managed push protection\n'
MAX_OBJECTS = 16000
MAX_BYTES_TOTAL = 40 * 1024 * 1024
MAX_UPDATES = 256
OID = re.compile(rb'(?:[0-9a-f]{40}|[0-9a-f]{64})\Z')
IDENTITY = re.compile(rb'^(?:author|committer|tagger) [^<>\n]* <[^<>\n]+> \d+ [+-]\d{4}$')
ATTRIBUTION_TRAILER = re.compile(rb'^(?i:co-authored-by|signed-off-by): [^<>\n]* <[^<>\n]+>$')
GIT_TRAILER = re.compile(rb'^[a-zA-Z][a-zA-Z0-9-]*: .+$')


class ProtectionIncomplete(RuntimeError):
    """An error message from this module can be safely displayed."""


def git_read(real_git, args, env, *, input=None, timeout=15):
    result = subprocess.run([real_git, *args], env=env, input=input, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, check=False, timeout=timeout)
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
        advertised = git_read(real_git, ['ls-remote', '--refs', '--', url], env, timeout=12)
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


def outgoing_objects(real_git, roots, exclusions, env):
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
    total = 0
    for oid, record in zip(objects, inventory):
        fields = record.split()
        if len(fields) != 3 or fields[0] != oid or fields[1] not in (b'commit', b'tag', b'tree', b'blob'):
            raise ProtectionIncomplete('an outgoing Git object is missing or unsupported')
        size = int(fields[2])
        if size > MEDIA_BYTES:
            raise ProtectionIncomplete('an outgoing object exceeds the per-object scan limit')
        total += size
        if total > MAX_BYTES_TOTAL:
            raise ProtectionIncomplete('the outgoing object data exceeds the scan limit')
    stream = BytesIO(git_read(real_git, ['cat-file', '--batch'], env, input=b'\n'.join(objects) + b'\n'))
    for expected in inventory:
        if stream.readline().rstrip(b'\n') != expected:
            raise ProtectionIncomplete('the outgoing Git object data is incomplete')
        oid, kind, size = expected.split()
        data = stream.read(int(size))
        if len(data) != int(size) or stream.read(1) != b'\n':
            raise ProtectionIncomplete('the outgoing Git object data is incomplete')
        yield oid, kind, data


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


def scan_graph(objects, *, scanner, models, endpoint, cache):
    from contextlib import nullcontext
    from sensitive_media import scan_media, scan_visuals

    report = Report()
    paths, media, documents = {}, [], []
    text_model, vision_model = models
    for index, (oid, kind, data) in enumerate(objects, 1):
        if kind == b'tree':
            for mode, name, child in tree_entries(oid, data):
                report.extend(scanner.scan(name, index))
                if mode in (b'100644', b'100755', b'120000'):
                    paths.setdefault(child, []).append(name)

    for index, (oid, kind, data) in enumerate(objects, 1):
        if kind == b'tree':
            continue
        if kind == b'blob':
            if data.startswith(b'version https://git-lfs.github.com/spec/v1\n'):
                report.issues.add('unsupported-lfs')
                continue
            formats = {media_kind(name, data) for name in paths.get(oid, (b'',))} - {''}
            if formats:
                for media_type in sorted(formats):
                    media.append((index, media_type, data))
                if text_content(data) is None or len(data) > MAX_BYTES:
                    continue
        result = scanner.scan(data, index)
        if kind in (b'commit', b'tag'):
            # Git identity and co-author lines are intentional attribution.
            # All other evidence, and other detectors on these lines, remain in scope.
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

    if report.findings or report.issues:
        return report
    extracted, previews = scan_media(media, scanner, report, vision=bool(vision_model),
                                     contextual=bool(text_model), cache=cache)
    if report.findings or report.issues:
        return report
    if text_model or (vision_model and previews):
        # Use the same local Ollama admission lock and direct loopback transport.
        import ai_commit as core
        recover = (lambda address: core.ollama_concurrency.recover(address, 15, core.commit_jobs_directory())
                   if core.ollama_concurrency else None)
        gate = core.title_generation_slot if (documents or extracted or previews) else nullcontext
        with gate():
            if text_model:
                offset = len(objects) + 1
                documents.extend((offset + i, item.text) for i, item in enumerate(extracted))
                findings, issues = classify(documents, text_model, endpoint, recover)
                report = report.with_contextual_findings(findings)
                report.issues.update(issues)
            if vision_model and previews and not report.findings and not report.issues:
                scan_visuals(previews, vision_model, endpoint, recover, report)
    return report


def verify_outgoing(real_git, url, payload):
    from ai_commit import commit_jobs_directory, configured_ollama_endpoint, git_config_string

    updates = parse_updates(payload)
    if not updates:
        return
    env = {**os.environ, 'GIT_TERMINAL_PROMPT': '0'}
    local_env = {**env, **SAFE_ENV, 'GIT_GRAFT_FILE': os.devnull}
    shallow = git_read(real_git, ['rev-parse', '--is-shallow-repository'], local_env).strip()
    if shallow != b'false':
        raise ProtectionIncomplete('a shallow or unverifiable repository cannot provide complete history')
    excluded = known_remote_objects(real_git, url, updates, env, local_env)
    roots = tuple(local for local, _ in updates)
    objects = list(outgoing_objects(real_git, roots, excluded, local_env))
    if not objects:
        return

    rules = read_rules(git_config_string('sweetiebot.sensitive-scan-rules', ''))
    models = (git_config_string('sweetiebot.sensitive-scan-model', ''),
              git_config_string('sweetiebot.sensitive-scan-vision-model', ''))
    report = scan_graph(objects, scanner=Scanner(rules), models=models, endpoint=configured_ollama_endpoint(),
                        cache=commit_jobs_directory() / 'media-runtime')
    binary = git_config_string('sweetiebot.sensitive-scan-gitleaks', '')
    if binary and not report.findings and not report.issues:
        scan_gitleaks(binary, git_config_string('sweetiebot.sensitive-scan-gitleaks-config', ''),
                      os.getcwd(), roots[0].decode('ascii'), [], local_env, report,
                      revisions=[oid.decode('ascii') for oid in roots]
                      + ['^' + oid.decode('ascii') for oid in excluded])
    if report.findings:
        raise ProtectionIncomplete(f'{len(report.findings)} sensitive-content finding(s) in outgoing Git objects')
    if report.issues:
        raise ProtectionIncomplete('required scanning could not complete (' + ', '.join(sorted(report.issues)) + ')')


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
        if pending_value:
            safe.append(option)
            pending_value = False
        elif option in {'-o', '--push-option', '--receive-pack', '--exec', '--repo'}:
            safe.append(option)
            pending_value = True
        elif option.startswith('--no-veri') and '--no-verify'.startswith(option.split('=', 1)[0]):
            skip = True
        elif option.startswith('--recurse') and '--recurse-submodules'.startswith(option.split('=', 1)[0]):
            recurse = option.partition('=')[2]
            if recurse not in ('no', 'check'):
                raise ProtectionIncomplete('recursive submodule publication requires separate protected pushes')
            safe.append(option)
        elif option.startswith('--no-recurse') and '--no-recurse-submodules'.startswith(option):
            recurse = 'no'
            safe.append(option)
        else:
            safe.append(option)
    if pending_value:
        raise ProtectionIncomplete('a push option is missing its value')
    if recurse is None:
        for name, boolean in (('push.recurseSubmodules', ()), ('submodule.recurse', ('--type=bool',))):
            configured = subprocess.run([real_git, *args[:index], 'config', *boolean, '--get', name],
                                        cwd=cwd, env=env, capture_output=True, text=True, timeout=10)
            if configured.returncode == 0:
                recurse = configured.stdout.strip().lower()
                break
            if configured.returncode != 1:
                raise ProtectionIncomplete('could not verify the Git submodule push policy')
        if recurse not in (None, 'false', 'no', 'check'):
            raise ProtectionIncomplete('recursive submodule publication requires separate protected pushes')
    directory = Path(directory)
    hook = directory / 'pre-push'
    launcher = ' '.join(shlex.quote(str(value)) for value in
                        (sys.executable, Path(__file__).resolve(), '--hook', real_git, str(directory), 'skip' if skip else 'run'))
    hook.write_text(f'{HOOK_HEADER}exec {launcher} "$@"\n', encoding='utf-8')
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
        executable.write_text(f'#!/bin/sh\nexec {launcher} "$@"\n', encoding='utf-8')
        executable.chmod(0o700)
        yield executable


def hook(real_git, directory, original_policy, remote, url):
    payload = sys.stdin.buffer.read(128 * 1024 + 1)
    if len(payload) > 128 * 1024:
        raise ProtectionIncomplete('the publication plan exceeds the scan limit')
    verify_outgoing(real_git, url, payload)
    if original_policy == 'run':
        # Git exports command-scope config to the hook and appends our
        # temporary hooksPath last. Preserve the preceding effective value.
        env = os.environ.copy()
        paths = subprocess.run([real_git, 'config', '--null', '--get-all', 'core.hooksPath'], env=env,
                               capture_output=True, check=False, timeout=10)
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
            return subprocess.run([str(original.resolve()), remote, url], input=payload, check=False).returncode
    return 0


def main():
    if sys.argv[1:2] == ['--hook'] and len(sys.argv) == 7:
        return hook(*sys.argv[2:])
    if sys.argv[1:2] == ['--prepare'] and len(sys.argv) >= 5:
        print(json.dumps(protected_arguments(sys.argv[2], sys.argv[4:], sys.argv[3], os.environ)))
        return 0
    if sys.argv[1:2] == ['--push'] and len(sys.argv) >= 4:
        return run_git_push(sys.argv[2], sys.argv[3:]).returncode
    if sys.argv[1:2] == ['--git'] and len(sys.argv) >= 3:
        from ai_commit import git_command_index
        real_git, *args = sys.argv[2:]
        found = git_command_index(args)
        if found and found[1] == 'push':
            return run_git_push(real_git, args).returncode
        os.execvp(real_git, [real_git, *args])
    raise ProtectionIncomplete('could not initialize the publication guard')


if __name__ == '__main__':
    try:
        sys.exit(main())
    except ProtectionIncomplete as error:
        print(f'{BLOCK_PREFIX}: {error}.', file=sys.stderr)
        sys.exit(1)
    except Exception:
        print(f'{BLOCK_PREFIX}: required scanning could not complete.', file=sys.stderr)
        sys.exit(1)
