'use strict';

const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

const escapeHtml = value => value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]));

// Display the precise branch edit, including otherwise invisible whitespace.
// An adapted edit retains intent; a superseded edit is explicitly discarded.
const editValue = value => value === null ? '(absent)' : JSON.stringify(value);
const sourceLabel = side => side === 'incoming' ? 'Incoming branch' : 'Topic branch';
const auditLine = item => sourceLabel(item.side) + ' · ' + item.path +
  (item.line ? ':' + item.line : '') + ': ' +
  editValue(item.before) + ' → ' + editValue(item.after) + '\n  Why: ' + item.reason +
  (item.evidence ? '\n  Retained in ' + (item.evidencePath || item.path) + ': ' + editValue(item.evidence) : '');
function auditSummary(nonVerbatim, auditFailure) {
  const list = items => '<ul class="audit-list">' + items.map(item =>
    '<li>' + escapeHtml(auditLine(item)) + '</li>').join('') + '</ul>';
  if (auditFailure) {
    const { stage, findings } = auditFailure;
    const summary = stage + ' failed on ' + findings.length + ' unaccounted ' +
      (findings.length === 1 ? 'change.' : 'changes.');
    return {
      html: '<section class="audit"><h2>Unaccounted changes</h2><p>' + escapeHtml(summary) + '</p>' +
        list(findings) + '</section>',
      notes: 'Unaccounted changes\n' + summary + '\n' + findings.map(item => '- ' + auditLine(item)).join('\n')
    };
  }
  if (!Array.isArray(nonVerbatim)) return {
    html: '<section class="audit"><h2>Discarded changes</h2><p>Change audit unavailable. This proposal has not established that no changes were discarded.</p></section>',
    notes: 'Discarded changes\nChange audit unavailable.'
  };
  const adapted = nonVerbatim.filter(item => item.disposition === 'adapted');
  const discarded = nonVerbatim.filter(item => item.disposition === 'superseded');
  const empty = 'No source changes were discarded.';
  return {
    html: '<section class="audit">' + (adapted.length ? '<h2>Adapted changes</h2>' + list(adapted) : '') +
      '<h2>Discarded changes</h2>' + (discarded.length ? list(discarded) : '<p>' + empty + '</p>') + '</section>',
    notes: (adapted.length ? 'Adapted changes\n' + adapted.map(item => '- ' + auditLine(item)).join('\n') + '\n\n' : '') +
      'Discarded changes\n' + (discarded.length ? discarded.map(item => '- ' + auditLine(item)).join('\n') : empty)
  };
}

function syncConfirmation(vscode, column, files, decisions, nonVerbatim, auditFailure,
  { provider, workingTreeOnly = false, localContext } = {}) {
  const title = auditFailure ? 'Review failed integration audit' : workingTreeOnly ? 'Confirm merge resolutions' : 'Confirm branch sync';
  const local = provider === 'local-gemma';
  const providerLabel = local ? 'Lindsey · Local Gemma' : 'Lindsey';
  const label = workingTreeOnly ? 'Apply to working tree (no push)' : local ? 'Apply and sync (commit and push)' : 'Apply and sync with Lindsey';
  const panel = vscode.window.createWebviewPanel('sweetiebot.syncConfirmation', title, column,
    { enableScripts: true, localResourceRoots: [] });
  const nonce = randomBytes(16).toString('hex');
  const audit = auditSummary(nonVerbatim, auditFailure);
  const decisionNotes = decisions?.map(({ path, title, description }) => [path, title, description].join('\n\n')).join('\n\n---\n\n');
  const notes = [decisionNotes, audit.notes].filter(Boolean).join('\n\n---\n\n');
  const changes = files.map((file, index) => {
    const decision = decisions?.find(item => item.path === file.path);
    return `<li class="merge-result-card"><button class="file" data-index="${index}" type="button">${escapeHtml(file.path)}</button>${file.deleted
      ? ' <span class="muted">Delete file</span>' : ''}${decision
      ? `<strong>${escapeHtml(decision.title)}</strong><p>${escapeHtml(decision.description)}</p>` : ''}</li>`;
  }).join('');
  panel.webview.html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>${title}</title>
<style>
${readFileSync(join(__dirname, 'header.css'), 'utf8')}
*{box-sizing:border-box}
body{margin:0;padding:0;background:var(--vscode-editor-background);color:var(--vscode-editor-foreground);font:var(--vscode-font-size,14px)/1.55 var(--vscode-font-family,system-ui,sans-serif);overflow-wrap:anywhere}
.merge-header .dashboard-brand h1{min-width:0;white-space:normal}
.muted{color:var(--merge-muted)}
.guidance{margin:0 0 16px}
.actions{display:flex;flex-wrap:wrap;gap:8px}
.actions button,.file{max-width:100%;overflow-wrap:anywhere}
#apply{font-weight:700}
ul{display:grid;gap:10px;list-style:none;margin:16px 0 0;padding:0}
strong{display:block;margin-top:6px}li p{margin:8px 0 0;white-space:pre-wrap}
.audit{margin-top:24px;border-top:1px solid var(--vscode-panel-border);padding-top:12px}
.audit h2{font-size:1.1em;margin:12px 0 8px}
.audit-list{display:block;list-style:disc;padding-inline-start:1.5em;margin:8px 0 16px}
.audit-list li{margin:8px 0;white-space:pre-wrap}
.file{padding:0;border:0;text-align:left;color:var(--vscode-textLink-foreground);background:none;font:inherit;cursor:pointer}
.file:hover{text-decoration:underline}
.file:focus-visible{outline:2px solid var(--vscode-focusBorder,currentColor);outline-offset:2px}
@media(max-width:320px){
  .merge-content{padding-inline:8px}
  .merge-card,.merge-result-card{padding:10px}
}
</style>
<header class="merge-header">
  <div class="dashboard-brand"><span class="owner-logo handoff-mark" aria-hidden="true">⇄</span><h1>${providerLabel} · ${title}</h1></div>
</header>
<main class="merge-content">
  <div class="merge-card">
    <p class="guidance muted" id="sync-guidance">${auditFailure
      ? 'Review the findings and file diffs. Apply and sync becomes available after a proposal passes the audit.'
      : workingTreeOnly ? 'Review the proposals. Applying changes your working tree only; it does not stage, commit or push.'
      : 'Review the proposed changes. Applying commits the resolutions and pushes the branch to its publishing remote.'}</p>
    <div class="actions"><button class="merge-button" id="apply" type="button"${auditFailure ? ' disabled aria-describedby="sync-guidance"' : ''}>${label}</button>
    <button class="merge-button" id="cancel" type="button">${auditFailure ? 'Close' : 'Cancel'}</button>${notes ? '<button class="merge-button" id="download" type="button">Download patch notes</button>' : ''}</div>
    ${localContext ? `<p class="guidance muted">Gemma reviewed the assigned conflicts and ${localContext.additionalPaths.length}
      additional changed paths. The branch inventory lists ${localContext.changedPathCount} reviewable paths.
      ${localContext.excludedPatchCount ? 'Git handled ' + localContext.excludedPatchCount + ' entries excluded from model review.' : ''}
      ${localContext.additionalPaths.length ? 'Additional evidence: ' + localContext.additionalPaths.map(escapeHtml).join(', ') + '.' : ''}</p>` : ''}
    ${auditFailure ? audit.html : ''}
    <ul aria-label="Proposed file changes">${changes}</ul>
    ${auditFailure ? '' : audit.html}
  </div>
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

async function confirmSync(vscode, column, files, decisions, showDiff, closeBrowser, nonVerbatim, auditFailure, options) {
  const { panel, notes } = syncConfirmation(vscode, column, files, decisions, nonVerbatim, auditFailure, options);
  let messages, disposal, finish, saving = false, closed = false;
  try {
    const approval = new Promise(resolve => {
      finish = accepted => {
        closed = true;
        resolve(accepted);
      };
      disposal = panel.onDidDispose(() => finish(false));
      messages = panel.webview.onDidReceiveMessage(async message => {
        if (closed) return;
        if ((message?.action === 'apply' && !auditFailure) || message?.action === 'cancel') {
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
    const firstFile = files.find(file => file.path === auditFailure?.findings[0]?.path) || files[0];
    await showDiff(firstFile);
    if (closeBrowser && !auditFailure) {
      // Keep the confirmation usable if VS Code has already closed the browser.
      await closeBrowser().catch(() => {});
    }
    return await approval;
  } finally {
    messages?.dispose();
    disposal?.dispose();
    closed = true;
    panel.dispose();
  }
}

module.exports = { confirmSync };
