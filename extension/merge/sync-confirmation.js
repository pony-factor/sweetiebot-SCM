'use strict';

const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

const escapeHtml = value => value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]));

function syncConfirmation(vscode, column, files, decisions) {
  const panel = vscode.window.createWebviewPanel('sweetiebot.syncConfirmation', 'Confirm branch sync', column,
    { enableScripts: true, localResourceRoots: [] });
  const nonce = randomBytes(16).toString('hex');
  const notes = decisions?.map(({ path, title, description }) => [path, title, description].join('\n\n')).join('\n\n---\n\n');
  const changes = files.map((file, index) => {
    const decision = decisions?.find(item => item.path === file.path);
    return `<li><button class="file" data-index="${index}" type="button">${escapeHtml(file.path)}</button>${file.deleted
      ? ' <span class="muted">Delete file</span>' : ''}${decision
      ? `<strong>${escapeHtml(decision.title)}</strong><p>${escapeHtml(decision.description)}</p>` : ''}</li>`;
  }).join('');
  panel.webview.html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>Confirm branch sync</title>
<style>
${readFileSync(join(__dirname, 'header.css'), 'utf8')}
body{margin:0;padding:0;font:var(--vscode-font-size) var(--vscode-font-family);overflow-wrap:anywhere}
.merge-header .dashboard-brand h1{min-width:0;white-space:normal}
main{padding:0 12px}ul{list-style:none;padding:0}li{padding:10px 0;border-top:1px solid var(--merge-border)}
strong{display:block;margin-top:6px}p{line-height:1.45;white-space:pre-wrap}.muted{color:var(--vscode-descriptionForeground)}
.actions{display:flex;flex-wrap:wrap;gap:6px}
button{border:0;cursor:pointer;font:inherit}
.actions button{max-width:100%;border-radius:8px;padding:6px 10px;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
.actions button:hover{background:var(--vscode-button-secondaryHoverBackground)}
button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
#apply{color:var(--vscode-button-foreground);background:var(--vscode-button-background)}#apply:hover{background:var(--vscode-button-hoverBackground)}
.file{padding:0;text-align:left;color:var(--vscode-textLink-foreground);background:none}.file:hover{background:none;text-decoration:underline}
</style>
<header class="merge-header">
  <div class="dashboard-brand"><span class="owner-logo handoff-mark" aria-hidden="true">⇄</span><h1>Lindsey · Confirm branch sync</h1></div>
</header>
<main>
<p class="muted">Review the proposed changes. Applying commits the resolutions and pushes the branch to its publishing remote.</p>
<div class="actions"><button id="apply" type="button">Apply and sync with Lindsey</button>
<button id="cancel" type="button">Cancel</button>${notes ? '<button id="download" type="button">Download patch notes</button>' : ''}</div>
<ul aria-label="Proposed file changes">${changes}</ul>
</main>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button) vscode.postMessage({ action: button.id || 'diff', index: Number(button.dataset.index) });
});
</script></html>`;
  return { panel, notes };
}

async function confirmSync(vscode, column, files, decisions, showDiff, receipt) {
  const { panel, notes } = syncConfirmation(vscode, column, files, decisions);
  let messages, disposal, finish, saving = false, closed = false;
  try {
    const approval = new Promise(resolve => {
      finish = accepted => {
        closed = true;
        receipt?.onApprove(undefined);
        resolve(accepted);
      };
      disposal = panel.onDidDispose(() => finish(false));
      messages = panel.webview.onDidReceiveMessage(async message => {
        if (closed) return;
        if (message?.action === 'apply' || message?.action === 'cancel') {
          finish(message.action === 'apply');
        } else if (message?.action === 'diff' && Number.isInteger(message.index) && files[message.index]) {
          try { await showDiff(files[message.index]); }
          catch (error) {
            if (!closed) void vscode.window.showErrorMessage('Could not open the proposed change: ' + error.message);
          }
        } else if (message?.action === 'download' && notes && !saving) {
          saving = true;
          try {
            const destination = await vscode.window.showSaveDialog({
              title: 'Download patch notes',
              defaultUri: vscode.Uri.joinPath(vscode.Uri.file(homedir()), 'lindsey-sync-patch-notes.txt'),
              filters: { 'Text files': ['txt'] }
            });
            if (!destination || closed) return;
            await vscode.workspace.fs.writeFile(destination, Buffer.from(notes + '\n'));
            if (!closed) await vscode.window.showTextDocument(destination, { viewColumn: column, preview: false });
          } catch (error) {
            if (!closed) void vscode.window.showErrorMessage('Could not download patch notes: ' + error.message);
          } finally { saving = false; }
        }
      });
    });
    await showDiff(files[0]);
    if (!closed) receipt?.onApprove(() => finish(true));
    return await approval;
  } finally {
    messages?.dispose();
    disposal?.dispose();
    closed = true;
    receipt?.onApprove(undefined);
    panel.dispose();
  }
}

module.exports = { confirmSync };
