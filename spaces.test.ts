import { afterEach, expect, test } from "bun:test";
import { Spaces, type SpaceView } from "./spaces.ts";
import { spaceUrl, type SpacePage } from "./space-page.ts";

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
  const hooks = { acquire: Promise.resolve(), read: Promise.resolve(), reveal: Promise.resolve(), current: true };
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
      return { ws:id, headless:id === "9", async release() { log.push("release "+id); } };
    },
    page: async (id): Promise<SpacePage> => ({
      async navigate() { log.push("navigate "+id); },
      async reveal() { log.push("reveal "+id); await hooks.reveal; },
      async dispose(keep) { log.push((keep ? "keep " : "close ")+id); },
      async perform(action) {
        log.push(action.kind+" "+id);
        await hooks.read;
        return { title:id, text:"fixture", controls:[{ref:"element-"+id,role:"button",label:"test"}] };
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

test("URL guard rejects credentials, unsafe schemes and malformed input", () => {
  for (const value of ["file:///tmp", "javascript:alert(1)", "https://me:pw@example.test/", "xxx", null])
    expect(() => spaceUrl(value)).toThrow();
  expect(spaceUrl(url).href).toBe(url);
});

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
