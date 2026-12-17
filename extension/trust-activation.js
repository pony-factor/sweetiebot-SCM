'use strict';

const vscode = require('vscode');
const { registerIndependentWorkspaceTrustCommand, promptForIndependentWorkspaceTrust } = require('./branches/workspace/trust');
const { registerWorkspaceSafetyScan, promptForWorkspaceSafetyScan } = require('./workspace-safety');
let trustedExtension;

async function activate(context) {
  registerIndependentWorkspaceTrustCommand(vscode, context);
  registerWorkspaceSafetyScan(vscode, context);
  let startup;
  const startTrusted = () => {
    if (!vscode.workspace.isTrusted) return;
    if (!startup) {
      trustedExtension = require('./extension');
      startup = Promise.resolve().then(() => trustedExtension.activate(context));
    }
    return startup;
  };
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
    void startTrusted().catch(error => console.error('Sweetiebot trusted startup:', error));
  }));
  // Do not load Git, indexing, or background services before trust is granted.
  await startTrusted();
  setImmediate(() => {
    void (async () => {
      await promptForWorkspaceSafetyScan(vscode);
      await promptForIndependentWorkspaceTrust(vscode, context);
    })().catch(error => console.warn('Sweetiebot workspace trust onboarding:', error.message));
  });
}

async function deactivate() {
  if (trustedExtension) await trustedExtension.deactivate();
}

module.exports = { activate, deactivate };
