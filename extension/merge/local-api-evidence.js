'use strict';

const { createHash } = require('node:crypto');
const { inflateSync } = require('node:zlib');
const { isDeepStrictEqual } = require('node:util');

// Generated OpenAPI MDX stores compressed JSON as one frontmatter scalar.
// Its compressed characters are not independent source-code edits.
const apiField = () => /^api: (eJ[A-Za-z0-9+/]{510,}={0,2})(?=\r?$)/gm;
const encoded = () => /(?<![A-Za-z0-9+/])eJ[A-Za-z0-9+/]{510,}={0,2}(?![A-Za-z0-9+/=])/g;
const markerPrefix = '[[LINDSEY_API:';
const marker = () => /\[\[LINDSEY_API:([a-f0-9]{64})\]\]/g;

function decodeApi(value) {
  try {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) return undefined;
    const decoded = JSON.parse(inflateSync(bytes, { maxOutputLength: 8 * 1024 * 1024 }).toString('utf8'));
    return decoded && typeof decoded === 'object' && !Array.isArray(decoded) ? decoded : undefined;
  } catch { return undefined; }
}

// Keep normal source tokenization unchanged. A verified compressed JSON scalar
// is a single exact byte-level edit; its decoded changes are reviewed separately.
function auditTokens(text, tokenize) {
  const result = [];
  let cursor = 0;
  for (const match of text.matchAll(apiField())) {
    if (!decodeApi(match[1])) continue;
    const start = match.index + 'api: '.length;
    result.push(...tokenize(text.slice(cursor, start)), match[1]);
    cursor = start + match[1].length;
  }
  return result.concat(tokenize(text.slice(cursor)));
}

function jsonChanges(before, after, path = [], changes = []) {
  if (isDeepStrictEqual(before, after)) return changes;
  const objects = before && after && typeof before === 'object' && typeof after === 'object';
  if (objects && Array.isArray(before) === Array.isArray(after) &&
      (!Array.isArray(before) || before.length === after.length)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      jsonChanges(Object.hasOwn(before, key) ? before[key] : undefined,
        Object.hasOwn(after, key) ? after[key] : undefined, [...path, key], changes);
    }
  } else {
    changes.push({ path, ...(before === undefined ? { beforeMissing: true } : { before }),
      ...(after === undefined ? { afterMissing: true } : { after }) });
  }
  return changes;
}

function createLocalApiEvidence(inventory) {
  const values = new Map(), references = new Map(), metadata = [];
  const remember = value => {
    const digest = createHash('sha256').update(value).digest('hex');
    const ref = markerPrefix + digest + ']]';
    values.set(value, ref);
    references.set(digest, value);
    return ref;
  };
  for (const file of inventory.files) {
    const sides = ['base', 'topic', 'incoming'].map(side => {
      const text = file[side]?.text;
      if (typeof text !== 'string') return null;
      if (text.includes(markerPrefix)) throw Error('Source contains a reserved Lindsey local API reference.');
      const matches = [...text.matchAll(apiField())];
      if (matches.length !== 1) return null;
      const value = matches[0][1], decoded = decodeApi(value);
      return decoded ? { value, decoded } : null;
    });
    // Only compact comparable, verified metadata. Additions/deletions or an
    // unrecognized encoding must retain their full ordinary source evidence.
    if (sides.some(side => !side)) continue;
    const [base, topic, incoming] = sides;
    metadata.push({ path: file.path, base: remember(base.value),
      ours: remember(topic.value), theirs: remember(incoming.value),
      topicChanges: jsonChanges(base.decoded, topic.decoded),
      incomingChanges: jsonChanges(base.decoded, incoming.decoded) });
  }

  function compact(value) {
    if (typeof value === 'string') return value.replace(encoded(), match => values.get(match) || match);
    if (Array.isArray(value)) return value.map(compact);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, compact(entry)]));
    }
    return value;
  }
  function expand(value) {
    if (typeof value !== 'string') return value;
    const restored = value.replace(marker(), (_, digest) => {
      if (!references.has(digest)) throw Error('Unknown local API reference; use an exact reference from this review.');
      return references.get(digest);
    });
    if (restored.includes(markerPrefix)) throw Error('Malformed local API reference.');
    return restored;
  }
  function restoreProposal(input) {
    // Expand only fields interpreted as exact source text, never paths,
    // change IDs, decisions, or arbitrary JSON row-edit values.
    if (!Array.isArray(input?.results)) return input;
    return { ...input, results: input.results.map(result => {
      if (!result || typeof result !== 'object') return result;
      const resolutionHunks = Array.isArray(result.resolutionHunks) ? result.resolutionHunks.map(file => {
        if (!Array.isArray(file?.hunks)) return file;
        return { ...file, hunks: file.hunks.map(hunk => {
          if (!hunk || typeof hunk !== 'object') return hunk;
          const restored = { ...hunk };
          for (const key of ['resolved', 'text', 'ours', 'theirs']) {
            if (key in restored) restored[key] = expand(restored[key]);
          }
          return restored;
        }) };
      }) : result.resolutionHunks;
      const changeAudit = Array.isArray(result.changeAudit) ? result.changeAudit.map(item =>
        item && typeof item === 'object' && 'evidence' in item ? { ...item, evidence: expand(item.evidence) } : item)
        : result.changeAudit;
      return { ...result, resolutionHunks, changeAudit };
    }) };
  }
  return { metadata, compact, restoreProposal };
}

module.exports = { auditTokens, createLocalApiEvidence };
