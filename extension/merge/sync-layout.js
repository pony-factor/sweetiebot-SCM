'use strict';

const { openWorkflow } = require('../github/pr-workflows');

async function prepareSyncLayout(vscode) {
  const leftGroupCount = Math.max(vscode.window.tabGroups.all.length - 1, 1);
  const leftGroup = { size: 800 };
  if (leftGroupCount > 1) {
    // Keep existing editor groups available while reserving the right column.
    leftGroup.groups = Array.from({ length: leftGroupCount }, () => ({ size: 1000 / leftGroupCount }));
  }
  await vscode.commands.executeCommand('vscode.setEditorLayout', {
    orientation: 0, groups: [leftGroup, { size: 200 }]
  });
  return { left: vscode.ViewColumn.One, right: leftGroupCount + 1 };
}

async function openSyncWorkflow(vscode, url) {
  await prepareSyncLayout(vscode);
  await vscode.commands.executeCommand('workbench.action.focusLastEditorGroup');
  return openWorkflow(vscode, url);
}

module.exports = { prepareSyncLayout, openSyncWorkflow };
