'use strict';

const { execFile } = require('node:child_process');
const { createHash, randomInt, randomUUID } = require('node:crypto');
const { mkdir, readFile, writeFile, rename, rm, realpath, rmdir } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const HISTORY_FILENAME = 'sweetiebot-branch-name-history.json';

// Use the same per-user directory for every repository, VS Code window and profile.
function historyDirectory() {
  return path.join(os.homedir(), '.config', 'sweetiebot');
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
  const file = path.join(await realpath(path.resolve(root, commonDir)), HISTORY_FILENAME);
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

// A directory lock is atomic across processes on the same local filesystem.
// Never steal a lock by age: a suspended extension host may still own it.
async function withHistoryLock(directory, operation) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = path.join(directory, HISTORY_FILENAME + '.lock');
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) {
        throw new Error('Pony branch history is locked. If all Sweetiebot windows are closed, remove the stale lock at ' + lock + ' and retry.');
      }
      await delay(25);
    }
  }
  try {
    return await operation(path.join(directory, HISTORY_FILENAME));
  } finally {
    await rmdir(lock);
  }
}

async function reserveBranchName(repository, available, secureRandomInt = randomInt,
  directory = historyDirectory()) {
  // Virtual repositories do not have persistent Git metadata.
  if (!repository.rootUri?.fsPath) return chooseBranchName(available, [], secureRandomInt).branch;
  const legacy = await legacyHistory(repository);
  return withHistoryLock(directory, async file => {
    const history = await readHistory(file, 2) || { version: 2, selected: [], migrated: [] };
    if (!history.migrated.includes(legacy.key)) {
      const old = await readHistory(legacy.file, 1);
      if (old) history.selected = [...new Set([...history.selected, ...old.selected])];
      history.migrated.push(legacy.key);
    }
    const { branch, selected } = chooseBranchName(available, history.selected, secureRandomInt);
    // Persist the draw before releasing the lock. A failed creation consumes
    // its reservation rather than risking reuse by a concurrent window.
    history.selected = selected;
    await saveHistory(file, history);
    return branch;
  });
}

module.exports = { chooseBranchName, reserveBranchName, historyDirectory };
