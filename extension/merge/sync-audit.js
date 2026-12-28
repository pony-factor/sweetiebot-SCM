'use strict';

const { isUtf8 } = require('node:buffer');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { safePatchPath } = require('./patch');
const { auditTokens } = require('./local-api-evidence');

const exec = promisify(execFile);
const maxBuffer = 64 * 1024 * 1024;
const gitBytes = async (root, args) => (await exec('git', args, {
  windowsHide: true,
  cwd: root, encoding: 'buffer', maxBuffer,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' }
})).stdout;
const gitText = async (root, args) => {
  const bytes = await gitBytes(root, args);
  if (!isUtf8(bytes)) throw Error('Integration audit requires UTF-8 Git evidence.');
  return bytes.toString('utf8');
};

async function readSnapshot(root, revision, name) {
  if (!safePatchPath(name)) throw Error('Integration audit cannot inspect an unsafe path.');
  const entry = await gitText(root, ['--literal-pathspecs', 'ls-tree', '-z', revision, '--', name]);
  if (!entry) return null;
  const match = /^(\d+) (blob|tree|commit) ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(entry);
  if (!match || match[4] !== name) throw Error('Integration audit could not identify an exact tree entry.');
  const [, mode, type, sha] = match;
  const snapshot = { mode, type, sha };
  if (type === 'blob' && /^100(?:644|755)$/.test(mode)) {
    const bytes = await gitBytes(root, ['cat-file', 'blob', sha]);
    if (isUtf8(bytes) && !bytes.includes(0)) snapshot.text = bytes.toString('utf8');
  }
  return snapshot;
}

// Include whitespace, punctuation, line endings and every Unicode character.
// Token-level edits distinguish a URL/version change from a nearby prose rewrite.
const tokens = text => auditTokens(text, part => part.match(/\r\n|[\p{L}\p{N}_]+|[ \t]+|[\s\S]/gu) || []);
const tokenFile = values => values.map(value => JSON.stringify(value) + '\n').join('');

async function tokenEdits(before, after) {
  if (before === after) return [];
  const old = tokens(before), next = tokens(after);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lindsey-change-audit-'));
  try {
    const a = path.join(directory, 'before'), b = path.join(directory, 'after');
    await Promise.all([fs.writeFile(a, tokenFile(old), { mode: 0o600 }),
      fs.writeFile(b, tokenFile(next), { mode: 0o600 })]);
    let patch;
    try {
      patch = await gitText(directory, ['diff', '--no-index', '--no-ext-diff', '--no-textconv',
        '--no-color', '--no-renames', '--text', '--no-indent-heuristic', '--diff-algorithm=myers',
        '--minimal', '--unified=0', '--', a, b]);
    } catch (error) {
      if (error.code !== 1 || !Buffer.isBuffer(error.stdout) || !isUtf8(error.stdout)) throw error;
      patch = error.stdout.toString('utf8');
    }
    const edits = [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(match => {
      const oldCount = Number(match[2] ?? 1), newCount = Number(match[4] ?? 1);
      const start = Number(match[1]) - (oldCount ? 1 : 0);
      const newStart = Number(match[3]) - (newCount ? 1 : 0);
      return { start, end: start + oldCount, newStart, newEnd: newStart + newCount,
        before: old.slice(start, start + oldCount).join(''), after: next.slice(newStart, newStart + newCount).join('') };
    });
    // Prove that the inventory reconstructs every byte, including trailing newlines.
    let cursor = 0, rebuilt = '';
    for (const edit of edits) {
      if (edit.start < cursor || edit.end > old.length || edit.newEnd > next.length) {
        throw Error('Invalid integration change inventory.');
      }
      rebuilt += old.slice(cursor, edit.start).join('') + edit.after;
      cursor = edit.end;
    }
    if (!edits.length || rebuilt + old.slice(cursor).join('') !== after) {
      throw Error('Integration change inventory is incomplete.');
    }
    return edits;
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

const entry = snapshot => snapshot ? snapshot.mode + ':' + snapshot.type : null;
const blob = snapshot => snapshot ? entry(snapshot) + ':' + snapshot.sha : null;
const text = snapshot => snapshot === null ? '' : snapshot.text;

async function commonAncestor(root, head, incoming) {
  const ancestors = (await gitText(root, ['merge-base', '--all', head, incoming])).trim().split(/\s+/);
  if (ancestors.length !== 1 || !/^[a-f0-9]{40,64}$/.test(ancestors[0])) {
    throw Error('Exhaustive integration audit requires one verified common ancestor.');
  }
  return ancestors[0];
}

async function inventoryFromSnapshots(snapshots) {
  const files = [];
  for (const { path: name, base, topic, incoming } of snapshots) {
    if (!safePatchPath(name)) throw Error('Integration audit cannot inspect an unsafe path.');
    const textual = [base, topic, incoming].every(value => value === null || typeof value.text === 'string');
    const changes = [];
    for (const [side, value] of [['topic', topic], ['incoming', incoming]]) {
      const id = side + ':' + name + ':';
      const kind = textual ? 'entry' : 'blob';
      const [before, after] = [base, value].map(textual ? entry : blob);
      if (before !== after) changes.push({ id: id + kind, side, kind, before, after });
      if (textual) for (const edit of await tokenEdits(text(base), text(value))) {
        changes.push({ ...edit, id: id + edit.start + '-' + edit.end, side, kind: 'text' });
      }
    }
    files.push({ path: name, base, topic, incoming, textual, changes });
  }
  return { files };
}

async function collectChangeInventory(root, { head, incoming, paths }) {
  const ancestor = await commonAncestor(root, head, incoming);
  const snapshots = [];
  for (const name of [...new Set(paths)].sort()) {
    const [base, topic, upstream] = await Promise.all([ancestor, head, incoming].map(revision =>
      readSnapshot(root, revision, name)));
    snapshots.push({ path: name, base, topic, incoming: upstream });
  }
  return { ancestor, head, incoming, ...await inventoryFromSnapshots(snapshots) };
}

async function readBranchPatch(root, ancestor, revision, paths) {
  const patches = [];
  for (let i = 0; i < paths.length; i += 128) {
    patches.push(await gitText(root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv',
      '--no-color', '--no-renames', ancestor, revision, '--', ...paths.slice(i, i + 128)]));
  }
  return patches.join('');
}

// Secret-bearing paths are left to Git's automatic merge, with their exclusion
// explicitly counted. Local review can fetch bounded, exact patches on demand.
async function collectBranchEvidence(root, { head, incoming, ancestor = undefined, includePatches = true }) {
  ancestor ??= await commonAncestor(root, head, incoming);
  const diff = async revision => {
    const paths = (await gitText(root, ['diff', '--no-renames', '--name-only', '-z', ancestor, revision]))
      .split('\0').filter(Boolean);
    const safe = paths.filter(safePatchPath);
    const text = includePatches ? await readBranchPatch(root, ancestor, revision, safe) : '';
    return { paths: safe, excludedPathCount: paths.length - safe.length, text, truncated: false };
  };
  return { ancestor, ancestorToHead: await diff(head), ancestorToIncoming: await diff(incoming) };
}

function validateChangeAudit(value = []) {
  if (!Array.isArray(value)) throw Error('Integration change audit must be an array.');
  const ids = new Set();
  return value.map(item => {
    if (typeof item?.id !== 'string' || !item.id || ids.has(item.id) ||
        !['adapted', 'superseded'].includes(item.disposition) || typeof item.reason !== 'string' ||
        !item.reason.trim() || /\x00/.test(item.reason) ||
        (item.evidencePath !== undefined && !safePatchPath(item.evidencePath)) ||
        (item.evidence !== undefined && (typeof item.evidence !== 'string' || !item.evidence.trim())) ||
        (item.disposition === 'adapted' && !item.evidence)) {
      throw Error('Every non-verbatim change needs one unique ID, disposition, specific reason and exact evidence when adapted.');
    }
    ids.add(item.id);
    return { id: item.id, disposition: item.disposition, reason: item.reason,
      ...(item.evidencePath ? { evidencePath: item.evidencePath } : {}),
      ...(item.evidence !== undefined ? { evidence: item.evidence } : {}) };
  });
}

// Both arguments are intervals in the same snapshot. An insertion has a zero
// length interval; boundary ambiguity is conservatively treated as overlap.
function overlaps(a, b) {
  if (a.start === a.end) return b.start <= a.start && a.start <= b.end;
  if (b.start === b.end) return a.start <= b.start && b.start <= a.end;
  return a.start < b.end && b.start < a.end;
}

function retained(edit, differences) {
  const span = { start: edit.newStart, end: edit.newEnd };
  return !differences.some(delta => {
    if (span.start === span.end) return overlaps(span, delta);
    if (delta.start === delta.end) return span.start < delta.start && delta.start < span.end;
    return overlaps(span, delta);
  });
}

function stripMarkdownFences(text) {
  let fence;
  return text.split('\n').map(line => {
    const marker = /^ {0,3}([~`]{3,})(.*)$/.exec(line);
    const run = marker?.[1];
    const knownFence = run && (run.startsWith('```') ? /^`+$/.test(run) : /^~+$/.test(run));
    if (fence) {
      if (knownFence && run[0] === fence[0] && run.length >= fence.length && !marker[2].trim()) fence = undefined;
      return '';
    }
    if (!knownFence) return line;
    fence = run;
    return '';
  }).join('\n');
}

async function verifyChangeInventory(root, inventory, final, audit = []) {
  const dispositions = new Map(validateChangeAudit(audit).map(item => [item.id, item]));
  const ids = new Set(inventory.files.flatMap(file => file.changes.map(change => change.id)));
  if ([...dispositions.keys()].some(id => !ids.has(id))) throw Error('Integration audit refers to a change outside the exact snapshot.');
  const candidates = new Map();
  for (const file of inventory.files) {
    if (final instanceof Map && !final.has(file.path)) throw Error('Integration audit is missing a candidate file.');
    candidates.set(file.path, final instanceof Map ? final.get(file.path) : await readSnapshot(root, final, file.path));
  }
  const findings = [], nonVerbatim = [];
  let preserved = 0, explained = 0;
  for (const file of inventory.files) {
    const candidate = candidates.get(file.path);
    const comparable = file.textual && typeof text(candidate) === 'string';
    const baseDelta = comparable ? await tokenEdits(text(file.base), text(candidate)) : [];
    const differences = new Map();
    const sourceLines = new Map();
    if (comparable) for (const side of ['topic', 'incoming']) {
      differences.set(side, await tokenEdits(text(file[side]), text(candidate)));
    }
    for (const change of file.changes) {
      const exact = change.kind === 'entry' ? entry(candidate) === change.after
        : change.kind === 'blob' ? blob(candidate) === change.after
          : comparable && retained(change, differences.get(change.side));
      if (exact) { preserved++; continue; }
      const disposition = dispositions.get(change.id);
      const evidencePath = disposition?.evidencePath || file.path;
      const proof = candidates.has(evidencePath) && typeof text(candidates.get(evidencePath)) === 'string' &&
        disposition?.evidence && text(candidates.get(evidencePath)).includes(disposition.evidence);
      const independent = change.kind === 'text' && comparable && !file.changes.some(other =>
        other.side !== change.side && other.kind === 'text' && overlaps(change, other));
      // A compatible edit cannot be justified away when its original token
      // span is unchanged. An insertion can move within the same file if its
      // complete original bytes survive exactly once and the audit says where.
      const insertion = change.kind === 'text' && change.start === change.end ? change.after.trim() : '';
      const sameFileRelocation = insertion.length >= 24 && /\.mdx?$/i.test(file.path) && comparable &&
        evidencePath === file.path && disposition?.disposition === 'adapted' &&
        proof && disposition.evidence.includes(insertion) &&
        !text(file.base).includes(change.after) && text(candidate).includes(change.after) &&
        text(candidate).indexOf(change.after) === text(candidate).lastIndexOf(change.after) &&
        stripMarkdownFences(text(candidate)).split(/\r?\n[ \t]*\r?\n/)
          .filter(paragraph => paragraph.trim() === insertion).length === 1;
      const stale = independent && !baseDelta.some(delta => overlaps(change, delta)) &&
        !sameFileRelocation &&
        !(disposition?.disposition === 'adapted' && evidencePath !== file.path && proof);
      if (!stale && disposition && (disposition.disposition === 'superseded'
        ? disposition.evidence === undefined || proof : proof)) {
        explained++;
        // The confirmation report comes from actual non-retained edits, not
        // the model's self-reported list (which may include retained edits).
        nonVerbatim.push({ ...change, path: file.path, ...disposition });
        continue;
      }
      let line;
      if (change.kind === 'text') {
        if (!sourceLines.has(change.side)) {
          let currentLine = 1;
          const lines = tokens(text(file[change.side])).map(token => {
            const startLine = currentLine;
            if (token === '\n' || token === '\r\n' || token === '\r') currentLine++;
            return startLine;
          });
          lines.push(currentLine);
          sourceLines.set(change.side, lines);
        }
        line = sourceLines.get(change.side)[change.newStart];
      }
      let reason = 'The proposal changed or dropped this edit without explaining how it was handled.';
      if (stale) reason = 'Independent edit was omitted. The proposal still contains the common ancestor’s text at this location.';
      else if (disposition) {
        reason = 'The proposal’s evidence for this edit did not match the proposed contents of ' + evidencePath + '.';
      }
      findings.push({ path: file.path, ...change, ...(line === undefined ? {} : { line }), reason });
    }
  }
  if (findings.length) {
    throw Object.assign(Error('Integration audit rejected ' + findings.length + ' unaccounted change(s). Review every finding before retrying.'),
      { auditFindings: findings });
  }
  return { preserved, explained, nonVerbatim };
}

module.exports = { collectChangeInventory, collectBranchEvidence, inventoryFromSnapshots, readSnapshot,
  verifyChangeInventory, validateChangeAudit, tokenEdits, readBranchPatch, stripMarkdownFences };
