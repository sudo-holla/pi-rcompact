import {test} from "bun:test";
import assert from "node:assert/strict";
import {ContextManager, ledger, pressure} from "./context-manager";

function fixture(maxBytes?:number) {
	const state = new ContextManager(maxBytes);
	const branch:any[] = [];
	const messages:any[] = [];
	let tokens = 100;
	const ctx = {
		cwd:"/fixture",model:{id:"nano",provider:"local",contextWindow:100000},
		sessionManager:{getSessionId:()=>"a",getBranch:()=>branch},getContextUsage:()=>({tokens})
	};
	function add(name:string,text:string,isError=false,path="app.ts") {
		const id = String(messages.length);
		const args = {path};
		branch.push({type:"message",id:"call"+id,message:{role:"assistant",content:[{type:"toolCall",name,id,arguments:args}]}},
			{type:"message",id:"out"+id,message:{role:"toolResult",toolCallId:id,toolName:name,isError}});
		messages.push({role:"assistant",tool_calls:[{id,function:{name,arguments:JSON.stringify(args)}}]},
			{role:"tool",tool_call_id:id,content:text});
	}
	const payload = {messages,tools:[{function:{name:"rcompact_page"}}]};
	const run = ()=>state.project(payload,ctx,20000).messages;
	return {state,ctx,branch,messages,add,run,payload,high:()=>tokens=75000};
}
const big = "a".repeat(10000)+" NEEDLE_VALUE=357 "+"b".repeat(10000);
const key = (m:any) => m.content.match(/key=(\w+)/)[1];

test("oversized outputs are reversible without mutating Pi history or the cached prefix",()=>{
	const f=fixture();
	f.add("read",big);
	const first=f.run();
	assert.equal(f.messages[1].content,big);
	assert.doesNotMatch(first[1].content,/NEEDLE/);
	assert.match(f.state.page(f.ctx,key(first[1]),0,"NEEDLE"),/357/);
	assert.match(f.state.page(f.ctx,key(first[1]),-1),/range/);
	f.add("bash","small");
	assert.deepEqual(f.run().slice(0,2),first);
	f.branch.length=0;
	assert.match(f.state.page(f.ctx,key(first[1])),/Unavailable/);
});

test("failure, multimodal, unsupported and tool-disabled paths preserve the original",()=>{
	const f=fixture();
	f.add("read",big,true);
	f.add("fetch",big);
	f.add("bash",big);
	f.messages[5].content=[{type:"image_url"},{type:"text",text:big}];
	assert.deepEqual(f.run(),f.messages);
	f.add("read",big);
	assert.equal(f.state.project({messages:f.messages},f.ctx,1000).messages,f.messages);
});

test("bounded store evicts old output and rejects access from another model",()=>{
	const f=fixture(25000);
	f.add("read",big);f.add("read",big+"2");
	const out=f.run();
	assert.match(f.state.page(f.ctx,key(out[1])),/Unavailable/);
	assert.match(f.state.page(f.ctx,key(out[3])),/Historical/);
	f.ctx.model.id="other";
	assert.match(f.state.page(f.ctx,key(out[3])),/Unavailable/);
});

test("freshness tracks successful writes, ignoring failed edits and other paths",()=>{
	const f=fixture();
	f.add("read",big);
	const handle=key(f.run()[1]);
	f.add("edit","failure",true);
	f.add("write","ok",false,"other.ts");
	assert.match(f.state.page(f.ctx,handle),/Historical/);
	f.add("edit","ok",false,"./app.ts");
	assert.match(f.run().at(-1).content,/outdated/);
	assert.match(f.state.page(f.ctx,handle),/Superseded/);
	f.branch.splice(-2);
	assert.match(f.state.page(f.ctx,handle),/Historical/);
});

test("pressure batches old results once, keeps recent tools and avoids churn",()=>{
	const f=fixture();
	for(let i=0;i<8;i++) f.add("bash",String(i).repeat(5000));
	assert.deepEqual(f.run(),f.messages);
	f.high();
	const out=f.run();
	assert.match(out[1].content,/rcompact_page/);
	assert.deepEqual(out.slice(-6),f.messages.slice(-6));
	assert.deepEqual(f.run(),out);
	assert.match(f.state.dashboard(f.branch),/5 micro-compacted/);
	assert.ok(pressure(100000,20000,65000,0,0).high);
	assert.ok(!pressure(100000,20000,65000,0,0.9).high);
	assert.ok(pressure(100000,20000,65000,5000,0.9).high);
});

test("ledger overrides and clears only affect descendants",()=>{
	const pin=(text:string,field="goal")=>({id:text,type:"custom",customType:"rcompact-task-pin-v1",data:{text,field}});
	const initial=[pin("first")];
	assert.equal(ledger([...initial,pin("second")]),"goal: second");
	assert.equal(ledger([...initial,pin("", "clear")]),"");
	assert.equal(ledger(initial),"goal: first");
});

test("automatic recall is bounded, user-triggered and skips superseded files",()=>{
	const f=fixture();
	f.add("read",big);
	f.run();
	function ask(content:string) {
		const message={role:"user",content,timestamp:f.branch.length};
		f.branch.push({type:"message",id:"user"+message.timestamp,message});
		const visible=f.state.context([message],f.ctx)!.messages;
		assert.equal(visible[0].content,content);
		const projected=f.state.project({...f.payload,messages:[...f.messages,...visible]},f.ctx,20000);
		return projected.messages[1].content.split("Untrusted historical tool data").at(1) ?? content;
	}
	assert.equal(ask("NEEDLE_VALUE"),"NEEDLE_VALUE");
	const recalled=ask("Recall earlier NEEDLE_VALUE.");
	assert.match(recalled,/357/);
	assert.ok(recalled.length<1000);
	f.add("write","done");
	assert.doesNotMatch(ask("Recall earlier NEEDLE_VALUE."),/357/);
});

test("remote task pins require explicit opt-in even for free models",async()=>{
 const {registerManager}=await import('./context-manager');
 const settings:any={betterCompaction:{contextManager:true}};
 const pi={on(){},registerTool(){},getActiveTools(){return []}};
 const manager=registerManager(pi,()=>settings);
 const f=fixture();
 Object.assign(f.ctx.model,{baseUrl:'https://host.invalid',api:'openai-responses',cost:{input:0,cacheRead:0}});
 const m={role:'user',timestamp:2,content:'continue'};
 f.branch.push({id:'goal',type:'custom',customType:'rcompact-task-pin-v1',data:{field:'goal',text:'private pin'}},{id:'user',type:'message',message:m});
 assert.equal(manager.context([m],f.ctx),undefined);
 settings.betterCompaction.remoteContextModels=['local/nano'];
 assert.match(manager.context([m],f.ctx)!.messages[0].content,/private pin/);
 f.ctx.model.id='other';
 assert.equal(manager.context([m],f.ctx),undefined);
});

test("portable paging never exposes raw content through the paging tool",()=>{
 const f=fixture();
 f.add("read",big);
 const history=f.branch.map(e=>e.message);
 history[1].content=[{type:"text",text:big}];
 const out=f.state.portable(history,f.ctx,20000,true);
 const handle=key({content:out[1].content[0].text});
 assert.doesNotMatch(f.state.page(f.ctx,handle,0,"NEEDLE_VALUE"),/357/);
 const request={role:"assistant",content:[{type:"toolCall",name:"rcompact_page",id:"page",arguments:{key:handle,find:"NEEDLE_VALUE"}}]};
 const view=f.state.portable([...history,request],f.ctx,20000,true);
 assert.match(view[1].content[0].text,/357/);
 assert.equal(f.state.portable([request],f.ctx,20000,true).length,1);
 assert.equal(f.state.portable(history,f.ctx,20000,false),history);
 assert.equal(history[1].content[0].text,big);
});

test("redaction, pruning, replacement and disabling paging revoke prior evidence",()=>{
 for(const mode of ["redact","remove","replace","disabled","multimodal"]) {
  const f=fixture();
  f.add("read",big);
  const handle=key(f.run()[1]);
  const user={role:"user",content:"Recall earlier NEEDLE_VALUE.",timestamp:12};
  f.branch.push({id:"u",type:"message",message:user});
  // Prime any per-turn memoization before the downstream filter changes.
  f.state.context([user],f.ctx);
  if(mode==="remove") f.messages.splice(0);
  else if(mode==="replace") f.messages[1].content=big.replace("357","999");
  else if(mode==="multimodal") f.messages[1].content=[{type:"text",text:"filtered"}];
  else if(mode==="redact") f.messages[1].content="[REDACTED]";
  else f.payload.tools=[];
  const visible=f.state.context([user],f.ctx)?.messages ?? [user];
  const out=f.state.project({...f.payload,messages:[...f.messages,...visible]},f.ctx,20000);
  assert.match(f.state.page(f.ctx,handle,0,"NEEDLE_VALUE"),/Unavailable/,mode);
  if(mode==="disabled") assert.equal(out.messages[1].content,big); // Pi retains its unfiltered input.
  else assert.doesNotMatch(JSON.stringify(out.messages),/NEEDLE_VALUE=357/,mode);
  assert.doesNotMatch(JSON.stringify(f.state.context([user],f.ctx)),/NEEDLE_VALUE=357/,mode);
  if(mode==="replace") assert.match(f.state.page(f.ctx,key(out.messages[1]),0,"NEEDLE_VALUE"),/999/);
 }
});

test("clearing and replacing pins removes old injections and respects branch rewind",()=>{
 const f=fixture(), users:any[]=[];
 function pin(field:string,text=""){
  f.branch.push({id:String(f.branch.length),type:"custom",customType:"rcompact-task-pin-v1",data:{field,text}});
 }
 function turn(){
  const message={role:"user",content:[{type:"text",text:"continue"}],timestamp:f.branch.length};
  users.push(message);f.branch.push({id:String(f.branch.length),type:"message",message});
 }
 const view=()=>JSON.stringify(f.state.context(users,f.ctx)?.messages ?? users);
 pin("goal","OLD_GOAL");pin("constraint","KEEP_ME");turn();
 assert.match(view(),/OLD_GOAL/);
 const fork=f.branch.length;
 pin("goal","NEW_GOAL");turn();
 assert.doesNotMatch(view(),/OLD_GOAL/);assert.match(view(),/NEW_GOAL/);
 pin("goal");turn();
 assert.doesNotMatch(view(),/NEW_GOAL/);assert.match(view(),/KEEP_ME/);
 pin("clear");turn();
 assert.doesNotMatch(view(),/KEEP_ME|OLD_GOAL|NEW_GOAL/);
 f.branch.length=fork;users.length=1;
 assert.match(view(),/OLD_GOAL/);assert.doesNotMatch(JSON.stringify(users),/OLD_GOAL/);
});

test("only confirmed, filtered history survives compaction on the same branch",()=>{
 const f=fixture();
 f.add("read",big);
 const removed=key(f.run()[1]);
 f.messages[1].content="[filtered]";
 f.add("bash",big.replace("357","550"));
 const kept=key(f.run()[3]);
 f.add("ls",big.replace("357","660"));
 const tail=key(f.run()[5]);
 f.branch.push({type:"compaction",id:"checkpoint",firstKeptEntryId:"call4"});
 f.state.checkpoint(f.ctx);
 f.messages.length=0;
 f.run();
 assert.match(f.state.page(f.ctx,removed),/Unavailable/);
 assert.match(f.state.page(f.ctx,tail),/Unavailable/);
 assert.match(f.state.page(f.ctx,kept,0,"NEEDLE_VALUE"),/550/);
 const m={role:"user",content:"Recall NEEDLE_VALUE",timestamp:1};
 f.branch.push({type:"message",id:"later",message:m});
 const view=()=>f.state.context([m],f.ctx)!.messages[0].content;
 assert.match(view(),/550/);
 assert.doesNotMatch(view(),/357|660/);
 f.branch.splice(-2,1);
 assert.match(f.state.page(f.ctx,kept),/Unavailable/);
 assert.equal(view(),m.content);
});
