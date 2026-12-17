'use strict';

// Normalize only the known noreply Codex identity; never conflate unrelated
// authors just because their names happen to include "Codex".
const EMAIL = 'noreply@openai.com';
const COAUTHOR = /^Co-authored-by:\s*(.+?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/i;
const VERSION = /^\d+(?:\.\d+){0,2}(?: (?:Low|Med|High|XHigh))?$/;
// Model ids come from Codex's code setting rather than user-authored commit
// text. Keep the value safe for a parenthesized Git trailer while allowing
// provider ids such as ollama/qwen2.5:7b.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9 ._:@/+\-]{0,89}$/;
function isCodex(name, email) {
  return typeof name === 'string' && typeof email === 'string' &&
    email.toLowerCase() === EMAIL &&
    /^Codex(?:\s+Web|\s*\([^()\r\n]{1,90}\))?$/i.test(name.trim());
}
// The shared noreply address alone does not establish provenance. These names
// are emitted only for explicitly selected ChatGPT connector actions.
const CONNECTOR_NAME = /^ChatGPT \(Connector(?:, (\d+(?:\.\d+){0,2}(?:, \d+(?:\.\d+){0,2}){0,5}))?\)$/i;
const LEGACY_CONNECTOR_NAME = /^ChatGPT (\d+(?:\.\d+){0,2})$/i;
const CONNECTOR_ATTRIBUTION_INSTRUCTION =
  'For each new direct GitHub connector commit, add exactly one Co-authored-by: ChatGPT (Connector) <noreply@openai.com> trailer. '
  + 'If this session explicitly exposes a numeric model version, use ChatGPT (Connector, MODEL) in that one trailer, '
  + 'replacing MODEL with the observed version. If unavailable, retain ChatGPT (Connector) without a model. '
  + 'Do not use a Codex label, guess a version, change the human author, or infer provenance for historical commits.';

function connectorModels(name, email) {
  if (typeof name !== 'string' || typeof email !== 'string' || email.toLowerCase() !== EMAIL) return null;
  const found = CONNECTOR_NAME.exec(name.trim()) || LEGACY_CONNECTOR_NAME.exec(name.trim());
  return found ? (found[1]?.split(', ') || []) : null;
}

function mergeConnectorNames(...names) {
  const models = [...new Set(names.flatMap(name => connectorModels(name, EMAIL) || []))].slice(0, 6);
  return 'ChatGPT (Connector' + (models.length ? ', ' + models.join(', ') : '') + ')';
}

function parts(name) {
  if (!isCodex(name, EMAIL)) return [];
  if (/^Codex\s+Web$/i.test(name.trim())) return ['Web'];
  const inner = /^Codex\s*\(([^()]*)\)$/i.exec(name.trim())?.[1];
  return inner ? inner.split(',').map(s => s.trim()).filter(s => /^Web$/i.test(s) || MODEL_ID.test(s))
    .map(s => /^Web$/i.test(s) ? 'Web' : s) : [];
}
function codexIsLocal(name, email) {
  return isCodex(name,email) && parts(name).some(part => /^Local$/i.test(part));
}

function mergeNames(...names) {
  const models = new Set();
  let web = false;
  for (const name of names) for (const part of parts(name)) {
    if (part === 'Web') web = true;
    else models.add(part);
  }
  const items = [...models];
  if (web) items.push('Web');
  return items.length ? 'Codex (' + items.join(', ') + ')' : 'Codex';
}
function modelQualifier(model) {
  if (!model || typeof model !== 'object') return '';
  const name = typeof model.name === 'string' ? model.name.trim() : '';
  const version = /^(?:GPT[- ]?)?(\d+(?:\.\d+){0,2})(?:[- ]Codex)?$/i.exec(name)?.[1];
  const effort = typeof model.effort === 'string' ? model.effort.trim().toLowerCase() : '';
  const level = ({ low:'Low', light:'Low', medium:'Med', med:'Med', high:'High',
    'extra high':'XHigh', 'extra-high':'XHigh', uber:'XHigh', xhigh:'XHigh', 'x-high':'XHigh', max:'Max' })[effort] || '';
  if (version) return version + (level ? ' ' + level : '');
  if (/^GPT[- ]?\d+(?:\.\d+){3,}(?:$|[- ])/i.test(name)) return '';
  if (!MODEL_ID.test(name) || !/[A-Za-z0-9]$/.test(name) || !/[0-9_.:@/+\-]/.test(name))
    return ''; // Reject control characters, trailer syntax, and non-model defaults.
  return name + (level && !name.toLowerCase().endsWith(' ' + level.toLowerCase())
    ? ' ' + level : '');
}
function withModel(name, model) {
  const qualifier = modelQualifier(model);
  return qualifier && isCodex(name, EMAIL) ? mergeNames(name, 'Codex (' + qualifier + ')') : name;
}
function collapse(message, trailer) {
  const input = String(message ?? '').trimEnd();
  if (!input) return '';
  const incoming = COAUTHOR.exec(trailer);
  if (!incoming) throw Error('Invalid co-author trailer');
  if (!isCodex(incoming[1], incoming[2]))
    return input.split(/\r?\n/).some(line => line.trim() === trailer) ? input : input + '\n\n' + trailer;
  const names = [incoming[1]], keep = [];
  for (const line of input.split(/\r?\n/)) {
    const found = COAUTHOR.exec(line.trim());
    if (found && isCodex(found[1], found[2]) && codexIsLocal(found[1],found[2]) === codexIsLocal(incoming[1],incoming[2])) names.push(found[1]);
    else keep.push(line);
  }
  const base = keep.join('\n').trimEnd();
  return base + (base ? '\n\n' : '') + 'Co-authored-by: ' + mergeNames(...names) + ' <' + EMAIL + '>';
}
module.exports = { EMAIL, isCodex, codexIsLocal, connectorModels, mergeConnectorNames, CONNECTOR_ATTRIBUTION_INSTRUCTION, mergeNames, modelQualifier, withModel, collapse };
