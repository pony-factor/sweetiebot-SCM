'use strict';

const { execFile, spawn } = require('node:child_process');
const { createHash, randomInt, randomUUID } = require('node:crypto');
const { mkdir, readFile, writeFile, rename, rm, realpath } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { resolvePythonExecutable } = require('../ui/python-runtime');

const HISTORY_FILENAME = 'branch-name-history.json';
const LEGACY_HISTORY_FILENAME = 'sweetiebot-branch-name-history.json';

// Keep persistent state alongside, not inside, managed Workspaces on macOS.
function historyDirectory(platform = process.platform, home = os.homedir()) {
  return platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support', 'Sweetiebot')
    : path.join(home, '.config', 'sweetiebot');
}

async function readHistory(file, version) {
  let history;
  try {
    history = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (history?.version !== version || !Array.isArray(history.selected)
      || !history.selected.every(name => typeof name === 'string')
      || (version === 2 && (!Array.isArray(history.migrated)
        || !history.migrated.every(key => typeof key === 'string')))) {
    throw new Error('Invalid pony branch history in ' + file + '; repair or remove the file to reset it.');
  }
  return history;
}

async function legacyHistory(repository) {
  const root = repository.rootUri.fsPath;
  const { stdout } = await promisify(execFile)('git', ['rev-parse', '--git-common-dir'], {
    cwd: root, timeout: 10000
  });
  const commonDir = stdout.trim();
  if (!commonDir) throw new Error('Could not locate the Git directory for pony branch history.');
  const file = path.join(await realpath(path.resolve(root, commonDir)), LEGACY_HISTORY_FILENAME);
  return { file, key: createHash('sha256').update(file).digest('hex') };
}

function chooseBranchName(available, selected, secureRandomInt = randomInt) {
  if (!available.length) throw new Error('No available pony branch names.');
  const prior = [...new Set(selected)];
  const remaining = available.filter(name => !prior.includes(name));
  if (remaining.length) {
    const branch = remaining[secureRandomInt(remaining.length)];
    return { branch, selected: [...prior, branch] };
  }
  // Restart only the eligible subset: a smaller configured pack or an
  // occupied branch must not erase another repository's unrelated history.
  const last = prior.at(-1);
  const choices = available.length > 1 ? available.filter(name => name !== last) : available;
  const branch = choices[secureRandomInt(choices.length)];
  return { branch, selected: [...prior.filter(name => !available.includes(name)), branch] };
}

async function saveHistory(file, history) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(history), {
      encoding: 'utf8', flag: 'wx', mode: 0o600
    });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

// Python is already required by Sweetiebot's Git helpers. Hold an OS file
// lock until the parent closes its pipe; a terminated extension host cannot
// leave the lock held. Never unlink the lock file (waiters share its inode).
const LOCK_HELPER = [
  'import errno, os, sys, time',
  'fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)',
  'with os.fdopen(fd, "r+b", buffering=0) as lock:',
  '    if os.name == "nt":',
  '        import msvcrt',
  '        def acquire():',
  '            lock.seek(0)',
  '            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)',
  '    else:',
  '        import fcntl',
  '        def acquire():',
  '            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '    deadline = time.monotonic() + 180',
  '    while True:',
  '        try:',
  '            acquire()',
  '            break',
  '        except OSError as error:',
  '            if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):',
  '                raise',
  '            if time.monotonic() >= deadline:',
  '                raise TimeoutError("Pony branch creation is busy in another window.")',
  '            time.sleep(0.05)',
  '    print("locked", flush=True)',
  '    sys.stdin.buffer.read()',
].join('\n');

async function withHistoryLock(directory, operation) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, HISTORY_FILENAME);
  const child = spawn(resolvePythonExecutable(), ['-c', LOCK_HELPER, file + '.lock'], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
  });
  let diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-2048); });
  child.stdin.on('error', () => {}); // The helper may exit before the pipe is closed.
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  try {
    await new Promise((resolve, reject) => {
      let output = '';
      child.once('error', reject);
      child.once('close', () => reject(new Error('Could not acquire pony branch history lock: ' + diagnostics)));
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('locked\n') || output.includes('locked\r\n')) resolve();
      });
    });
    const result = await operation(file);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('Pony branch history lock was interrupted during branch creation.');
    }
    return result;
  } finally {
    child.stdin.end();
    await closed;
  }
}

async function availableBranchNames(repository, names, remote) {
  const refs = await repository.getRefs({ pattern: ['refs/heads', `refs/remotes/${remote}`] });
  const used = new Set(refs.flatMap(ref => [
    ref.name, ref.name?.startsWith(`${remote}/`) ? ref.name.slice(remote.length + 1) : ref.name
  ]));
  return [...new Set(names)].filter(name => !used.has(name));
}

// Read branch availability only after taking the lock, and keep it through
// Git creation. In particular, a one-name pool must not wrap while another
// window is still creating that name from an earlier refs snapshot.
async function withReservedBranchName(repository, getAvailable, secureRandomInt, create,
  directory = historyDirectory()) {
  const choose = async selected => {
    const available = await getAvailable();
    if (!available.length) throw new Error('All configured pony branch names are already in use.');
    return chooseBranchName(available, selected, secureRandomInt);
  };
  if (!repository.rootUri?.fsPath) return create((await choose([])).branch);
  const legacy = await legacyHistory(repository);
  return withHistoryLock(directory, async file => {
    let history = await readHistory(file, 2);
    if (!history && path.resolve(directory) === path.resolve(historyDirectory())) {
      // Import the previous shared location once. Older extension hosts must
      // be closed before upgrading because their lock uses a different path.
      history = await readHistory(path.join(os.homedir(), '.config', 'sweetiebot',
        LEGACY_HISTORY_FILENAME), 2);
    }
    history ||= { version: 2, selected: [], migrated: [] };
    if (!history.migrated.includes(legacy.key)) {
      const old = await readHistory(legacy.file, 1);
      if (old) history.selected = [...new Set([...history.selected, ...old.selected])];
      history.migrated.push(legacy.key);
    }
    const { branch, selected } = await choose(history.selected);
    // Persist before starting Git, including if a window dies during creation.
    history.selected = selected;
    await saveHistory(file, history);
    return create(branch);
  });
}

function reserveBranchName(repository, available, secureRandomInt, directory) {
  return withReservedBranchName(repository, () => available, secureRandomInt, branch => branch, directory);
}

module.exports = { chooseBranchName, reserveBranchName, withReservedBranchName, availableBranchNames, historyDirectory };
