'use strict';

const { requestJson } = require('../search/ollama');
const { MODEL } = require('../codex/local-review-preview');

const LOCAL = 'http://127.0.0.1:11434';
const MAX_CONTEXT = 65536;
const OUTPUT_TOKENS = 6000;
// Conservative one UTF-8 byte per input token, with room for the chat template.
const TEMPLATE_RESERVE = 1024;
const MAX_RESPONSE_BYTES = 48000;
const JSON_INSTRUCTION = '\n\nFor this transport return a raw JSON object only, without a Markdown fence.';

function assertLocalConflictFits(prompt) {
  const required = typeof prompt === 'string'
    ? Buffer.byteLength(prompt + JSON_INSTRUCTION) + OUTPUT_TOKENS + TEMPLATE_RESERVE : Infinity;
  if (required > MAX_CONTEXT)
    throw Error('Conflict evidence does not fit the Gemma model context for one review. Resolve fewer files in this merge or use manual resolution. No proposal was applied.');
  return required <= 32768 ? 32768 : MAX_CONTEXT;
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
  const context = assertLocalConflictFits(prompt);
  let response;
  try {
    response = await request(LOCAL, '/api/chat', {
      model: MODEL, format, stream: false, think: false,
      messages: [{ role: 'user', content: prompt + JSON_INSTRUCTION }],
      options: { temperature: 0, num_ctx: context, num_predict: OUTPUT_TOKENS }
    }, 180000, 'interactive', signal, 'review');
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Error('Local Gemma 4 conflict review is unavailable. No proposal was applied and no web fallback was used.');
  }
  const raw = response?.message?.content;
  if (response?.done !== true || typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_RESPONSE_BYTES)
    throw Error('Local Gemma returned incomplete or oversized conflict evidence.');
  try { return JSON.parse(raw); }
  catch { throw Error('Local Gemma did not return a valid JSON conflict proposal.'); }
}

module.exports = { requestLocalConflictReview, localProposalSchema, assertLocalConflictFits };
