'use strict';

const path = require('node:path');
const { requestJson } = require('../search/ollama');
const { MODEL } = require('../codex/local-review-preview');
const { stripMarkdownFences } = require('./sync-audit');

const LOCAL = 'http://127.0.0.1:11434';
const CONFLICT_MODELS = Object.freeze([MODEL, 'gemma4:31b']);
function conflictModel(vscode) {
  const value = vscode?.workspace?.getConfiguration?.('sweetiebot')?.get?.('ollamaConflictModel', MODEL);
  return CONFLICT_MODELS.includes(value) ? value : MODEL;
}
function conflictRunner(vscode) {
  const value = vscode?.workspace?.getConfiguration?.('sweetiebot')?.get?.('mergeConflictRunner', 'ollama');
  return ['web', 'codex'].includes(value) ? value : 'ollama';
}
const MAX_CONTEXT = 65536;
const OUTPUT_TOKENS = 6000;
// Conservative one UTF-8 byte per input token, with room for the chat template.
const TEMPLATE_RESERVE = 1024;
const MAX_RESPONSE_BYTES = 48000;
const JSON_INSTRUCTION = '\n\nFor this transport return a raw JSON object only, without a Markdown fence.';

const MAX_PROMPT_BYTES = MAX_CONTEXT - OUTPUT_TOKENS - TEMPLATE_RESERVE - Buffer.byteLength(JSON_INSTRUCTION);

function assertLocalConflictFits(prompt) {
  const required = typeof prompt === 'string'
    ? Buffer.byteLength(prompt + JSON_INSTRUCTION) + OUTPUT_TOKENS + TEMPLATE_RESERVE : Infinity;
  if (required > MAX_CONTEXT)
    throw Object.assign(Error('Conflict evidence does not fit the Gemma model context. Resolve the oversized file or related group manually. No proposal was applied.'),
      { code: 'SWEETIEBOT_GEMMA_CONTEXT', promptBytes: typeof prompt === 'string' ? Buffer.byteLength(prompt) : undefined });
  return required <= 32768 ? 32768 : MAX_CONTEXT;
}

function localProposalSchema({ repository, head, target, paths, ids = [], reviewOf, allowContext = false }) {
  const text = { type: 'string' };
  const nonempty = { type: 'string', minLength: 1 };
  const exact = value => ({ type: 'string', enum: [value] });
  const filePath = { type: 'string', enum: paths };
  const result = {
    headSha: exact(head), baseSha: exact(target),
    resolutionHunks: { type: 'array', minItems: paths.length, maxItems: paths.length, items: {
      type: 'object', required: ['path', 'hunks'], properties: {
        path: filePath, hunks: { type: 'array', items: { anyOf: [
          { type: 'object', additionalProperties: false, required: ['index', 'choice', 'reason'],
            properties: { index: { type: 'integer' }, choice: { type: 'string', enum: ['ours', 'theirs'] }, reason: { ...nonempty, maxLength: 1000 } } },
          { type: 'object', additionalProperties: false, required: ['index', 'choice'],
            properties: { index: { type: 'integer' }, choice: { type: 'string', enum: ['both-ours-first', 'both-theirs-first'] }, reason: text } },
          { type: 'object', additionalProperties: false, required: ['index', 'choice', 'resolved'],
            properties: { index: { type: 'integer' }, choice: exact('custom'), reason: text, resolved: text } },
          { type: 'object', additionalProperties: false, required: ['index', 'choice', 'edits'],
            properties: { index: { type: 'integer' }, choice: exact('json-edits'), edits: { type: 'array', items: {
              type: 'object', required: ['operation', 'source'], properties: {
                operation: { type: 'string', enum: ['upsert', 'remove'] }, source: text,
                row: { type: 'object', required: ['source', 'destination'], properties: { source: text, destination: text } },
              },
            } } } },
        ] } },
      },
    } },
    decisions: { type: 'array', minItems: paths.length, maxItems: paths.length, items: {
      type: 'object', required: ['path', 'title', 'description'],
      properties: { path: filePath, title: text, description: text, groupTitle: text, groupDescription: text },
    } },
    changeAudit: { type: 'array', maxItems: ids.length, items: { anyOf: ['adapted', 'superseded'].map(disposition => ({
      type: 'object', additionalProperties: false,
      required: ['id', 'disposition', 'reason', ...(disposition === 'adapted' ? ['evidence'] : [])],
      properties: {
        id: { type: 'string', enum: ids.length ? ids : [''] }, disposition: exact(disposition),
        reason: nonempty, evidence: nonempty, evidencePath: nonempty,
      },
    })) } },
    ...(reviewOf ? { reviewOf: exact(reviewOf), reviewedChangeIds: {
      type: 'array', minItems: ids.length, maxItems: ids.length,
      items: { type: 'string', enum: ids.length ? ids : [''] },
    } } : {}),
  };
  return { type: 'object', required: ['version', 'repository', 'results'], properties: {
    version: { type: 'integer', enum: [1] }, repository: exact(repository),
    ...(allowContext && { contextPaths: { type: 'array', minItems: 1, maxItems: 4, items: text } }),
    results: { type: 'array', minItems: allowContext ? 0 : 1, maxItems: 1, items: {
      type: 'object', properties: result, required: Object.keys(result),
    } },
  } };
}

async function requestLocalConflictReview(prompt, signal, { format = 'json', request = requestJson, model = MODEL } = {}) {
  if (!CONFLICT_MODELS.includes(model)) throw Error('Select a supported local Gemma conflict model.');
  const context = assertLocalConflictFits(prompt);
  let response;
  try {
    response = await request(LOCAL, '/api/chat', {
      model, format, stream: false, think: false,
      messages: [{ role: 'user', content: prompt + JSON_INSTRUCTION }],
      options: { temperature: 0, num_ctx: context, num_predict: OUTPUT_TOKENS }
    }, 180000, 'interactive', signal, 'review');
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Error('Local Ollama conflict review is unavailable for ' + model + '. No proposal was applied and no web fallback was used.');
  }
  const raw = response?.message?.content;
  if (response?.done_reason === 'length' || (typeof raw === 'string' && Buffer.byteLength(raw) > MAX_RESPONSE_BYTES)) {
    throw Object.assign(Error('Local Gemma reached its conflict response limit. No proposal was applied.'),
      { code: 'SWEETIEBOT_GEMMA_OUTPUT_LIMIT' });
  }
  if (response?.done !== true || typeof raw !== 'string') {
    throw Error('Local Gemma returned incomplete conflict evidence.');
  }
  try { return JSON.parse(raw); }
  catch { throw Error('Local Gemma did not return a valid JSON conflict proposal.'); }
}

// Group names by directory. Every safe changed path remains discoverable
// without repeating the full branch patches for each conflict group.
function branchPathManifest(paths) {
  const directories = new Map();
  for (const name of paths) {
    const directory = path.posix.dirname(name);
    if (!directories.has(directory)) directories.set(directory, []);
    directories.get(directory).push(path.posix.basename(name));
  }
  return Object.fromEntries(directories);
}

function planLocalConflictRuns(groups, buildRun) {
  // Keep spare room for the first resolution and any requested evidence in
  // the second pass. The finished prompt still gets an exact hard-limit check.
  const batchBudget = Math.floor(MAX_PROMPT_BYTES * 0.6);
  const runs = [];
  let current;
  for (const group of groups) {
    let next = buildRun([...(current?.names || []), ...group]);
    if (current && (next.names.length > 16 || Buffer.byteLength(next.prompt) > batchBudget)) {
      runs.push(current);
      next = buildRun(group);
      current = undefined;
    }
    try { assertLocalConflictFits(next.prompt); }
    catch (error) {
      error.message += ' Group: ' + next.names.join(', ') + ' (' + error.promptBytes + ' prompt bytes).';
      throw error;
    }
    current = { ...next, groups: [...(current?.groups || []), group] };
  }
  if (current) runs.push(current);
  return runs;
}

// An edit-retention audit can pass a proposal that inserts an extra copy of
// old material. Check the reconstructed document, including unchanged context.
function localStructureFindings(inventory, candidates) {
  const findings = [];
  for (const file of inventory.files) {
    const candidate = candidates.get(file.path)?.text;
    if (typeof candidate !== 'string') continue;
    const originals = [file.base, file.topic, file.incoming].map(side => side?.text).filter(value => typeof value === 'string');
    const issue = reason => findings.push({ path: file.path, reason, kind: 'structure', side: 'candidate', before: null, after: null });
    if (/\.json$/i.test(file.path) && originals.length && originals.every(isJson) && !isJson(candidate)) {
      issue('The candidate is invalid JSON.');
    }
    if (!/\.mdx?$/i.test(file.path)) continue;
    const countHeaders = value => {
      const lines = stripMarkdownFences(value).split(/\r?\n/);
      return lines.filter((line, index) => /^---[ \t]*$/.test(line)
        && /^(?:title|description):/.test(lines[index + 1] || '')
        && lines.slice(index + 2, index + 42).some(next => /^---[ \t]*$/.test(next))).length;
    };
    if (countHeaders(candidate) > Math.max(1, ...originals.map(countHeaders))) {
      issue('The candidate duplicates document frontmatter.');
    }
    // Compare prose outside fenced examples. Existing repeated paragraphs are
    // allowed up to their maximum count in the verified original versions.
    const paragraphs = text => stripMarkdownFences(text)
      .split(/\r?\n[ \t]*\r?\n/).map(block => block.trim().replace(/\s+/g, ' '))
      .filter(block => block.length >= 80 && /^\p{L}/u.test(block));
    const counts = blocks => {
      const occurrences = new Map();
      for (const block of blocks) occurrences.set(block, (occurrences.get(block) || 0) + 1);
      return occurrences;
    };
    const allowed = originals.map(text => counts(paragraphs(text)));
    const result = counts(paragraphs(candidate));
    for (const [block, count] of result) {
      if (count > Math.max(1, ...allowed.map(occurrences => occurrences.get(block) || 0))) {
        issue('The candidate introduces a duplicate prose paragraph.');
        break;
      }
    }
    if ([file.base, file.topic, file.incoming].every(side => typeof side?.text === 'string')) {
      const [ancestor, topic, incoming] = allowed;
      for (const block of result.keys()) {
        const previous = ancestor.get(block) || 0;
        if (previous && ((topic.get(block) === previous && !incoming.has(block)) ||
            (incoming.get(block) === previous && !topic.has(block)))) {
          issue('The candidate restores an unchanged ancestor paragraph removed by the other branch.');
          break;
        }
      }
    }
  }
  return findings;
}

function isJson(value) {
  try { JSON.parse(value); return true; }
  catch { return false; }
}

module.exports = { CONFLICT_MODELS, conflictModel, conflictRunner, requestLocalConflictReview, localProposalSchema, assertLocalConflictFits,
  branchPathManifest, planLocalConflictRuns, localStructureFindings };
