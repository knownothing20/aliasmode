// Opt-in, isolated local integration test. No use of normal user data.
import { strict as assert } from "node:assert";
import { join, basename } from "node:path";
import { mkdtempSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serveDashboard } from "../web.ts";
import { statePaths } from "../paths.ts";
import { ALIASMODE_VERSION } from "../version.ts";
import { openCdp } from "../cdp.ts";
import { platforms } from "../ai-platforms.ts";

const base = process.env.AM_SPACE_ROOT!;
const chrome = process.env.AM_SPACE_CHROME!;
assert(base && /^leon-work-[0-9a-f]{32}$/.test(basename(base)) && chrome);
const root = mkdtempSync(join(base,"space-"));
const site = Bun.serve({ hostname:"127.0.0.1", port:0, fetch(req) {
  if (new URL(req.url).pathname==="/usage") return new Response(
    '<meta charset="utf-8"><title>Usage mock</title><main><h2>用量限额</h2><p>5 小时 剩余 72%</p><p>每周 已使用 17%</p><p>刷新时间 12:30</p></main>',
    {headers:{"content-type":"text/html"}});
  if (new URL(req.url).pathname === "/chat") return new Response(`<!doctype html><meta charset="utf-8">
    <title>Local chat</title><model-response>old answer</model-response>
    <rich-textarea><div contenteditable="true" role="textbox" aria-label="Prompt"></div></rich-textarea>
    <button class="send-button" aria-label="Send message">Send</button>
    <script>
      let sends=0;
      document.querySelector("button").onclick=()=>{
        const reply=document.createElement("model-response");
        document.body.append(reply);
        reply.textContent="partial";
        sends++;
        setTimeout(()=>{
          reply.textContent="reply "+sends+" "+document.querySelector("[role=textbox]").innerText;
          reply.setAttribute("aria-busy","false");
        },2400);
      };
    </script>`,{headers:{"content-type":"text/html"}});
  return new Response(`<title>Local fixture</title><label>Title<input placeholder="Title"></label>
    <button onclick="document.querySelector('p').textContent=document.querySelector('input').value">Preview</button>
    <p>Empty</p><input type="password"><input autocomplete="one-time-code">
    <div contenteditable="true" aria-label="Draft">replace me</div>`,{headers:{"content-type":"text/html"}});
}});
const endpoints = new Map<string,string>();
// Isolated test process only. The shipped binary has no URL override.
for(const provider of Object.values(platforms)) Object.assign(provider,{url:new URL("/chat",site.url).href});
const profiles = ["one","two"].map(id => ({id,name:id,chromiumRuntime:"aliasmode"}));
const kids: ReturnType<typeof Bun.spawn>[] = [];
async function launch(id: string) {
  const path = join(root,id);
  const proc = Bun.spawn([chrome, "--user-data-dir="+path, "--remote-debugging-port=0","--headless=new",
    "--no-first-run","--no-default-browser-check","--disable-background-networking","--disable-component-update",
    "--disable-sync","--disable-extensions","--disable-background-mode","--proxy-server=http://127.0.0.1:1",
    "--proxy-bypass-list=127.0.0.1","--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1","about:blank"],{ stdout:"ignore",stderr:"ignore",windowsHide:true });
  kids.push(proc);
  for (let i=0;i<100;i++) {
    await Bun.sleep(100);
    const port = await Bun.file(join(path,"DevToolsActivePort")).text().catch(()=>"");
    if (!port.includes("/devtools/browser/")) continue;
    const [number,suffix] = port.trim().split(/\r?\n/);
    const ws = "ws://127.0.0.1:"+number+suffix;
    endpoints.set(id,ws);
    return {ws,port:Number(number)};
  }
  throw new Error("Isolated Chromium did not start");
}
async function close(id: string) {
  const connection = await openCdp(endpoints.get(id)!,4000);
  try { await connection.send("Browser.close"); } finally {connection.close();}
  endpoints.delete(id);
  return true;
}
const generation = "d".repeat(64);
let denyStopOnce = true;
const nonce = crypto.randomUUID().replaceAll("-","").repeat(2);
const dashboard = serveDashboard({ port:0, hostname:"127.0.0.1", paths:statePaths(root),
  appConfig:{read:()=>({mode:"local"})} as any,
  launcher:{certifiedActive:async (id:string)=>endpoints.has(id),
    start:async (id:string,_urls:string[],opts:any)=>{assert.equal(opts.headless,true);return launch(id);},
    stop:async (id:string,fence?:{debugPort:number;startedAt:number})=>{
      assert.deepEqual(fence,{debugPort:Number(new URL(endpoints.get(id)!).port),startedAt:1});
      if (id === "two" && denyStopOnce) { denyStopOnce=false; return false; }
      return close(id);
    }} as any,
  store:{listAgentTemporary:()=>[],listProfiles:()=>profiles,getProfile:(id:string)=>profiles.find(p=>p.id===id),
    getLaunch:(id:string)=>endpoints.has(id)?{ws:endpoints.get(id),headless:true,
      debugPort:Number(new URL(endpoints.get(id)!).port),startedAt:1}:null} as any,
  health:{version:ALIASMODE_VERSION,instance:generation} as any,agentNonce:nonce,log:()=>{},
});
const descriptor = join(root,"test-runtime.json");
const fixture = { protocol:"aliasmode-runtime-v1",appVersion:ALIASMODE_VERSION,generation,nonce,
  port:dashboard.port,desktopPid:process.pid,sidecarPid:process.pid,desktopStartedAt:"100",readiness:"local",createdAt:Date.now() };
const mcp = new Client({name:"local-smoke",version:"1"});
const call = async (op:string,args:Record<string,unknown>={},threadId="mockA") => {
  const result = await mcp.callTool({name:"space_"+op,arguments:args,_meta:{threadId,sessionId:"shared"}});
  const body = (result.content as {text:string}[])[0]!.text;
  if(result.isError) throw new Error(body);
  return JSON.parse(body);
};
async function ui(op:string,id:string) {
  const response = await fetch("http://127.0.0.1:"+dashboard.port+"/ui/api/scripts/spaces",{
    method:"POST",headers:{authorization:"Bearer "+nonce,"content-type":"application/json"},body:JSON.stringify({op,id})});
  const data = await response.json() as any;
  assert.equal(data.ok,true,JSON.stringify(data));
  return data.result;
}
try {
  await Bun.write(descriptor,JSON.stringify(fixture));
  const api = "http://127.0.0.1:"+dashboard.port+"/ui/api/scripts/spaces";
  const req = { method:"POST", body:JSON.stringify({op:"list"}) };
  assert.equal((await fetch(api,req)).status,401);
  assert.equal((await fetch(api,{...req,headers:{"content-type":"application/json",
    authorization:"Bearer "+nonce,origin:"https://example.test"}})).status,403);
  console.log("PASS missing authorization and cross-origin requests rejected");
  const command = process.env.AM_SPACE_MCP || process.execPath;
  const args = process.env.AM_SPACE_MCP ? ["spaces"] : ["agent/aliasmode-mcp.ts","spaces"];
  const transport = new StdioClientTransport({command,args,env:{ALIASMODE_RUNTIME_DESCRIPTOR:descriptor,
    APPDATA:process.env.APPDATA!,LOCALAPPDATA:process.env.LOCALAPPDATA!,PATH:process.env.PATH!,SystemRoot:process.env.SystemRoot!}});
  await mcp.connect(transport);
  assert.equal((await mcp.listTools()).tools.length,14);
  assert.equal((await call("list")).profiles.length,2);
  const preset = async (params:object) => (await fetch(api,{...req,headers:{"content-type":"application/json",
    authorization:"Bearer "+nonce},body:JSON.stringify(params)})).json() as Promise<any>;
  const item = {op:"save",profileIds:["one","two"],interval:5,url:site.url.href};
  assert.equal((await preset({...item,url:item.url+"?token=test"})).ok,false);
  assert.equal((await preset(item)).ok,true);
  const stored = (await ui("list","")).presets;
  assert.equal(stored.length,1);
  assert.equal(stored[0].interval,5);
  assert.equal((await call("list")).presets,undefined);
  assert.equal((await preset({op:"forget",id:stored[0].id})).ok,true);
  assert.deepEqual((await ui("list","")).presets,[]);
  console.log("PASS local template save, list, forget and query guard");
  console.log("PASS stdio -> authenticated runtime -> local profile discovery");
  await launch("one");
  const original = await openCdp(endpoints.get("one")!,5000);
  const before = (await original.send("Target.getTargets")).targetInfos.filter((t:any)=>t.type==="page");
  assert(before.length);
  const { tasks } = await call("start",{profileIds:["one","two"],url:site.url.href,allowLaunch:true});
  assert.equal(tasks.length,2);
  for (let n=0;n<150;n++) {
    const {tasks: current} = await call("list");
    if(current.every((t:any)=>t.status!=="starting")) {assert(current.every((t:any)=>t.status==="ready"),JSON.stringify(current));break;}
    await Bun.sleep(100);
  }
  for (const {id,profileId} of tasks) {
    const snapshot = (await call("inspect",{id})).snapshot;
    assert.equal(snapshot.title,"Local fixture");
    await call("fill",{id,ref:snapshot.controls[0].ref,text:"sample-"+profileId});
    await assert.rejects(call("click",{id,ref:snapshot.controls[1].ref}));
    const next = (await call("read",{id})).snapshot;
    await call("click",{id,ref:next.controls[1].ref});
    const edited = (await call("read",{id})).snapshot;
    assert(edited.text.includes("sample-"+profileId));
    assert.equal(edited.controls.length,3);
    assert.equal(edited.controls[2].role,"textbox");
    await call("fill",{id,ref:edited.controls[2].ref,text:"中文草稿-"+profileId});
    const draft = (await call("read",{id})).snapshot.text;
    assert(draft.includes("中文草稿-"+profileId) && !draft.includes("replace me"));
    await ui("pause",id);
    await assert.rejects(call("read",{id}));
    assert.equal((await ui("resume",id)).task.status,"ready");
  }
  console.log("PASS concurrent tabs, isolated actions, stale ref refusal, dashboard pause/resume");
  const owned = {id:tasks.find((t:any)=>t.profileId==="two").id};
  await call("stop",{id:tasks.find((t:any)=>t.profileId==="one").id});
  await assert.rejects(call("stop",owned));
  assert.equal((await call("inspect",owned)).task.cleanupPending,true);
  assert(endpoints.has("two"));
  await call("stop",owned);
  console.log("PASS failed headless release retained until explicit retry");
  assert.equal((await call("list")).tasks.length,0);
  assert.equal(endpoints.has("two"),false);
  assert(endpoints.has("one"));
  const after = (await original.send("Target.getTargets")).targetInfos.filter((t:any)=>t.type==="page");
  assert.deepEqual(after.map((t:any)=>t.targetId),before.map((t:any)=>t.targetId));
  const targetId=before[0].targetId;
  const {sessionId}=await original.send("Target.attachToTarget",{targetId,flatten:true});
  await original.send("Page.enable",{},sessionId);
  async function navigate(path:string) {
    const loaded=original.once("Page.domContentEventFired",sessionId);
    await original.send("Page.navigate",{url:new URL(path,site.url).href},sessionId);
    await loaded;
  }
  const profileId="one";
  await navigate("/chat?private=one");
  const tabList = await call("tabs",{profileId});
  assert.equal(tabList.tabs.length,1);
  assert(!JSON.stringify(tabList).includes("private") && !JSON.stringify(tabList).includes(targetId));
  assert.equal(tabList.tabs[0].title,"Local chat");
  const attach = async (tabId:string) => {
    const {tasks}=await call("attach",{profileId,tabId});
    const id=tasks[0].id;
    for(let i=0;i<60;i++) {
      const info=await call("inspect",{id});
      if(info.task.status!=="starting") return info;
      await Bun.sleep(100);
    }
    throw Error("attach timeout");
  };
  await navigate("/chat?private=two");
  const stale=await attach(tabList.tabs[0].tabId);
  assert.equal(stale.task.status,"failed");
  await call("stop",{id:stale.task.id});
  const attached=await attach((await call("tabs",{profileId})).tabs[0].tabId);
  assert.equal(attached.task.status,"ready");
  assert.equal(attached.task.existingTab,true);
  const id=attached.task.id;
  assert.equal((await call("wait",{id,after:attached.versions.reply,timeoutMs:1000})).stable,false);
  const editor=(await call("read",{id})).snapshot.controls.find((c:any)=>c.role==="textbox");
  await call("fill",{id,ref:editor.ref,text:"本地样例"});
  const fresh=await call("read",{id});
  const send=fresh.snapshot.controls.find((c:any)=>c.label==="Send message");
  const result=await call("click",{id,ref:send.ref,waitFor:"reply"});
  assert.equal(result.clicked,true);
  assert.equal(result.outcome,"executed");
  assert.equal(result.completion,"confirmed");
  assert.equal(result.stable,true);
  assert.equal(result.text,"reply 1 本地样例");
  assert.equal(result.after,fresh.versions.reply);
  await assert.rejects(call("click",{id,ref:send.ref,waitFor:"reply"}));
  assert.equal((await call("inspect",{id})).task.lastClick,"executed");
  await call("stop",{id});
  const preserved=(await original.send("Target.getTargets")).targetInfos.filter((t:any)=>t.type==="page");
  assert.deepEqual(preserved.map((t:any)=>t.targetId),before.map((t:any)=>t.targetId));
  assert.equal((await original.send("Runtime.evaluate",{expression:"document.querySelectorAll('model-response').length"},sessionId)).result.value,2);
  console.log("PASS original tab binding, stale URL rejection, delayed completion, old click ref rejected, detach");
  const config=async (provider:string)=>assert.equal((await preset({op:"pool_config",profileId,provider})).ok,true);
  await config("gemini");
  const {targetId:usageId}=await original.send("Target.createTarget",{url:new URL("/usage",site.url).href,background:true});
  let usageTab;
  for(let n=0;n<50&&!usageTab;n++){
    usageTab=(await call("tabs",{profileId})).tabs.find((x:any)=>x.title==="Usage mock");
    if(!usageTab) await Bun.sleep(100);
  }
  assert(usageTab);
  await original.send("Target.activateTarget",{targetId});
  const bind=await preset({op:"pool_watch",profileId,tabId:usageTab.tabId});
  assert.equal(bind.ok,true,JSON.stringify(bind));
  const row=(await call("pool")).rows[0];
  assert.equal(row.usage.state,"observed");
  assert.deepEqual(row.usage.windows,[{hours:5,remaining:72},{hours:168,remaining:83}]);
  assert.equal(row.usage.reset,"12:30");
  assert(!(await call("tabs",{profileId})).tabs.some((x:any)=>x.tabId===usageTab.tabId));
  const gemini={provider:"gemini",wait:true};
  const first=await call("claim",gemini);
  assert.equal(first.task.profileId,profileId);
  assert.equal((await call("claim",gemini)).task.id,first.task.id);
  assert.equal((await call("list",{},"mockB")).tasks.length,0);
  for(const op of ["inspect","stop","read","pause","tabs"]){
    await assert.rejects(call(op,op==="tabs"?{profileId}:{id:first.task.id},"mockB"));
  }
  assert.equal((await call("claim",gemini,"mockB")).position,1);
  await call("stop",{id:first.task.id});
  const nextOwner=await call("claim",gemini,"mockB");
  assert.notEqual(nextOwner.task.id,first.task.id);
  await call("stop",{id:nextOwner.task.id},"mockB");
  assert((await original.send("Target.getTargets")).targetInfos.some((x:any)=>x.targetId===usageId));
  const usageSession=(await original.send("Target.attachToTarget",{targetId:usageId,flatten:true})).sessionId;
  const setUsage=async(text:string)=>{
    await original.send("Runtime.evaluate",{expression:"document.querySelector('main').innerHTML="+
      JSON.stringify("<h2>用量限额</h2><p>"+text+"</p>")},usageSession);
    assert.equal((await preset({op:"pool_refresh",profileId})).ok,true);
    return (await call("pool")).rows[0].usage;
  };
  assert.equal((await setUsage("5 小时 剩余 0%")).state,"limited");
  await assert.rejects(call("claim",gemini));
  const unknown=await setUsage("Unrelated data: 99%");
  assert.equal(unknown.state,"unknown");
  assert(!JSON.stringify(unknown).includes("Unrelated"));
  assert.equal((await preset({op:"pool_watch",profileId,tabId:null})).ok,true);
  await config("doubao");
  const other=await call("claim",{provider:"doubao",profileId});
  assert.equal(other.task.provider,"doubao");
  for(let i=0;i<60;i++) {
    if((await call("inspect",{id:other.task.id})).task.status!=="starting") break;
    await Bun.sleep(100);
  }
  assert.equal((await call("read",{id:other.task.id})).snapshot.title,"Local chat");
  await call("stop",{id:other.task.id});
  await original.send("Target.closeTarget",{targetId:usageId});
  console.log("PASS mock Gemini usage and second provider, MCP caller isolation, FIFO handoff, retained usage tab");
  original.close();
  console.log("PASS original tab preserved and only owned headless process closed");
} finally {
  await mcp.close().catch(()=>{});
  await dashboard.stopScripts();
  await dashboard.stop(true);
  await site.stop(true);
  for (const id of endpoints.keys()) await close(id).catch(()=>{});
  for (const kid of kids) {
    await Promise.race([kid.exited,Bun.sleep(3000)]);
    if (kid.exitCode===null) kid.kill();
    await kid.exited;
  }
  // Do not leave even short-lived test authorization material in the fixture.
  await Bun.write(descriptor,"{}");
}
