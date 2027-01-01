'use strict';
const assert = require('node:assert/strict');
const {isCodex,mergeNames,modelQualifier,withModel,collapse} = require('../../../extension/codex/attribution');
const email = '<noreply@openai.com>';
assert(isCodex('Codex Web','noreply@openai.com'));
assert(!isCodex('Codex Web','other@example.org'));
assert.equal(modelQualifier({name:'GPT-6.1 Codex',effort:'Medium'}),'6.1 Med');
assert.equal(modelQualifier({name:'GPT-6.1 Codex',effort:'Extra High'}),'6.1 XHigh');
for (const name of ['GPT-6', '6', 'GPT 6', 'GPT-6-Codex']) {
  assert.equal(modelQualifier({name,effort:'Medium'}),'6 Med');
}
assert.equal(modelQualifier({name:'GPT-6',effort:'Light'}),'6 Low');
assert.equal(modelQualifier({name:'GPT-6',effort:'XHigh'}),'6 XHigh');
assert.equal(modelQualifier({name:'gpt-6.2-sol'}),'GPT 6.2 Sol');
assert.equal(withModel('Codex',{name:'gpt-6.2-sol',effort:'medium'}),'Codex (GPT 6.2 Sol Med)');
assert.equal(modelQualifier({name:'gpt-6.2-sol',effort:'Med'}),'GPT 6.2 Sol Med');
assert.equal(modelQualifier({name:'gpt-6.2-sol',effort:'High'}),'GPT 6.2 Sol High');
assert.equal(modelQualifier({name:'gpt-5.6-luna',effort:'Low'}),'GPT 5.6 Luna Low');
assert.equal(modelQualifier({name:'gpt-6.2-astra',effort:'Extra High'}),'GPT 6.2 Astra XHigh');
assert.equal(modelQualifier({name:'ollama/qwen2.5:7b'}),'ollama/qwen2.5:7b');
assert.equal(modelQualifier({name:'ollama/qwen2.5:7b',effort:'Max'}),'ollama/qwen2.5:7b Max');
assert.equal(withModel('Codex',{name:'ollama/qwen2.5:7b'}),
  'Codex (ollama/qwen2.5:7b)');
assert.equal(mergeNames('Codex (6 Med)','Codex (6.1 High)'),'Codex (6 Med, 6.1 High)');
assert.equal(withModel('Other Agent',{name:'GPT-6',effort:'Med'}),'Other Agent');
for (const name of ['GPT-', 'GPT-6.1.2.3', 'GPT-6\nInjected', 'GPT-6 <bad>']) {
  assert.equal(modelQualifier({name,effort:'Medium'}),'');
}
assert.equal(collapse('Change\n\nCo-authored-by: Codex (6 Med) '+email,
  'Co-authored-by: Codex Web '+email),
  'Change\n\nCo-authored-by: Codex (6 Med, Web) '+email);
assert.equal(modelQualifier({name:'unknown',effort:'Medium'}),'');
assert.equal(mergeNames('Codex','Codex Web'),'Codex (Web)');
assert.equal(mergeNames('Codex (6.1 Med)','Codex Web'),'Codex (6.1 Med, Web)');
assert.equal(mergeNames('Codex (Web)','Codex (6.1 Med, Web)'),'Codex (6.1 Med, Web)');
assert.equal(withModel('Codex',{name:'GPT-6.1 Codex',effort:'Med'}),'Codex (6.1 Med)');
assert.equal(collapse('Change','Co-authored-by: Codex '+email),
  'Change\n\nCo-authored-by: Codex '+email);
assert.equal(collapse('Change\n\nCo-authored-by: Codex Web '+email,
  'Co-authored-by: Codex (6.1 Med) '+email),
  'Change\n\nCo-authored-by: Codex (6.1 Med, Web) '+email);
assert.equal(collapse('Change\n\nCo-authored-by: Codex '+email+
  '\nCo-authored-by: Codex Web '+email,'Co-authored-by: Codex (6.1 Med) '+email),
  'Change\n\nCo-authored-by: Codex (6.1 Med, Web) '+email);
assert.equal(collapse('Change\n\nCo-authored-by: Human <human@example.org>\n'+
  'Co-authored-by: Codex Web '+email,'Co-authored-by: Codex '+email),
  'Change\n\nCo-authored-by: Human <human@example.org>\n\nCo-authored-by: Codex (Web) '+email);
assert.equal(collapse(' ','Co-authored-by: Codex '+email),'');
console.log('Codex model attribution checks passed');
