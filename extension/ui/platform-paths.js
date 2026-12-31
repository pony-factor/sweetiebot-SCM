'use strict';

const os = require('node:os');
const path = require('node:path');

function windowsDataDirectory(home = os.homedir(), localAppData = process.env.LOCALAPPDATA) {
  const root = localAppData && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(localAppData)
    ? localAppData : path.win32.join(home, 'AppData', 'Local');
  return path.win32.join(root, 'Sweetiebot');
}

module.exports = { windowsDataDirectory };
