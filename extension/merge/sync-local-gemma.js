'use strict';

const { requestJson } = require('../search/ollama');
const { MODEL } = require('../codex/local-review-preview');

const LOCAL = 'http://127.0.0.1:11434';
const MAX_BYTES = 48000;

function syncConflictProvider(vscode) {
  return vscode.workspace?.getConfiguration?.('sweetiebot')?.get('syncConflictProvider', 'web') === 'local-gemma'
    ? 'local-gemma' : 'web';
}

function localProposalSchema({ repository, head, target, paths, ids = [], reviewOf }) {
  const text = { type: 'string' };
  const exact = value => ({ type: 'string', enum: [value] });
  const filePath = { type: 'string', enum: paths };
  const result = {
    headSha: exact(head), baseSha: exact(target),
    resolutionHunks: { type: 'array', minItems: paths.length, maxItems: paths.length, items: {
      type: 'object', required: ['path', 'hunks'], properties: {
        path: filePath, hunks: { type: 'array', items: { type: 'object',
          required: ['index', 'choice'], properties: { index: { type: 'integer' },
            choice: { type: 'string', enum: ['ours', 'theirs', 'both-ours-first', 'both-theirs-first', 'custom', 'json-edits'] },
            reason: text, resolved: text, edits: { type: 'array', items: {
              type: 'object', required: ['operation', 'source'], properties: {
                operation: { type: 'string', enum: ['upsert', 'remove'] }, source: text,
                row: { type: 'object', required: ['source', 'destination'], properties: { source: text, destination: text } },
              },
            } },
          },
        } },
      },
    } },
    decisions: { type: 'array', minItems: paths.length, maxItems: paths.length, items: {
      type: 'object', required: ['path', 'title', 'description'],
      properties: { path: filePath, title: text, description: text, groupTitle: text, groupDescription: text },
    } },
    changeAudit: { type: 'array', maxItems: ids.length, items: {
      type: 'object', required: ['id', 'disposition', 'reason'], properties: {
        id: { type: 'string', enum: ids.length ? ids : [''] },
        disposition: { type: 'string', enum: ['adapted', 'superseded'] }, reason: text,
        evidence: text, evidencePath: text,
      },
    } },
    ...(reviewOf ? { reviewOf: exact(reviewOf), reviewedChangeIds: {
      type: 'array', minItems: ids.length, maxItems: ids.length,
      items: { type: 'string', enum: ids.length ? ids : [''] },
    } } : {}),
  };
  return { type: 'object', required: ['version', 'repository', 'results'], properties: {
    version: { type: 'integer', enum: [1] }, repository: exact(repository),
    results: { type: 'array', minItems: 1, maxItems: 1, items: {
      type: 'object', properties: result, required: Object.keys(result),
    } },
  } };
}

async function requestLocalConflictReview(prompt, signal, { format = 'json', request = requestJson } = {}) {
  if (typeof prompt !== 'string' || Buffer.byteLength(prompt) > MAX_BYTES)
    throw Error('Conflict evidence exceeds the local Gemma review limit. Split the change or resolve it manually. No fallback was used.');
  let response;
  try {
    response = await request(LOCAL, '/api/chat', {
      model: MODEL, format, stream: false, think: false,
      messages: [{ role: 'user', content: prompt +
        '\n\nFor this transport return a raw JSON object only, without a Markdown fence.' }],
      options: { temperature: 0, num_ctx: 32768, num_predict: 6000 }
    }, 180000, 'interactive', signal, 'review');
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Error('Local Gemma 4 conflict review is unavailable. No proposal was applied and no web fallback was used.');
  }
  const raw = response?.message?.content;
  if (response?.done !== true || typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_BYTES)
    throw Error('Local Gemma returned incomplete or oversized conflict evidence.');
  try { return JSON.parse(raw); }
  catch { throw Error('Local Gemma did not return a valid JSON conflict proposal.'); }
}

module.exports = { syncConflictProvider, requestLocalConflictReview, localProposalSchema };
