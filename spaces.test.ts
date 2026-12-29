import { afterEach, expect, test } from "bun:test";
import { desktopSpaces, Spaces, type SpaceView } from "./spaces.ts";
import { callerFor } from "./agent/space-host.ts";
import { AiPool, type Owner } from "./ai-pool.ts";
import { BackgroundPage, BeforeClickError, SpaceError, spaceUrl, type SpacePage, type SpaceSnapshot } from "./space-page.ts";

const url = "https://example.test/";
const managers: Spaces[] = [];
afterEach(async () => { await Promise.all(managers.splice(0).map(m => m.shutdown())); });

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

function fixture() {
  const log: string[] = [];
  const hooks = { acquire: Promise.resolve(), read: Promise.resolve(), reveal: Promise.resolve(), current: true,
    closeFailures:0, releaseFailures:0, clickError:undefined as Error | undefined,
    reply:undefined as SpaceSnapshot["reply"], retries:[] as (string | undefined)[] };
  const spaces = new Spaces({
    profiles: () => Array.from({ length:10 }, (_, i) => ({id:String(i), name:"Profile "+i, running:i !== 9})),
    current: () => hooks.current,
    tabs:async () => [{tabId:"a".repeat(64),title:"Example",origin:"https://example.test"}],
    attach:async (id,tabId) => {
      log.push("attach "+id);
      if (tabId !== "a".repeat(64)) throw Error("stale");
      return {origin:"https://example.test",page:{
        async navigate() { throw Error("unexpected navigation"); },
        async reveal() { log.push("reveal "+id); },
        async dispose(keep) { log.push((keep ? "keep " : "close ")+id); },
        async perform() { return {title:id,text:"fixture",controls:[]}; },
      }};
    },
    acquire: async (id) => {
      await hooks.acquire;
      return { ws:id, headless:id === "9", async release() {
        log.push("release "+id);
        if (hooks.releaseFailures > 0) { hooks.releaseFailures--; throw new SpaceError("release failed"); }
      } };
    },
    page: async (id): Promise<SpacePage> => ({
      async navigate() { log.push("navigate "+id); },
      async reveal() { log.push("reveal "+id); await hooks.reveal; },
      async dispose(keep,retryWs) {
        log.push((keep ? "keep " : "close ")+id);
        hooks.retries.push(retryWs);
        if (hooks.closeFailures > 0) { hooks.closeFailures--; throw new SpaceError("close failed"); }
      },
      async perform(action) {
        log.push(action.kind+" "+id);
        await hooks.read;
        if (action.kind === "click" && hooks.clickError) throw hooks.clickError;
        return { title:id, text:"fixture", reply:hooks.reply, controls:[{ref:"element-"+id,role:"button",label:"test"}] };
      },
    }),
  });
  managers.push(spaces);
  const start = async (profileIds=["0"], allowLaunch=false, interval=0) => {
    const result = await spaces.request("start", {profileIds, url, allowLaunch, interval}) as { tasks: SpaceView[] };
    await Bun.sleep(0);
    return {id:result.tasks[0]!.id};
  };
  return { spaces, hooks, log, start };
}

const alice=callerFor({threadId:"caller-a",sessionId:"shared"});
const bob=callerFor({threadId:"caller-b",sessionId:"shared"});
const charlie=callerFor({threadId:"caller-c"});
async function enroll(spaces:Spaces,profileId:string,provider="gemini",paused=false) {
  await spaces.request("pool_config",{profileId,provider,paused},true);
}
function claim(spaces:Spaces,owner:Owner,args:Record<string,unknown>={}) {
  return spaces.request("claim",{provider:"gemini",wait:true,...args},false,owner) as Promise<any>;
}

test("idle Spaces sleeps until work arrives and keeps the timer for queued callers",async()=>{
  const {spaces}=fixture();
  const active=()=>Boolean((spaces as unknown as {timer?:unknown}).timer);
  expect(active()).toBe(false);
  await enroll(spaces,"0");
  const first=await claim(spaces,alice);
  expect(active()).toBe(true);
  expect((await claim(spaces,bob)).queued).toBe(true);
  await spaces.request("stop",{id:first.task.id},true);
  spaces.tick();
  expect(active()).toBe(true);
  await spaces.request("cancel",{provider:"gemini"},false,bob);
  spaces.tick();
  expect(active()).toBe(false);
  await claim(spaces,alice);
  expect(active()).toBe(true);
  await spaces.shutdown();
});

test("MCP thread isolation also covers old tool names, task views and tab discovery",async()=>{
  const {spaces,log}=fixture();
  const args={profileIds:["0"],url};
  expect(callerFor({threadId:"caller-a",sessionId:"another"})).toEqual(alice);
  expect(bob.key).not.toEqual(alice.key);
  const {tasks}=await spaces.request("start",args,false,alice) as any;
  await Bun.sleep(1);
  expect(JSON.stringify(tasks)).not.toContain(alice.key);
  expect(await spaces.request("list",{},false,bob)).toMatchObject({tasks:[]});
  for(const op of ["tabs","inspect","read","pause","fill","click","wait","stop"]){
    await expect(spaces.request(op,{id:tasks[0].id,profileId:"0",ref:"element-0",callerKey:alice.key},false,bob)).rejects.toThrow();
  }
  expect(log).toEqual(["navigate 0","read 0"]);
  await spaces.request("stop",{id:tasks[0].id},true);
});

test("two providers use the same scheduler and manual selection never launches closed profiles",async()=>{
  const {spaces}=fixture();
  await enroll(spaces,"0");
  await enroll(spaces,"1","doubao");
  await enroll(spaces,"9");
  await expect(claim(spaces,bob,{profileId:"9",allowLaunch:true})).rejects.toThrow();
  await expect(claim(spaces,bob,{provider:"other"})).rejects.toThrow();
  await expect(spaces.request("pool_config",{profileId:"2",provider:"gemini"},false,bob)).rejects.toThrow();
  const a=await claim(spaces,alice);
  const b=await claim(spaces,bob,{provider:"doubao",profileId:"1"});
  expect(a.task.origin).toBe("https://gemini.google.com");
  expect(b.task.origin).toBe("https://www.doubao.com");
  expect((await claim(spaces,alice)).task.id).toBe(a.task.id);
  const pool=await spaces.request("pool",{},false,bob);
  expect(JSON.stringify(pool)).not.toContain(a.task.id);
  expect(JSON.stringify(pool)).not.toContain(a.task.owner);
  await expect(enroll(spaces,"0","doubao")).rejects.toThrow();
});

test("FIFO queue protects the next caller and never starts work without a poll",async()=>{
  const {spaces}=fixture();
  await enroll(spaces,"0");
  const a=await claim(spaces,alice);
  expect((await claim(spaces,bob)).position).toBe(1);
  expect((await claim(spaces,charlie)).position).toBe(2);
  await spaces.request("stop",{id:a.task.id},false,alice);
  expect(spaces.busy("0")).toBe(false);
  expect((await claim(spaces,charlie)).queued).toBe(true);
  const b=await claim(spaces,bob);
  expect(b.task.profileId).toBe("0");
  await spaces.request("cancel",{provider:"gemini"},false,charlie);
  expect(await spaces.request("pool",{},true)).toMatchObject({queue:[]});
});

test("queue expires, and manual fallback and disabled profiles fail closed",async()=>{
  const {spaces}=fixture();
  await enroll(spaces,"0");
  await enroll(spaces,"1","gemini",true);
  await expect(claim(spaces,callerFor({}))).rejects.toThrow("手选");
  await expect(claim(spaces,bob,{profileId:"1"})).rejects.toThrow();
  const a=await claim(spaces,callerFor({}),{profileId:"0",wait:false});
  expect(await spaces.request("list",{},false,callerFor({}))).toMatchObject({tasks:[]});
  expect(JSON.stringify(await spaces.request("pool",{},false,callerFor({})))).not.toContain(a.task.id);
  await expect(claim(spaces,callerFor({}),{profileId:"0",wait:false})).rejects.toThrow();
  const ticket=await claim(spaces,bob);
  spaces.tick(ticket.until+1);
  await spaces.request("stop",{id:a.task.id},true);
  expect((await claim(spaces,charlie)).task.profileId).toBe("0");
});

test("explicit switch excludes the old profile and preserves task limits",async()=>{
  const {spaces}=fixture();
  await enroll(spaces,"0"); await enroll(spaces,"1");
  const [a,b]=await Promise.all([claim(spaces,alice),claim(spaces,bob)]);
  expect(a.task.profileId).not.toBe(b.task.profileId);
  await expect(claim(spaces,alice,{excludeProfileId:a.task.profileId})).rejects.toThrow();
  await spaces.request("stop",{id:a.task.id},true);
  await spaces.request("stop",{id:b.task.id},true);
  expect((await claim(spaces,alice,{excludeProfileId:a.task.profileId})).task.profileId).toBe(b.task.profileId);
});

test("usage binding is invalidated when the browser changes",async()=>{
  const pool=new AiPool();
  pool.configure("0","gemini",false);
  pool.watch("0","b".repeat(64),"mock");
  await pool.refresh("0",()=>false);
  expect(pool.status("0")?.watched).toBe(false);
  pool.configure("0","doubao",false);
  expect(()=>pool.watch("0","b".repeat(64),"mock")).toThrow();
});

test("URL guard rejects credentials, unsafe schemes and malformed input", () => {
  for (const value of ["file:///tmp", "javascript:alert(1)", "https://me:pw@example.test/", "xxx", null])
    expect(() => spaceUrl(value)).toThrow();
  expect(spaceUrl(url).href).toBe(url);
});

test("CDP close requires disappearance and retries never close a repurposed page",async()=>{
  const original={type:"page",targetId:"original",url};
  const target={...original,targetId:"background"};
  let visible=false,closeCalls=0;
  const server=Bun.serve({
    hostname:"127.0.0.1",port:0,
    fetch(req,s){ if(!s.upgrade(req)) return new Response(null,{status:400}); },
    websocket:{message(socket,data){
      const {id,method}=JSON.parse(String(data));
      const responses:Record<string,unknown>={
      "Target.getTargets":{targetInfos:closeCalls>=2?[original]:[original,target]},
        "Target.createTarget":{targetId:target.targetId},
        "Target.attachToTarget":{sessionId:"session"},
        "Page.getFrameTree":{frameTree:{frame:{id:"frame",url}}},
        "Page.createIsolatedWorld":{executionContextId:1},
        "Runtime.evaluate":{result:{value:visible?"visible":"hidden"}},
        // Simulate a positive command receipt with a target that stays open.
        "Target.closeTarget":{success:true},
      };
      const result=responses[method] ?? {};
      if(method==="Target.closeTarget") closeCalls++;
      socket.send(JSON.stringify({id,result}));
    }},
  });
  try {
    const ws="ws://127.0.0.1:"+server.port+"/devtools/browser/mock";
    const page=await BackgroundPage.create(ws,false,new URL(url).origin);
    const error=await page.dispose(false).catch(err=>err);
    expect(error).toBeInstanceOf(SpaceError);
    expect(error.message).toContain("无法确认后台页已关闭");
    visible=true;
    expect(await page.dispose(false,ws)).toBe("visible");
    visible=false;
    target.url="https://other.test/";
    expect(await page.dispose(false,ws)).toBe("changed");
    expect(closeCalls).toBe(1);
    target.url=url;
    expect(await page.dispose(false,ws)).toBe("closed");
    expect(closeCalls).toBe(2);
  } finally {await server.stop(true);}
});

for (const kind of ["not_executed","unknown","executed"]) {
  test("stop during click reports only the page acknowledgement: "+kind, async () => {
    const { spaces,start,hooks,log } = fixture();
    const task = await start();
    const latch = gate();
    hooks.read = latch.wait;
    hooks.clickError = kind === "not_executed" ? new BeforeClickError("stale") :
      kind === "unknown" ? new SpaceError("context lost") : undefined;
    const click = spaces.request("click",{...task,ref:"element-0",waitFor:"reply"});
    const stop = spaces.request("stop",task);
    latch.open();
    const result = await click as {outcome:string; clicked?:boolean; stable:boolean};
    await stop;
    expect(result.outcome).toBe(kind);
    expect(result.clicked).toBe(kind==="executed" ? true : kind==="unknown" ? undefined : false);
    expect(result.stable).toBe(false);
    expect(log.filter(s=>s==="click 0")).toHaveLength(1);
  });
}

test("lost click response pauses automation and never retries on resume",async()=>{
  const {spaces,start,hooks,log}=fixture();
  const task=await start();
  hooks.clickError=new Error("disconnected");
  const result=await spaces.request("click",{...task,ref:"element-0"});
  expect(result).toMatchObject({outcome:"unknown",task:{status:"paused",lastClick:"unknown"}});
  await spaces.request("resume",task,true);
  expect(log.filter(e=>e==="click 0")).toHaveLength(1);
});

for (const swap of ["none","endpoint","same-endpoint","before-first-close"]) {
  test("headless cleanup retry rechecks ownership in the lifecycle queue, swap="+swap,async()=>{
    const ws="ws://127.0.0.1:12345/devtools/browser/mock";
    let current="", attempts=0, locks=0, startedAt=1;
    const fences:unknown[]=[];
    const launch=gate();
    const spaces=desktopSpaces({
      store:{
        listAgentTemporary:()=>[],
        listProfiles:()=>[{id:"mock",name:"Mock",chromiumRuntime:"aliasmode"}],
        getLaunch:()=>current?{ws:current,headless:true,debugPort:12345,startedAt}:null,
      },
      launcher:{
        certifiedActive:async()=>!!current,
        start:async()=>{await launch.wait; current=ws; return {ws,port:12345};},
        stop:async(_id:string,fence:unknown)=>{
          fences.push(fence);
          if (++attempts===1) return false;
          current="";
          return true;
        },
      },
      admission:{run:async({kind}:{kind:string},fn:()=>Promise<unknown>)=>{
        if(kind==="stop") {
          locks++;
          if(locks===1 && swap==="before-first-close") startedAt++;
          if(locks===2 && swap==="endpoint") current=ws+"-new";
          if(locks===2 && swap==="same-endpoint") startedAt++;
        }
        return fn();
      }},
    } as any,".");
    managers.push(spaces);
    await spaces.request("start",{profileIds:["mock"],url,allowLaunch:true});
    const task={id:spaces.list()[0]!.id};
    const stopping=spaces.request("stop",task);
    launch.open();
    if(swap==="before-first-close"){
      expect(await stopping).toMatchObject({disposition:"changed"});
      expect(attempts).toBe(0);
      return;
    }
    await expect(stopping).rejects.toThrow("未确认无界面浏览器");
    expect(spaces.list()[0]?.cleanupPending).toBe(true);
    expect(await spaces.request("stop",task)).toMatchObject({disposition:swap==="none"?"closed":"changed"});
    expect(attempts).toBe(swap==="none"?2:1);
    expect(current).toBe(swap==="none"?"":swap==="endpoint"?ws+"-new":ws);
    expect(fences).toEqual(Array(attempts).fill({debugPort:12345,startedAt:1}));
  });
}

test("cleanup failure is visible and retried once on request only",async()=>{
  const {spaces,start,hooks,log}=fixture();
  const task=await start();
  hooks.closeFailures=1;
  await expect(spaces.request("stop",task)).rejects.toThrow("close failed");
  expect(spaces.list()[0]).toMatchObject({cleanupPending:true,status:"failed"});
  expect(spaces.busy("0")).toBe(true);
  spaces.tick(Date.now()+1801000);
  await expect(spaces.request("resume",task,true)).rejects.toThrow();
  expect(hooks.retries).toEqual([undefined]);
  await Promise.all([spaces.request("stop",task),spaces.request("stop",task)]);
  expect(hooks.retries).toEqual([undefined,"0"]);
  expect(log.filter(e=>e==="release 0")).toHaveLength(1);
  expect(spaces.busy("0")).toBe(false);
});

test("changed instance after a failed cleanup is never a close target",async()=>{
  const {spaces,start,hooks,log}=fixture();
  const task=await start();
  hooks.closeFailures=1;
  await expect(spaces.request("stop",task)).rejects.toThrow();
  hooks.current=false;
  expect(await spaces.request("stop",task)).toMatchObject({disposition:"changed"});
  expect(log.slice(-2)).toEqual(["keep 0","release 0"]);
  expect(hooks.retries).toEqual([undefined,undefined]);
});

test("release retry skips an already closed page, manual removal is dashboard-only",async()=>{
  const {spaces,start,hooks,log}=fixture();
  const task=await start();
  hooks.releaseFailures=2;
  await expect(spaces.request("stop",task)).rejects.toThrow("release failed");
  await expect(spaces.request("stop",task)).rejects.toThrow("release failed");
  await expect(spaces.request("dismissCleanup",task)).rejects.toThrow();
  await spaces.request("dismissCleanup",task,true);
  expect(log.slice(-3)).toEqual(["close 0","release 0","release 0"]);
  expect(spaces.list()).toHaveLength(0);
});

test("quiet partial answer without a completion marker is not a final reply",async()=>{
  const {spaces,start,hooks}=fixture();
  const task=await start();
  const info=await spaces.request("inspect",task) as {versions:{reply:string}};
  const params={...task,after:info.versions.reply,timeoutMs:2100};
  hooks.reply={count:1,text:"partial",streaming:false};
  const pending=await spaces.request("wait",params);
  expect(pending).toMatchObject({completion:"unconfirmed",stable:false});
  expect(pending).not.toHaveProperty("text");
  hooks.reply={count:1,text:"full",streaming:false,completed:true};
  expect(await spaces.request("wait",{...params,timeoutMs:3500})).toMatchObject({
    completion:"confirmed",stable:true,text:"full",
  });
},8000);

test("tab selection never launches a closed profile and disconnect leaves existing page open", async () => {
  const {spaces,log}=fixture();
  const tabId="a".repeat(64);
  await expect(spaces.request("tabs",{profileId:"9"})).rejects.toThrow();
  await expect(spaces.request("attach",{profileId:"9",tabId,allowLaunch:true})).rejects.toThrow();
  await expect(spaces.request("attach",{profileId:"0",tabId:""})).rejects.toThrow();
  expect(log).toEqual([]);
  const result=await spaces.request("attach",{profileId:"0",tabId}) as {tasks:SpaceView[]};
  await Bun.sleep(0);
  expect(spaces.list()[0]?.existingTab).toBe(true);
  await spaces.request("stop",{id:result.tasks[0]!.id});
  expect(log).toEqual(["attach 0","keep 0","release 0"]);
});

test("idle timeout detaches from existing tab without activating or closing it",async()=>{
  const {spaces,log}=fixture();
  await spaces.request("attach",{profileId:"0",tabId:"a".repeat(64)});
  await Bun.sleep(0);
  spaces.tick(Date.now()+1801000);
  await Bun.sleep(0);
  expect(log).toEqual(["attach 0","keep 0","release 0"]);
});

test("bad wait parameters never cause a click, pause interrupts a wait",async()=>{
  const {spaces,log,start}=fixture();
  const task=await start();
  await expect(spaces.request("click",{...task,ref:"element-0",waitFor:"bad"})).rejects.toThrow();
  expect(log).not.toContain("click 0");
  const info=await spaces.request("inspect",task) as {versions:{page:string}};
  const wait=spaces.request("wait",{...task,mode:"page",after:info.versions.page});
  await spaces.request("pause",task);
  expect(await wait).toMatchObject({stable:false,task:{status:"paused"}});
  expect(spaces.list()[0]?.status).toBe("paused");
});

test("batch admission is atomic, limited and closed profiles require consent", async () => {
  const { spaces, start } = fixture();
  for (const ids of [["0","0"], ["0","bad"], ["0","9"]]) await expect(start(ids)).rejects.toThrow();
  expect(spaces.list()).toEqual([]);
  await start(["0","1","2","3","4","5","6","7"]);
  await expect(start(["8"])).rejects.toThrow();
  expect(spaces.list().length).toBe(8);
});

test("profile refs cannot cross tasks and a changed instance is left alone", async () => {
  const { spaces, start, hooks, log } = fixture();
  const task = await start(["0","1"]);
  await expect(start(["0","2"])).rejects.toThrow();
  expect(spaces.busy("2")).toBe(false);
  await expect(spaces.request("click",{...task,ref:"element-1"})).rejects.toThrow();
  hooks.current = false;
  await expect(spaces.request("read",task)).rejects.toThrow();
  expect(log.filter(s => s === "read 0")).toHaveLength(1);
  expect(spaces.list()[0]?.status).toBe("paused");
});

test("pause during a step persists and only the dashboard resumes", async () => {
  const { spaces, start, hooks } = fixture();
  const task = await start();
  const latch = gate();
  hooks.read = latch.wait;
  const action = spaces.request("read",task);
  const pause = spaces.request("pause",task);
  latch.open();
  await Promise.all([action,pause]);
  expect(spaces.list()[0]?.status).toBe("paused");
  await expect(spaces.request("resume",task)).rejects.toThrow();
  await spaces.request("resume",task,true);
  expect(spaces.list()[0]?.status).toBe("ready");
});

test("stop during acquisition releases exactly once without creating a tab", async () => {
  const { spaces, start, hooks, log } = fixture();
  const latch = gate();
  hooks.acquire = latch.wait;
  const task = await start();
  const stops = [spaces.request("stop",task),spaces.request("stop",task)];
  latch.open();
  await Promise.all(stops);
  expect(log).toEqual(["release 0"]);
  expect(spaces.list()).toHaveLength(0);
});

test("failed handoff keeps the connection paused for a retry", async () => {
  const {spaces,start,hooks,log}=fixture();
  const task=await start();
  hooks.reveal=Promise.reject(new SpaceError("activation failed"));
  await expect(spaces.request("takeover",task,true)).rejects.toThrow("activation failed");
  expect(spaces.list()[0]?.status).toBe("paused");
  await expect(spaces.request("dismissCleanup",task,true)).rejects.toThrow();
  hooks.reveal=Promise.resolve();
  await spaces.request("takeover",task,true);
  expect(log.slice(-4)).toEqual(["reveal 0","reveal 0","keep 0","release 0"]);
});

test("handoff reserves the tab until release and never closes it", async () => {
  const { spaces, start, hooks, log } = fixture();
  const task = await start();
  await expect(spaces.request("takeover",task)).rejects.toThrow();
  const latch = gate();
  hooks.reveal = latch.wait;
  const takeover = spaces.request("takeover",task,true);
  const status = spaces.list()[0]?.status;
  latch.open();
  await takeover;
  expect(status).toBe("stopping");
  expect(log.slice(-3)).toEqual(["reveal 0","keep 0","release 0"]);
});

test("periodic reads do not extend the deadline or allow headless handoff", async () => {
  const { spaces, start, log } = fixture();
  const task = await start(["9"],true,1);
  await expect(spaces.request("takeover",task,true)).rejects.toThrow();
  spaces.tick(Date.now()+61000);
  await Bun.sleep(0);
  expect(log.filter(s => s === "read 9")).toHaveLength(2);
  spaces.tick(Date.now()+1801000);
  await Bun.sleep(0);
  expect(log.slice(-2)).toEqual(["close 9","release 9"]);
  expect(spaces.list()).toHaveLength(0);
});
