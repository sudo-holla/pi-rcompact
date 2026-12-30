// Exercise real Pi adapters against isolated SSE fixtures. No credentials or models required.
import {findPiRoot} from './pi-root.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import assert from 'node:assert/strict';
const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'rc-routes-'));
const agentDir=path.join(cwd,'agent');
fs.mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR=agentDir;
const {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager,ModelRuntime}=await import(findPiRoot()+'/dist/index.js');
const calls=[];
const summary='## Goal\nVerify routes.\n## Constraints & Preferences\nRemain offline.\n## Progress\nFixture inspected.\n## Key Decisions\nTest adapters.\n## Next Steps\nCheck result.\n## Critical Context\nCheckpoint 812.';
const server=http.createServer(async(req,res)=>{
 if(req.method==='GET'){res.writeHead(404);res.end();return;}
 let raw='';for await(const b of req)raw+=b;
 const payload=JSON.parse(raw);
 calls.push(payload);
 if(payload.model==='legacy' && 'keep_tool_prefix' in payload){
  res.writeHead(400,{'Content-Type':'application/json'});
  res.end(JSON.stringify({error:{message:'Unknown field: keep_tool_prefix',type:'invalid_request_error'}}));
  return;
 }
 const answer=raw.includes('COMPACTING AGENT')||raw.includes('CACHED CHECKPOINT SCOPE')?summary:'ACK';
 res.writeHead(200,{'Content-Type':'text/event-stream'});
 function event(type,data={}) {res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');}
 if(req.url.includes('/messages')){
  event('message_start',{message:{id:'msg_test',type:'message',model:payload.model,role:'assistant',content:[],usage:{input_tokens:6000,output_tokens:0}}});
  event('content_block_start',{index:0,content_block:{type:'text',text:''}});
  event('content_block_delta',{index:0,delta:{type:'text_delta',text:answer}});
  event('content_block_stop',{index:0});
  event('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:80}});
  event('message_stop');
 }else if(req.url.includes('/responses')){
  const item={id:'msg_test',type:'message',role:'assistant',content:[]};
  const part={type:'output_text',text:'',annotations:[]};
  event('response.created',{response:{id:'resp_test',model:payload.model,status:'in_progress'}});
  event('response.output_item.added',{item,output_index:0});
  event('response.content_part.added',{part,output_index:0,content_index:0});
  event('response.output_text.delta',{delta:answer,item_id:item.id,output_index:0,content_index:0});
  item.content.push({...part,text:answer});
  event('response.output_item.done',{item,output_index:0});
  event('response.completed',{response:{id:'resp_test',model:payload.model,status:'completed',output:[item],usage:{input_tokens:6000,output_tokens:80,total_tokens:6080}}});
 }else{
  const chunk=(delta,finish_reason,usage)=>res.write('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}],usage})+'\n\n');
  chunk({role:'assistant',content:answer},null);
  chunk({},'stop',{prompt_tokens:6000,completion_tokens:80,total_tokens:6080,prompt_tokens_details:{cached_tokens:5500}});
  res.write('data: [DONE]\n\n');
 }
 res.end();
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const baseUrl='http://127.0.0.1:'+server.address().port;
const providers={};
const rows=[
 ['sushi','reasoner',true],['sushi','plain',false],['omlx','plain',false],
 ['renamed','other',true],['independent','tiny',false],
 ['alias','renamed-sushi',false],['sushi','legacy',false],
 ['fixture-claude','plain',false,'anthropic-messages'],
 ['fixture-responses','plain',false,'openai-responses'],
];
for(const [provider,id,reasoning,api='openai-completions'] of rows) {
 const p=providers[provider]??={baseUrl,api,apiKey:'fixture',models:[]};
 p.models.push({id,name:id,reasoning,input:['text'],contextWindow:32768,maxTokens:4096,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
}
const settings={compaction:{enabled:false,reserveTokens:4096,keepRecentTokens:256},
 betterCompaction:{enabled:true,contextManager:true,verify:false,sushiThinkingBudget:512,engineCapabilities:{renamed:'omlx',alias:'sushi'}},
 retry:{enabled:false,provider:{maxRetries:0}}};
for(const [name,data] of Object.entries({settings,models:{providers},auth:{}}))fs.writeFileSync(path.join(agentDir,name+'.json'),JSON.stringify(data));
let session;
try{
 const settingsManager=SettingsManager.create(cwd,agentDir);
 const filter=path.join(cwd,'filter.ts');
 fs.writeFileSync(filter,`export default function(pi) {
   pi.on("before_provider_request",event=>{
     const payload=event.payload;
     if(!Array.isArray(payload.messages) || !JSON.stringify(payload).includes("FILTER_CURRENT_RESULT")) return;
     return {...payload,messages:payload.messages.map(m=>m.role==="tool" && m.tool_call_id.startsWith("call_0")?{...m,content:"[filtered]"}:m)};
   });
 }`);
 const loader=new DefaultResourceLoader({cwd,agentDir,settingsManager,additionalExtensionPaths:[process.env.COMPACTION_SOURCE??path.join(import.meta.dirname,'compaction.ts'),filter],noSkills:true,noThemes:true,noContextFiles:true,noPromptTemplates:true});
 await loader.reload();assert.deepEqual(loader.getExtensions().errors,[]);
 const runtime=await ModelRuntime.create({authPath:path.join(agentDir,'auth.json'),modelsPath:path.join(agentDir,'models.json'),modelsStorePath:path.join(cwd,'store.json'),refreshOnCreate:false});
 const manager=SessionManager.inMemory(cwd);
 const errors=[];
 for(const [provider,id,reasoning,api='openai-completions'] of rows){
  const model=runtime.getModel(provider,id);assert.ok(model);
  if(session)await session.setModel(model);
  else {
   ({session}=await createAgentSession({cwd,agentDir,settingsManager,resourceLoader:loader,sessionManager:manager,modelRuntime:runtime,model,thinkingLevel:'medium'}));
   session.subscribe(e=>{if(e.type==='extension_error')errors.push(e.error)});
  }
  const tag=provider+'-'+id;
  await session.prompt('/rcompact pin goal '+tag);
  const callId='call_'+calls.length;
  const assistant={role:'assistant',api,model:id,provider,usage:{input:200,output:10,cacheRead:0,cacheWrite:0,totalTokens:210,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'toolUse',timestamp:Date.now()};
  manager.appendMessage({role:'user',content:'Read the fixture '+tag,timestamp:7});
  for(const toolId of [callId,callId+'dup']){
   manager.appendMessage({...assistant,content:[{type:'toolCall',id:toolId,name:'bash',arguments:{command:'echo test'}}]});
   manager.appendMessage({role:'toolResult',toolCallId:toolId,toolName:'bash',content:[{type:'text',text:'a'.repeat(4500)+'UNIQUE_'+tag+'b'.repeat(4500)}],isError:false,timestamp:Date.now()});
  }
  await session.prompt('Inspect the result. '+'Observation. '.repeat(120));
  assert.deepEqual(errors,[]);
  const request=JSON.stringify(calls.at(-1));
  assert.match(request,/rcompact_page key=/,tag);
  assert.ok(!request.includes('UNIQUE_'+tag),tag);
  const keys=[...request.matchAll(/rcompact_page key=(\w+)/g)].map(m=>m[1]);
  assert.match(request,/repeat, excerpt/);
  assert.ok(keys.length>=2 && keys.at(-1)!==keys.at(-2));
  const key=keys.at(-2);
  const page=loader.getExtensions().extensions.find(e=>e.tools.has('rcompact_page')).tools.get('rcompact_page').definition;
  const args={key,find:'UNIQUE_'+tag};
  const result=await page.execute('test',args,undefined,undefined,{cwd,model,sessionManager:manager});
  if(api!=='openai-completions'){
   assert.match(result.content[0].text,/original tool result/);
   manager.appendMessage({...assistant,content:[{type:'toolCall',id:callId+'p',name:'rcompact_page',arguments:args}]});
   manager.appendMessage({role:'toolResult',toolCallId:callId+'p',toolName:'rcompact_page',content:result.content,isError:false,timestamp:Date.now()});
   await session.prompt('Show the page.');
   assert.ok(JSON.stringify(calls.at(-1)).includes('UNIQUE_'+tag+'bbb'),tag);
  }else assert.ok(result.content[0].text.includes('UNIQUE_'+tag),tag);
  await session.prompt('/rcompact pin clear');
  await session.prompt('Verify the cleared ledger.');
  assert.ok(!JSON.stringify(calls.at(-1)).includes('goal: '+tag),'pin leaked on '+tag);
  await session.prompt('/rcompact pin goal '+tag);
  await session.prompt('Retain the current goal. '+'History. '.repeat(200));
  const normal=calls.at(-1);
  assert.ok(JSON.stringify(normal).includes('goal: '+tag),tag);
  if(provider==='sushi' && id==='reasoner'){
   await session.prompt('Recall earlier UNIQUE_ FILTER_CURRENT_RESULT');
   const filtered=JSON.stringify(calls.at(-1));
   assert.ok(filtered.includes('[filtered]'));
   assert.ok(!filtered.includes('UNIQUE_'+tag),'recalled pre-filter output');
   const revoked=await page.execute('test',args,undefined,undefined,{cwd,model,sessionManager:manager});
   assert.match(revoked.content[0].text,/Unavailable/);
  }
  const beforeCheckpoint=calls.at(-1);
  assert.ok(!('keep_tool_prefix' in beforeCheckpoint));
  const start=calls.length;
  const checkpoint=await session.compact('Keep checkpoint 812.');
  assert.match(checkpoint.summary,/812/);
  const ask=calls.at(-1);
  assert.equal(checkpoint.details.cacheStrategy,api==='openai-completions'?'captured-request':'prefix');
  if(api==='openai-completions')assert.deepEqual(ask.messages.slice(0,-1),beforeCheckpoint.messages);
  assert.equal(ask.reasoning_budget_tokens,reasoning && provider==='sushi'?512:undefined);
  assert.equal(!!ask.chat_template_kwargs?.tools,['omlx','renamed'].includes(provider));
  const keep=provider==='sushi'||provider==='alias';
  assert.equal(calls.length-start,id==='legacy'?2:1);
  if(keep){
   assert.equal(calls[start].keep_tool_prefix,true);
   assert.equal(ask.tool_choice,'none');
   assert.equal(ask.parallel_tool_calls,false);
   assert.deepEqual(ask.tools,beforeCheckpoint.tools);
   if(id==='legacy'){
    const {keep_tool_prefix,...original}=calls[start];
    assert.deepEqual(ask,original);
   }
  }
  if(!keep||id==='legacy')assert.ok(!('keep_tool_prefix' in ask));
  assert.deepEqual(errors,[]);
  console.log('PASS',tag,api,checkpoint.details.cacheStrategy);
 }
}finally{session?.dispose();server.closeAllConnections();server.close();fs.rmSync(cwd,{recursive:true,force:true});}
