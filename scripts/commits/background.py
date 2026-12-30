"""Durable staged commits and optional pushes, independent of VS Code."""
from __future__ import annotations

import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break


import file_lock as fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import subprocess
from platform_paths import background_process_options
import sys
import tempfile
import shutil
import time
from contextlib import contextmanager, nullcontext

import ai_commit as core
from sweetiebot_async_commit import (write_journal as _write_journal, read_journal,
                                    get_placeholder_prefix, alive, related_pending_jobs, new_job_id,
                                    BASE58_ID_PATTERN, PLACEHOLDER_SUBJECT_PATTERN)
from sweetiebot_diagnostics import log_event
from wrapper_dependencies import runtime_sources
from sensitive_commit_scan import REPORT_FILE, scan_in_subprocess, scan_snapshot
from push_protection import (BLOCK_PREFIX, REVIEW_ATTEMPT, REVIEW_NAME, ProtectionIncomplete, current_review, destination_digest,
                             git_adapter, read_review, run_git_push)
from sensitive_policy import configured_policy, destination_scopes

MARKER = 'sweetiebot-background-commit.json'
OLLAMA_WARNING = 'sweetiebot-ollama-warning.json'
LABEL = 'dev.ponyfactor.sweetiebot-commits'
TRANSACTION = 'sweetiebot-background-finalization.json'
FORKS = 'sweetiebot-background-forks.json'
TITLE_NOTES = 'refs/notes/sweetiebot-published-titles'
PARALLEL_JOBS = 6
COMPLETED_JOB_RETENTION_DAYS = 60


def transient_network_error(error):
    message = str(error).lower()
    return any(fragment in message for fragment in (
        'tls handshake timeout', 'i/o timeout', 'connection timed out',
        'connection reset', 'connection closed', 'connection refused',
        'temporary failure in name resolution', 'could not resolve host',
        'failed to connect', 'error connecting to api.github.com',
        'network is unreachable', 'no route to host', 'dial tcp: lookup',
    ))


def retry_network_read(operation):
    # Retry only the read-only pre-push guard; never repeat a commit or merge.
    for attempt in range(4):
        try:
            return operation()
        except RuntimeError as error:
            if not transient_network_error(error):
                raise
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


class RemoteVerificationUnavailable(RuntimeError):
    """An offline publication check must finish before finalizing a queued title."""


class SyncConflicts(RuntimeError):
    def __init__(self, paths, method='Lindsey sync'):
        self.paths = paths
        super().__init__(method + ' found merge conflicts: ' + ', '.join(paths)
                         + '. Your local commit and working files are preserved. '
                         'Stop the background push before resolving these conflicts.')


@contextmanager
def repository_lock(meta):
    with (Path(meta) / (MARKER + '.lock')).open('a+b') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


@contextmanager
def branch_sync_lock(meta, branch):
    name = 'sweetiebot-sync-' + hashlib.sha256(branch.encode()).hexdigest() + '.lock'
    with (Path(meta) / name).open('a+b') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def requested_push(job):
    """Read the latest persisted interactive checkbox; missing state fails closed."""
    policy = job.get('push_policy')
    if not policy:
        return job.get('push') is True
    try:
        window_policy = job.get('window_push_policy')
        if window_policy:
            try:
                window_value = json.loads(Path(window_policy).read_text(encoding='utf-8'))
            except FileNotFoundError:
                pass  # The window still inherits its Git setting.
            else:
                return isinstance(window_value, dict) and window_value.get('enabled') is True
        value = read_journal(Path(policy))
        return isinstance(value, dict) and value.get('enabled') is True
    except (OSError, ValueError):
        return False


def queue_entries(marker):
    owner = read_journal(marker)
    return owner.get('jobs', [owner]) if owner else []


def save_queue(marker, entries):
    # Keep completed descendants until earlier push retries finish, so the
    # queue still describes the complete local commit chain.
    while entries:
        job = read_journal(Path(entries[0]['directory']) / 'job.json')
        if not job or job['phase'] not in ('done', 'cancelled'):
            break
        entries = entries[1:]
    if entries:
        write_journal(marker, {**entries[0], 'jobs': entries})
    else:
        marker.unlink(missing_ok=True)


def recover_finalization(meta):
    """Replay the ref move and all descendant checkpoints after a crash."""
    file = Path(meta) / TRANSACTION
    transaction = read_journal(file)
    if not transaction:
        # Upgrade the previous single-job checkpoint if its CAS already landed.
        entries = queue_entries(Path(meta) / MARKER)
        if len(entries) == 1:
            journal = Path(entries[0]['directory']) / 'job.json'
            job = read_journal(journal)
            if job and job.get('replacement_sha') and branch_tip(job['branch']) == job['replacement_sha']:
                job.update(sha=job.pop('replacement_sha'), provisional=False, phase='committed')
                write_journal(journal, job)
        return
    moves = transaction.get('refs', [transaction])
    commands = ['start']
    for move in moves:
        actual = branch_tip(move['branch'])
        if actual not in (move['before'], move['after']):
            raise RuntimeError('The branch changed during message finalization; recovery was paused.')
        if transaction.get('checkout') and actual != move['after'] and move['branch'] == transaction['branch']:
            env = os.environ.copy()
            env.pop('GIT_INDEX_FILE', None)
            active = git('symbolic-ref', '--quiet', 'HEAD', check=False, env=env).stdout.strip()
            if active == move['branch']:
                # Two-tree checkout refuses overlapping edits and is replayable
                # if a crash occurs before the compare-and-swap below.
                result = git('read-tree', '-u', '-m', move['before'], move['after'],
                             check=False, env=env)
                if result.returncode:
                    raise RuntimeError('Local edits changed during branch sync; publication was paused.')
        if move['after']:
            commands.append(f"update {move['branch']} {move['after']} {actual}")
        elif actual:
            commands.append(f"delete {move['branch']} {actual}")
        else:
            commands.append(f"verify {move['branch']}")
    commands += ['prepare', 'commit']
    undo = transaction.get('undo')
    if undo:
        commands.insert(-2, 'update ORIG_HEAD ' + transaction['before'])
    reason = 'sweetiebot: undo pending commit' if undo else 'sweetiebot: finalize queued commit messages'
    git('update-ref', '-m', reason, '--stdin',
        input='\n'.join(commands) + '\n')
    for update in transaction['updates']:
        journal = Path(update['directory']) / 'job.json'
        job = read_journal(journal)
        job.update(update['values'])
        job.pop('replacement_sha', None)
        write_journal(journal, job)
        if 'tree' in update['values']:
            git('update-ref', 'refs/sweetiebot/jobs/' + job['id'], job['tree'])
    if 'forks' in transaction:
        write_journal(Path(meta) / FORKS, transaction['forks'])
    if undo:
        marker = Path(meta) / MARKER
        save_queue(marker, [entry for entry in queue_entries(marker) if entry['id'] != undo['id']])
        git('update-ref', '-d', 'refs/sweetiebot/jobs/' + undo['id'], undo['tree'])
    file.unlink()


def undo_pending_commit(expected_sha):
    """Undo the selected provisional tip without touching the index or files."""
    meta = Path(git('rev-parse', '--absolute-git-dir'))
    marker = meta / MARKER
    if not marker.exists() and not (meta / TRANSACTION).exists():
        return False
    with repository_lock(meta):
        recover_finalization(meta)
        branch = git('symbolic-ref', '--quiet', 'HEAD', check=False).stdout.strip()
        if not branch:
            return False
        tip = branch_tip(branch)
        entries = [(entry, read_journal(Path(entry['directory']) / 'job.json'))
                   for entry in queue_entries(marker)]
        selected = next(((entry, job) for entry, job in reversed(entries)
                         if job and job.get('branch') == branch and job.get('sha') == tip), None)
        if selected is None or not selected[1].get('provisional'):
            return False
        entry, job = selected
        if tip != expected_sha:
            raise RuntimeError('The last commit changed. Review it before trying Undo Last Commit again.')
        if (job['phase'] not in ('committed', 'generating', 'ready', 'finalizing')
                or git('show', '-s', '--format=%P', tip) != job['parent']):
            raise RuntimeError('This pending commit cannot be undone while it is being finalized.')
        if any((meta / name).exists() for name in
               ('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply')):
            raise RuntimeError('Finish the current Git operation before undoing the pending commit.')
        refs = git('for-each-ref', '--format=%(refname)', '--contains', tip, 'refs/heads', 'refs/remotes')
        if refs.splitlines() != [branch]:
            raise RuntimeError('Another branch contains this pending commit. Finish its title before undoing it.')
        write_journal(meta / TRANSACTION, dict(
            branch=branch, before=tip, after=job['parent'], undo=dict(id=job['id'], tree=job['tree']),
            updates=[dict(directory=entry['directory'],
                          values=dict(phase='cancelled', provisional=False, push=False, context=''))]))
        recover_finalization(meta)
        return True


def fork_branch(source, name, expected_head, destination=None, expected_tip=None):
    """Capture a pending base and its subscription under the finalizer's lock."""
    meta = Path(git('rev-parse', '--absolute-git-dir'))
    with repository_lock(meta):
        recover_finalization(meta)
        if state()[0] != expected_head:
            raise RuntimeError('The active branch changed while preparing the new branch.')
        if expected_tip and branch_tip(expected_head) != expected_tip:
            raise RuntimeError('The original branch advanced before the recovery fork. Review its commits.')
        if (meta / 'sweetiebot-async-commit.json').exists():
            raise RuntimeError('Wait for the existing commit message to finish before branching.')
        git('check-ref-format', '--branch', name)
        branch = 'refs/heads/' + name
        if branch_tip(branch):
            raise RuntimeError('The new branch already exists.')
        base = git('rev-parse', '--verify', source + '^{commit}')
        # Reject orphaned placeholders: there must be a live job to finish them.
        jobs = [read_journal(Path(entry['directory']) / 'job.json')
                for entry in queue_entries(meta / MARKER)]
        pending = {job['sha'] for job in jobs if job and job.get('provisional')}
        for line in git('log', '--format=%H%x00%s', base).splitlines():
            sha, _, subject = line.partition('\x00')
            if (re.fullmatch(PLACEHOLDER_SUBJECT_PATTERN, subject) and sha not in pending
                    and git('notes', '--ref=' + TITLE_NOTES, 'show', sha,
                            check=False).returncode):
                raise RuntimeError('The branch base contains an unfinished commit without a background job.')
        forks = read_journal(meta / FORKS) or {}
        forks[branch] = base
        # Save before creating the ref: a crash must never leave an untracked fork.
        write_journal(meta / FORKS, forks)
        if destination:
            git('worktree', 'add', '-b', name, '--', destination, base)
        else:
            git('checkout', '-b', name, base)
        return base



def linear_branch_extension(previous, actual):
    """Only accept unchanged queued history with plain single-parent descendants.

    Merges, resets, rewritten commits, and untracked placeholders require manual
    reconciliation. Never rewrite a branch without verifying its ancestry.
    """
    error = 'The branch advanced outside the queued commits; background work was paused.'
    if actual == previous:
        return []
    if not actual or git('merge-base', '--is-ancestor', previous, actual, check=False).returncode:
        raise RuntimeError(error)
    extension = git('rev-list', '--reverse', previous + '..' + actual).splitlines()
    parent = previous
    for sha in extension:
        subject = git('show', '-s', '--format=%s', sha)
        if (git('show', '-s', '--format=%P', sha) != parent
                or re.fullmatch(PLACEHOLDER_SUBJECT_PATTERN, subject)):
            raise RuntimeError(error)
        parent = sha
    if parent != actual:
        raise RuntimeError(error)
    return extension


def remote_contains_commit(job, sha):
    """Check the configured remote before modifying a queued commit's identity.

    A published commit cannot be retitled without rewriting its descendants.
    Fail closed if the remote is configured but its state cannot be verified.
    """
    remote, destination = job.get('remote'), job.get('destination')
    if not remote or not destination or git('remote', 'get-url', remote, check=False).returncode:
        return False
    error = ('Cannot verify whether queued commits are published; '
             'background finalization was paused to preserve shared history.')
    try:
        result = git('ls-remote', '--refs', remote, destination, check=False, timeout=8)
    except subprocess.TimeoutExpired:
        raise RemoteVerificationUnavailable(error) from None
    if result.returncode:
        if transient_network_error(result.stderr):
            raise RemoteVerificationUnavailable(error)
        raise RuntimeError(error)
    rows = [line.split() for line in result.stdout.splitlines()]
    if not rows:
        return False
    if len(rows) != 1 or len(rows[0]) != 2 or rows[0][1] != destination:
        raise RuntimeError(error)
    tip = rows[0][0]
    if not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', tip):
        raise RuntimeError(error)
    if git('cat-file', '-e', tip + '^{commit}', check=False).returncode:
        result = git('fetch', '--no-tags', '--no-write-fetch-head', remote, tip,
                     check=False, timeout=8)
        if result.returncode:
            if transient_network_error(result.stderr):
                raise RemoteVerificationUnavailable(error)
            raise RuntimeError(error)
    return git('merge-base', '--is-ancestor', sha, tip, check=False).returncode == 0


def require_unpublished_extension(job, extension):
    """Never reparent already-published external descendants."""
    if extension and remote_contains_commit(job, extension[0]):
        raise RuntimeError('Later commits are already published upstream. SweetieBot cannot '
                           'replace an earlier provisional commit message without rewriting '
                           'that published history; no force-push was attempted.')

def captured_chain(marker, branch, *, allow_extension=False, allow_finalized_advance=False):
    entries = [entry for entry in queue_entries(marker)
               if read_journal(Path(entry['directory']) / 'job.json')['branch'] == branch]
    jobs = [read_journal(Path(entry['directory']) / 'job.json') for entry in entries]
    actual = branch_tip(branch)
    if not jobs or any(not job or not job.get('sha') or job['branch'] != branch for job in jobs):
        raise RuntimeError('A queued local commit is incomplete or its branch changed.')
    previous = jobs[0]['parent']
    for job in jobs:
        if (job['parent'] != previous
                or git('show', '-s', '--format=%P', job['sha']) != previous
                or git('show', '-s', '--format=%T', job['sha']) != job['tree']):
            raise RuntimeError('The queued commit chain changed; background work was paused.')
        previous = job['sha']
    if actual != previous:
        if not allow_extension:
            raise RuntimeError('The branch advanced outside the queued commits; background work was paused.')
        if (allow_finalized_advance and all(not job.get('provisional')
                and not job.get('replacement_sha') for job in jobs)):
            # Publication does not rename or reparent commits. A completed queued
            # chain may be followed by ordinary external commits or merges.
            if (not actual or git('merge-base', '--is-ancestor', previous, actual,
                                  check=False).returncode):
                raise RuntimeError('The branch advanced outside the queued commits; background work was paused.')
            subjects = git('log', '--format=%s', previous + '..' + actual).splitlines()
            if any(re.fullmatch(PLACEHOLDER_SUBJECT_PATTERN, subject)
                   for subject in subjects):
                raise RuntimeError('The branch contains unfinished commit messages; background work was paused.')
        else:
            linear_branch_extension(previous, actual)
    return entries, jobs


def write_journal(path, value):
    _write_journal(path, value)
    if os.name == "nt":
        return  # Windows cannot open a directory with os.open.
    descriptor = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def jobs_home():
    return core.commit_jobs_directory()


def git(*args, check=True, **kwargs):
    kwargs = background_process_options(**kwargs)
    parsed = core.git_command_index(args)
    if parsed and parsed[1] == 'push':
        try:
            result = run_git_push(core.REAL_GIT, args, capture_output=True, text=True, **kwargs)
        except (ProtectionIncomplete, OSError, subprocess.TimeoutExpired) as error:
            detail = str(error) if isinstance(error, ProtectionIncomplete) else 'required scanning could not complete'
            raise RuntimeError(f'{BLOCK_PREFIX}: {detail}.') from None
    else:
        result = subprocess.run([core.REAL_GIT, *args], capture_output=True, text=True, **kwargs)
    if check and result.returncode:
        # Raw Git output can contain private diffs, URLs, or hook output.
        raise RuntimeError('Git operation failed; inspect the repository before retrying.')
    return result.stdout.strip() if check else result


def branch_tip(branch):
    return git('rev-parse', '--verify', branch, check=False).stdout.strip()


def state():
    return (git('symbolic-ref', '--quiet', 'HEAD'),
            git('rev-parse', '--verify', 'HEAD', check=False).stdout.strip())


def runtime():
    target = jobs_home() / 'runtime'
    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Copy the complete runtime import closure, including shared settings.
    for name, source in runtime_sources(importaliases.script_directory(__file__)).items():
        if source.resolve() == (target / name).resolve():
            continue
        fd, temporary = tempfile.mkstemp(dir=target)
        try:
            with os.fdopen(fd, 'wb') as output:
                output.write(source.read_bytes())
            os.replace(temporary, target / name)
        finally:
            Path(temporary).unlink(missing_ok=True)
    extension = importaliases.script_directory(__file__).parent / 'extension' / 'commits'
    for name, source in (('pony-git-publish.js', extension / 'pony' / 'publish.js'),
                         ('push-protection.js', extension / 'push-protection.js')):
        packaged = Path(__file__).with_name(name)
        if packaged.exists():
            source = packaged
        if source.resolve() != (target / name).resolve():
            fd, temporary = tempfile.mkstemp(dir=target)
            try:
                with os.fdopen(fd, 'wb') as output:
                    output.write(source.read_bytes())
                os.replace(temporary, target / name)
            finally:
                Path(temporary).unlink(missing_ok=True)
    return target / 'background-commit.py'

def enqueue_pony(request, start=True):
    """Durably accept one new profile without capturing or staging the user index."""
    pony = request.get('pony') or {}
    pack = str(pony.get('packId', '')).strip().lower()
    slug = str(pony.get('canonicalSlug') or pony.get('slug', '')).strip().lower()
    if pack == 'g4-stallions' and slug == 'hoofar':
        slug = 'hoo-far'
    if not all(re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,127}', value) for value in (pack, slug)):
        raise ValueError('Invalid pony identity.')
    stored = request.get('path')
    match = re.fullmatch(r'artwork-cache/' + re.escape(pack) + '/' + re.escape(slug) + r'/([a-f0-9]{64})\.json', stored or '')
    key = match.group(1) if match else None
    if not key and stored != f'{pack}/{slug}.json':
        raise ValueError('Unexpected pony profile path.')
    root = str(Path(git('rev-parse', '--show-toplevel')).resolve())
    meta = Path(git('rev-parse', '--absolute-git-dir'))
    relative = stored if key else 'ponies/' + stored
    profile = Path(root) / relative
    if not profile.is_file() or profile.is_symlink():
        raise ValueError('The pony profile must be a regular file.')
    # This path is exclusively a validated pony record, never an arbitrary file.
    record = json.loads(profile.read_text())
    if record.get('packId') != pack or record.get('slug') != slug:
        raise ValueError('Pony profile identity does not match its path.')
    if key:
        if (profile.resolve() != Path(root).resolve() / relative or profile.stat().st_size > 8192
                or record.get('version') != 1 or record.get('key') != key
                or not isinstance(record.get('url'), str)
                or hashlib.sha256(record['url'].encode()).hexdigest() != key):
            raise ValueError('Artwork reference identity does not match its path.')
    elif not isinstance(record.get('profile'), str) or not record['profile'].strip():
        raise ValueError('Invalid pony profile.')
    with repository_lock(meta):
        status = git('status', '--porcelain=1', '--untracked-files=all', '--', relative)
        receipt = meta / 'sweetiebot-pony-publish' / (f'{pack}--{slug}' + (f'--{key}' if key else '') + '.json')
        if status not in (f'?? {relative}', f'A  {relative}') and not receipt.exists():
            return {'queued': False, 'reason': 'existing-profile-preserved'}
        job_id = 'pony-' + hashlib.sha256((root + '\0' + stored).encode()).hexdigest()[:24]
        directory = jobs_home() / job_id
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        job = read_journal(directory / 'job.json')
        if not job or job.get('phase') == 'done':
            node = shutil.which('node') or next((str(candidate) for candidate in
                (Path('/opt/homebrew/bin/node'), Path('/usr/local/bin/node')) if candidate.is_file()), None)
            if not node:
                raise RuntimeError('Node is unavailable for pony publication.')
            job = dict(id=job_id, kind='pony-profile', root=root, gitdir=str(meta),
                       branch='refs/heads/main', pony=dict(packId=pack, slug=slug), path=stored,
                       node=node, phase='queued', attempts=0, nextAttemptAt=0)
            write_journal(directory / 'job.json', job)
    if start:
        script = runtime()
        install_agent(script)
        # Publish this profile without waiting for unrelated commit-title jobs.
        # The worker still checks its own repository's pending commit queue.
        launch_job(directory, script=script)
    return {'queued': True, 'id': job_id}


def work_pony(directory):
    """Use the existing scheduler and repository lock for scoped pony publication."""
    with (directory / 'worker.lock').open('a+b') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        file = directory / 'job.json'
        job = read_journal(file)
        if not job or job['phase'] in ('done', 'cancelled', 'blocked') or job.get('nextAttemptAt', 0) > time.time():
            return
        previous_cwd = os.getcwd()
        try:
            os.chdir(job['root'])
            if Path(git('rev-parse', '--absolute-git-dir')) != Path(job['gitdir']):
                raise RuntimeError('Repository metadata changed.')
            with repository_lock(job['gitdir']):
                if queue_entries(Path(job['gitdir']) / MARKER) or (Path(job['gitdir']) / 'sweetiebot-async-commit.json').exists():
                    job.update(phase='waiting', error='Waiting for the existing background commit and push.',
                               nextAttemptAt=time.time() + 60)
                    write_journal(file, job)
                    return
                helper = Path(__file__).with_name('pony-git-publish.js')
                if not helper.exists():
                    helper = importaliases.script_directory(__file__).parent / 'extension' / 'commits' / 'pony' / 'publish.js'
                env = os.environ.copy()
                env.pop('GIT_INDEX_FILE', None)
                env['GIT_TERMINAL_PROMPT'] = '0'
                env['SCM_TOOLKIT_REAL_GIT'] = core.REAL_GIT
                env['SWEETIEBOT_PUSH_PYTHON'] = sys.executable
                result = subprocess.run([job['node'], str(helper)],
                    input=json.dumps(dict(directory=job['root'], pony=job['pony'], path=job['path'])),
                    capture_output=True, text=True, env=env, timeout=600, **background_process_options())
                if result.returncode:
                    # The helper emits only its controlled error messages, not raw Git output.
                    raise RuntimeError(result.stderr.strip() or 'Pony publication will retry.')
                publication = json.loads(result.stdout)
                job.update(phase='done', publication=publication, nextAttemptAt=0)
                job.pop('error', None)
                write_journal(file, job)
        except Exception as error:
            attempts = job.get('attempts', 0) + 1
            phase = 'blocked' if str(error).startswith(BLOCK_PREFIX) else 'retrying'
            job.update(phase=phase, error=str(error), attempts=attempts,
                       nextAttemptAt=time.time() + min(60 * 2 ** min(attempts - 1, 3), 300))
            write_journal(file, job)
        finally:
            os.chdir(previous_cwd)


def install_agent(script):
    if sys.platform == 'win32':
        from windows_tasks import configure_task
        try:
            configure_task(LABEL, script, '--resume', 1)
        except (OSError, RuntimeError, subprocess.SubprocessError):
            # The current worker and VS Code startup recovery remain available
            # when an account cannot register scheduled tasks.
            log_event('background_commit', 'worker_start_pending', outcome='retry')
        return
    if sys.platform != 'darwin':
        return
    agent = Path.home() / 'Library/LaunchAgents' / (LABEL + '.plist')
    if agent.is_symlink():
        raise RuntimeError('Refusing a symlinked commit worker agent.')
    definition = {'Label': LABEL, 'ProgramArguments': [sys.executable, str(script), '--resume'],
                  'RunAtLoad': True, 'StartInterval': 60,
                  'StandardOutPath': '/dev/null', 'StandardErrorPath': '/dev/null'}
    agent.parent.mkdir(parents=True, exist_ok=True)
    agent.write_bytes(plistlib.dumps(definition))
    agent.chmod(0o600)
    service = f'gui/{os.getuid()}/{LABEL}'
    if subprocess.run(['/bin/launchctl', 'print', service], capture_output=True).returncode:
        subprocess.run(['/bin/launchctl', 'bootstrap', f'gui/{os.getuid()}', str(agent)],
                       check=True, capture_output=True)


def normalization_cleared_changes(paths, tree):
    return bool(paths) and tree == git('rev-parse', 'HEAD^{tree}', check=False).stdout.strip()


def prepare_staged_preflight(preserve_whitespace=False):
    """Capture the staged tree under the queue lock before size inspection."""
    meta = Path(git('rev-parse', '--absolute-git-dir'))
    with repository_lock(meta):
        paths = []
        if not preserve_whitespace and core.staged_whitespace_enabled():
            paths = core.normalize_staged_final_newlines()
        tree = git('write-tree')
        return {'stagedTree': tree, 'whitespaceOnly': normalization_cleared_changes(paths, tree)}


def group_git(*args, env=None, input_data=None):
    result = subprocess.run([core.REAL_GIT, '--literal-pathspecs', *args],
                            env=env, input=input_data, capture_output=True, **background_process_options())
    if result.returncode:
        raise RuntimeError('Could not capture the selected staging group.')
    return result.stdout


def group_changed_paths(parent, tree):
    return {os.fsdecode(name) for name in group_git(
        'diff', '--no-renames', '--name-only', '-z', parent, tree, '--').split(b'\x00') if name}


def selected_group_tree(selection, parent, full_tree):
    if not isinstance(selection, dict):
        raise ValueError('Invalid staging group selection.')
    paths = selection.get('paths')
    if (not isinstance(paths, list) or not paths or len(paths) > 100_000
            or any(not isinstance(name, str) or not name or '\x00' in name
                   or Path(name).is_absolute() or '..' in Path(name).parts for name in paths)
            or len(set(paths)) != len(paths)):
        raise ValueError('Invalid staging group paths.')
    chosen = set(paths)
    if not chosen <= group_changed_paths(parent, full_tree):
        raise RuntimeError('The selected staged paths changed; review and retry.')
    names = group_git('diff', '--find-renames', '--name-status', '-z',
                      parent, full_tree, '--').split(b'\x00')
    while names and names[0]:
        status = names.pop(0)
        entry = [os.fsdecode(names.pop(0))]
        if status.startswith((b'R', b'C')):
            entry.append(os.fsdecode(names.pop(0)))
        if chosen.intersection(entry) and not chosen.issuperset(entry):
            raise RuntimeError('Select both sides of a staged rename.')
    with tempfile.TemporaryDirectory(prefix='sweetiebot-group-index-') as temporary:
        env = {**os.environ, 'GIT_INDEX_FILE': str(Path(temporary) / 'index')}
        group_git('read-tree', parent, env=env)
        # Read exact selected blobs from the immutable full staged tree.
        # Remove all selected paths first to support deletions and renames.
        group_git('update-index', '--force-remove', '-z', '--stdin',
                  env=env, input_data=b''.join(os.fsencode(name) + b'\x00' for name in paths))
        entries = group_git('ls-tree', '-r', '-z', full_tree, '--', *paths)
        records = []
        for entry in entries.split(b'\x00'):
            if not entry:
                continue
            meta, name = entry.split(b'\t', 1)
            mode, _, blob = meta.split()
            if os.fsdecode(name) not in chosen:
                raise RuntimeError('The staging selection overlaps another path.')
            records.append(mode + b' ' + blob + b'\t' + name + b'\x00')
        if records:
            group_git('update-index', '-z', '--index-info', env=env, input_data=b''.join(records))
        tree = git('write-tree', env=env)
    if group_changed_paths(parent, tree) != chosen:
        raise RuntimeError('The captured tree differs from the selected staging group.')
    return tree


def prepare_group_preflight(selection):
    meta = Path(git('rev-parse', '--absolute-git-dir'))
    with repository_lock(meta):
        branch, parent = state()
        full_tree = git('write-tree')
        if not parent or selection.get('parent') != parent or selection.get('fullTree') != full_tree:
            raise RuntimeError('The branch or staged content changed; refresh and retry.')
        if any((meta / name).exists() for name in
               ('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply',
                'sequencer', 'BISECT_LOG')):
            raise RuntimeError('Finish the current Git operation before committing a staging group.')
        selected_group_tree(selection, parent, full_tree)
        if selection.get('preserveWhitespace') is not True and core.staged_whitespace_enabled():
            core.normalize_staged_final_newlines(selection['paths'])
        normalized = git('write-tree')
        if state() != (branch, parent) or not group_changed_paths(full_tree, normalized) <= set(selection['paths']):
            raise RuntimeError('The branch or staged content changed; refresh and retry.')
        tree = selected_group_tree(selection, parent, normalized)
        return {'paths': selection['paths'], 'parent': parent, 'fullTree': normalized, 'tree': tree}


def validated_preflight_files(snapshot, tree, parent, group=False):
    """Consume an approved VS Code snapshot only for its exact tree and HEAD.

    A verified source snapshot avoids another Git blob-size walk during
    oversized-commit splitting. Its shape is checked before any local commit.
    """
    if not isinstance(snapshot, dict) or snapshot.get('version') != 1:
        raise ValueError('Invalid staged-inspection snapshot.')
    if snapshot.get('tree') != tree or snapshot.get('parent') != parent:
        raise RuntimeError('Staged changes changed after the commit-size check. Review and retry.')
    entries = snapshot.get('files')
    diff = snapshot.get('diff')
    warnings = snapshot.get('approvedWarnings')
    if (not isinstance(entries, list) or len(entries) > 100_000
            or not isinstance(diff, dict) or not isinstance(warnings, list)
            or len(warnings) > 20 or any(not isinstance(w, str) or len(w) > 500 for w in warnings)):
        raise ValueError('Invalid staged-inspection snapshot.')
    if (any(not isinstance(diff.get(key), int) or isinstance(diff[key], bool) or diff[key] < 0
            for key in ('totalBytes', 'totalLines'))
            or not isinstance(diff.get('sections'), list)
            or len(diff['sections']) > 100_000
            or any(not isinstance(section, dict)
                   or any(not isinstance(section.get(key), int)
                          or isinstance(section[key], bool) or section[key] < 0
                          for key in ('bytes', 'lines'))
                   for section in diff['sections'])):
        raise ValueError('Invalid staged-inspection diff metrics.')
    files = []
    seen = set()
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {'path', 'size'}:
            raise ValueError('Invalid staged-inspection file metadata.')
        path, size = entry['path'], entry['size']
        if (not isinstance(path, str) or not path or '\x00' in path
                or not isinstance(size, int) or isinstance(size, bool) or size < 0
                or path in seen):
            raise ValueError('Invalid staged-inspection file metadata.')
        seen.add(path)
        files.append((path, size))
    # Names are inexpensive to verify and prevent a malformed snapshot from
    # omitting a file, while the expensive blob-size query is never repeated.
    current = ([os.fsdecode(name) for name in group_git('diff', '--name-only', '-z', parent, tree, '--').split(b'\x00') if name]
               if group else [name for name in git('diff', '--cached', '--name-only', '-z').split('\x00') if name])
    if current != [path for path, _ in files]:
        raise RuntimeError('Staged changes changed after the commit-size check. Review and retry.')
    if diff['totalLines'] > diff['totalBytes'] + 1:
        raise ValueError('Invalid staged-inspection diff metrics.')
    if sum(part['bytes'] for part in diff['sections']) > diff['totalBytes']:
        raise ValueError('Invalid staged-inspection diff metrics.')
    return files


def retire_failed_uncommitted_job(meta, branch, parent):
    """A rejected local commit must not pin future attempts to its old tree.

    Called under the repository lock. Keep the journal and snapshot ref for
    recovery; never retire a job which created a commit or moved its branch.
    """
    marker = Path(meta) / MARKER
    entries = queue_entries(marker)
    if not entries or (Path(meta) / TRANSACTION).exists():
        return
    directory = Path(entries[0]['directory'])
    with (directory / 'worker.lock').open('a+b') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        job = read_journal(directory / 'job.json')
        if (not job or job.get('phase') != 'blocked' or job.get('sha')
                or job.get('branch') != branch or job.get('parent') != parent
                or branch_tip(branch) != parent):
            return
        job.update(phase='cancelled', context='', superseded_uncommitted=True)
        write_journal(directory / 'job.json', job)
        save_queue(marker, entries)


def commit_hook_environment():
    """GUI/launchd workers need installed hook tools as well as system Git.

    Preserve the caller's tool precedence and add conventional tool locations
    without sourcing shell profiles or changing Git's signing configuration.
    """
    return core.hook_environment()


def commit_failure_message(result):
    """Classify Git failures without retaining arbitrary hook output or secrets."""
    output = '\n'.join((result.stderr or '', result.stdout or '')).lower()
    if any(text in output for text in ('gpg failed to sign', 'failed to sign the data',
                                       'signing failed', 'could not load public key')):
        reason = 'Commit signing failed. Unlock or repair your configured signing tool and retry.'
    elif re.search(r'(?:pnpm|npm|node|yarn): (?:command )?not found', output) or any(
            text in output for text in ('command not found: pnpm', 'command not found: node',
                                        'env: node: no such file or directory')):
        reason = 'A Git hook could not find Node or its package manager. Fix the hook environment and retry.'
    elif 'index.lock' in output and ('file exists' in output or 'unable to create' in output):
        reason = 'The Git index is locked. Wait for the other Git operation to finish and retry.'
    elif 'unable to auto-detect email address' in output or 'author identity unknown' in output:
        reason = 'Git author identity is missing. Configure user.name and user.email and retry.'
    elif 'pre-commit' in output or 'commit-msg' in output or 'husky' in output:
        reason = 'A Git commit hook rejected the changes. Run the repository checks, fix their failures, and retry.'
    else:
        reason = 'Check the repository commit hooks and configured signing tool before retrying.'
    return f'Background Git commit failed (exit {result.returncode}). {reason}'


def snapshot_file_sizes(base, tree):
    """Inspect changed object metadata without rendering a patch or finding renames."""
    raw = core.git_bytes('diff-tree', '--no-commit-id', '-r', '--raw', '-z',
                         '--no-renames', base, tree)
    if raw.returncode:
        raise RuntimeError('Could not inspect captured file metadata.')
    fields = raw.stdout.split(b'\0')[:-1]
    if len(fields) % 2:
        raise RuntimeError('Invalid captured file metadata.')
    changed = {}
    for metadata, path in zip(fields[::2], fields[1::2]):
        _old_mode, mode, _old_sha, sha, _status = metadata.split()
        if mode in (b'100644', b'100755', b'120000'):
            changed[os.fsdecode(path)] = sha
    sizes = {}
    if changed:
        checked = core.git_bytes('cat-file', '--batch-check=%(objectname) %(objectsize)',
                                 input_data=b'\n'.join(dict.fromkeys(changed.values())) + b'\n')
        if checked.returncode:
            raise RuntimeError('Could not measure captured Git objects.')
        for line in checked.stdout.splitlines():
            sha, size = line.split()
            sizes[sha] = int(size)
    return [(path, sizes[sha]) for path, sha in changed.items()]


def captured_diff_warnings(job):
    """GitHub display limits are advisory; inspect only the immutable snapshot."""
    base = job['parent'] or git('hash-object', '-w', '-t', 'tree', '--stdin', input='')
    args = ('diff', '--no-ext-diff', '--no-textconv', '--no-color')
    patch = core.git_bytes(*args, base, job['tree'])
    names = core.git_bytes(*args, '--name-only', '-z', base, job['tree'])
    if patch.returncode or names.returncode:
        raise RuntimeError('Could not validate the captured diff.')
    raw = patch.stdout
    files = [os.fsdecode(name) for name in names.stdout.split(b'\0') if name]
    def lines(data):
        return data.count(b'\n') + int(bool(data) and not data.endswith(b'\n'))
    starts = [match.start() for match in re.finditer(rb'^diff --git ', raw, re.MULTILINE)]
    sections = [raw[start:end] for start, end in zip(starts, starts[1:] + [len(raw)])]
    warnings = []
    if lines(raw) > 20000:
        warnings.append('the diff exceeds 20,000 lines')
    if len(raw) > 1000000:
        warnings.append('the raw diff exceeds 1 MB')
    if len(files) > 300:
        warnings.append('more than 300 files are changed')
    renderable = {'.avif', '.bmp', '.gif', '.heic', '.jpeg', '.jpg', '.png', '.svg',
                  '.tif', '.tiff', '.webp', '.pdf', '.geojson'}
    if sum(Path(path).suffix.lower() in renderable for path in files) > 25:
        warnings.append('more than 25 renderable files are changed')
    if any(lines(section) > 20000 for section in sections):
        warnings.append('a file diff exceeds 20,000 lines')
    if any(len(section) > 500000 for section in sections):
        warnings.append('a file diff exceeds 500 KB')
    return warnings


def enqueue(request, start=True):
    root = git('rev-parse', '--show-toplevel')
    meta = Path(git('rev-parse', '--absolute-git-dir'))
    marker = meta / MARKER
    with (meta / (MARKER + '.lock')).open('a+b') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        branch, parent = state()
        expected_branch = request.get('expectedBranch')
        if expected_branch is not None and branch != 'refs/heads/' + expected_branch:
            raise RuntimeError('The branch changed before background commit enqueue.')
        expected_head = request.get('expectedHead')
        if expected_head is not None:
            if not isinstance(expected_head, str) or not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', expected_head):
                raise ValueError('Invalid standalone attribution parent.')
            if parent != expected_head:
                raise RuntimeError('The standalone checkout changed before commit capture.')
        retire_failed_uncommitted_job(meta, branch, parent)
        dependencies = related_pending_jobs(core.REAL_GIT, [])
        # A branch explicitly forked under the background finalizer may queue
        # descendants of its inherited provisional commit. This is not an
        # unrelated branch: the recorded fork tip pins the allowed ancestry.
        fork_base = (read_journal(meta / FORKS) or {}).get(branch)
        def owns_pending_ancestor(record):
            job = record['job']
            if job.get('branch') == branch:
                return True
            return bool(fork_base and job.get('sha') and
                        git('merge-base', '--is-ancestor', job['sha'], fork_base,
                            check=False).returncode == 0)
        if any(record['kind'] == 'legacy' or record['directory'] != meta
               or not owns_pending_ancestor(record) for record in dependencies):
            raise RuntimeError('Wait for the existing commit message to finish before queuing another commit.')
        recover_finalization(meta)
        entries = queue_entries(marker)
        if any(read_journal(Path(entry['directory']) / 'job.json')['branch'] == branch
               for entry in entries):
            captured_chain(marker, branch)
        if any((meta / name).exists() for name in
               ('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply')):
            raise RuntimeError('Finish the current Git operation before queuing a commit.')
        message = request.get('message', '')
        context = request.get('context', '')
        trailer = request.get('trailer', '')
        description = request.get('description', '')
        if not all(isinstance(value, str) and '\x00' not in value
                   for value in (message, context, trailer, description)):
            raise ValueError('Invalid background commit request.')
        if trailer and ('\n' in trailer or not trailer.startswith('Co-authored-by: ')):
            raise ValueError('Invalid co-author trailer.')
        if not message.strip() and not core.feature_enabled():
            raise RuntimeError('Enter a commit message; automatic commit titles are disabled.')
        # The VS Code command inspected the exact staged tree once. Reject
        # later staged edits without rescanning its diff or blob sizes; this
        # also protects the time spent capturing optional Codex context.
        group = request.get('groupSelection')
        defer_diff = (request.get('deferDiffInspection') is True and not message.strip()
                      and group is None and request.get('paths') is None
                      and request.get('expectedTree') is None)
        group_tree = None
        if group is not None:
            if (not isinstance(group, dict) or request.get('paths') is not None
                    or group.get('parent') != parent or group.get('fullTree') != git('write-tree')):
                raise RuntimeError('The branch or staged content changed; refresh and retry.')
            group_tree = selected_group_tree(group, parent, group['fullTree'])
            if group_tree != group.get('tree') or group_tree != request.get('expectedTree'):
                raise RuntimeError('The selected staging group changed; review and retry.')
        expected_tree = request.get('expectedTree')
        if expected_tree is not None:
            if (not isinstance(expected_tree, str)
                    or not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', expected_tree)):
                raise ValueError('Invalid approved staged-tree identifier.')
            if (group_tree or git('write-tree')) != expected_tree:
                raise RuntimeError(
                    'Staged changes changed after the commit-size check. '
                    'Review the staged selection and retry the commit.'
                )
        normalized_tree = request.get('normalizedTree')
        normalized_paths = []
        if normalized_tree is not None:
            # Only the exact approved index can skip a second normalization.
            # Legacy and direct callers continue normalizing inside enqueue.
            if (not isinstance(normalized_tree, str)
                    or normalized_tree != expected_tree
                    or request.get('validatedSnapshot') is None):
                raise ValueError('Invalid pre-normalized staged-tree identifier.')
        elif group is not None:
            raise ValueError('A staging group requires normalized, approved preflight metadata.')
        elif request.get('skipSpellcheck') is not True and core.staged_whitespace_enabled():
            normalized_paths = core.normalize_staged_final_newlines()
        tree = group_tree or git('write-tree')
        # Legacy normalization can modify the tree; never reuse its old
        # approval without another staged-tree verification.
        if expected_tree is not None and tree != expected_tree:
            raise RuntimeError(
                'Staged changes changed after the commit-size check. '
                'Review the staged selection and retry the commit.'
            )
        snapshot = request.get('validatedSnapshot')
        blob_sizes = None
        if snapshot is not None:
            if expected_tree is None:
                raise ValueError('A staged-inspection snapshot requires an approved tree.')
            blob_sizes = validated_preflight_files(snapshot, tree, parent, group=group is not None)
        if normalization_cleared_changes(normalized_paths, tree):
            return {'queued': False, 'cancelled': True, 'reason': 'whitespace-normalized'}
        if defer_diff:
            baseline = git('rev-parse', parent + '^{tree}') if parent else git(
                'hash-object', '-w', '-t', 'tree', '--stdin', input='')
            if tree == baseline:
                raise RuntimeError('Stage the intended changes before queuing a commit.')
            blob_sizes = snapshot_file_sizes(baseline, tree)
            # Preserve the interactive large-file warning/splitting flow for
            # exceptional payloads. No placeholder has been created yet.
            if (any(size > 50 * 1024**2 for _, size in blob_sizes)
                    or (not trailer and sum(size for _, size in blob_sizes) > core.AUTO_SPLIT_TARGET_BYTES)):
                return {'queued': False, 'requireFullPreflight': True}
        if not message.strip() and not defer_diff:
            if blob_sizes is None:
                files = [name for name in core.git_output(
                    'diff', '--cached', '--name-only', '-z').split('\x00') if name]
            else:
                files = [name for name, _ in blob_sizes]
            if not trailer and len(core.github_split_groups(files, blob_sizes)) > 1:
                return {'queued': False}  # Preserve the existing oversized-commit splitter.
        selected = request.get('paths')
        if selected is not None:
            if (not isinstance(selected, list) or not selected or len(selected) > 100
                    or any(not isinstance(name, str) or not name or Path(name).is_absolute()
                           or '..' in Path(name).parts or '\x00' in name or '\n' in name
                           or Path(name).suffix.lower() not in ('.md', '.mdx') for name in selected)):
                raise ValueError('Invalid reviewed spellcheck file selection.')
            entries_for_paths = git('--literal-pathspecs', 'ls-files', '--stage', '-z', '--', *selected)
            entries_list = [entry for entry in entries_for_paths.split('\x00') if entry]
            if {entry.partition('\t')[2] for entry in entries_list} != set(selected) or any(' 0\t' not in entry for entry in entries_list):
                raise RuntimeError('The reviewed spellcheck index entries changed.')
            with tempfile.TemporaryDirectory(prefix='sweetiebot-reviewed-index-') as temporary:
                env = os.environ.copy()
                env['GIT_INDEX_FILE'] = str(Path(temporary) / 'index')
                git('read-tree', parent, env=env)
                git('update-index', '-z', '--index-info', input=entries_for_paths + ('\x00' if not entries_for_paths.endswith('\x00') else ''), env=env)
                tree = git('write-tree', env=env)
        if group is not None and (state() != (branch, parent) or git('write-tree') != group['fullTree']):
            raise RuntimeError('The branch or staged content changed; refresh and retry.')
        if not defer_diff:
            baseline = git('rev-parse', 'HEAD^{tree}', check=False).stdout.strip()
            if tree == baseline or not git('diff', '--cached', '--name-only'):
                raise RuntimeError('Stage the intended changes before queuing a commit.')
        if expected_head is not None and state() != (branch, parent):
            raise RuntimeError('The standalone checkout changed before commit capture.')
        expected_paths = request.get('expectedPaths')
        if expected_paths is not None:
            if (expected_head is None or not isinstance(expected_paths, list) or not expected_paths
                    or any(not isinstance(name, str) or not name or Path(name).is_absolute()
                           or '..' in Path(name).parts or '\x00' in name or '\n' in name
                           for name in expected_paths)):
                raise ValueError('Invalid standalone attributed file list.')
            actual_paths = {name for name in core.git_output('diff-tree', '--no-commit-id', '--no-renames',
                            '-r', '--name-only', '-z', parent, tree).split('\x00') if name}
            if actual_paths != set(expected_paths):
                raise RuntimeError('The captured tree differs from the attributed file list.')
        upstream = git('for-each-ref', '--format=%(upstream:remotename)|%(upstream:remoteref)', branch)
        remote, _, destination = upstream.partition('|')
        tracking = bool(remote and destination)
        remote = remote or request.get('remote', 'origin')
        destination = destination or branch
        # A remote-less repository is local-only even when Commit & Push is on.
        has_remote = bool(git('remote'))
        push_policy = request.get('pushPolicy') if has_remote else None
        if push_policy is not None and (not isinstance(push_policy, str)
                                        or not Path(push_policy).is_absolute()):
            raise ValueError('Invalid background push policy path.')
        window_policy = request.get('windowPushPolicy') if push_policy else None
        if window_policy is not None and (not isinstance(window_policy, str)
                                          or not Path(window_policy).is_absolute()):
            raise ValueError('Invalid window push policy path.')
        push = request.get('push') is True and has_remote
        if push and not push_policy and (not isinstance(remote, str) or remote.startswith('-')
                     or git('remote', 'get-url', remote, check=False).returncode != 0):
            raise RuntimeError('Configure the push remote before queuing Commit & Push.')
        script = runtime()
        if start:
            install_agent(script)
        directory = jobs_home() / new_job_id()
        directory.mkdir(mode=0o700)
        job = dict(id=directory.name, root=root, gitdir=str(meta), branch=branch, parent=parent,
                   tree=tree, message=message, context=context[-6000:], trailer=trailer, description=description[:6000],
                   push=push, remote=remote, destination=destination, tracking=tracking,
                   sign=request.get('sign') is True, signoff=request.get('signoff') is True,
                   no_verify=request.get('noVerify') is True,
                   skip_spellcheck=request.get('skipSpellcheck') is True,
                   defer_diff_inspection=defer_diff,
                   include_description=core.should_add_default_branch_description(),
                   phase='preparing', enqueue_pid=os.getpid())
        scan_background = git('config', '--type=bool', '--get', 'sweetiebot.sensitive-scan',
                              check=False).stdout.strip() == 'true'
        scopes = ()
        if isinstance(remote, str) and remote and not remote.startswith('-'):
            push_url = git('remote', 'get-url', '--push', remote, check=False).stdout.strip()
            scopes = destination_scopes(push_url)
        model = core.git_config_string('sweetiebot.sensitive-scan-model', '')
        vision = core.git_config_string('sweetiebot.sensitive-scan-vision-model', '')
        try:
            policy = configured_policy(scopes, background=scan_background, text_model=model, vision_model=vision)
        except (OSError, ValueError, RuntimeError):
            policy = None
        if policy is None or policy.background:
            job.update(sensitive_scan=True, sensitive_scan_model=model, sensitive_vision_model=vision,
                       sensitive_policy_scopes=scopes)
        if push_policy:
            job['push_policy'] = push_policy
        if window_policy:
            job['window_push_policy'] = window_policy
        write_journal(directory / 'job.json', job)
        git('update-ref', 'refs/sweetiebot/jobs/' + job['id'], job['tree'])
        entries.append({'id': job['id'], 'directory': str(directory)})
        save_queue(marker, entries)
        # Finish Git's local commit before acknowledging the click. Only message
        # generation and publication belong in the detached worker.
        work(directory, commit_only=True)
        job = read_journal(directory / 'job.json')
        if job['phase'] == 'blocked' or not job.get('sha'):
            raise RuntimeError(job.get('error', 'Could not create the local commit.'))
    if start:
        try:
            subprocess.Popen([sys.executable, str(script), '--resume'], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, close_fds=True, **background_process_options())
        except OSError:
            # The registered agent will pick up the already accepted job.
            log_event('background_commit', 'worker_start_pending', outcome='retry',
                      repository=Path(job['root']).name, job_id=job['id'])
    return {'queued': True, 'id': job['id']}


def matches_commit(job, sha):
    if not sha:
        return False
    return (git('show', '-s', '--format=%T', sha) == job['tree']
            and git('show', '-s', '--format=%P', sha) == job['parent']
            and (git('show', '-s', '--format=%B', sha).strip() == job['message'].strip()
                 or git('reflog', '-1', '--format=%gs').startswith('sweetiebot-background:' + job['id'] + ':')))


def commit_has_signature(sha):
    """Inspect the existing commit, not just explicit VS Code signing flags.

    Git's commit-tree does not inherit commit.gpgsign like git commit does.
    An unsigned rewrite must never replace a locally signed provisional commit,
    or a signed descendant that needs a different parent.
    """
    headers = git('cat-file', '-p', sha).partition('\n\n')[0]
    return any(line.startswith(('gpgsig ', 'gpgsig-sha256 '))
               for line in headers.splitlines())


def rewritten_commit(job, parent, message):
    fields = git('show', '-s', '--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI', job['sha']).split('\x00')
    env = os.environ.copy()
    for prefix, values in (('AUTHOR', fields[:3]), ('COMMITTER', fields[3:])):
        for key, value in zip(('NAME', 'EMAIL', 'DATE'), values):
            env['GIT_' + prefix + '_' + key] = value
    args = ['commit-tree', job['tree']]
    if parent:
        args += ['-p', parent]
    # The initial git commit honors commit.gpgsign and can be signed even when
    # the VS Code request did not include an explicit sign flag. Re-sign the
    # replacement (and every rewritten descendant) using local Git settings.
    signed = job['sign'] or commit_has_signature(job['sha'])
    if signed:
        args.append('-S')
    replacement = git(*args, input=message + '\n', env=env)
    if signed and not commit_has_signature(replacement):
        raise RuntimeError('Git returned an unsigned replacement for a signed commit.')
    return replacement


def finalize_message(directory, job):
    """Finalize one message and reparent its queued descendants atomically."""
    meta = Path(job['gitdir'])
    with repository_lock(meta):
        recover_finalization(meta)
        journal = directory / 'job.json'
        current = read_journal(journal)
        if not current.get('provisional'):
            job.update(current)
            return
        marker = meta / MARKER
        entries, jobs = captured_chain(marker, job['branch'], allow_extension=True)
        position = next(i for i, item in enumerate(jobs) if item['id'] == job['id'])
        if any(item.get('provisional') for item in jobs[:position]):
            raise RuntimeError('An earlier queued commit message must finish first.')
        if current['phase'] != 'finalizing':
            current['phase'] = 'finalizing'
            write_journal(journal, current)
        before = branch_tip(current['branch'])
        extension = linear_branch_extension(jobs[-1]['sha'], before)
        if remote_contains_commit(current, current['sha']):
            # The provisional commit (not just the later web commits) is already
            # public. Preserve the exact shared SHA, tree, and descendants.
            # A local Git note makes the generated title recoverable without
            # changing the repository history or pushing a new commit.
            proposed = current['message']
            note = git('notes', '--ref=' + TITLE_NOTES, 'show', current['sha'],
                       check=False)
            if not note.returncode and note.stdout.strip() != proposed.strip():
                raise RuntimeError('A different saved title exists for this published commit.')
            if note.returncode:
                git('notes', '--ref=' + TITLE_NOTES, 'add', '-m', proposed,
                    current['sha'])
            original = git('show', '-s', '--format=%B', current['sha'])
            current.update(message=original, suggested_message=proposed,
                           published_title_unapplied=True, provisional=False,
                           phase='committed',
                           title_warning=('Generated title saved in local Git notes; '
                                          'the published commit message was not changed.'))
            write_journal(directory / 'job.json', current)
            job.update(current)
            log_event('background_commit', 'published_title_preserved',
                      outcome='warning', commit_sha=current['sha'])
            return
        require_unpublished_extension(current, extension)
        parent = current['parent']
        updates = []
        replacements = {}
        for entry, item in zip(entries[position:], jobs[position:]):
            message = current['message'] if item['id'] == job['id'] else git('show', '-s', '--format=%B', item['sha'])
            sha = rewritten_commit(item, parent, message)
            replacements[item['sha']] = sha
            values = {'sha': sha, 'parent': parent}
            if item['id'] == job['id']:
                values.update(provisional=False, phase='committed')
            updates.append({'directory': entry['directory'], 'values': values})
            parent = sha
        for sha in extension:
            item = dict(sha=sha, tree=git('show', '-s', '--format=%T', sha), sign=False)
            rewritten = rewritten_commit(item, parent, git('show', '-s', '--format=%B', sha))
            replacements[sha] = rewritten
            parent = rewritten
        if extension:
            # Preserve the old tip for recovery; the ref transaction uses CAS.
            git('update-ref', 'refs/sweetiebot/recovery/' + current['id'] + '/' + before, before)
        moves = [dict(branch=current['branch'], before=before, after=parent)]
        forks = read_journal(meta / FORKS) or {}
        remaining = dict(forks)
        while remaining:
            advanced = False
            for branch, base in list(remaining.items()):
                if base not in replacements:
                    continue
                tip = branch_tip(branch)
                if not tip or git('merge-base', '--is-ancestor', base, tip, check=False).returncode == 1:
                    forks.pop(branch, None)  # Deleted or deliberately reset fork.
                    del remaining[branch]
                    continue
                for sha in git('rev-list', '--reverse', base + '..' + tip).splitlines():
                    if sha in replacements:
                        continue
                    parents = git('show', '-s', '--format=%P', sha).split()
                    if len(parents) != 1 or parents[0] not in replacements:
                        raise RuntimeError('A fork contains merged or changed history; message finalization was paused.')
                    item = dict(sha=sha, tree=git('show', '-s', '--format=%T', sha), sign=False)
                    replacements[sha] = rewritten_commit(item, replacements[parents[0]],
                                                          git('show', '-s', '--format=%B', sha))
                moves.append(dict(branch=branch, before=tip, after=replacements[tip]))
                forks[branch] = replacements[base]
                del remaining[branch]
                advanced = True
            if not advanced:
                break
        updated = {entry['directory'] for entry in updates}
        for entry in queue_entries(marker):
            if entry['directory'] in updated:
                continue
            item = read_journal(Path(entry['directory']) / 'job.json')
            if item.get('sha') in replacements:
                updates.append(dict(directory=entry['directory'], values=dict(
                    sha=replacements[item['sha']], parent=replacements.get(item['parent'], item['parent']))))
        write_journal(meta / TRANSACTION, dict(branch=current['branch'], before=before,
                                             after=parent, updates=updates, refs=moves, forks=forks))
        recover_finalization(meta)
        job.update(read_journal(directory / 'job.json'))


def captured_diff(job):
    base = job['parent'] or git('hash-object', '-w', '-t', 'tree', '--stdin', input='')
    args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color']
    # Git can emit non-UTF-8 text from blobs it treats as text. Replace invalid
    # bytes in the title prompt without changing the snapshot or its paths.
    stat = git(*args, '--stat', base, job['tree'], encoding='utf-8', errors='replace')
    diff = git(*args, '--unified=2', base, job['tree'], encoding='utf-8', errors='replace')
    files = git(*args, '--name-only', '-z', base, job['tree']).split('\x00')
    return stat, diff, [name for name in files if name]


def branch_recovery_candidate(job):
    error = job.get('error', '').lower()
    return bool(job.get('sha') and ('branch changed' in error
                or 'branch advanced' in error
                or (job.get('provisional') and (
                    'published upstream' in error
                    or 'cannot verify whether queued commits are published' in error))))


def permanent_push_error(job, result):
    """Stop retrying deterministic rejections; never expose raw Git output."""
    output = '\n'.join((result.stderr or '', result.stdout or ''))
    guarded = next((line for line in output.splitlines() if line.startswith(BLOCK_PREFIX)), '')
    if guarded:
        return guarded
    if re.search(r'(?:pre-push|husky)', output, re.IGNORECASE) and re.search(
            r'command not found|not found|cannot find', output, re.IGNORECASE):
        return ('Push blocked: a Git pre-push hook could not find a required tool. '
                'Install the repository hook dependencies, or enable Source control → '
                'Skip Git hooks in Sweetiebot settings, then retry the push.')
    if not re.search(
            r"cannot lock ref 'refs/heads/[^']+': 'refs/heads/[^']+' exists; cannot create 'refs/heads/[^']+'",
            output, re.IGNORECASE):
        return None
    destination = job['destination'].removeprefix('refs/heads/')
    return (f"Push blocked: {job['remote']}/{destination} conflicts with an existing remote branch name. "
            "Git cannot use both a branch and a nested branch with the same prefix. "
            "This rejection will not succeed on retry. Stop background push, then publish "
            "to a nonconflicting remote branch name. Your local commits and uncommitted "
            "changes are preserved.")


def push_needs_sync(result):
    """Recognize a non-fast-forward rejection in Git's porcelain output."""
    return any(line.startswith('!\t') and line.endswith(
        ('(fetch first)', '(non-fast-forward)')) for line in result.stdout.splitlines())


def adopt_published_fast_forward(job, remote_tip):
    """Fast-forward a clean local branch to published web work, never rewrite it.

    A queued job can already be published while its checkout is behind the
    destination. Other pending titles, dirty worktrees, or divergent history
    must remain untouched; later jobs can perform their normal safe sync.
    """
    meta = Path(job['gitdir'])
    with branch_sync_lock(meta, job['branch']):
        with repository_lock(meta):
            recover_finalization(meta)
            before = branch_tip(job['branch'])
            if before == remote_tip:
                return True
            if (not before or git('merge-base', '--is-ancestor', before, remote_tip,
                                  check=False).returncode):
                return False
            _, jobs = captured_chain(meta / MARKER, job['branch'],
                                     allow_extension=True, allow_finalized_advance=True)
            if any(item.get('provisional') or item.get('replacement_sha') for item in jobs):
                return False
            env = os.environ.copy()
            env.pop('GIT_INDEX_FILE', None)
            for worktree in git('worktree', 'list', '--porcelain').split('\n\n'):
                if ('\nbranch ' + job['branch'] in worktree
                        and not worktree.startswith('worktree ' + job['root'] + '\n')):
                    return False
            active = git('symbolic-ref', '--quiet', 'HEAD', check=False,
                         env=env).stdout.strip()
            if active == job['branch'] and git('status', '--porcelain', env=env):
                return False
            # No queued commit SHA or tree changes. Reuse the crash-safe ref and
            # checkout transaction already used by Lindsey, with an exact CAS.
            git('update-ref', 'refs/sweetiebot/recovery/' + job['id'] + '/' + before,
                before)
            write_journal(meta / TRANSACTION, dict(
                branch=job['branch'], before=before, after=remote_tip,
                updates=[], checkout=True))
            recover_finalization(meta)
            return True


# Match the public local attribution in extension/github/app-commit-identity.js.
LINDSEY_SYNC_AUTHOR = ("Lindsey Pony", "346700433+sync@users.noreply.github.com")
GITHUB_SYNC_REMOTE = re.compile(
    r"(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)"
    r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+/?\Z", re.IGNORECASE)


def background_sync_github_remote(remote, env):
    if not isinstance(remote, str) or not remote or remote.startswith("-"):
        return False
    result = git('remote', 'get-url', '--push', '--all', remote, check=False, env=env)
    urls = result.stdout.splitlines()
    return result.returncode == 0 and len(urls) == 1 and bool(GITHUB_SYNC_REMOTE.fullmatch(urls[0]))


def background_sync_commit_environment(remote, env, signed):
    """Set only unsigned generated Git authorship; never select App credentials."""
    if signed:
        return env
    mode = env.get('SWEETIEBOT_BOT_IDENTITY_MODE') or core.git_config_string(
        'sweetiebot.github-app-identity-mode', 'legacy')
    if mode != 'separate-apps':
        return env
    signing = git('config', '--type=bool', '--get', 'commit.gpgsign', check=False, env=env)
    if signing.returncode not in (0, 1) or signing.stdout.strip() not in ('', 'false'):
        return env
    if not background_sync_github_remote(remote, env):
        return env
    name, email = LINDSEY_SYNC_AUTHOR
    return {**env, 'GIT_AUTHOR_NAME': name, 'GIT_AUTHOR_EMAIL': email}


def merge_for_background_push(meta, job, before, remote_tip, env, check_worktrees):
    """Merge the exact queued push tip with Git when Lindsey is unavailable."""
    preview = git('merge-tree', '--write-tree', '--name-only', '-z', before, remote_tip,
                  check=False, timeout=30, env=env, encoding='utf-8', errors='replace')
    tree, *paths = preview.stdout.split('\0')
    if preview.returncode == 1 and '' in paths:
        raise SyncConflicts(paths[:paths.index('')], 'Git sync')
    if preview.returncode or not re.fullmatch(r'[0-9a-f]{40,64}', tree):
        raise RuntimeError('Git could not merge the remote branch. Your local commits and files are preserved.')
    with repository_lock(meta):
        recover_finalization(meta)
        if branch_tip(job['branch']) != before:
            raise RuntimeError('The branch changed while Git prepared the sync; publication was paused.')
        check_worktrees()
        entries, jobs = captured_chain(meta / MARKER, job['branch'], allow_extension=True,
                                       allow_finalized_advance=True)
        if any(item.get('provisional') for item in jobs):
            return False
        latest = jobs[-1]
        if not requested_push(latest) or before != latest.get('publish_sha', latest['sha']):
            raise RuntimeError('Git sync needs the current branch tip queued for push. '
                               'Stop the background push and sync before publishing your branch.')
        destination = (job['remote'], job['destination'])
        pushing_jobs = [(entry, item) for entry, item in zip(entries, jobs) if requested_push(item)]
        if any((item['remote'], item['destination']) != destination for _, item in pushing_jobs):
            raise RuntimeError('Git sync paused because the queued pushes target different destinations. '
                               'Stop the background push and sync the intended destination before publishing.')
        active = git('symbolic-ref', '--quiet', 'HEAD', check=False, env=env).stdout.strip()
        if active == job['branch'] and git('status', '--porcelain', env=env):
            raise RuntimeError('Git sync is waiting for your uncommitted changes. '
                               'Commit or stash them before retrying; your files are preserved.')
        args = ['commit-tree', tree, '-p', before, '-p', remote_tip]
        signed = latest['sign'] or commit_has_signature(before)
        if signed:
            args.append('-S')
        commit_env = background_sync_commit_environment(job['remote'], env, signed)
        after = git(*args, '-m', '🔀 Merge upstream changes before pushing', env=commit_env)
        updates = [dict(directory=entry['directory'], values={'publish_sha': after})
                   for entry, _ in pushing_jobs]
        write_journal(meta / TRANSACTION, dict(branch=job['branch'], before=before,
                      after=after, updates=updates, checkout=True))
        recover_finalization(meta)
        job['publish_sha'] = after
    return True


def sync_with_lindsey(job, remote_tip):
    """Integrate the remote tip using Lindsey when available or a native Git merge."""
    meta = Path(job['gitdir'])
    with branch_sync_lock(meta, job['branch']):
        with repository_lock(meta):
            recover_finalization(meta)
            entries, jobs = captured_chain(meta / MARKER, job['branch'], allow_extension=True,
                                           allow_finalized_advance=True)
            if any(item.get('provisional') for item in jobs):
                return False  # Let all queued titles finish before integrating the remote tip.
            job.update(next(item for item in jobs if item['id'] == job['id']))
            before = branch_tip(job['branch'])
        # Network and replay planning must not hold the shared queue lock.
        configured = os.environ.get('LINDSEY_SYNC_REPO')
        candidates = ([Path(configured)] if configured else []) + [
            Path(job['root']).parent / 'lindsey-sync',
            Path.home() / 'GitHub/pony-factor/lindsey-sync']
        script = next((root / 'scripts/sync-local.js' for root in candidates
                       if (root / 'scripts/sync-local.js').is_file()), None)
        node = shutil.which('node') or next((str(path) for path in (
            Path('/opt/homebrew/bin/node'), Path('/usr/local/bin/node')) if path.is_file()), None)
        if not re.fullmatch(r'[0-9a-f]{40,64}', remote_tip or ''):
            raise RuntimeError('Could not verify the remote branch; retry when it is reachable.')
        if git('cat-file', '-e', remote_tip + '^{commit}', check=False).returncode:
            if git('fetch', '--no-tags', '--no-write-fetch-head', job['remote'], remote_tip,
                   check=False, timeout=120).returncode:
                raise RuntimeError('Could not fetch the remote branch; retry when it is reachable.')
        if job.get('publish_sha') and not git('merge-base', '--is-ancestor', remote_tip, job['publish_sha'],
                   check=False).returncode:
            return True  # Another queued push already integrated this tip.
        env = os.environ.copy()
        env.pop('GIT_INDEX_FILE', None)
        # Do not update a branch checked out in another linked worktree.
        def check_worktrees():
            worktrees = git('worktree', 'list', '--porcelain').split('\n\n')
            for worktree in worktrees:
                if '\nbranch ' + job['branch'] in worktree and not worktree.startswith('worktree ' + job['root'] + '\n'):
                    raise RuntimeError('Branch sync paused because the branch is open in another worktree.')
        check_worktrees()
        if not script or not node or job.get('publish_sha'):
            return merge_for_background_push(meta, job, before, remote_tip, env, check_worktrees)
        with git_adapter(core.REAL_GIT) as guarded_git:
            env['PATH'] = str(guarded_git.parent) + os.pathsep + env.get('PATH', '')
            result = subprocess.run([node, str(script), job['root'], before, remote_tip, str(guarded_git)],
                                    capture_output=True, text=True, timeout=540, env=env, **background_process_options())
        if result.returncode:
            guarded = next((line for line in result.stderr.splitlines() if line.startswith(BLOCK_PREFIX)), '')
            if guarded:
                raise RuntimeError(guarded)
            raise RuntimeError('Lindsey could not prepare the sync; your local commits and files are preserved.')
        plan = json.loads(result.stdout)
        if plan.get('status') == 'conflicts':
            paths = plan.get('paths', [])
            raise SyncConflicts(paths)
        if (plan.get('version') != 1 or plan.get('status') != 'ready'
                or plan.get('before') != before or plan.get('onto') != remote_tip):
            raise RuntimeError('Lindsey could not safely replay this history; manual sync is required.')
        replacements = {item['before']: item for item in plan['commits']}
        after = plan['after']
        if git('merge-base', '--is-ancestor', remote_tip, after, check=False).returncode:
            raise RuntimeError('Lindsey returned a sync that does not contain the remote changes.')
        with repository_lock(meta):
            recover_finalization(meta)
            if branch_tip(job['branch']) != before:
                raise RuntimeError('The branch changed while Lindsey prepared the sync; publication was paused.')
            check_worktrees()
            active = git('symbolic-ref', '--quiet', 'HEAD', check=False, env=env).stdout.strip()
            entries, jobs = captured_chain(meta / MARKER, job['branch'], allow_extension=True)
            updates = []
            for entry, item in zip(entries, jobs):
                replacement = replacements.get(item['sha'])
                if replacement:
                    updates.append({'directory': entry['directory'], 'values': dict(
                        sha=replacement['after'], parent=replacement['parent'], tree=replacement['tree'])})
            # Retain the exact old history before adopting any replacement refs.
            git('update-ref', 'refs/sweetiebot/recovery/' + job['id'] + '/' + before, before)
            if active == job['branch'] and git('status', '--porcelain', env=env):
                raise RuntimeError('Lindsey sync is waiting for your uncommitted changes. Commit or stash them before retrying; your files are preserved.')
            write_journal(meta / TRANSACTION, dict(branch=job['branch'], before=before,
                          after=after, updates=updates, checkout=True))
            recover_finalization(meta)
            job.update(read_journal(Path(next(entry['directory'] for entry in entries
                                             if entry['id'] == job['id'])) / 'job.json'))
        return True


def reconcile_published_jobs(meta):
    """Retire finalized blocked jobs already published or superseded by a branch sync."""
    meta = Path(meta).resolve()
    marker = meta / MARKER
    published = {}
    for entry in queue_entries(marker):
        directory = Path(entry['directory'])
        file = directory / 'job.json'
        job = read_journal(file)
        if (not job or job.get('phase') != 'blocked' or job.get('provisional')
                or job.get('replacement_sha') or not job.get('sha') or not job.get('push')):
            continue
        try:
            with (directory / 'worker.lock').open('a+b') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                env = os.environ.copy()
                env.pop('GIT_INDEX_FILE', None)
                env['GIT_TERMINAL_PROMPT'] = '0'
                env.setdefault('GIT_SSH_COMMAND', 'ssh -oBatchMode=yes')
                def query(*args, **kwargs):
                    return git(*args, cwd=job['root'], env=env, **kwargs)
                if Path(query('rev-parse', '--absolute-git-dir')) != meta:
                    continue
                if (query('show', '-s', '--format=%T', job['sha']) != job['tree']
                        or query('show', '-s', '--format=%P', job['sha']) != job['parent']):
                    continue
                local = query('show-ref', '--verify', '--quiet', job['branch'], check=False)
                if local.returncode not in (0, 1):
                    continue
                deleted = local.returncode == 1
                local_tip = '' if deleted else query('rev-parse', '--verify', job['branch'])
                local_ancestry = (1 if deleted else query(
                    'merge-base', '--is-ancestor', job['sha'], local_tip, check=False).returncode)
                if local_ancestry not in (0, 1):
                    continue
                local_contains = local_ancestry == 0
                remote, destination = job.get('remote'), job.get('destination')
                if not remote or remote.startswith('-') or not destination or not destination.startswith('refs/heads/'):
                    continue
                key = (job['root'], remote, destination)
                if key not in published:
                    result = query('ls-remote', '--refs', remote, destination, check=False, timeout=3)
                    rows = [line.split() for line in result.stdout.splitlines()]
                    tip = (rows[0][0] if result.returncode == 0 and len(rows) == 1
                           and len(rows[0]) == 2 and rows[0][1] == destination
                           and re.fullmatch(r'[0-9a-f]{40,64}', rows[0][0]) else '')
                    if tip and query('cat-file', '-e', tip + '^{commit}', check=False).returncode:
                        if query('fetch', '--no-tags', '--no-write-fetch-head', remote, tip,
                                 check=False, timeout=3).returncode:
                            tip = ''
                    published[key] = (tip, result.returncode == 0 and not rows)
                tip, remote_deleted = published[key]
                obsolete = deleted and remote_deleted
                remote_ancestry = (query('merge-base', '--is-ancestor', job['sha'], tip,
                                         check=False).returncode if tip else 1)
                if remote_ancestry not in (0, 1):
                    continue
                remote_contains = remote_ancestry == 0
                superseded = (not deleted and local_tip == tip and not local_contains
                              and not remote_contains and job.get('error') ==
                              'The branch advanced outside the queued commits; background work was paused.')
                if not (obsolete or superseded or (remote_contains and (deleted or local_contains))):
                    continue
                with repository_lock(meta):
                    current = read_journal(file)
                    if (current != job or (meta / TRANSACTION).exists()
                            or not any(item['id'] == job['id'] for item in queue_entries(marker))
                            or query('show-ref', '--verify', '--quiet', job['branch'], check=False).returncode != local.returncode
                            or (not deleted and query('rev-parse', '--verify', job['branch']) != local_tip)):
                        continue
                    if obsolete or superseded:
                        # Do not resurrect a deleted branch or superseded history.
                        # Retain the actual commit, rather than only its tree.
                        recovery = ('refs/sweetiebot/recovery/' + job['id']
                                    + ('/superseded-branch' if superseded else '/deleted-branch'))
                        if query('update-ref', recovery, job['sha'], '', check=False).returncode:
                            if query('rev-parse', '--verify', recovery) != job['sha']:
                                continue
                        job.update(phase='cancelled', push=False, context='',
                                   recovery_ref=recovery,
                                   retired_reason=('Local and remote branches were synchronized without the queued commit; '
                                                   'queued commit retained for recovery.' if superseded else
                                                   'Local and remote branches were deleted; queued commit retained for recovery.'))
                    else:
                        job.update(phase='done', context='')
                    job.pop('error', None)
                    job.pop('conflictPaths', None)
                    write_journal(file, job)
                    save_queue(marker, queue_entries(marker))
                    query('update-ref', '-d', 'refs/sweetiebot/jobs/' + job['id'], job['tree'], check=False)
        except (OSError, RuntimeError, subprocess.TimeoutExpired):
            # Uncertain histories and offline checks retain their existing pause.
            continue


def start_spellcheck(job, journal):
    if job.get('spellcheck_started') or job.get('skip_spellcheck') or not job.get('sha'):
        return
    if state() != (job['branch'], job['sha']):
        return
    if not core.git_config_bool('sweetiebot.post-commit-spellcheck', False):
        return
    import post_commit_spellcheck as spellcheck
    if spellcheck.repository_spellcheck_disabled([]):
        return
    paths = git('diff-tree', '--root', '--no-commit-id', '--name-only', '-r', job['sha']).splitlines()
    paths = [name for name in paths if name.lower().endswith(('.md', '.mdx'))]
    if not paths:
        return
    index = os.environ.pop('GIT_INDEX_FILE', None)
    try:
        spellcheck.spawn_post_commit([], paths, job['sha'], str(importaliases.source_path(importaliases.script_directory(__file__), 'ai-commit.py')), job['parent'])
        job['spellcheck_started'] = True
        write_journal(journal, job)
    finally:
        if index is not None:
            os.environ['GIT_INDEX_FILE'] = index


def record_sensitive_scan(job, journal, meta):
    if 'sensitiveScan' in job:
        return job
    model = job.get('sensitive_scan_model', '')
    vision_model = job.get('sensitive_vision_model', '')
    report = scan_in_subprocess(Path(__file__).resolve(), job['sha'], job['parent'], model, vision_model,
                                scopes=job.get('sensitive_policy_scopes', ()))
    with repository_lock(meta):
        recover_finalization(meta)
        job = read_journal(journal)
        if job['phase'] == 'cancelled':
            return job
        if report['findings'] or report['issues']:
            history_file = Path(meta) / REPORT_FILE
            history = read_journal(history_file) or {}
            recent = [item for item in history.get('reports', []) if item['id'] != job['id']]
            write_journal(history_file, {'reports': [*recent[-9:], {'id': job['id'], **report}]})
        job['sensitiveScan'] = report
        write_journal(journal, job)
    return job


def work(directory, commit_only=False):
    if (read_journal(directory / 'job.json') or {}).get('kind') == 'pony-profile':
        return work_pony(directory)
    saved = read_journal(directory / 'job.json')
    if saved and saved.get('phase') == 'blocked':
        reconcile_published_jobs(saved['gitdir'])
    with (directory / 'worker.lock').open('a+b') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        file = directory / 'job.json'
        job = read_journal(file)
        if not job or job['phase'] == 'cancelled':
            return
        if job['phase'] == 'preparing' and not commit_only and alive(job.get('enqueue_pid')):
            return  # The click handler owns the initial local commit.
        if job['phase'] == 'done':
            marker = Path(job['gitdir']) / MARKER
            with repository_lock(job['gitdir']):
                save_queue(marker, queue_entries(marker))
            return
        previous_cwd = os.getcwd()
        previous_env = os.environ.copy()
        try:
            os.chdir(job['root'])
            marker = Path(job['gitdir']) / MARKER
            if Path(git('rev-parse', '--absolute-git-dir')) != Path(job['gitdir']):
                raise RuntimeError('Repository metadata changed.')
            entries = queue_entries(marker)
            if not entries and job['phase'] in ('preparing', 'queued'):
                return
            if not any(entry['id'] == job['id'] for entry in entries):
                raise RuntimeError('The background commit no longer owns this repository.')
            if (job['phase'] == 'blocked' and job.get('push') and job.get('sha')
                    and transient_network_error(job.get('error', ''))):
                # Resume jobs paused by earlier versions during an outage.
                job['phase'] = 'committed'
                job.pop('error', None)
                job.pop('network_retries_exhausted', None)
                write_journal(file, job)
            if job['phase'] == 'blocked':
                # An already-running older worker can finish generation after
                # another placeholder was queued. Recover only a verified chain.
                if not branch_recovery_candidate(job):
                    return
                with repository_lock(job['gitdir']):
                    captured_chain(marker, job['branch'], allow_extension=True, allow_finalized_advance=True)
                    job = read_journal(file)
                    generated = not re.fullmatch(
                        PLACEHOLDER_SUBJECT_PATTERN, job['message'].partition('\n')[0])
                    job['phase'] = 'finalizing' if job.get('provisional') and generated else 'committed'
                    job.pop('error', None)
                    write_journal(file, job)
            if job['phase'] == 'preparing':
                job['phase'] = 'queued'
                write_journal(file, job)
            os.environ['SWEETIEBOT_BACKGROUND_JOB'] = job['id']
            os.environ['GIT_TERMINAL_PROMPT'] = '0'
            # A private index preserves the click-time tree while users keep staging.
            os.environ['GIT_INDEX_FILE'] = str(directory / 'index')
            git('read-tree', job['tree'])
            actual = branch_tip(job['branch'])
            if job['phase'] == 'committing' and matches_commit(job, actual):
                job.update(sha=actual, phase='committed')
                write_journal(file, job)
            if job['phase'] in ('queued', 'generating', 'committing') and not job.get('sha'):
                if state()[0] != job['branch']:
                    raise RuntimeError('The branch changed before the local commit; background work was paused.')
                if actual != job['parent']:
                    raise RuntimeError('The branch advanced; background commit was paused.')
                if not job['message'].strip():
                    job['provisional'] = True
                    job['placeholder_prefix'] = get_placeholder_prefix()
                    job['message'] = job['placeholder_prefix'] + job['id']
                    if job.get('description'):
                        job['message'] += '\n\n' + job['description']
                if job['trailer'] and job['trailer'] not in job['message'].splitlines():
                    job['message'] += '\n\n' + job['trailer']
                if state() != (job['branch'], job['parent']):
                    raise RuntimeError('The branch advanced during generation; commit was paused.')
                job['phase'] = 'committing'
                write_journal(file, job)
                args = ['-c', 'credential.interactive=false', 'commit', '-m', job['message']]
                if job['sign']: args.append('-S')
                if job['signoff']: args.append('--signoff')
                if job.get('no_verify'): args.append('--no-verify')
                os.environ['GIT_REFLOG_ACTION'] = 'sweetiebot-background:' + job['id']
                result = git(*args, check=False, env=commit_hook_environment())
                if result.returncode:
                    raise RuntimeError(commit_failure_message(result))
                sha = git('rev-parse', 'HEAD')
                # Capture the actual message too (hooks/signoff may add trailers).
                if state()[0] != job['branch'] or not matches_commit(job, sha):
                    raise RuntimeError('A hook changed the captured tree; push was paused.')
                job.update(sha=sha, phase='committed')
                write_journal(file, job)
            if commit_only and (job.get('defer_diff_inspection') or job.get('sensitive_scan')):
                return  # Acknowledge the durable placeholder before optional processing.
            if job.get('sensitive_scan'):
                job = record_sensitive_scan(job, file, marker.parent)
                if job['phase'] == 'cancelled':
                    return
            scan_report = job.get('sensitiveScan', {})
            protect_scan_content = bool(scan_report.get('findings') or scan_report.get('contextualEnabled')
                                        or scan_report.get('mediaDetected')
                                        or 'scanner-unavailable' in scan_report.get('issues', []))
            if job.get('defer_diff_inspection') and not job.get('diff_inspection_approved'):
                warnings = captured_diff_warnings(job)
                with repository_lock(job['gitdir']):
                    recover_finalization(job['gitdir'])
                    job = read_journal(file)
                    if warnings:
                        job['diffWarnings'] = warnings
                        write_journal(file, job)
                        raise RuntimeError('GitHub may truncate this commit: ' + '; '.join(warnings)
                                           + '. Review the local commit and explicitly continue.')
                    job['diff_inspection_approved'] = True
                    write_journal(file, job)
            try:
                if not protect_scan_content:
                    start_spellcheck(job, file)
            except (OSError, RuntimeError) as error:
                log_event('background_commit', 'spellcheck_start_pending', error_type=type(error).__name__, outcome='retry')
            if commit_only:
                return
            with repository_lock(job['gitdir']):
                recover_finalization(job['gitdir'])
                job = read_journal(file)
                if job['phase'] == 'cancelled':
                    return
                captured_chain(marker, job['branch'], allow_extension=True, allow_finalized_advance=True)
            if job.get('provisional'):
                if not job.get('replacement_sha') and job['phase'] not in ('ready', 'finalizing'):
                    with repository_lock(job['gitdir']):
                        recover_finalization(job['gitdir'])
                        job = read_journal(file)
                        if job['phase'] == 'cancelled':
                            return
                        job['phase'] = 'generating'
                        write_journal(file, job)
                    def warn_ollama(message):
                        try:
                            write_journal(marker.with_name(OLLAMA_WARNING),
                                          {'message': message, 'time': time.time()})
                        except OSError:
                            pass  # Warning delivery must not hold a local commit.
                    if protect_scan_content:
                        title, description = '📝 Record staged changes', ''
                    else:
                        stat, diff, files = captured_diff(job)
                        token = core.OLLAMA_WARNING.set(warn_ollama)
                        try:
                            title, description = core.generate_message(stat, diff, files,
                                include_description=job.get('include_description', False),
                                conversation_context=job['context'])
                        finally:
                            core.OLLAMA_WARNING.reset(token)
                    # Do not checkpoint unusable inference output as a ready title.
                    # The existing generating-phase retry retains the saved commit.
                    if (not isinstance(title, str) or not title.strip()
                            or any(char in title for char in '\r\n\x00')
                            or re.fullmatch(PLACEHOLDER_SUBJECT_PATTERN, title.strip())
                            or not isinstance(description, str) or '\x00' in description):
                        raise ValueError('Invalid generated commit message.')
                    with repository_lock(job['gitdir']):
                        recover_finalization(job['gitdir'])
                        # Earlier titles can reparent this commit while Ollama
                        # works. Save only the generated message onto fresh state.
                        job = read_journal(file)
                        if job['phase'] == 'cancelled':
                            return
                        suffix = git('show', '-s', '--format=%B', job['sha']).partition('\n')[2].strip()
                        job['message'] = title + ('\n\n' + description if description else '')
                        if suffix:
                            job['message'] += '\n\n' + suffix
                        job['phase'] = 'ready'
                        write_journal(file, job)
            with repository_lock(job['gitdir']):
                recover_finalization(job['gitdir'])
                job = read_journal(file)
                if job['phase'] == 'cancelled':
                    return
                _, pending = captured_chain(marker, job['branch'], allow_extension=True, allow_finalized_advance=True)
                position = next(i for i, item in enumerate(pending) if item['id'] == job['id'])
                if any(item.get('provisional') for item in pending[:position]):
                    return
                # A fork may have its own ready title while its inherited base
                # is still provisional. Never finalize or publish it first.
                for entry in queue_entries(marker):
                    ancestor = read_journal(Path(entry['directory']) / 'job.json')
                    if (ancestor and ancestor.get('provisional') and ancestor['id'] != job['id']
                            and ancestor['branch'] != job['branch']
                            and git('merge-base', '--is-ancestor', ancestor['sha'], job['sha'], check=False).returncode == 0):
                        return
            if job.get('provisional'):
                finalize_message(directory, job)
            with repository_lock(job['gitdir']):
                job = read_journal(file)
                if job['phase'] == 'cancelled':
                    return
                captured_chain(marker, job['branch'], allow_extension=True, allow_finalized_advance=True)
                pushed = requested_push(job)
                job['push'] = pushed
                if pushed:
                    job['phase'] = 'pushing'
                else:
                    job.pop('push_policy', None)
                write_journal(file, job)
            if pushed:
                from merged_branch import require_unmerged
                try:
                    remote = job['remote']
                    if (not isinstance(remote, str) or remote.startswith('-')
                            or git('remote', 'get-url', remote, check=False).returncode != 0):
                        raise RuntimeError('Configure the push remote before publishing the queued commit.')
                    retry_network_read(lambda: require_unmerged(job['branch'], remote))
                except RuntimeError:
                    # A checkbox change during the remote guard can still stop
                    # publication without turning a saved local commit into a failure.
                    # Never dispatch after a failed guard, even if it is re-enabled.
                    with repository_lock(job['gitdir']):
                        job = read_journal(file)
                        if requested_push(job):
                            raise
                        pushed = False
                        job['push'] = False
                        job.pop('push_policy', None)
                        write_journal(file, job)
                else:
                    with repository_lock(job['gitdir']):
                        job = read_journal(file)
                        if job['phase'] == 'cancelled':
                            return
                        pushed = requested_push(job)
                        job['push'] = pushed
                        # Freeze only at dispatch. Subsequent retries belong to an
                        # already authorized push, not to a new interactive commit.
                        job.pop('push_policy', None)
                        if pushed and not job.get('push_attempt'):
                            job['push_attempt'] = secrets.token_hex(16)
                        write_journal(file, job)
            if pushed:
                env = commit_hook_environment()
                env['SWEETIEBOT_BACKGROUND_PUSH_ATTEMPT'] = job['push_attempt']
                env.setdefault('GIT_SSH_COMMAND', 'ssh -oBatchMode=yes')
                publish_sha = job.get('publish_sha', job['sha'])
                if job.get('expected_push_review'):
                    env['SWEETIEBOT_EXPECTED_PUSH_REVIEW'] = job['expected_push_review']
                result = git('-c', 'credential.interactive=false', 'push', '--porcelain', job['remote'],
                             publish_sha + ':' + job['destination'], check=False, timeout=540, env=env)
                if result.returncode:
                    permanent = permanent_push_error(job, result)
                    if permanent:
                        raise RuntimeError(permanent)
                    if transient_network_error(result.stderr):
                        log_event('background_commit', 'push_pending', outcome='retry')
                        return
                    # A later finalized job may already have published this one.
                    published = git('ls-remote', job['remote'], job['destination'], check=False, timeout=30)
                    tip = published.stdout.split()[0] if published.returncode == 0 and published.stdout.strip() else ''
                    included = tip and git('merge-base', '--is-ancestor', publish_sha, tip, check=False).returncode == 0
                    if included and job.get('published_title_unapplied'):
                        adopt_published_fast_forward(job, tip)
                    if not included:
                        if push_needs_sync(result):
                            if not sync_with_lindsey(job, tip):
                                return
                            # One recovery attempt per push; never force-push.
                            result = git('-c', 'credential.interactive=false', 'push', '--porcelain',
                                         job['remote'], job.get('publish_sha', job['sha']) + ':' + job['destination'],
                                         check=False, timeout=540, env=env)
                            if result.returncode:
                                permanent = permanent_push_error(job, result)
                                if permanent:
                                    raise RuntimeError(permanent)
                                if push_needs_sync(result):
                                    raise RuntimeError('The remote advanced again after branch sync. Retry the background job.')
                                log_event('background_commit', 'push_pending', outcome='retry')
                                return
                        else:
                            log_event('background_commit', 'push_pending', outcome='retry')
                            return
                if not job.get('tracking'):
                    short = job['branch'][len('refs/heads/'):]
                    with repository_lock(job['gitdir']):
                        git('config', 'branch.' + short + '.remote', job['remote'])
                        git('config', 'branch.' + short + '.merge', job['destination'])
            with repository_lock(job['gitdir']):
                current = read_journal(file)
                if current['push'] and not pushed:
                    return  # A manual push arrived while this worker was finishing.
                job.update(current)
                job.update(phase='done', context='')
                write_journal(file, job)
                save_queue(marker, queue_entries(marker))
            git('update-ref', '-d', 'refs/sweetiebot/jobs/' + job['id'], job['tree'], check=False)
            log_event('background_commit', 'completed', outcome='success', commit_sha=job['sha'])
            # Optional post-commit spellcheck is scheduled once by start_spellcheck.
        except (OSError, subprocess.TimeoutExpired):
            log_event('background_commit', 'interrupted', outcome='retry')
        except Exception as exc:
            if job['phase'] == 'generating':
                log_event('background_commit', 'generation_pending', error_type=type(exc).__name__, outcome='retry')
                return
            if isinstance(exc, RemoteVerificationUnavailable):
                log_event('background_commit', 'finalization_pending', outcome='retry')
                return
            if job['phase'] == 'pushing' and transient_network_error(exc):
                log_event('background_commit', 'push_pending', outcome='retry')
                return
            with nullcontext() if commit_only else repository_lock(job['gitdir']):
                current = read_journal(file)
                if current['phase'] == 'cancelled':
                    return
                current.update(phase='blocked', error=str(exc), context='')
                current.pop('conflictPaths', None)
                if isinstance(exc, SyncConflicts):
                    current['conflictPaths'] = exc.paths
                if getattr(exc, 'info', None):
                    current['mergedBranch'] = exc.info
                    current['push'] = False
                write_journal(file, current)
            log_event('background_commit', 'blocked', error_type=type(exc).__name__,
                      outcome='blocked', commit_sha=job.get('sha'))
        finally:
            os.chdir(previous_cwd)
            os.environ.clear()
            os.environ.update(previous_env)


def dismiss_merged_push(job_id):
    """Release a confirmed blocked old-branch push without losing local commits."""
    if not re.fullmatch(BASE58_ID_PATTERN, job_id):
        raise ValueError('Invalid merged push job identifier.')
    meta = Path(git('rev-parse', '--absolute-git-dir'))
    marker = meta / MARKER
    with repository_lock(meta):
        entries = queue_entries(marker)
        if not entries or entries[0]['id'] != job_id:
            raise RuntimeError('The paused merged-branch job changed. Review the queue again.')
        paused = read_journal(Path(entries[0]['directory']) / 'job.json')
        if not paused or paused.get('phase') != 'blocked' or not paused.get('mergedBranch'):
            raise RuntimeError('The selected job is no longer paused for a merged branch.')
        if paused.get('provisional') or not paused.get('sha'):
            raise RuntimeError('The local commit must finish before releasing its push.')
        for entry in entries:
            file = Path(entry['directory']) / 'job.json'
            job = read_journal(file)
            if not job or job['branch'] != paused['branch']:
                continue
            job['push'] = False
            job.pop('push_policy', None)
            if job['id'] == job_id:
                job['phase'] = 'committed'
                job.pop('error', None)
                job.pop('mergedBranch', None)
            write_journal(file, job)
    return True


def blocked_publication_matches(job, review):
    presentation = (review or {}).get('presentation') or {}
    return bool(job and review and job.get('phase') == 'blocked'
                and job.get('sha') and not job.get('provisional') and requested_push(job)
                and job.get('error', '').startswith(BLOCK_PREFIX)
                and presentation.get('background') and job.get('push_attempt')
                and presentation.get('attempt') == job['push_attempt']
                and presentation['checkout'][1] == destination_digest(job['branch'])
                and presentation.get('remote') == destination_digest(job['remote'])
                and presentation['refs'] == [destination_digest(job['destination'])]
                and review.get('roots') == [job.get('publish_sha', job['sha'])])


def review_matches_blocked_push(job, review):
    return bool(blocked_publication_matches(job, review) and
                review.get('enforcement') == 'review' and review.get('findings') and not review.get('issues'))


def publication_review_status(job, review):
    if not review or not (review.get('issues') or
                          (review.get('findings') and review.get('enforcement') != 'audit')):
        return {}
    presentation = review.get('presentation')
    if not presentation or (presentation['background'] and not blocked_publication_matches(job, review)):
        return {}
    if not current_review(core.REAL_GIT, review):
        return {}
    result = {'sensitivePushReview': review['id'], 'sensitivePushReviewAttempt': review['presentation']['attempt']}
    result['sensitivePushReviewBackground'] = presentation['background']
    result['sensitivePushReviewRemote'] = presentation.get('remote')
    result['sensitivePushReviewRefs'] = presentation['refs']
    if review_matches_blocked_push(job, review):
        result['sensitivePushReviewJob'] = job['id']
    return result


def pending_review_status(marker, job):
    status = {}
    if job and job.get('phase') == 'blocked' and job.get('error', '').startswith(BLOCK_PREFIX):
        status.update(id=job['id'], sensitivePushBlocked=True, sensitivePushBlockedAttempt=job.get('push_attempt'))
        if job.get('push_review_request'):
            status['sensitivePushRequest'] = job['push_review_request']
    status.update(publication_review_status(job, read_review(marker.with_name(REVIEW_NAME))))
    return status


def control(action, expected_id=None, expected_review=None):
    marker = Path(git('rev-parse', '--absolute-git-dir')) / MARKER
    entries = queue_entries(marker)
    if not entries:
        if expected_review is not None:
            raise RuntimeError('The reviewed push is no longer queued.')
        return
    directory = Path(entries[0]['directory'])
    with (directory / 'worker.lock').open('a+b') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('The background worker is active; try again after it finishes.')
        job = read_journal(directory / 'job.json')
        if expected_id is not None and (not job or job['id'] != expected_id):
            raise RuntimeError('The queued job changed. Review the current warning.')
        if action == 'retry-reviewed-push':
            review = current_review(core.REAL_GIT, read_review(marker.with_name(REVIEW_NAME)))
            if (not review_matches_blocked_push(job, review) or review.get('id') != expected_review
                    or review.get('authorizedAttempt', job.get('push_attempt')) != job.get('push_attempt')
                    or review.get('authorizedUntil', 0) <= time.time()):
                raise RuntimeError('The authorization no longer matches the queued push.')
            job['expected_push_review'] = expected_review
        elif action == 'cancel-reviewed-push':
            if job.get('phase') != 'blocked' or job.get('push_attempt') != expected_review:
                raise RuntimeError('The queued publication attempt changed.')
            action = 'cancel'
        elif action == 'approve-diff':
            if job['phase'] != 'blocked' or not job.get('diffWarnings') or not job.get('sha'):
                raise RuntimeError('There is no pending diff warning for this commit.')
            job['diff_inspection_approved'] = True
            job.pop('diffWarnings', None)
        elif action == 'retry' and job.get('diffWarnings'):
            raise RuntimeError('Explicitly approve the diff warnings before continuing.')
        if action == 'cancel':
            if job.get('provisional') and job.get('sha'):
                # Removing an unresolved ancestor would release placeholders to
                # push. Give it a local fallback message before cancelling push.
                _, _, files = captured_diff(job)
                title, description = core.fallback_message(files, False)
                with repository_lock(job['gitdir']):
                    recover_finalization(job['gitdir'])
                    job = read_journal(directory / 'job.json')
                    if job['phase'] == 'cancelled':
                        return
                    if job.get('provisional'):
                        job['message'] = title + ('\n\n' + description if description else '')
                        suffix = git('show', '-s', '--format=%B', job['sha']).partition('\n')[2].strip()
                        if suffix:
                            job['message'] += '\n\n' + suffix
                        job['phase'] = 'finalizing'
                        write_journal(directory / 'job.json', job)
                finalize_message(directory, job)
            with repository_lock(job['gitdir']):
                job = read_journal(directory / 'job.json')
                job.update(phase='cancelled', context='')
                write_journal(directory / 'job.json', job)
                save_queue(marker, queue_entries(marker))
            git('update-ref', '-d', 'refs/sweetiebot/jobs/' + job['id'], job['tree'], check=False)
        elif job['phase'] == 'blocked':
            if action != 'retry-reviewed-push':
                job.pop('expected_push_review', None)
                job.pop('push_attempt', None)
                job.pop('push_review_request', None)
            job['phase'] = ('finalizing' if job.get('replacement_sha') else
                            'committed' if job.get('sha') else 'committing' if job['message'] else 'queued')
            job.pop('error', None)
            job.pop('network_retries_exhausted', None)
            write_journal(directory / 'job.json', job)

    return directory


def launch_job(directory, script=None):
    return subprocess.Popen([sys.executable, str(script or Path(__file__).resolve()), '--work', str(directory)],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True, **background_process_options())


def drain_parallel(meta):
    """Separate processes isolate each job's cwd/index while Ollama runs."""
    with (Path(meta) / (MARKER + '.scheduler.lock')).open('a+b') as scheduler:
        try:
            fcntl.flock(scheduler, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        active, generated, applied = {}, set(), set()
        while True:
            for job_id, child in list(active.items()):
                if child.poll() is not None:
                    del active[job_id]
            launched = False
            earlier_pending = set()
            for entry in queue_entries(Path(meta) / MARKER):
                job = read_journal(Path(entry['directory']) / 'job.json')
                if not job:
                    continue
                predecessor_pending = job['branch'] in earlier_pending
                if job.get('provisional'):
                    earlier_pending.add(job['branch'])
                if job['id'] in active or job['phase'] in ('done', 'cancelled'):
                    continue
                if not job.get('sha') and alive(job.get('enqueue_pid')):
                    continue
                needs_generation = job.get('provisional') and job['phase'] not in ('ready', 'finalizing')
                key = (job['id'], job.get('sha'))
                if needs_generation:
                    if job['id'] in generated:
                        continue
                elif predecessor_pending or key in applied:
                    continue
                if len(active) >= PARALLEL_JOBS:
                    break
                if needs_generation:
                    generated.add(job['id'])
                else:
                    applied.add(key)
                try:
                    active[job['id']] = launch_job(Path(entry['directory']))
                    launched = True
                except OSError:
                    log_event('background_commit', 'worker_start_pending', outcome='retry',
                              repository=Path(job['root']).name, job_id=job['id'])
            if not active and not launched:
                return
            time.sleep(.1)


def resume(parallel=True):
    repositories = []
    seen_repositories = set()
    pony_jobs = []
    for file in jobs_home().glob('*/job.json'):
        job = read_journal(file)
        if not job:
            continue
        if job.get('kind') == 'pony-profile':
            if job.get('phase') not in ('done', 'cancelled'):
                pony_jobs.append(file.parent)
            continue
        meta = job['gitdir']
        # Archived jobs can outlive a checkout or its conversion to a linked
        # worktree, where the old .git directory is now a pointer file.
        # Never let that stale location prevent other repositories resuming.
        if not Path(meta).is_dir():
            continue
        if meta in seen_repositories:
            continue
        seen_repositories.add(meta)
        repositories.append(meta)
    # Commit-title generation can run for a long time. Start independent pony
    # jobs first; work_pony still blocks writes behind jobs in its own repo.
    if parallel:
        for directory in pony_jobs:
            launch_job(directory)
    for meta in repositories:
        if parallel:
            if queue_entries(Path(meta) / MARKER):
                drain_parallel(meta)
            continue
        visited = set()
        while True:
            entry = next((item for item in queue_entries(Path(meta) / MARKER)
                          if item['id'] not in visited), None)
            if not entry:
                break
            visited.add(entry['id'])
            work(Path(entry['directory']))
    if not parallel:
        for directory in pony_jobs:
            work_pony(directory)
    prune_completed_jobs()


def prune_completed_jobs(now=None):
    """Delete settled background commit snapshots after 60 days, not recovery state."""
    cutoff = (time.time() if now is None else now) - COMPLETED_JOB_RETENTION_DAYS * 86400
    for journal in jobs_home().glob('*/job.json'):
        directory = journal.parent
        # Only enqueue-created directories fall under this policy.
        if (not re.fullmatch(BASE58_ID_PATTERN, directory.name)
                or directory.is_symlink() or journal.is_symlink()
                or (directory / 'worker.lock').is_symlink()):
            continue
        try:
            if journal.stat().st_mtime >= cutoff:
                continue
            with (directory / 'worker.lock').open('a+b') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                # Recheck after locking: a worker may have completed recently.
                if journal.is_symlink() or journal.stat().st_mtime >= cutoff:
                    continue
                job = read_journal(journal)
                if (not isinstance(job, dict) or job.get('id') != directory.name
                        or job.get('phase') not in ('done', 'cancelled')
                        or job.get('provisional') or job.get('replacement_sha')):
                    continue
                gitdir = job.get('gitdir')
                if not isinstance(gitdir, str) or not gitdir:
                    continue
                meta = Path(gitdir)
                if meta.is_dir():
                    # A done descendant may still be queued behind a retry,
                    # and a pending finalization transaction can need old journals.
                    if (meta / TRANSACTION).exists() or any(
                            item.get('id') == job['id']
                            or item.get('directory') == str(directory)
                            for item in queue_entries(meta / MARKER)):
                        continue
                shutil.rmtree(directory)
        except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
            log_event('background_commit', 'prune_failed',
                      error_type=type(exc).__name__, outcome='retry')


def request_push(request, start=True):
    """Persist a manual push behind pending titles; never publish placeholders."""
    meta = Path(git('rev-parse', '--absolute-git-dir'))
    with repository_lock(meta):
        marker = meta / MARKER
        if not queue_entries(marker):
            return {'queued': False}
        recover_finalization(meta)
        requested_branch = request.get('branch')
        branch = (git('symbolic-ref', '--quiet', 'HEAD')
                  if not requested_branch or requested_branch == 'HEAD'
                  else requested_branch if requested_branch.startswith('refs/heads/')
                  else 'refs/heads/' + requested_branch)
        if not any(read_journal(Path(entry['directory']) / 'job.json')['branch'] == branch
                   for entry in queue_entries(marker)):
            return {'queued': False}
        entries, jobs = captured_chain(marker, branch, allow_extension=True, allow_finalized_advance=True)
        remote = request.get('remote')
        if remote and any(job['remote'] != remote for job in jobs):
            raise RuntimeError('Pending commit messages use a different push remote.')
        review_request = request.get('reviewRequest')
        if not isinstance(review_request, str) or not REVIEW_ATTEMPT.fullmatch(review_request):
            review_request = None
        review_retry = False
        for entry, job in zip(entries, jobs):
            if job['phase'] in ('done', 'cancelled'):
                continue
            job['push'] = True
            job.pop('push_policy', None)  # Explicit Push overrides the checkbox.
            if (job['phase'] == 'blocked' and not job.get('provisional') and job.get('sha')
                    and job.get('error', '').startswith(BLOCK_PREFIX)):
                # A user explicitly trying again starts a new scan. A saved
                # review, including a legacy one, cannot authorize this attempt.
                job['phase'] = 'committed'
                review_retry = True
                for key in ('error', 'expected_push_review', 'push_attempt', 'push_review_request'):
                    job.pop(key, None)
                if review_request:
                    # UI correlation only; the worker still creates a fresh
                    # independently scoped publication attempt at dispatch.
                    job['push_review_request'] = review_request
            write_journal(Path(entry['directory']) / 'job.json', job)
    if start:
        subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--resume'],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True, **background_process_options())
    return {'queued': True, **({'reviewRetry': True} if review_retry else {})}


def queue_plain_push(args, global_args=()):
    # Only defer the ordinary push supported by the durable queue. Preserve
    # specialized pushes (tags, deletes, force, alternate refspecs) as guarded.
    positional = [arg for arg in args if arg not in ('-u', '--set-upstream')]
    if any(arg.startswith('-') for arg in positional) or len(positional) > 2:
        return False
    if len(positional) < 2:
        # Custom default refspecs/destinations must reach the source-aware gate,
        # rather than silently turning into a push of the current queued branch.
        configured = subprocess.run([core.REAL_GIT, *global_args, 'config', '--get-regexp',
                                     r'^(remote\..*\.push|remote\.pushDefault|branch\..*\.pushRemote)$'],
                                    capture_output=True, text=True, **background_process_options())
        mode = subprocess.run([core.REAL_GIT, *global_args, 'config', '--get', 'push.default'],
                              capture_output=True, text=True, **background_process_options())
        if configured.returncode == 0 or (mode.returncode == 0 and mode.stdout.strip() not in ('simple', 'upstream')):
            return False
    if not global_args:
        return request_push(dict(zip(('remote', 'branch'), positional)))['queued']
    result = subprocess.run([core.REAL_GIT, *global_args, 'rev-parse', '--show-toplevel'],
                            capture_output=True, text=True, **background_process_options())
    if result.returncode:
        return False
    previous = os.getcwd()
    try:
        os.chdir(result.stdout.strip())
        return request_push(dict(zip(('remote', 'branch'), positional)))['queued']
    finally:
        os.chdir(previous)


def completed_branch_base(real_git, global_args, ref):
    """Resolve a fixed commit without copying unfinished message ancestry."""
    def query(*args):
        result = subprocess.run([real_git, *global_args, *args], capture_output=True, text=True, **background_process_options())
        if result.returncode:
            raise RuntimeError('Could not resolve a completed branch base.')
        return result.stdout.strip()

    meta = Path(query('rev-parse', '--absolute-git-dir'))
    with repository_lock(meta):
        jobs = [read_journal(Path(entry['directory']) / 'job.json')
                for entry in queue_entries(meta / MARKER)]
        if any(not job for job in jobs):
            raise RuntimeError('A pending commit checkpoint is unavailable.')
        pending = {job['sha']: job for job in jobs if job.get('provisional') and job.get('sha')}
        candidate = query('rev-parse', '--verify', ref + '^{commit}')
        # A copied workspace can have later commits on top of an orphaned
        # placeholder. Inspect ancestry too, even without a matching job record.
        unfinished = set(pending)
        history = query('log', '--format=%H%x00%s', candidate)
        ordered = []
        for line in history.splitlines():
            sha, _, subject = line.partition('\x00')
            if sha in pending or re.fullmatch(
                    PLACEHOLDER_SUBJECT_PATTERN, subject):
                unfinished.add(sha)
                ordered.append(sha)
        for sha in ordered:
            contained = subprocess.run([real_git, *global_args, 'merge-base', '--is-ancestor', sha, candidate],
                                       capture_output=True, **background_process_options())
            if contained.returncode == 1:
                continue
            if contained.returncode:
                raise RuntimeError('Could not verify completed branch ancestry.')
            parents = query('show', '-s', '--format=%P', sha).split()
            if len(parents) != 1:
                raise RuntimeError('There is no completed commit to branch from yet.')
            candidate = parents[0]
        for sha in unfinished:
            result = subprocess.run([real_git, *global_args, 'merge-base', '--is-ancestor', sha, candidate],
                                    capture_output=True, **background_process_options())
            if result.returncode != 1:
                raise RuntimeError('The selected branch base contains an unfinished commit message.')
        return candidate


def wait_for_background(real_git, global_args, branch_base=None, refs=('HEAD',)):
    result = subprocess.run([real_git, *global_args, 'rev-parse', '--absolute-git-dir'],
                            capture_output=True, text=True, **background_process_options())
    if result.returncode:
        return
    marker = Path(result.stdout.strip()) / MARKER
    reconcile_published_jobs(marker.parent)
    entries = queue_entries(marker)
    own_job = os.environ.get('SWEETIEBOT_BACKGROUND_JOB')
    if own_job and any(own_job == entry.get('id') for entry in entries):
        return
    dependencies = related_pending_jobs(real_git, global_args, (branch_base,) if branch_base else refs)
    dependencies = [record for record in dependencies
                    if record['kind'] == 'background' or record['directory'] != marker.parent]
    # Pin named bases even when the jobs we found belong to unrelated branches.
    # A later enqueue or ref move must not change the history being copied.
    if branch_base:
        resolved = subprocess.run([real_git, *global_args, 'rev-parse', '--verify', branch_base + '^{commit}'],
                                  capture_output=True, text=True, **background_process_options())
        current = subprocess.run([real_git, *global_args, 'symbolic-ref', '--quiet', 'HEAD'],
                                 capture_output=True, text=True, **background_process_options())
        jobs = [record['job'] for record in dependencies]
        current_pending = any(not job or job.get('branch') == current.stdout.strip() for job in jobs)
        if (resolved.returncode == 0 and (branch_base != 'HEAD' or not current_pending)
                and completed_branch_base(real_git, global_args, resolved.stdout.strip()) == resolved.stdout.strip()):
            return resolved.stdout.strip()
        if not dependencies and resolved.returncode == 0:
            raise RuntimeError('The selected branch base contains unfinished commit history.')
    if dependencies:
        job = dependencies[0]['job']
        name = Path(job['root']).name if job and job.get('root') else marker.parent.parent.name
        branch = job.get('branch', '').removeprefix('refs/heads/') if job else ''
        label = name + (' (' + branch + ')' if branch else '')
        if job and job.get('phase') == 'blocked' and job.get('error'):
            reason = 'Push blocked by merge conflicts.' if 'merge conflict' in job['error'].lower() else 'Commit & Push paused.'
            raise RuntimeError('Sweetiebot: ' + reason + ' ' + label + ': ' + job['error'])
        raise RuntimeError('Sweetiebot: Commit & Push is still running. Let it finish before modifying pending history or committing again.')


def commit_status(job, directory):
    status = {key: job[key] for key in ('id', 'phase', 'error', 'branch', 'conflictPaths', 'mergedBranch', 'diffWarnings') if key in job}
    status['hasLocalCommit'] = bool(job.get('sha'))
    if job.get('phase') == 'blocked' and branch_recovery_candidate(job):
        try:
            with repository_lock(directory):
                captured_chain(Path(directory) / MARKER, job['branch'],
                               allow_extension=True, allow_finalized_advance=True)
            status.update(phase='recovering', recoverable=True)
        except RuntimeError:
            pass
    return status


def pr_commit_status(branch):
    ref = 'refs/heads/' + branch
    git('check-ref-format', ref)
    records = related_pending_jobs(core.REAL_GIT, [], [ref])
    affected = {record['directory'] for record in records if record['kind'] == 'background'
                and record['job'].get('phase') == 'blocked' and record['job'].get('sha')}
    for directory in affected:
        reconcile_published_jobs(directory)
    if affected:
        records = related_pending_jobs(core.REAL_GIT, [], [ref])
    pending = {}
    for record in records:
        job = record['job']
        status = commit_status(job, record['directory']) if record['kind'] == 'background' else {}
        status.setdefault('id', 'pending')
        if status.get('phase') == 'blocked':
            review = read_review(record['directory'] / REVIEW_NAME)
            if review_matches_blocked_push(job, review):
                status['sensitivePushReviewJob'] = job['id']
            return status
        if not pending:
            pending = status
    return pending


if __name__ == '__main__':
    os.environ.setdefault(
        'SWEETIEBOT_INFERENCE_ROOT_PID',
        os.environ.get('VSCODE_PID') or str(os.getpid()),
    )
    try:
        if len(sys.argv) in (6, 8) and sys.argv[1] == '--scan-sensitive-snapshot':
            # Scanner configuration comes from the user's Git configuration.
            def recover_scan_ollama(endpoint):
                if core.ollama_concurrency is not None:
                    core.ollama_concurrency.recover(endpoint, 15)

            def emit_scan_report(report):
                print(json.dumps(report), flush=True)

            emit_scan_report(scan_snapshot(core.REAL_GIT, *sys.argv[2:4],
                rules_path=core.git_config_string('sweetiebot.sensitive-scan-rules', ''),
                gitleaks=core.git_config_string('sweetiebot.sensitive-scan-gitleaks', ''),
                gitleaks_config=core.git_config_string('sweetiebot.sensitive-scan-gitleaks-config', ''),
                contextual_model=sys.argv[4], endpoint=core.configured_ollama_endpoint(),
                recover=recover_scan_ollama, checkpoint=emit_scan_report,
                vision_model=sys.argv[5],
                media_cache=jobs_home() / 'media-runtime', evidence_cache=jobs_home() / 'sensitive-cache',
                policy=configured_policy(sys.argv[6:], text_model=sys.argv[4], vision_model=sys.argv[5])))
        elif len(sys.argv) == 3 and sys.argv[1] == '--branch-base':
            print(completed_branch_base(core.REAL_GIT, [], sys.argv[2]))
        elif len(sys.argv) == 5 and sys.argv[1] == '--fork-branch':
            print(fork_branch(*sys.argv[2:]))
        elif len(sys.argv) == 3 and sys.argv[1] == '--undo-pending':
            print(json.dumps({'undone': undo_pending_commit(sys.argv[2])}))
        elif len(sys.argv) == 6 and sys.argv[1] == '--fork-verified':
            print(fork_branch(*sys.argv[2:5], expected_tip=sys.argv[5]))
        elif len(sys.argv) == 6 and sys.argv[1] == '--fork-worktree':
            print(fork_branch(*sys.argv[2:]))
        elif sys.argv[1:] in (['--prepare-stage'], ['--prepare-stage', '--preserve-whitespace']):
            print(json.dumps(prepare_staged_preflight(preserve_whitespace=len(sys.argv) == 3)))
        elif sys.argv[1:] == ['--enqueue']:
            print(json.dumps(enqueue(json.load(sys.stdin))))
        elif sys.argv[1:] == ['--enqueue-pony']:
            print(json.dumps(enqueue_pony(json.load(sys.stdin))))
        elif sys.argv[1:] == ['--request-push']:
            print(json.dumps(request_push(json.load(sys.stdin))))
        elif sys.argv[1:] == ['--prepare-group']:
            print(json.dumps(prepare_group_preflight(json.load(sys.stdin))))
        elif len(sys.argv) >= 2 and sys.argv[1] in ('--pending', '--pending-legacy'):
            print(json.dumps(bool(related_pending_jobs(core.REAL_GIT, [], sys.argv[2:] or ['HEAD'],
                                                      background=sys.argv[1] == '--pending'))))
        elif sys.argv[1:] == ['--resume']:
            resume()
        elif len(sys.argv) == 3 and sys.argv[1] == '--work':
            work(Path(sys.argv[2]))
        elif len(sys.argv) == 3 and sys.argv[1] == '--dismiss-merged':
            dismiss_merged_push(sys.argv[2])
            resume()
        elif len(sys.argv) == 3 and sys.argv[1] == '--approve-diff':
            control('approve-diff', sys.argv[2])
            resume()
        elif len(sys.argv) == 4 and sys.argv[1] == '--retry-reviewed-push':
            directory = control('retry-reviewed-push', sys.argv[2], sys.argv[3])
            launch_job(directory)
        elif len(sys.argv) == 4 and sys.argv[1] == '--cancel-reviewed-push':
            control('cancel-reviewed-push', sys.argv[2], sys.argv[3])
        elif sys.argv[1:] in (['--retry'], ['--cancel']):
            control(sys.argv[1][2:])
            if sys.argv[1] == '--retry':
                resume()
        elif len(sys.argv) == 3 and sys.argv[1] == '--cancel':
            control('cancel', sys.argv[2])
        elif sys.argv[1:] == ['--publication-review-status']:
            # Panel checks require the local journal and Git context only.
            marker = Path(git('rev-parse', '--absolute-git-dir')) / MARKER
            entries = queue_entries(marker)
            job = read_journal(Path(entries[0]['directory']) / 'job.json') if entries else None
            print(json.dumps(pending_review_status(marker, job)))
        elif sys.argv[1:] == ['--status']:
            marker = Path(git('rev-parse', '--absolute-git-dir')) / MARKER
            reconcile_published_jobs(marker.parent)
            pending = read_journal(marker)
            job = read_journal(Path(pending['directory']) / 'job.json') if pending else None
            status = commit_status(job, marker.parent) if job else {}
            recoverable = status.get('recoverable', False)
            status['titleJobs'] = []
            status['sensitiveScans'] = (read_journal(marker.with_name(REPORT_FILE)) or {}).get('reports', [])
            status.update(pending_review_status(marker, job))
            warning = read_journal(marker.with_name(OLLAMA_WARNING))
            if warning and time.time() - warning.get('time', 0) < 60:
                status['ollamaWarning'] = warning.get('message')
            status['ponyJobs'] = []
            for file in jobs_home().glob('pony-*/job.json'):
                item = read_journal(file)
                if (item and item.get('kind') == 'pony-profile' and item.get('gitdir') == str(marker.parent)
                        and item['phase'] not in ('done', 'cancelled')):
                    status['ponyJobs'].append({key: item[key] for key in
                        ('id', 'phase', 'path', 'error', 'nextAttemptAt') if key in item})
            status['pushPending'] = False
            for entry in queue_entries(marker):
                item = read_journal(Path(entry['directory']) / 'job.json')
                if (item and requested_push(item)
                        and (item['phase'] not in ('blocked', 'done', 'cancelled')
                             or (recoverable and item['id'] == job['id']))):
                    status['pushPending'] = True
                if (item and item.get('provisional')
                        and (item['phase'] not in ('blocked', 'done', 'cancelled')
                             or (recoverable and item['id'] == job['id']))):
                    status['titleJobs'].append(item['id'])
            print(json.dumps(status))
        elif len(sys.argv) == 3 and sys.argv[1] == '--pr-status':
            print(json.dumps(pr_commit_status(sys.argv[2])))
        else:
            raise ValueError('Unknown background commit action.')
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
