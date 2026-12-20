'use strict';

const { randomBytes } = require('node:crypto');
const { realpath, stat } = require('node:fs/promises');
const path = require('node:path');

const HEX_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const REVIEW_ID = /^[a-f0-9]{64}$/;
const LABEL = /^[a-z0-9][a-z0-9.+ -]{0,120}$/i;
const escape = value => String(value).replace(/[&<>"'\r]/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '\r': '&#13;'
}[character]));

function groupRows(rows, previews, redacted = false) {
  const commits = new Map();
  for (const [index, finding] of rows.entries()) {
    const { target, location, category, origin, rule, confidence, actualBytes, limitBytes } = finding;
    const commit = HEX_ID.test(target?.commit || '') ? target.commit : '';
    const byFile = commits.get(commit) || new Map();
    commits.set(commit, byFile);
    const file = (!redacted && previews?.findings[index]?.path) || (target?.pathId ? `File ${location.source}`
      : target?.kind === 'commit' ? 'Commit message'
      : target?.kind === 'tag' ? 'Annotated tag' : `Object ${location.source || 'location unavailable'}`);
    const key = target?.pathId || (target?.oid ? `${target.kind}:${target.oid}` : file);
    const { name, categories } = byFile.get(key) || { name: file, categories: new Map() };
    byFile.set(key, { name, categories });
    const sensitivity = ({ secret: 'Secrets', pii: 'Personal information', financial: 'Financial information', 'file-policy': 'File restrictions',
      confidential: 'Confidential material' })[category] || 'Sensitive content';
    const methods = categories.get(sensitivity) || new Map();
    categories.set(sensitivity, methods);
    const signal = location.encoding || 'plain';
    const method = origin === 'file-policy' ? 'Git paths and file sizes'
      : origin === 'gitleaks' ? 'Gitleaks'
      : origin === 'contextual' ? (signal.includes('vision') ? 'Local vision model' : 'Local text model')
      : signal.includes('ocr') ? 'Local OCR and rules'
      : signal.includes('barcode') ? 'Barcode decoding and rules'
      : signal.includes('metadata') ? 'Metadata inspection' : 'Deterministic rules';
    const details = methods.get(method) || [];
    methods.set(method, details);
    details.push({ index, target, location, rule, confidence, actualBytes, limitBytes, origin });
  }
  return commits;
}

function hasOnlySizeFindings(record) {
  return Boolean(record?.findings.length) && record.findings.every(finding =>
    finding.origin === 'file-policy' && finding.rule === 'maximum-file-size');
}

const sourceUnavailable = {
  snapshot: 'Source text could not be read from the scanned Git snapshot.',
  line: 'The reported line could not be found in the scanned Git snapshot.',
  path: 'This finding applies to the file path or file size.',
  metadata: 'This finding comes from embedded metadata.',
  media: 'This finding comes from extracted media. Open the snapshot to inspect it.',
  binary: 'This binary finding has no source line to display.',
  size: 'This Git object exceeds the inline preview size limit.'
};

function sourceHtml(previews, index, redacted, loading) {
  const preview = previews?.findings[index];
  if (redacted) return '<p class="source-status">Source text hidden.</p>';
  if (loading) return '<p class="source-status">Loading source from the scanned Git snapshot…</p>';
  const line = previews?.lines[preview?.lineId];
  if (typeof line !== 'string') {
    return `<p class="source-status">${escape(sourceUnavailable[preview?.reason] || sourceUnavailable.snapshot)}</p>`;
  }
  const [start, end] = Array.isArray(preview.span) ? preview.span : [];
  const hasSpan = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start && end <= line.length;
  const code = hasSpan ? `${escape(line.slice(0, start))}<mark>${escape(line.slice(start, end))}</mark>${escape(line.slice(end))}`
    : escape(line);
  return `<pre class="finding-source" tabindex="0" aria-label="Source line"><code>${code}</code></pre>`;
}

function reportHtml(record, message = '', canRetry = false, previews = null, redacted = false, loading = false, canCancel = false) {
  const nonce = randomBytes(16).toString('hex');
  const groups = groupRows(record?.findings || [], previews, redacted);
  const complete = record && !record.issues.length;
  const audited = complete && record.enforcement === 'audit';
  const canAuthorize = canRetry && complete && record.findings.length && record.enforcement === 'review';
  const sizeOnly = hasOnlySizeFindings(record);
  const title = sizeOnly ? 'File size policy review' : 'Publication security review';
  const commitCount = [...groups.keys()].filter(Boolean).length;
  const objectCount = [...groups.values()].reduce((count, files) => count + files.size, 0);
  const findingCount = record?.findings.length || 0;
  const countLabel = (count, label) => `${count} ${label}${count === 1 ? '' : 's'}`;
  const summary = [countLabel(commitCount, 'commit'), countLabel(objectCount, 'affected object'),
    countLabel(findingCount, 'finding')].join(' · ');
  const findings = [...groups].map(([commit, files]) =>
    `<details class="commit" open><summary>${commit ? 'Commit ' + escape(commit.slice(0, 12)) : 'Other outgoing objects'}</summary>${
      [...files.values()].map(({ name, categories }) => `<details class="file" open><summary>${escape(name)}</summary>${
        [...categories].map(([sensitivity, methods]) => `<section class="category"><h3>${escape(sensitivity)}</h3>${
          [...methods].map(([method, rows]) => `<ul class="method" aria-label="${escape(method)}">${
            rows.map(({ index, target, location, rule, confidence, actualBytes, limitBytes, origin }) => {
              const parts = [];
              if (Number.isSafeInteger(location.page) && location.page > 0) parts.push(`Page or image ${location.page}`);
              const preview = previews?.findings[index];
              const line = preview?.line ?? location.line;
              const column = preview?.column ?? location.column;
              if (origin !== 'file-policy' && !['directory', 'path'].includes(target?.kind) &&
                  preview?.reason !== 'binary' &&
                  !/path|vision|metadata|barcode/.test(location.encoding || '') &&
                  Number.isSafeInteger(line) && line > 0) {
                parts.push(`Line ${line}`);
                if (origin !== 'contextual' && Number.isSafeInteger(column) && column > 0) parts.push(`Column ${column}`);
              }
              if (origin !== 'file-policy' && LABEL.test(confidence || '')) parts.push(`${confidence} confidence`);
              if (Number.isSafeInteger(preview?.lineId) && !preview.span) parts.push('Exact match location unavailable');
              if (Number.isSafeInteger(actualBytes) && Number.isSafeInteger(limitBytes)) parts.push(`${actualBytes} bytes · Limit ${limitBytes}`);
              const canOpenSnapshot = target && target.kind !== 'directory' && HEX_ID.test(target.oid || '') &&
                !(rule === 'maximum-file-size' && actualBytes > 12 * 1024 * 1024);
              if (rule === 'maximum-file-size' && HEX_ID.test(target?.oid || '')) parts.push('Blob ' + target.oid.slice(0, 12));
              const label = ({ 'prohibited-file-extension': 'Prohibited file extension',
                'prohibited-directory': 'Prohibited directory', 'maximum-file-size': 'File exceeds size limit',
                'maximum-file-path-length': 'Path exceeds length limit' })[rule];
              const actions = `${canOpenSnapshot ? `<button data-action="open" data-index="${index}">Open snapshot</button>` : ''}
                  ${target?.pathId && target.kind !== 'directory' ? `<button data-action="edit" data-index="${index}">Open working file</button>` : ''}`;
              return `<li class="finding-card"><div class="finding-header"><div class="finding-label">
                  <strong>${escape(label || (LABEL.test(rule || '') ? rule : 'Sensitive finding'))}</strong>
                  <span class="metadata">${escape([method, ...parts].join(' · '))}</span></div>
                  ${actions.trim() ? `<div class="finding-actions">${actions}</div>` : ''}</div>
                  ${sourceHtml(previews, index, redacted, loading)}</li>`;
            }).join('')}</ul>`).join('')}</section>`).join('')}</details>`).join('')}</details>`).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
  <title>${title}</title>
  <style>
  body { margin: 0; padding: 12px 16px; color: var(--vscode-editor-foreground);
    background: var(--vscode-editor-background); font: 13px/1.45 var(--vscode-font-family); }
  h1 { margin: 0; font-size: 18px; } h2 { font-size: 14px; } p { margin: 0 0 6px; }
  .overview, .metadata { color: var(--vscode-descriptionForeground); }
  .metadata { font-size: 12px; }
  .review-header, .finding-header { display: flex; flex-wrap: wrap; align-items: center;
    justify-content: space-between; gap: 8px 12px; }
  .review-header { margin-bottom: 10px; }
  .toolbar, .finding-actions { display: flex; flex-wrap: wrap; gap: 6px; }
  .tree { border-top: 1px solid var(--vscode-widget-border); padding-top: 6px; }
  details { margin: 0; padding: 0; }
  summary { cursor: pointer; font-weight: 600; padding: 4px 0; overflow-wrap: anywhere; }
  .file, .category { margin-inline-start: 16px; }
  .category h3 { font-size: inherit; margin: 4px 0 2px; }
  .method { list-style: none; margin: 0; padding: 0; }
  .finding-card { margin: 6px 0; padding: 10px 12px; border-radius: 8px;
    border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border));
    background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); }
  .finding-label { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
  .finding-source { margin: 8px 0 0; padding: 6px 8px; overflow-x: auto; white-space: pre; user-select: text;
    border-radius: 6px; background: var(--vscode-textCodeBlock-background, var(--vscode-editor-background)); }
  .finding-source code { font-family: var(--vscode-editor-font-family, monospace); }
  .finding-source mark { color: inherit; background: var(--vscode-editor-findMatchHighlightBackground, #ffcc663d);
    outline: 1px solid var(--vscode-editor-findMatchHighlightBorder, var(--vscode-focusBorder)); }
  .source-status { margin: 8px 0 0; color: var(--vscode-descriptionForeground); }
  button { border: 1px solid var(--vscode-button-border, transparent); border-radius: 6px; padding: 4px 8px;
    font: inherit; cursor: pointer; color: var(--vscode-button-secondaryForeground);
    background: var(--vscode-button-secondaryBackground); }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .toolbar button[data-action="authorize"] { color: var(--vscode-button-foreground);
    background: var(--vscode-button-background); }
  .toolbar button[data-action="authorize"]:hover { background: var(--vscode-button-hoverBackground); }
  button:focus-visible, summary:focus-visible, pre:focus-visible { outline: 2px solid var(--vscode-focusBorder); }
  [role=status] { margin: 6px 0; } [role=status]:empty { margin: 0; }
  </style>
  <main>
    <header class="review-header"><h1>${title}</h1>
      ${record ? `<div class="toolbar"><button data-action="rescan">Rescan snapshot</button>
        ${findingCount ? `<button data-action="toggle-source">${redacted ? 'Reveal source text' : 'Redact source text'}</button>` : ''}
        ${canCancel ? '<button data-action="cancel">Stop background push</button>' : ''}
        ${canAuthorize ? `<button data-action="authorize">${sizeOnly ? 'Publish anyway' : 'Authorize this push once'}</button>` : ''}</div>` : ''}
    </header>
    <p>${complete && !record.findings.length ? 'This snapshot has a clean scan.'
      : audited ? 'The audit policy logged these findings and allowed publication.'
      : 'Sweetiebot paused publication for review.'}</p>
    ${record ? `<p class="overview">${escape(summary)}</p>` : ''}
    ${sizeOnly ? '<p>The files shown exceed the publication size policy.</p>'
      : record?.findings.length ? '<p>Resolve the findings and retry to scan the updated revisions.</p>'
      : !record ? '<p>An inspectable local Git publication plan is required.</p>' : ''}
    ${record?.issues.length ? `<h2>Incomplete coverage</h2><ul>${record.issues.map(issue =>
      `<li>${escape(LABEL.test(issue) ? issue : 'Required scanning could not complete')}</li>`).join('')}</ul>` : ''}
    ${canAuthorize ? '<p>Authorization applies to one push with the same destination, outgoing objects, and findings.</p>' : ''}
    ${complete && record.enforcement === 'block' && record.findings.length ? '<p>The active policy requires remediation before publishing.</p>' : ''}
    ${!canRetry && !message && complete && record.enforcement === 'review' && record.findings.length
      ? '<p>Start the original publication again to review and retry it here.</p>' : ''}
    <p role="status">${escape(message)}</p>
    ${findings ? `<div class="tree">${findings}</div>` : ''}
  </main>
  <script nonce="${nonce}">
    const api = acquireVsCodeApi();
    document.addEventListener('click', event => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      api.postMessage({action: button.dataset.action, index: Number(button.dataset.index)});
    });
  </script></html>`;
}

function registerSensitiveReview(vscode, context, access) {
  const panels = new Map();
  const documents = new Map();
  const opening = new Map();
  let disposed = false;
  const log = vscode.window.createOutputChannel?.('Sweetiebot Publication Review', { log: true });
  if (log) context.subscriptions.push(log);
  const trace = event => log?.trace(event);
  const changes = new vscode.EventEmitter();
  context.subscriptions.push(changes);
  context.subscriptions.push(vscode.workspace.registerFileSystemProvider('sweetiebot-review-content', {
    onDidChangeFile: changes.event,
    watch() { return { dispose() {} }; },
    stat(uri) {
      const document = documents.get(uri.path);
      if (!document) throw vscode.FileSystemError.FileNotFound();
      return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: document.size };
    },
    async readFile(uri) {
      const document = documents.get(uri.path);
      if (!document) throw vscode.FileSystemError.FileNotFound();
      const bytes = await access.content(document.root, document.oid, document.kind);
      if (documents.get(uri.path) !== document) throw vscode.FileSystemError.FileNotFound();
      trace('Snapshot read completed');
      return bytes;
    },
    readDirectory() { return []; },
    createDirectory() { throw vscode.FileSystemError.NoPermissions(); },
    writeFile() { throw vscode.FileSystemError.NoPermissions(); },
    delete() { throw vscode.FileSystemError.NoPermissions(); },
    rename() { throw vscode.FileSystemError.NoPermissions(); }
  }, { isReadonly: true }));
  trace('Snapshot provider registered');

  const closeSnapshots = paths => {
    const groups = vscode.window.tabGroups;
    const tabs = groups?.all.flatMap(group => group.tabs.filter(tab =>
      tab.input?.uri?.scheme === 'sweetiebot-review-content' && paths.has(tab.input.uri.path)));
    if (tabs?.length) void groups.close(tabs, true).then(undefined, () => {});
  };

  const show = async (uri, supplied, retry, { expectedId, attempt: expectedAttempt, automatic = false, revisit = false,
    validate, cancel, signal } = {}) => {
    const root = uri?.fsPath;
    if (!root || disposed || signal?.aborted || supplied?.unavailable) return false;
    const record = supplied ?? await access.read(root);
    const attempt = record?.presentation?.attempt;
    if (!attempt || (expectedId && record.id !== expectedId) || (expectedAttempt && attempt !== expectedAttempt)) return false;
    if (validate && !await validate(record.id, attempt)) return false;
    const prior = panels.get(root);
    if (prior?.attempt === attempt && prior.id === record.id) {
      if (!automatic) {
        trace('Review panel revealed on request');
        prior.panel.reveal();
      }
      // A passive panel cannot resume a new caller's suspended publication.
      return !retry || Boolean(validate);
    }
    if (opening.has(root)) return false;
    const token = {};
    opening.set(root, token);
    if (prior) trace('Review panel replaced');
    prior?.panel.dispose();
    let release, panel;
    try {
      trace('Review lease requested');
      // A checkout entry may reacquire the same exclusive lease without
      // consuming a new automatic attempt or focusing an existing panel.
      release = await access.hold(root, record.id, attempt, automatic && !revisit, () => {
        trace('Review lease lost');
        if (opening.get(root) === token) opening.delete(root);
        panel?.dispose();
      });
      trace(release ? 'Review lease acquired' : 'Review lease unavailable');
      const valid = release && (!validate || await validate(record.id, attempt));
      if (!valid || disposed || signal?.aborted || opening.get(root) !== token) {
        release?.();
        return false;
      }
      panel = vscode.window.createWebviewPanel('sweetiebot.sensitiveReview', 'Publication security review',
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: automatic },
        { enableScripts: true, localResourceRoots: [] });
      trace('Review panel created');
    } catch (error) {
      release?.();
      throw error;
    } finally {
      if (opening.get(root) === token) opening.delete(root);
    }
    let current = record, busy = false, closed = false;
    let previews = null, redacted = false, loading = Boolean(record.findings.length), status = '';
    const entries = new Set();
    const clearSnapshots = () => {
      for (const name of entries) documents.delete(name);
      closeSnapshots(entries);
      entries.clear();
    };
    const check = async () => {
      const id = current.id;
      const checked = await (validate ? validate(id, attempt) : access.read(root).then(active =>
        active?.id === id && active?.presentation?.attempt === attempt)).catch(() => false);
      if (!closed && current.id === id && !checked) {
        trace('Review no longer current');
        panel.dispose();
      }
      return checked && !closed;
    };
    const entry = { panel, id: record.id, attempt, check };
    panels.set(root, entry);
    const render = (message = status) => {
      status = message;
      if (!closed) panel.webview.html = reportHtml(current, status, Boolean(retry), previews, redacted, loading, Boolean(cancel));
    };
    const loadPreviews = async () => {
      if (!loading || closed) return;
      const reviewed = current;
      let result;
      try {
        result = await access.previews(root, reviewed.id);
      } catch {}
      if (closed || current !== reviewed) return;
      previews = result || null;
      loading = false;
      render();
    };
    const expire = () => panel.dispose();
    panel.onDidDispose(() => {
      closed = true;
      trace('Review panel disposed and lease released');
      clearSnapshots();
      release();
      signal?.removeEventListener('abort', expire);
      retry?.(false);
      if (panels.get(root) === entry) panels.delete(root);
    });
    if (signal?.aborted) expire();
    else {
      signal?.addEventListener('abort', expire, { once: true });
      render();
    }
    panel.webview.onDidReceiveMessage(async ({ action, index } = {}) => {
      if (closed || !root || !REVIEW_ID.test(current?.id || '')) return;
      if (busy) return;
      busy = true;
      try {
        if (!await check()) return;
        if (action === 'toggle-source') {
          redacted = !redacted;
          render();
        } else if (action === 'cancel' && cancel) {
          await cancel();
          panel.dispose();
        } else if (action === 'rescan') {
          render('Scanning the recorded Git objects…');
          const rescanned = await access.rescan(root, current.id, attempt);
          if (closed) return;
          if (rescanned.id !== current.id) clearSnapshots();
          current = rescanned;
          entry.id = current.id;
          previews = null;
          loading = Boolean(current.findings.length);
          render('Rescan complete.');
          await loadPreviews();
        } else if (action === 'authorize' && retry && !current.issues.length && current.findings.length
                   && current.enforcement === 'review') {
          if (hasOnlySizeFindings(current)) {
            const choice = await vscode.window.showWarningMessage(
              'Publish this snapshot with files above the size policy?',
              { modal: true, detail: 'Sweetiebot will retry the original push once if the destination, objects, and findings still match.' },
              'Publish anyway');
            if (closed || !retry || choice !== 'Publish anyway') return;
            if (!await check()) return;
          }
          await access.authorize(root, current.id, attempt);
          if (closed || !retry) return;
          await retry(true, current.id);
          retry = undefined;
          panel.dispose();
        } else if ((action === 'open' || action === 'edit') && Number.isSafeInteger(index)
                   && index >= 0 && index < current.findings.length) {
          const target = await access.navigate(root, current.id, index);
          if (!target || !HEX_ID.test(target.oid || '')) throw new Error('Snapshot unavailable.');
          let destination;
          if (action === 'edit') {
            if (!target.path) throw new Error('Working file unavailable.');
            const base = await realpath(root);
            const file = await realpath(path.resolve(base, target.path));
            if (!file.startsWith(base + path.sep) || !(await stat(file)).isFile()) {
              throw new Error('Working file unavailable.');
            }
            destination = vscode.Uri.file(file);
          } else {
            const suffix = path.extname(target.path || '').toLowerCase();
            const extension = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf']).has(suffix)
              ? suffix : '.txt';
            const name = `/${randomBytes(16).toString('hex')}/review-file-${index + 1}${extension}`;
            const kind = target.kind === 'commit' || target.kind === 'tag' ? target.kind : 'blob';
            const size = await access.size(root, target.oid, kind);
            if (closed) return;
            documents.set(name, { root, oid: target.oid, kind, size });
            entries.add(name);
            destination = vscode.Uri.from({ scheme: 'sweetiebot-review-content', path: name });
            trace('Snapshot registered for review');
          }
          if (closed) return;
          const line = previews?.findings[index]?.line ?? (current.findings[index].location.line || 1);
          const selection = new vscode.Range(line - 1, 0, line - 1, 0);
          // Keep immutable snapshots visible alongside the review instead of
          // competing for focus in its preview slot. Working files still
          // open in the current group for edits.
          const options = action === 'open'
            ? { viewColumn: vscode.ViewColumn.Beside, preview: false, preserveFocus: false, selection }
            : { preview: true, selection };
          await vscode.commands.executeCommand('vscode.open', destination, options);
          if (action === 'open') {
            if (closed) closeSnapshots(new Set([destination.path]));
            else trace('Snapshot editor opened');
          } else if (!closed) trace('Working file editor opened');
        }
      } catch {
        render('The requested action could not complete. Retry from the current review or original push.');
      } finally { busy = false; }
    });
    await loadPreviews();
    return true;
  };
  show.invalidate = root => {
    opening.delete(root);
    panels.get(root)?.panel.dispose();
  };
  show.reconcile = (root, id, attempt) => {
    const entry = panels.get(root);
    if (!entry) return;
    if (entry.id === id && entry.attempt === attempt) trace('Review poll matched active panel');
    else {
      trace('Review poll requested revalidation');
      void entry.check();
    }
  };
  show.reconcileUntracked = roots => {
    for (const [root, entry] of panels) {
      if (!roots.has(root)) void entry.check();
    }
  };
  context.subscriptions.push({ dispose() {
    disposed = true;
    opening.clear();
    for (const root of panels.keys()) show.invalidate(root);
  } });
  return show;
}

module.exports = { groupRows, reportHtml, registerSensitiveReview };
