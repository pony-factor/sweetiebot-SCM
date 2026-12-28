'use strict';

const { execFileSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const SERVICE = 'com.sweetiebot.github-apps';

function setting(name) {
  try {
    return execFileSync('git', ['config', '--global', '--get', 'sweetiebot.' + name],
      { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch { return ''; }
}

// Explicit environment configuration remains supported. Tests supplying their
// own environment never consult the user's machine configuration.
function savedEnvironment(env) {
  if (env !== process.env) return env;
  const resolved = { ...env };
  resolved.SWEETIEBOT_BOT_IDENTITY_MODE ||= setting('github-app-identity-mode') || 'legacy';
  for (const role of ['kefania', 'lindsey']) {
    const prefix = 'SWEETIEBOT_' + role.toUpperCase() + '_APP_';
    resolved[prefix + 'ID'] ||= setting(role + '-app-id');
    resolved[prefix + 'SLUG'] ||= setting(role + '-app-slug');
    if (!resolved[prefix + 'PRIVATE_KEY'] && !resolved[prefix + 'PRIVATE_KEY_FILE'] &&
        setting(role + '-app-keychain') === 'true') resolved[prefix + 'KEYCHAIN'] = 'true';
  }
  return resolved;
}

function decodeKeychainPassword(stdout) {
  const password = stdout.trim();
  // security -w hex-encodes passwords containing non-printable bytes,
  // including PEM line breaks. Decode only complete byte pairs.
  return /^(?:[0-9a-fA-F]{2})+$/.test(password)
    ? Buffer.from(password, 'hex').toString('utf8').trim() : password;
}

async function readKeychainKey(role) {
  if (!['kefania', 'lindsey'].includes(role)) throw new Error('Unknown App role.');
  if (process.platform === 'win32') {
    const path = require('node:path');
    const fs = require('node:fs');
    const { resolvePythonExecutable } = require('../ui/python-runtime');
    const installed = path.join(__dirname, '..', 'github-apps.py');
    const script = fs.existsSync(installed) ? installed : path.join(__dirname, '../../scripts/github/apps.py');
    try {
      const { stdout } = await exec(resolvePythonExecutable(), ['-I', script, '--read-protected-key', role],
        { encoding: 'utf8', timeout: 10000, maxBuffer: 65536, windowsHide: true });
      return stdout.trim();
    } catch {
      throw new Error('Could not unlock the ' + role + ' App key for this Windows account.');
    }
  }
  if (process.platform !== 'darwin') throw new Error('GitHub App credential storage is unavailable.');
  try {
    const { stdout } = await exec('/usr/bin/security',
      ['find-generic-password', '-s', SERVICE, '-a', role, '-w'],
      { windowsHide: true, encoding: 'utf8', timeout: 30000, maxBuffer: 65536 });
    return decodeKeychainPassword(stdout);
  } catch {
    // exec errors may contain stdout; never expose them to the UI or logs.
    throw new Error('Could not unlock the ' + role + ' App key in macOS Keychain.');
  }
}

module.exports = { savedEnvironment, readKeychainKey, decodeKeychainPassword };
