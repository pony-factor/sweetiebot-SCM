'use strict';

const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const candidates = [
  path.join(__dirname, 'push-protection.py'),
  path.join(__dirname, '../push-protection.py'),
  path.join(__dirname, '../../scripts/push-protection.py')
];
const scanner = () => {
  const script = candidates.find(existsSync);
  if (!script) throw new Error('Sensitive content protection is unavailable. Repair Sweetiebot before pushing.');
  return script;
};
function pythonExecutable() {
  const runtime = path.join(__dirname, '../ui/python-runtime.js');
  if (existsSync(runtime)) return require(runtime).resolvePythonExecutable();
  return process.env.SWEETIEBOT_PUSH_PYTHON || 'python3';
}

const defaultGit = () => process.env.SCM_TOOLKIT_REAL_GIT || (existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git');

function protectedGitPush(run, args, options, git = defaultGit()) {
  return run(pythonExecutable(), [scanner(), '--push', git, ...args], { ...options, timeout: 540000 });
}

function registerNativePushProtection(vscode, context, run) {
  const leases = new Map();
  const remove = directory => fs.rm(directory, { recursive: true, force: true });
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.prepareProtectedPush',
    async (uri, args, git) => {
      const root = vscode.Uri.from(uri);
      if (root.scheme !== 'file' || !root.fsPath || !Array.isArray(args)
          || args[0] !== 'push' || !args.every(arg => typeof arg === 'string')) {
        throw new Error('Sensitive content protection requires a local Git push.');
      }
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-protected-push-'));
      try {
        const result = await run(pythonExecutable(),
          [scanner(), '--prepare', git || defaultGit(), directory, ...args], { cwd: root.fsPath });
        const protectedArgs = JSON.parse(result.stdout);
        leases.set(directory, true);
        return { directory, args: protectedArgs };
      } catch (error) {
        await remove(directory);
        throw error;
      }
    }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.releaseProtectedPush', async directory => {
    if (leases.delete(directory)) await remove(directory);
  }));
}

module.exports = { protectedGitPush, registerNativePushProtection };
