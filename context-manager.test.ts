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

test("bounded store never sends a dead key and rejects access from another model",()=>{
	const f=fixture(25000);
	f.add("read",big);f.add("read",big+"2");
	const out=f.run();
	assert.equal(out[1],f.messages[1]);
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

test("identical output shares storage but stays independently revocable",()=>{
 const f=fixture(Buffer.byteLength(big));
 f.add("bash",big);f.add("bash",big);
 const out=f.run(), a=key(out[1]), b=key(out[3]);
 assert.notEqual(a,b);
 assert.ok(out[3].content.length<800);
 assert.match(out[3].content,/repeat/);
 for(const k of [a,b])assert.match(f.state.page(f.ctx,k,0,"NEEDLE"),/357/);
 assert.deepEqual(f.run(),out);
 f.messages[1].content="[filtered]";
 const updated=f.run();
 assert.match(f.state.page(f.ctx,a),/Unavailable/);
 assert.equal(key(updated[3]),b);
 assert.doesNotMatch(updated[3].content,/repeat/);
 assert.match(f.state.page(f.ctx,b,0,"NEEDLE"),/357/);
});

test("the newest fitting pages win without dropping smaller older pages",()=>{
 const f=fixture(19000);
 for(const n of [8500,16000,9000])f.add("bash",String(n)[0].repeat(n));
 const out=f.run();
 assert.equal(out[3],f.messages[3]);
 for(const i of [1,5])assert.match(f.state.page(f.ctx,key(out[i])),/Historical/);
 assert.match(f.state.dashboard(f.branch),/1 left intact/);
 assert.match(f.state.dashboard(f.branch),/79,900 tokens before reserve/);
 f.state.project({messages:[]},f.ctx,20000);
 assert.doesNotMatch(f.state.dashboard(f.branch),/79,900/);
});

test("page boundaries preserve Unicode and supply an exact continuation",()=>{
 const f=fixture();
 const text="a".repeat(3999)+"🎄"+"z".repeat(9000);
 f.add("bash",text);
 const row=f.run()[1], handle=key(row);
 assert.equal(JSON.stringify(row).includes("\\ud83c"),false);
 const first=f.state.page(f.ctx,handle);
 assert.match(first,/next offset=3999/);
 const second=f.state.page(f.ctx,handle,3999);
 assert.equal(first.split("\n")[1]+second.split("\n")[1],text.slice(0,7999));
 assert.match(f.state.page(f.ctx,handle,4000),/🎄/);
 assert.match(f.state.page(f.ctx,handle,0,"x".repeat(257)),/Invalid/);
});

test("dashboard reads live headroom with a model-specific reserve and no inference", async()=>{
 const {registerManager}=await import("./context-manager");
 const f=fixture();
 const manager=registerManager({on(){},registerTool(){}},()=>({
  compaction:{reserveTokens:20000,modelOverrides:{"local/nano":{reserveTokens:12000}}},
  betterCompaction:{contextManager:true}
 }));
 let report="";
 const ctx={...f.ctx,model:{...f.ctx.model,baseUrl:"http://localhost:8000"},ui:{notify(s:string){report=s;}}};
 manager.command("dashboard",ctx);
 assert.match(report,/87,900 before reserve/);
 f.high();manager.command("dashboard",ctx);
 assert.match(report,/13,000 before reserve/);
});

test("superseded excerpts do not displace current evidence or advertise obsolete pages",()=>{
 const f=fixture(21000);
 f.add("read",big);
 f.add("write","done");
 f.add("read",big.replace("357","991"));
 const out=f.run();
 assert.match(out[1].content,/superseded read/);
 assert.doesNotMatch(out[1].content,/key=/);
 assert.match(f.state.page(f.ctx,key(out[5]),0,"NEEDLE"),/991/);
 assert.equal(f.messages[1].content,big);
});

import {projectBackground} from "./context-manager";
test("background data is projected only after an applied rcompact cut",()=>{
 const body="123,456;".repeat(12000);
 const text="Trace for context only.\n"+body+"\nKeep this instruction.";
 const m={role:"user",timestamp:2,content:[{type:"text",text}]};
 const e={id:"a",message:m};
 const c={type:"compaction",details:{strategy:"rcompact"},firstKeptEntryId:"a"};
 const messages=[m];
 for(const branch of [[e],[c,e],[e,{...c,details:{}}],[e,c,e],[e,{...c,firstKeptEntryId:"missing"}]])
  assert.equal(projectBackground(messages,branch,true),messages);
 for(const value of [text.replace("context only","analysis"),text.replace("456","read this"),"short"]) {
  const user={...m,content:value};
  assert.equal(projectBackground([user],[{...e,message:user},c],true)[0],user);
 }
 for(const content of ["filtered", [...m.content,{type:"image"}]]) {
  const user={...m,content};
  assert.equal(projectBackground([user],[e,c],true)[0],user);
 }
 const result=projectBackground(messages,[e,c],false)[0].content[0].text;
 assert.ok(result.length<3000 && result.endsWith("Keep this instruction."));
 assert.equal(m.content[0].text,text);
});
test("explicit background blocks are pageable in a resumed session",()=>{
 const text="Goal\n[rcompact:background]\n"+"a".repeat(40000)+"TARGET"+"b".repeat(40000)+"\n[/rcompact:background]\nEnd";
 const m={role:"user",timestamp:1,content:text};
 const branch=[{id:"e",message:m},{type:"compaction",details:{strategy:"rcompact"},firstKeptEntryId:"e"}];
 assert.equal(projectBackground([m],branch,false)[0],m);
 const projected=projectBackground([m],branch,true)[0].content;
 assert.ok(!projected.includes("TARGET"));
 const key=projected.match(/key=(background-\w+)/)[1];
 const call={role:"assistant",content:[{type:"toolCall",name:"rcompact_page",arguments:{key,find:"TARGET"}}]};
 const page=projectBackground([m,call],branch,true)[0].content;
 assert.ok(page.includes("TARGET") && page.endsWith("End") && page.length<4500);
});

function researchFixture(maxBytes?:number) {
	const f = fixture(maxBytes);
	f.ctx.model.contextWindow=30000;
	function user() {
		const message = {role:"user",content:"Please continue."};
		f.branch.push({id:"user"+f.branch.length,type:"message",message});
		f.messages.push(message);
	}
	user();
	return {...f,user};
}

test("distinct current web evidence stays intact and prior sources are pageable",()=>{
	for (const name of ["web_search","batch_web_fetch","get_search_content","web_fetch"]) {
		const f=researchFixture();
		const text="one".repeat(3000)+"\n> URL: https://bulletin.example/two\n"+"x".repeat(4000)+"specific finding"+"y".repeat(4000);
		f.add(name,text);
		assert.equal(f.run().at(-1).content,text);
		f.user();
		const view=f.run()[2];
		assert.ok(view.content.length<text.length/2);
		assert.match(view.content,/https:\/\/bulletin.example\/two/);
		assert.match(f.state.page(f.ctx,key(view),0,"specific finding"),/specific finding/);
		f.add(name,text);
		const repeat=f.run();
		assert.equal(repeat[2].content,view.content,"new copy must not invalidate earlier prefix");
		assert.equal(repeat.at(-1).content,text);
		assert.equal(f.messages[2].content,text);
	}
});

test("deduplicate exact web repeats only while a full copy remains visible",()=>{
	const f=researchFixture();
	f.add("web_fetch",big);
	f.add("web_fetch",big);
	f.add("web_fetch",big+" correction");
	const v=f.run();
	assert.equal(v[2].content,big);
	assert.match(v[4].content,/Exact duplicate/);
	assert.equal(v[6].content,big+" correction");
	assert.doesNotMatch(v[4].content,/key=/);
	f.messages.splice(1,2);
	assert.equal(f.run()[2].content,big);
	f.messages[2].content="filtered";
	f.add("web_fetch",big);
	assert.equal(f.run().at(-1).content,big);
});

test("no shortening for failed web tools, absent paging, unknown tools or exhausted page store",()=>{
	for(const condition of ["error","disabled","other","capacity"]){
		const f=researchFixture(condition==="capacity"?1:undefined);
		f.add(condition==="other"?"unlisted_tool":"web_search",big,condition==="error");
		f.user();
		if(condition==="disabled") f.payload.tools=[];
		assert.equal(f.run()[2].content,big);
	}
});

test("web content stays in its own tool result and is not promoted to user recall",()=>{
	const f=researchFixture();
	f.add("get_search_content",big);
	f.user();
	const k=key(f.run()[2]);
	f.branch.push({type:"compaction",id:"cut",firstKeptEntryId:f.branch.at(-1).id});
	f.state.checkpoint(f.ctx);
	f.messages.splice(0,3);
	f.run();
	assert.match(f.state.page(f.ctx,k),/Unavailable/);
});

test("portable research paging resolves a literal without overwriting source metadata",()=>{
	const f=researchFixture();
	f.add("batch_web_fetch","> URL: https://archive.example/item\n"+big);
	f.user();
	const call=f.branch[1].message.content[0];
	const messages=[f.branch[0].message,f.branch[1].message,
		{...f.branch[2].message,content:[{type:"text",text:f.messages[2].content}]},f.branch[3].message];
	const view=f.state.portable(messages,f.ctx,20000,true);
	const id=key({content:view[2].content[0].text});
	const lookup={role:"assistant",content:[{type:"toolCall",id:"page",name:"rcompact_page",arguments:{key:id,find:"NEEDLE_VALUE"}}]};
	const next=f.state.portable([...messages,lookup],f.ctx,20000,true)[2];
	assert.equal(next.toolCallId,call.id);
	assert.match(next.content[0].text,/archive.example\/item/);
	assert.match(next.content[0].text,/NEEDLE_VALUE=357/);
});

test("short sessions retain warm web prefixes while exact duplicates cost less",()=>{
	const f=researchFixture();
	f.ctx.model.contextWindow=196608;
	f.add("web_fetch",big);
	f.user();
	assert.equal(f.run()[2].content,big);
	f.add("web_fetch",big);
	assert.equal(f.run()[2].content,big);
	assert.match(f.run().at(-1).content,/Exact duplicate/);
	f.add("batch_web_fetch","v".repeat(180000));
	assert.equal(f.run()[2].content,big);
	f.user();
	assert.match(f.run()[2].content,/rcompact_page/);
});
