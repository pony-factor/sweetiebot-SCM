'use strict';
const assert = require('node:assert/strict');
const {registerCodexCommitCommand,coauthorTrailerForModel} = require('../../../extension/commits/codex/manual');

async function run() {
  const commands = new Map(), calls = [];
  const root = { scheme:'file', fsPath:'/repository', toString:()=>'/repository' };
  const repository = {rootUri:root, inputBox:{value:''}};
  const vscode = {
    Uri:{from:v=>v},
    extensions:{getExtension:id=>id==='vscode.git'
      ? {activate:async()=>({getAPI:()=>({getRepository:()=>repository})})} : undefined},
    commands:{
      registerCommand:(id,fn)=>{commands.set(id,fn);return {dispose(){}};},
      getCommands:async()=>[],
      executeCommand:async(id,uri,value)=>{
        if(id!=='sweetiebot.queueCommit')throw Error('Unexpected command '+id);
        calls.push(value);return {queued:true};
      }
    },
    workspace:{getConfiguration:section=>({get:key=>{
      if(section==='git'&&key==='postCommitCommand')return 'none';
      return undefined;
    }})}
  };
  registerCodexCommitCommand(vscode,{subscriptions:[]});
  const commit=commands.get('sweetiebot.commitWithCodex');
  const basic='Co-authored-by: Codex <noreply@openai.com>';
  const web='Co-authored-by: Codex Web <noreply@openai.com>';
  await commit(root,{message:'Fix\n\n'+web,trailer:basic});
  assert.equal(calls[0].message,'Fix\n\nCo-authored-by: Codex (Web) <noreply@openai.com>');
  assert.equal(calls[0].trailer,'','Do not append an obsolete unmerged trailer again');
  await commit(root,{message:'',trailer:basic,codexCommitContext:true});
  assert.equal(calls[1].message,'');
  assert.equal(calls[1].trailer,basic,'Generated titles still receive the trailer');
  await commit(root,{message:'Fix again',trailer:basic});
  assert.equal(calls[2].message,'Fix again\n\n'+basic);
  assert.equal(calls[2].trailer,'');
  let modelReads = 0, selectedModel = {name:'GPT-6',effort:'Medium'};
  const originalExtension = vscode.extensions.getExtension;
  vscode.extensions.getExtension = id => id === 'openai.chatgpt'
    ? {isActive:true} : originalExtension(id);
  vscode.commands.getCommands = async () => ['sweetiebot.readCodexModel'];
  const execute = vscode.commands.executeCommand;
  vscode.commands.executeCommand = async (id, ...args) => {
    if (id === 'sweetiebot.readCodexModel') { modelReads++; return selectedModel; }
    return execute(id, ...args);
  };
  await commit(root,{message:'Integer model',trailer:basic});
  assert.equal(calls.at(-1).message,'Integer model\n\nCo-authored-by: Codex (6 Med) <noreply@openai.com>');
  selectedModel = {name:'GPT-6.1',effort:'High'};
  await commit(root,{message:'Changed model',trailer:basic});
  assert.equal(calls.at(-1).message,'Changed model\n\nCo-authored-by: Codex (6.1 High) <noreply@openai.com>');
  selectedModel = {name:'ollama/qwen2.5:7b'};
  await commit(root,{message:'External model',trailer:basic});
  assert.equal(calls.at(-1).message,
    'External model\n\nCo-authored-by: Codex (ollama/qwen2.5:7b) <noreply@openai.com>');
  assert.equal(modelReads,3,'Each commit must read the current composer model');
  const custom = 'Co-authored-by: Codex <other@example.org>';
  await commit(root,{message:'Custom identity',trailer:custom});
  assert.equal(calls.at(-1).message,'Custom identity\n\n'+custom);
  assert.equal(modelReads,3,'Do not label unrelated identities with the Codex model');
  await commit(root,{message:'Standalone turn',trailer:basic,standaloneModel:{name:'GPT-6.2',effort:'high'},expectedBranch:'topic',expectedHead:'a'.repeat(40),codexCommitContext:true});
  assert.equal(calls.at(-1).message,'Standalone turn\n\nCo-authored-by: Codex (6.2 High) <noreply@openai.com>');
  assert.equal(calls.at(-1).codex,false);
  assert.equal(calls.at(-1).codexCommitContext,false);
  assert.equal(calls.at(-1).expectedBranch,'topic');
  assert.equal(calls.at(-1).expectedHead,'a'.repeat(40));
  await commit(root,{message:'',trailer:basic,standaloneModel:null,allowGeneratedMessage:true});
  assert.equal(calls.at(-1).trailer,basic);
  assert.equal(modelReads,3,'Standalone attribution never reads the official composer');
  await commit(root,{message:'Custom standalone',trailer:'Co-authored-by: Contributor Bot <bot@example.org>',standaloneModel:{name:'gpt-6.2-sol',effort:'Med'}});
  assert.equal(calls.at(-1).message,'Custom standalone\n\nCo-authored-by: Contributor Bot (GPT 6.2 Sol Med) <bot@example.org>');
  assert.equal(modelReads,3);
  const customEmail = 'bot@example.org';
  const model = {name:'gpt-6.2-sol',effort:'Med'};
  assert.equal(coauthorTrailerForModel('Contributor Bot',customEmail,model),
    'Co-authored-by: Contributor Bot (GPT 6.2 Sol Med) <bot@example.org>');
  assert.equal(coauthorTrailerForModel('Contributor Bot (GPT 6.2 Sol Med)',customEmail,model),
    'Co-authored-by: Contributor Bot (GPT 6.2 Sol Med) <bot@example.org>');
  assert.equal(coauthorTrailerForModel('Contributor Bot',customEmail,{name:'unknown'}),
    'Co-authored-by: Contributor Bot <bot@example.org>');
  assert.equal(coauthorTrailerForModel('X'.repeat(99),customEmail,model),
    'Co-authored-by: '+'X'.repeat(99)+' <bot@example.org>');
  assert.throws(()=>coauthorTrailerForModel('Bad\nName',customEmail,model),/Invalid co-author/);
  assert.throws(()=>coauthorTrailerForModel('Contributor Bot','bad address',model),/Invalid co-author/);
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const {execFileSync} = require('node:child_process');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'custom-coauthor-'));
  try {
    execFileSync('git',['init','-q',directory]);
    execFileSync('git',['-C',directory,'config','sweetiebot.codex-coauthor-name','Contributor Bot']);
    execFileSync('git',['-C',directory,'config','sweetiebot.codex-coauthor-email',customEmail]);
    root.fsPath=directory;
    selectedModel=model;
    await commit(root,{message:'Configured custom identity'});
    assert.equal(calls.at(-1).message,'Configured custom identity\n\nCo-authored-by: Contributor Bot (GPT 6.2 Sol Med) <bot@example.org>');
    assert.equal(modelReads,4,'A configured custom identity also reads the active model');
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
  console.log('Durable Codex trailer consolidation checks passed');
}
run().catch(error=>{console.error(error);process.exitCode=1});
