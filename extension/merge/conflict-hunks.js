'use strict';

const { safePatchPath } = require('./patch');

// The model names only contested hunks. Git generates the complete merged file
// from the verified head/base; no whole-file diff needs to cross the chat.
const CHOICES = new Set(['ours', 'theirs', 'both-ours-first', 'both-theirs-first', 'custom']);
const MAX_HUNK_BYTES = 32 * 1024 * 1024;
const MARKER = /^<<<<<<<[^\n]*\r?\n(?<ours>[\s\S]*?)(?:^\|{7}[^\n]*\r?\n(?<base>[\s\S]*?))?^=======\r?\n(?<theirs>[\s\S]*?)^>>>>>>>[^\n]*(?:\r?\n|$)/gm;
const UNRESOLVED = /^(?:<<<<<<<|\|{7}|=======|>>>>>>>)/m;

function describeConflictHunks(text) {
  const blocks = [...text.matchAll(MARKER)];
  return blocks.map((block, index) => {
    const previousEnd = index ? blocks[index - 1].index + blocks[index - 1][0].length : 0;
    const end = block.index + block[0].length;
    const nextStart = blocks[index + 1]?.index ?? text.length;
    return { index, ...block.groups,
      before: text.slice(Math.max(previousEnd, block.index - 1500), block.index).split('\n').slice(-13).join('\n'),
      after: text.slice(end, Math.min(nextStart, end + 1500)).split('\n').slice(0, 12).join('\n') };
  });
}

function validateResolutionHunks(value = []) {
  if (!Array.isArray(value) || value.length > 512) throw Error('Invalid compact resolution files.');
  const paths = new Set();
  let total = 0;
  return value.map(file => {
    if (!safePatchPath(file?.path) || paths.has(file.path) ||
        !Array.isArray(file.hunks) || !file.hunks.length || file.hunks.length > 4096) {
      throw Error('Each compact resolution needs a unique safe file path and nonempty hunks.');
    }
    paths.add(file.path);
    return { path: file.path, hunks: file.hunks.map((hunk, index) => {
      if (hunk?.index !== index || !CHOICES.has(hunk?.choice)) {
        throw Error(`Compact resolution for ${file.path} must use ordered zero-based indexes and an explicit choice at hunk ${index}.`);
      }
      const { choice, resolved, text, ours, theirs } = hunk;
      // ChatGPT can return the replacement as "text". Normalize it to the wire
      // format only when there is a single unambiguous replacement field.
      const replacement = resolved === undefined ? text : resolved;
      if (choice === 'custom'
        ? typeof replacement !== 'string' || (resolved !== undefined && text !== undefined)
        : replacement !== undefined) {
        throw Error(`Compact resolution for ${file.path} hunk ${index} requires one replacement string in "resolved" for a custom choice only.`);
      }
      if ([ours, theirs].some(side => side !== undefined && typeof side !== 'string')) {
        throw Error(`Compact resolution for ${file.path} hunk ${index} requires strings for any supplied "ours" or "theirs" text.`);
      }
      total += Buffer.byteLength(replacement || '') +
        Buffer.byteLength(ours || '') + Buffer.byteLength(theirs || '');
      if (total > MAX_HUNK_BYTES || /\x00/.test(replacement || '') ||
          /\x00/.test(ours || '') || /\x00/.test(theirs || '')) {
        throw Error('Compact resolution text is oversized or contains binary data.');
      }
      return { index, choice,
        ...(replacement !== undefined ? { resolved: replacement } : {}),
        ...(ours !== undefined ? { ours } : {}),
        ...(theirs !== undefined ? { theirs } : {}) };
    }) };
  });
}

// Every conflict marker must be resolved; an incorrect count or expected side
// aborts rather than guessing, silently dropping lines, or selecting a side.
function applyResolutionHunks(text, hunks) {
  if (typeof text !== 'string' || !Array.isArray(hunks)) throw Error('Invalid conflict content.');
  const blocks = [...text.matchAll(MARKER)];
  if (blocks.length !== hunks.length || !blocks.length) {
    throw Error('Conflict hunk count changed; regenerate this resolution from the current base.');
  }
  let output = '', cursor = 0;
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index], hunk = hunks[index];
    const { ours, theirs } = block.groups;
    if (hunk.index !== index || (hunk.ours !== undefined && hunk.ours !== ours) ||
        (hunk.theirs !== undefined && hunk.theirs !== theirs)) {
      throw Error('Conflict hunk does not match the verified Git merge.');
    }
    const resolved = ({
      ours: () => ours, theirs: () => theirs,
      'both-ours-first': () => ours + theirs,
      'both-theirs-first': () => theirs + ours,
      custom: () => hunk.resolved
    })[hunk.choice]();
    if (typeof resolved !== 'string' || UNRESOLVED.test(resolved)) {
      throw Error('Compact resolution cannot introduce conflict markers.');
    }
    output += text.slice(cursor, block.index) + resolved;
    cursor = block.index + block[0].length;
  }
  output += text.slice(cursor);
  if (UNRESOLVED.test(output)) throw Error('Unresolved conflict markers remain.');
  return output;
}

module.exports = { validateResolutionHunks, describeConflictHunks, applyResolutionHunks, UNRESOLVED };
