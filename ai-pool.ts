import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { SpaceError, readUsageTab, type UsageReading } from "./space-page.ts";
import type { LaunchGeneration } from "./launcher.ts";

import { platforms, type Platform } from "./ai-platforms.ts";
export { platforms, type Platform };
export type Owner = { key:string; kind:"thread"|"session"|"client"|"dashboard" };
export const ownerLabel = (o:Owner) => o.kind === "dashboard" ? "AliasMode" :
  (o.kind === "thread" ? "Codex" : o.kind === "session" ? "Session" : "MCP") + " · " + o.key.slice(0,8);
export function platform(value:unknown):Platform {
  if (typeof value !== "string" || !Object.hasOwn(platforms,value)) throw new SpaceError("请选择可用平台");
  return value as Platform;
}
type Entry = { profileId:string; provider:Platform; paused:boolean };
type Watch = { tabId:string; ws:string; generation?:LaunchGeneration; reading?:UsageReading; checkedAt?:number; active?:Promise<void> };
type Waiter = { owner:Owner; provider:Platform; profileId?:string; excluded?:string; until:number };
export type PoolStatus = { provider:Platform; paused:boolean; watched:boolean; checkedAt?:number; usage?:UsageReading };

export class AiPool {
  private entries = new Map<string,Entry>();
  private watches = new Map<string,Watch>();
  private queue:Waiter[]=[];
  private lastAssigned = new Map<string,number>();
  private order=0;
  private loaded=false;
  constructor(private path?:string) {}

  private load() {
    if (this.loaded) return;
    if (this.path && existsSync(this.path)) {
      let data;
      try { data=JSON.parse(readFileSync(this.path,"utf8")); } catch { throw new SpaceError("资源池配置不可读"); }
      if (!Array.isArray(data)) throw new SpaceError("资源池配置格式无效");
      for (const e of data) {
        if (!e || typeof e.profileId!=="string" || typeof e.paused!=="boolean") throw new SpaceError("环境配置无效");
        this.entries.set(e.profileId,{profileId:e.profileId,provider:platform(e.provider),paused:e.paused});
      }
    }
    this.loaded=true;
  }

  configure(profileId:string, value:unknown, paused:boolean) {
    this.load();
    const entries = new Map(this.entries);
    if (value === null) entries.delete(profileId);
    else entries.set(profileId,{profileId,provider:platform(value),paused});
    if (this.path) {
      const tmp=this.path+"."+crypto.randomUUID();
      writeFileSync(tmp,JSON.stringify([...entries.values()]),{flag:"wx",mode:0o600});
      renameSync(tmp,this.path);
    }
    if (this.entries.get(profileId)?.provider !== value) {
      this.unwatch(profileId);
      this.queue=this.queue.filter(w=>w.profileId!==profileId);
    }
    this.entries=entries;
  }
  status(id:string,now=Date.now()):PoolStatus|undefined {
    this.load();
    const e=this.entries.get(id);
    if (!e) return;
    const w=this.watches.get(id);
    return {provider:e.provider,paused:e.paused,watched:!!w,checkedAt:w?.checkedAt,
      usage:w?.checkedAt && now-w.checkedAt<120000 ? w.reading : undefined};
  }
  watch(id:string,tabId:string,ws:string,generation?:LaunchGeneration) {
    if (this.status(id)?.provider!=="gemini" || !/^[0-9a-f]{64}$/.test(tabId))
      throw new SpaceError("请选择 Gemini 用量标签");
    this.watches.set(id,{tabId,ws,generation});
  }
  unwatch(id:string) { this.watches.delete(id); }
  watchesTab(id:string,tab:unknown) { return this.watches.get(id)?.tabId===tab && !!tab; }
  watched() { return this.watches.keys(); }
  needsTimer() { return this.watches.size > 0 || this.queue.length > 0; }
  pending(id:string) { return this.watches.get(id)?.active; }
  async refresh(id:string,current:(id:string,ws:string,g?:LaunchGeneration)=>boolean,force=false) {
    const w=this.watches.get(id);
    if (!w) return;
    if (!current(id,w.ws,w.generation)) { this.unwatch(id); return; }
    if (w.active) return w.active;
    if (!force && w.checkedAt && Date.now()-w.checkedAt < 60000) return;
    w.active=(async()=>{
      try { w.reading=await readUsageTab(w.ws,w.tabId,new URL(platforms.gemini.url).origin); }
      catch { w.reading={state:"unreadable"}; }
      finally {
        if (this.watches.get(id)===w && !current(id,w.ws,w.generation)) this.unwatch(id);
        w.checkedAt=Date.now();
        w.active=undefined;
      }
    })();
    return w.active;
  }
  expire(now:number) { this.queue=this.queue.filter(w=>w.until>now); }
  waiting(owner?:Owner) {
    this.expire(Date.now());
    return this.queue.flatMap((w,i)=>!owner || w.owner.key===owner.key ?
      [{provider:w.provider,profileId:w.profileId,position:i+1,until:w.until,owner:ownerLabel(w.owner)}]:[]);
  }
  cancel(owner:Owner,p:Platform) {
    this.queue=this.queue.filter(w=>w.owner.key!==owner.key || w.provider!==p);
  }
  // Only the requesting thread can turn its place into a live task. No
  // background starts after a caller disappears. Never queue prompts or URLs.
  select(owner:Owner,p:Platform,profileId:string|undefined,excluded:string|undefined,
         running:string[],free:(id:string)=>boolean,wait:boolean) {
    this.load();
    const now=Date.now();
    this.expire(now);
    const mine=this.queue.find(w=>w.owner.key===owner.key && w.provider===p);
    if (mine && (mine.profileId!==profileId || mine.excluded!==excluded))
      throw new SpaceError("请先取消该平台上原有的排队请求");
    const q=mine ?? {owner,provider:p,profileId,excluded,until:now+120000};
    const matches=(w:Waiter,id:string)=>this.entries.get(id)?.provider===w.provider &&
      (!w.profileId || w.profileId===id) && id!==w.excluded;
    const available=running.filter(id=>matches(q,id) && !this.entries.get(id)?.paused &&
      this.status(id,now)?.usage?.state!=="limited");
    if (!available.length) throw new SpaceError("没有符合条件的运行中环境，请检查平台、用量和暂停状态");
    const ahead=mine ? this.queue.slice(0,this.queue.indexOf(mine)) : this.queue;
    const candidates=running.filter(id=>free(id) && !this.entries.get(id)?.paused &&
      this.status(id,now)?.usage?.state!=="limited");
    candidates.sort((a,b)=>(this.lastAssigned.get(a)??0)-(this.lastAssigned.get(b)??0));
    for (const w of ahead) {
      const i=candidates.findIndex(id=>matches(w,id));
      if (i>=0) candidates.splice(i,1);
    }
    const id=candidates.find(id=>matches(q,id));
    if (id) {
      this.cancel(owner,p);
      this.lastAssigned.set(id,++this.order);
      return {id};
    }
    if (!wait && !mine) throw new SpaceError("环境正忙，可选择排队");
    if (!mine) {
      if (this.queue.length>=64) throw new SpaceError("队列已满");
      this.queue.push(q);
    }
    return {position:this.queue.indexOf(q)+1,until:q.until};
  }
}
