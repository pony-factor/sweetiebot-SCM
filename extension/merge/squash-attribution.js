'use strict';

// Keep underscore separators for existing installations unless explicitly changed.
const SQUASH_SEPARATOR = '__________';
const SQUASH_SEPARATOR_STYLES = Object.freeze({ underscores: SQUASH_SEPARATOR, hyphens: '---------', none: '' });
const { execFileSync } = require('node:child_process');
const { isCodex, codexIsLocal, mergeNames, connectorModels, mergeConnectorNames } = require('../codex/attribution');
const SYNC_MAIN_SUBJECT = /^(?:🔄\s*)?Sync (?:brach|branch) to main(?:\s*\(#\d+\))?$/i;
function filterSyncCommitSummariesEnabled() {
  try {
    return execFileSync('git', ['config', '--global', '--type=bool', '--get',
      'sweetiebot.filter-sync-commit-summaries'], { encoding: 'utf8', timeout: 3000 }).trim() !== 'false';
  } catch {
    return true;
  }
}
const EMOJI_PREFIX = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u;
function omitBulletsForEmojiTitlesEnabled() {
  try {
    return execFileSync('git', ['config', '--global', '--type=bool', '--get',
      'sweetiebot.squash-omit-bullets-for-emoji-titles'],
      { encoding: 'utf8', timeout: 3000 }).trim() === 'true';
  } catch {
    return false;
  }
}
function squashTrailerSeparatorStyle() {
  try {
    const value = execFileSync('git', ['config', '--global', '--get',
      'sweetiebot.squash-trailer-separator-style'], { encoding: 'utf8', timeout: 3000 }).trim();
    return Object.hasOwn(SQUASH_SEPARATOR_STYLES, value) ? value : 'underscores';
  } catch {
    return 'underscores';
  }
}
function squashSeparatorForStyle(style = squashTrailerSeparatorStyle()) {
  if (!Object.hasOwn(SQUASH_SEPARATOR_STYLES, style)) throw Error('Invalid squash trailer separator style');
  return SQUASH_SEPARATOR_STYLES[style];
}
function splitSquashTrailers(message, style = squashTrailerSeparatorStyle()) {
  const divider = squashSeparatorForStyle(style);
  if (divider) return message.split('\n\n' + divider + '\n\n');
  // Without a divider, a blank line still separates the summary and trailers.
  const marker = '\n\nCo-authored-by: ';
  const index = message.lastIndexOf(marker);
  if (index < 0) return [message];
  const body = message.slice(0, index);
  // Do not silently accept another configured divider as "none".
  if (Object.values(SQUASH_SEPARATOR_STYLES).some(value => value && body.endsWith('\n\n' + value))) {
    return [message];
  }
  return [body, message.slice(index + 2)];
}
const COAUTHOR=/^Co-authored-by:\s*(.+?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/gim;
function who(name,email,original=false) {
 if(typeof name!=='string'||!name.trim()||/[<>\r\n]/.test(name)||typeof email!=='string'||!/^[^\s<>]+@[^\s<>]+$/.test(email)) return null;
 // A historical Ollama placeholder is not a verified account-linked co-author.
 if(email.trim().toLowerCase()==='hello@ollama.com') return null;
 const id=(name+' '+email).toLowerCase();
 const tier=isCodex(name,email)?2:connectorModels(name,email)?3:/codex-pony/.test(id)?4:/copilot/.test(id)?5:/ollama/.test(id)?6:(/\[bot\]|bot@|dependabot|github.actions|web-flow/.test(id)||email.trim().toLowerCase()==='368646427+spellcheck@users.noreply.github.com')?7:/openai|claude|gemini|ai.agent/.test(id)?8:original?0:1;
 return {name:name.trim(),email:email.trim(),tier};
}
function exactSquashTitle(title, num) {
 if (typeof title !== 'string' || !title.trim() || /[\r\n]/.test(title) ||
     !Number.isSafeInteger(num) || num < 1) throw Error('Invalid squash title');
 const originalTitle = title.trim();
 const suffix = ' (#' + num + ')';
 return originalTitle.endsWith(suffix) ? originalTitle : originalTitle + suffix;
}
function formatCommitBody(body, width = 88) {
 const indent = '        ';
 // Preserve existing nested indentation; give each squash description a clearer offset.
 let fenced = false;
 return body.split('\n').map(line => {
   if (/^\s*```/.test(line)) { fenced = !fenced; return indent + line; }
   if (!line.trim()) return '';
   if (fenced) return indent + line;
   const leading = line.match(/^\s*/)[0];
   const prefix = indent + leading;
   const words = line.trim().split(/\s+/);
   const lines = []; let current = prefix;
   for (const word of words) {
     if (current.length > prefix.length && current.length + word.length + 1 > width) {
       lines.push(current); current = prefix;
     }
     current += (current.length > prefix.length ? ' ' : '') + word;
   }
   lines.push(current); return lines.join('\n');
 }).join('\n');
}
function squashMessage(title,num,commits,{primaryAuthor,filterSyncCommitSummaries=filterSyncCommitSummariesEnabled(),omitBulletsForEmojiTitles=omitBulletsForEmojiTitlesEnabled(),trailerSeparatorStyle=squashTrailerSeparatorStyle()}={}){
 const finalTitle = exactSquashTitle(title, num);
 if(!Array.isArray(commits)||!commits.length) throw Error('Original PR commit history unavailable');
 const names=new Map();
 const summaries=[];
 let appearance=0;
 const add=p=>{
   if (!p) return;
   const codex = isCodex(p.name,p.email);
   const connector = connectorModels(p.name,p.email) !== null;
   const key=codex?(codexIsLocal(p.name,p.email)?'codex-local@noreply@openai.com':'codex@noreply@openai.com'):connector?'chatgpt-connector@noreply@openai.com':p.name.toLowerCase();
   const old=names.get(key);
   // First appearance controls each identity's spelling, email, and position.
   if (!old) names.set(key,{...p,name:codex?mergeNames(p.name):connector?mergeConnectorNames(p.name):p.name,appearance:appearance++});
   else if (codex) names.set(key,{...old,name:mergeNames(old.name,p.name)});
   else if (connector) names.set(key,{...old,name:mergeConnectorNames(old.name,p.name)});
 };
 for(const entry of commits){
   const original=who(entry?.commit?.author?.name,entry?.commit?.author?.email,true);
   if(!original) throw Error('Original human or bot Git author could not be verified');
   add(original);
   const c=entry?.commit?.committer;
   if(!/^github$/i.test(c?.name||''))add(who(c?.name,c?.email));
   const message=String(entry?.commit?.message||'').replace(/\r\n?/g,'\n');
   for(const m of message.matchAll(COAUTHOR))add(who(m[1],m[2]));
   const [subject,...bodyLines]=message.split('\n');
   if(!subject.trim())throw Error('Original PR commit subject unavailable');
   const body=bodyLines.join('\n').replace(COAUTHOR,'').trim();
   if (!(filterSyncCommitSummaries && SYNC_MAIN_SUBJECT.test(subject.trim()))) {
     summaries.push('- '+subject.trim()+(body?'\n\n'+formatCommitBody(body):''));
   }
 }
 // The actual squash Git author is never repeated as a Co-authored-by trailer.
 const trailers=[...names.values()].filter(p=>{
   if (!primaryAuthor) return true;
   const codex=isCodex(p.name,p.email), connector=connectorModels(p.name,p.email)!==null;
   const primaryCodex=isCodex(primaryAuthor.name,primaryAuthor.email);
   const primaryConnector=connectorModels(primaryAuthor.name,primaryAuthor.email)!==null;
   // A known Codex action and a known connector action are distinct even
   // though both use the same OpenAI noreply address.
   if ((codex && primaryConnector) || (connector && primaryCodex)
       || (codex && primaryCodex && codexIsLocal(p.name,p.email) !== codexIsLocal(primaryAuthor.name,primaryAuthor.email))) return true;
   return !(p.name.toLowerCase()===primaryAuthor.name.toLowerCase()
     || p.email.toLowerCase()===primaryAuthor.email.toLowerCase()
     || (codex && primaryCodex) || (connector && primaryConnector));
 })
   // Keep human authors and co-authors in first-seen order, before bot tiers.
   .sort((a,b)=>(a.tier<=1?0:a.tier)-(b.tier<=1?0:b.tier)||a.appearance-b.appearance)
   .map(p=>'Co-authored-by: '+p.name+' <'+p.email+'>');
 const unbulleted = omitBulletsForEmojiTitles && summaries.length > 0 &&
   summaries.every(summary => EMOJI_PREFIX.test(summary.slice(2).split('\n', 1)[0]));
 const entries = summaries.map(summary => unbulleted ? summary.slice(2) : summary);
 const summaryText = entries.reduce((text, entry, index) => text +
   (index ? (unbulleted || entries[index - 1].includes('\n') ? '\n\n' : '\n') : '') + entry, '');
 const divider = squashSeparatorForStyle(trailerSeparatorStyle);
 const prefix = summaries.length && trailers.length ? '\n\n' + (divider ? divider + '\n\n' : '') : '';
 return {title:finalTitle,message:summaryText+prefix+trailers.join('\n'),trailers};
}
async function readCommits(api,repo,num){
 const all=[];
 for(let page=1;page<=100;page++){
   const part=await api(['repos/'+repo+'/pulls/'+num+'/commits?per_page=100&page='+page]);
   if(!Array.isArray(part))throw Error('Invalid original PR commit history');
   all.push(...part);
   if(part.length<100)return all;
 }
 throw Error('Cannot inspect complete PR history');
}
module.exports={formatCommitBody,SQUASH_SEPARATOR,SQUASH_SEPARATOR_STYLES,squashTrailerSeparatorStyle,squashSeparatorForStyle,splitSquashTrailers,exactSquashTitle,squashMessage,readCommits};
