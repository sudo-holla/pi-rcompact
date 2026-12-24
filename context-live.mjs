import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {findPiRoot} from './pi-root.mjs';
const root=findPiRoot();
const production=path.join(os.homedir(),'.pi/agent');
const cfg=JSON.parse(fs.readFileSync(path.join(production,'settings.json')));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'pi-context-'));
const agentDir=path.join(tmp,'agent');
fs.mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR=agentDir;
const {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager,ModelRuntime}=await import(root+'/dist/index.js');
const runtime=await ModelRuntime.create({authPath:path.join(production,'auth.json'),modelsPath:path.join(production,'models.json'),modelsStorePath:path.join(tmp,'models-store.json'),refreshOnCreate:false});
const model=runtime.getModel(cfg.defaultProvider,cfg.defaultModel);
const status=await fetch('http://127.0.0.1:8000/status').then(r=>r.json());
assert.equal(status.idle_controller.active_requests,0);
const results=[];
async function run(on) {
 const settings={...cfg,packages:[],extensions:[],betterCompaction:{...cfg.betterCompaction,contextManager:on},compaction:{...cfg.compaction,enabled:false},retry:{enabled:false}};
 fs.writeFileSync(path.join(agentDir,'settings.json'),JSON.stringify(settings));
 const settingsManager=SettingsManager.create(tmp,agentDir);
 const loader=new DefaultResourceLoader({cwd:tmp,agentDir,settingsManager,additionalExtensionPaths:[path.join(import.meta.dirname,'compaction.ts')],noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true});
 await loader.reload();assert.deepEqual(loader.getExtensions().errors,[]);
 const manager=SessionManager.inMemory(tmp);
 const log=Array.from({length:600},(_,i)=>i===302?'RETRY_CEILING = 7319 ms':'Service heartbeat: queue drained without errors.').join('\n');
 let source='export const retry = n => 250 * 2 ** n;';
 const tools=[],errors=[],usage=[];
 const customTools=['read','edit'].map(name=>({
  name,label:name,description:name==='read'?'Read a file by path':'Replace the exact oldText in a file with newText',
  parameters:{type:'object',properties:{path:{type:'string'},...name==='edit'?{oldText:{type:'string'},newText:{type:'string'}}:{}},required:name==='edit'?['path','oldText','newText']:['path'],additionalProperties:false},
  async execute(id,args){
   const file=path.basename(args.path);
   if(name==='edit'){
    if(file!=='retry.js'||!args.oldText||!source.includes(args.oldText))throw Error('Invalid edit');
    source=source.replace(args.oldText,args.newText);
   }
   return {content:[{type:'text',text:name==='edit'?'Edited retry.js':file==='trace.log'?log:file==='retry.js'?source:'Unknown file'}],details:{}};
  }
 }));
 const {session}=await createAgentSession({cwd:tmp,agentDir,resourceLoader:loader,settingsManager,modelRuntime:runtime,model,sessionManager:manager,thinkingLevel:cfg.defaultThinkingLevel,noTools:'builtin',customTools});
 try{
 session.subscribe(e=>{
  if(e.type==='extension_error')errors.push(e.error);
  if(e.type==='tool_execution_start'){tools.push(e.toolName);console.log(on,e.toolName);}
  if(e.type==='message_end'&&e.message.role==='assistant')usage.push(e.message.usage);
 });
 const start=performance.now();
 await session.prompt('Read trace.log first and locate RETRY_CEILING. Then read retry.js and edit it to cap the exponential delay using Math.min and the exact numeric ceiling from the trace. Preserve the existing base and exponent. No other edits. Check by reading retry.js again and reply with just the ceiling.');
 const result={on,tools,source,errors,seconds:(performance.now()-start)/1000,inputs:usage.map(u=>u.input+u.cacheRead),cache:usage.map(u=>u.cacheRead),answer:session.messages.filter(m=>m.role==='assistant').at(-1)?.content.filter(b=>b.type==='text').map(b=>b.text).join('').slice(-200)};
 console.log(JSON.stringify(result));results.push(result);
 }finally{session.dispose();}
}
try{
 for(const on of process.env.REVERSE?[true,false]:[false,true])await run(on);
 for(const r of results){
  assert.deepEqual(r.errors,[]);const normalized=r.source.replace(/\s+/g,'');
  assert.match(normalized,/^exportconstretry=\(?n\)?=>Math\.min\((?:250\*2\*\*n,7319|7319,250\*2\*\*n)\);?$/);assert.match(r.answer,/7319/);
  assert.ok(r.tools.lastIndexOf('read')>r.tools.indexOf('edit'));
  if(r.on)assert.ok(r.tools.includes('rcompact_page'));
 }
 assert.ok(results.find(r=>r.on).inputs[1]<results.find(r=>!r.on).inputs[1]);
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
