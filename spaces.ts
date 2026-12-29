import { AgentControlSession, AGENT_CONTROL_PROTOCOL, type AgentControlDeps } from "./agent-control.ts";
import { BackgroundPage, BeforeClickError, SpaceError, spaceUrl, listTabs, type PageDisposition, type SpaceAction, type SpacePage, type SpaceSnapshot } from "./space-page.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LaunchGeneration } from "./launcher.ts";
import { AiPool, ownerLabel, platform, platforms, type Owner, type Platform } from "./ai-pool.ts";

export type SpacePreset = { id: string; profileIds: string[]; url: string; interval: number };

export type SpaceView = {
  provider?: Platform;
  owner?: string;
  acquiredAt?:number;
  existingTab?: boolean;
  cleanupPending?: boolean;
  lastClick?: "executed" | "not_executed" | "unknown";
  id: string; profileId: string; name: string; origin: string; headless: boolean;
  status: "starting" | "ready" | "working" | "paused" | "stopping" | "failed";
  interval: number; updatedAt: number; title?: string; error?: string;
};
type Lease = { ws: string; headless: boolean; owned?: boolean; generation?: LaunchGeneration; release(): Promise<void | "changed"> };
type Options = {
  presetsPath?: string;
  profiles(): { id: string; name: string; running: boolean }[];
  acquire(id: string, allowLaunch: boolean): Promise<Lease>;
  current(id: string, ws: string, generation?: LaunchGeneration): boolean;
  tabs?: typeof listTabs;
  attach?: (ws: string, tabId: string) => Promise<{page:SpacePage; origin:string}>;
  page?: typeof BackgroundPage.create | ((ws: string, headless: boolean, origin: string) => Promise<SpacePage>);
};
type Task = {
  owner:Owner;
  view: SpaceView; page?: SpacePage; lease?: Lease; result?: SpaceSnapshot;
  work?: Promise<unknown>; lastUse: number; closing?: Promise<void>;
  disposition?: PageDisposition;
};

export function desktopSpaces(deps: AgentControlDeps, root: string) {
  const sameLaunch = (id: string, ws: string, generation?: LaunchGeneration) => {
    const current = deps.store.getLaunch(id);
    return !!generation && current?.ws === ws && current.debugPort === generation.debugPort &&
      current.startedAt === generation.startedAt;
  };
  return new Spaces({
    presetsPath: join(root, "space-presets.json"),
    profiles: () => {
      const temporary = new Set(deps.store.listAgentTemporary());
      return deps.store.listProfiles().filter(p => !temporary.has(p.id) && p.engine !== "firefox" && p.chromiumRuntime === "aliasmode")
        .map(p => ({ id: p.id, name: p.name, running: !!deps.store.getLaunch(p.id) }));
    },
    current: sameLaunch,
    async acquire(profileId, allowLaunch) {
      if (deps.remote || deps.cloudBrowser || deps.scripts?.runner.usesProfile(profileId))
        throw new SpaceError("仅支持空闲的本地环境");
      const session = new AgentControlSession(deps);
      const call = async (method: string, id: number, params: object) => {
        const reply = await session.enqueue(JSON.stringify({ protocol: AGENT_CONTROL_PROTOCOL, method, id, params }));
        if (!reply.ok) throw new SpaceError("无法打开环境，请检查运行状态");
        return reply.result as { state?: string; ws?: string; headless?: boolean; ownedByConnection?: boolean };
      };
      try {
        let info = await call("browser.status", 1, { profileId });
        if (info.state === "closed" && allowLaunch)
          info = await call("browser.open", 2, { profileId, headless: true });
        if (!info.ws || !/^ws:\/\/(127\.0\.0\.1|localhost):\d+\//.test(info.ws))
          throw new SpaceError("请先打开环境，或允许无界面启动");
        const ws = info.ws;
        const launch = deps.store.getLaunch(profileId);
        const generation = info.ownedByConnection ? session.ownedGeneration(profileId) :
          launch ? { debugPort: launch.debugPort, startedAt: launch.startedAt } : undefined;
        if (!sameLaunch(profileId,ws,generation)) throw new SpaceError("环境已重启，请重新选择");
        let disconnected = false;
        return { ws, generation, headless: !!info.headless, owned:!!info.ownedByConnection, async release() {
          if (!disconnected) {
            disconnected = true;
            await session.disconnect();
          } else if (info.ownedByConnection && sameLaunch(profileId,ws,generation)) {
            // Retain the original ownership proof even if an endpoint is reused.
            try { await session.retryOwnedClose(profileId); }
            catch {
              if (sameLaunch(profileId,ws,generation))
                throw new SpaceError("清理未成功，请检查原环境后再试");
            }
          }
          if (info.ownedByConnection) {
            const current = deps.store.getLaunch(profileId);
            if (sameLaunch(profileId,ws,generation))
              throw new SpaceError("任务已停止，未确认无界面浏览器已退出，请检查环境状态");
            if (current) return "changed" as const;
          }
        } };
      } catch (error) {
        await session.disconnect();
        throw error;
      }
    },
  });
}

function explain(error: unknown) {
  return error instanceof SpaceError ? error.message : "操作未确认，请检查页面或环境状态。请勿自动重试";
}

function revisions(snapshot?: SpaceSnapshot) {
  if (!snapshot) return undefined;
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  return {
    page: hash([snapshot.title,snapshot.text]),
    reply: hash([snapshot.reply?.count ?? 0,snapshot.reply?.text ?? ""]),
  };
}

export class Spaces {
  private readonly pool:AiPool;
  private tasks = new Map<string, Task>();
  private closing = false;
  private timer?: ReturnType<typeof setInterval>;
  constructor(private options: Options) {
    this.pool=new AiPool(options.presetsPath ? join(dirname(options.presetsPath),"ai-pool.json") : undefined);
  }

  private ensureTimer() {
    if (this.closing || this.timer) return;
    this.timer = setInterval(() => this.tick(), 5000);
    this.timer.unref?.();
  }

  busy(id: string) { return [...this.tasks.values()].some(t => t.view.profileId === id); }
  hasBackgroundWork() { return this.tasks.size > 0 || this.pool.needsTimer(); }
  list() { return [...this.tasks.values()].map(t => ({ ...t.view })); }

  private presets(): SpacePreset[] {
    const path = this.options.presetsPath;
    if (!path || !existsSync(path)) return [];
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(data)) throw new SpaceError("模板文件无效");
    return data.filter(p => p && typeof p.id === "string" && Array.isArray(p.profileIds) &&
      typeof p.url === "string" && URL.canParse(p.url) && [0,1,5,15].includes(p.interval));
  }

  private editPreset(op:string, params: Record<string, unknown>) {
    const path = this.options.presetsPath;
    if (!path) throw new SpaceError("模板不可用");
    let items = this.presets();
    if (op === "forget") items = items.filter(p => p.id !== params.id);
    else {
      const url = spaceUrl(params.url);
      const ids = params.profileIds, interval = params.interval;
      const profiles = this.options.profiles();
      if (url.search || url.hash) throw new SpaceError("请去掉网址的查询参数和片段后再保存，避免保存敏感信息");
      if (!Array.isArray(ids) || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length ||
          !ids.every(id => profiles.some(p => p.id === id)) || typeof interval !== "number" ||
          ![0,1,5,15].includes(interval)) throw new SpaceError("请检查环境和读取周期");
      items = items.filter(p => p.url !== url.href || p.profileIds.join() !== ids.join());
      if (items.length >= 30) throw new SpaceError("最多 30 个模板，请先移除旧模板");
      items.unshift({ id: crypto.randomUUID(), profileIds: ids, url: url.href, interval });
    }
    const temp = path + "." + crypto.randomUUID();
    writeFileSync(temp, JSON.stringify(items), { flag:"wx",mode:0o600 });
    renameSync(temp,path);
    return { saved:true };
  }

  private start(params: Record<string, unknown>, existingTab:boolean, owner:Owner, provider?:Platform) {
    const ids = existingTab ? [params.profileId] : params.profileIds;
    const tabId = existingTab ? params.tabId : undefined;
    if (existingTab && (typeof tabId !== "string" || !/^[0-9a-f]{64}$/.test(tabId)))
      throw new SpaceError("请先列出并选择已有网页标签");
    const url = existingTab ? undefined : spaceUrl(params.url);
    const interval = existingTab ? 0 : params.interval ?? 0;
    const launch = !existingTab && params.allowLaunch === true;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 8 || new Set(ids).size !== ids.length ||
        ids.some(id => typeof id !== "string") || this.tasks.size + ids.length > 8 ||
        typeof interval !== "number" || ![0,1,5,15].includes(interval))
      throw new SpaceError("最多同时运行 8 个不同的环境，请检查读取周期");
    const profiles = this.options.profiles();
    const batch = ids.map(id => {
      const p = profiles.find(p => p.id === id);
      if (!p || this.busy(id)) throw new SpaceError("环境不可用或已在运行任务");
      if (this.pool.pending(id) || this.pool.watchesTab(id,tabId)) throw new SpaceError("用量标签正在使用");
      if (!p.running && !launch) throw new SpaceError("所选环境未打开，请先打开环境");
      return p;
    });
    return batch.map(p => {
      const view: SpaceView = { id: crypto.randomUUID(), profileId: p.id, name: p.name, origin: url?.origin ?? "", existingTab,
        headless: !p.running, status: "starting", updatedAt: Date.now(), interval };
      view.provider=provider;
      view.owner=ownerLabel(owner);
      view.acquiredAt=Date.now();
      const task: Task = { view, owner, lastUse: Date.now() };
      this.tasks.set(view.id, task);
      this.ensureTimer();
      task.work = this.setup(task, url, launch, tabId as string | undefined);
      return { ...view };
    });
  }

  private async setup(task: Task, url: URL | undefined, launch: boolean, tabId?: string) {
    const v = task.view;
    try {
      task.lease = await this.options.acquire(v.profileId, launch);
      if (task.closing) return;
      v.headless = task.lease.headless;
      this.check(task);
      if (v.existingTab) {
        const attached = await (this.options.attach ?? BackgroundPage.attach)(task.lease.ws, tabId!);
        task.page = attached.page;
        v.origin = attached.origin;
      } else {
        task.page = await (this.options.page ?? BackgroundPage.create)(task.lease.ws, v.headless, url!.origin);
        if (task.closing) return;
        await task.page.navigate(url!.href);
      }
      if (task.closing) return;
      await this.perform(task, { kind: "read" });
    } catch (error) {
      if (!task.closing) {
        v.status = "failed";
        v.error = explain(error);
        if (!task.page) {
          const lease = task.lease;
          try {
            await lease?.release();
            task.lease = undefined;
          } catch (releaseError) {
            v.cleanupPending = true;
            v.error = explain(releaseError);
          }
        }
      }
    }
  }

  private check(task: Task) {
    if (!task.lease || !this.options.current(task.view.profileId, task.lease.ws, task.lease.generation))
      throw new SpaceError("环境已关闭或重启，请停止旧任务");
  }

  private async perform(task: Task, action: SpaceAction) {
    const v = task.view;
    let attempted = false;
    try {
      this.check(task);
      attempted = true;
      const result = await task.page!.perform(action);
      if (action.kind === "click") v.lastClick = "executed";
      if (v.status === "stopping") return;
      task.result = result ?? undefined;
      v.title = result?.title ?? v.title;
      v.error = undefined;
      if (v.status !== "paused") v.status = "ready";
    } catch (error) {
      if (action.kind === "click") {
        v.lastClick = !attempted || error instanceof BeforeClickError ? "not_executed" : "unknown";
      }
      const message = v.lastClick === "unknown" && action.kind === "click"
        ? "点击结果不明，请检查页面，不要重复提交" : explain(error);
      if (v.status !== "stopping") {
        task.result = undefined;
        v.status = "paused";
        v.error = message;
      }
      return { message, outcome:v.lastClick };
    } finally { v.updatedAt = Date.now(); }
  }

  private run(task: Task, action: SpaceAction) {
    if (task.view.status !== "ready" || !task.page) throw new SpaceError("请等待任务就绪或在工作台继续");
    if (action.kind !== "read" && (!action.ref || !task.result?.controls.some(c => c.ref === action.ref)))
      throw new SpaceError("请先读取当前任务的元素");
    if (action.kind === "fill" && (typeof action.text !== "string" || action.text.length > 20000))
      throw new SpaceError("请提供不超过 20000 字的文本");
    task.view.status = "working";
    return task.work = this.perform(task, action);
  }

  private stop(task: Task, keep = false) {
    if (task.closing) return task.closing;
    const v = task.view;
    v.status = "stopping";
    return task.closing = (async () => {
      await task.work;
      await this.pool.pending(v.profileId);
      if (keep && task.page) {
        try {
          this.check(task);
          await task.page.reveal();
        } catch (error) {
          // No disposal has run yet. Keep the live session available for handoff.
          v.status = "paused";
          v.error = explain(error);
          v.updatedAt = Date.now();
          task.closing = undefined;
          throw new SpaceError(v.error);
        }
      }
      try {
        if (task.page) {
          const changed = !task.lease || !this.options.current(v.profileId,task.lease.ws,task.lease.generation);
          const detach = keep || !!v.existingTab || changed || !!task.lease?.owned;
          const disposition = await task.page.dispose(detach, v.cleanupPending && !detach ? task.lease?.ws : undefined);
          task.disposition = changed ? "changed" : disposition || (detach ? "detached" : "closed");
          task.page = undefined;
        }
        const released = await task.lease?.release();
        if (released === "changed") task.disposition = "changed";
        else if (task.lease?.owned && task.disposition !== "changed") task.disposition = "closed";
        this.tasks.delete(v.id);
      } catch (error) {
        v.error = explain(error);
        v.status = "failed";
        v.cleanupPending = true;
        v.updatedAt = Date.now();
        task.result = undefined;
        task.closing = undefined;
        throw new SpaceError(v.error);
      }
    })();
  }

  private async waitForChange(task: Task, params: Record<string, unknown>) {
    const mode = params.mode ?? "reply";
    const timeout = params.timeoutMs ?? 12000;
    if ((mode !== "page" && mode !== "reply") || typeof params.after !== "string" ||
        !/^[0-9a-f]{64}$/.test(params.after) || !Number.isInteger(timeout) || typeof timeout !== "number" ||
        timeout < 1000 || timeout > 30000) throw new SpaceError("请提供读取时的版本和 1–30 秒的等待时间");
    const v = task.view;
    if (v.status !== "ready" || !task.page) throw new SpaceError("请先等待标签就绪");
    v.status = "working";
    let stable = false;
    let missingSignal = false;
    task.work = (async () => {
      let previous = "", since = 0;
      const deadline = Date.now() + timeout;
      try {
        while (v.status === "working" && Date.now() < deadline) {
          this.check(task);
          const result = await task.page!.perform({ kind:"read" });
          if (v.status !== "working" || !result) break;
          task.result = result;
          v.title = result.title;
          const version = revisions(result)![mode];
          missingSignal = mode === "reply" && version !== params.after && !!result.reply?.text &&
            !result.reply.streaming && result.reply.completed !== true;
          if (version === params.after || (mode === "reply" && (!result.reply?.text || result.reply.streaming || missingSignal))) {
            previous = "";
          } else if (previous !== version) {
            previous = version;
            since = Date.now();
          } else if (Date.now() - since >= 1500) { stable = true; break; }
          await Bun.sleep(Math.max(0,Math.min(500,deadline-Date.now())));
        }
      } catch (error) {
        if (v.status === "working") { v.status = "paused"; v.error = explain(error); }
        task.result = undefined;
      } finally {
        if (v.status === "working") v.status = "ready";
        v.updatedAt = Date.now();
      }
    })();
    await task.work;
    if (v.error) throw new SpaceError(v.error);
    return { task:{...v}, stable, versions:revisions(task.result),
      ...(mode === "reply" ? { completion:stable ? "confirmed" : missingSignal ? "unconfirmed" : "pending" } : {}),
      ...(stable ? {
      text:mode === "reply" ? task.result?.reply?.text : task.result?.text,
    } : {}) };
  }

  private async refreshUsage(id:string,force=false) {
    const task=[...this.tasks.values()].find(t=>t.view.profileId===id);
    if (task && task.view.status!=="ready") {
      if (force) throw new SpaceError("请在任务就绪后检查用量");
      return;
    }
    await this.pool.refresh(id,this.options.current,force);
  }

  async request(op: string, params: Record<string, unknown>, dashboard = false,
                caller:Owner={key:"local",kind:"client"}): Promise<unknown> {
    const owner:Owner=dashboard?{key:"dashboard",kind:"dashboard"}:caller;
    const visible=(t:Task)=>dashboard || t.owner.key===owner.key;
    // A shared stdio client may omit thread metadata. Without it, the task
    // handle is private to the original response and must never be rediscovered.
    const discoverable=(t:Task)=>dashboard || (owner.kind==="thread" && visible(t));
    if (this.closing) throw new SpaceError("工作空间已关闭");
    if (dashboard && op === "status") return { tasks:this.list() };
    if (op === "list") return { tasks:[...this.tasks.values()].filter(discoverable).map(t=>({...t.view})),
      profiles:this.options.profiles(), ...(dashboard ? {presets:this.presets()} : {}) };
    if (op === "pool") {
      const rows=this.options.profiles().map(p=>{
        const task=[...this.tasks.values()].find(t=>t.view.profileId===p.id);
        const status=this.pool.status(p.id);
        return {...p,...status,busy:!!task,checking:!!this.pool.pending(p.id),
          task:task && discoverable(task)?{id:task.view.id,owner:task.view.owner,status:task.view.status,
            acquiredAt:task.view.acquiredAt,lastUse:task.lastUse,cleanupPending:task.view.cleanupPending}:undefined};
      });
      return {rows:dashboard?rows:rows.filter(r=>r.provider),queue:this.pool.waiting(dashboard?undefined:owner)};
    }
    if (dashboard && (op==="pool_config" || op==="pool_watch" || op==="pool_refresh")) {
      const profile=this.options.profiles().find(p=>p.id===params.profileId);
      if (!profile) throw new SpaceError("环境不存在");
      const id=profile.id;
      if (op==="pool_config") {
        if (this.busy(id) && this.pool.status(id)?.provider!==params.provider)
          throw new SpaceError("请先释放环境再更换平台");
        this.pool.configure(id,params.provider,params.paused===true);
      } else if (op==="pool_watch") {
        if (params.tabId===null) this.pool.unwatch(id);
        else {
          if (!profile.running || typeof params.tabId!=="string" || this.busy(id))
            throw new SpaceError("请在空闲且已打开的环境中选取用量标签");
          const lease=await this.options.acquire(id,false);
          try {
            const tabs=await (this.options.tabs ?? listTabs)(lease.ws);
            if (!this.options.current(id,lease.ws,lease.generation) || this.busy(id) ||
                !tabs.some(t=>t.tabId===params.tabId && t.origin===new URL(platforms.gemini.url).origin))
              throw new SpaceError("请选择当前环境中的 Gemini 用量标签");
            this.pool.watch(id,params.tabId,lease.ws,lease.generation);
            this.ensureTimer();
          } finally { await lease.release(); }
          await this.refreshUsage(id,true);
        }
      } else await this.refreshUsage(id,true);
      return {ok:true};
    }
    if (op==="claim" || op==="cancel") {
      const p=platform(params.provider);
      if (op==="cancel") { this.pool.cancel(owner,p); return {cancelled:true}; }
      const id=params.profileId, excluded=params.excludeProfileId;
      if ((id!==undefined && (typeof id!=="string" || !id)) ||
          (excluded!==undefined && (typeof excluded!=="string" || !excluded)))
        throw new SpaceError("环境编号无效");
      if (!dashboard && owner.kind!=="thread" && (!id || params.wait===true))
        throw new SpaceError("客户端未提供线程标识，请手选环境并关闭排队");
      const own=[...this.tasks.values()].find(t=>t.owner.key===owner.key && t.view.provider===p && discoverable(t));
      if (own) {
        if ((id && own.view.profileId!==id) || own.view.profileId===excluded)
          throw new SpaceError("请先停止原任务再切换环境，勿重复提交");
        own.lastUse=Date.now();
        return {task:{...own.view},reused:true};
      }
      const candidates=this.options.profiles().filter(row=>row.running).map(row=>row.id);
      const pick=this.pool.select(owner,p,id,excluded,candidates,
        key=>this.tasks.size<8 && !this.busy(key) && !this.pool.pending(key), params.wait===true);
      if (!pick.id) {
        this.ensureTimer();
        return {queued:true,position:pick.position,until:pick.until};
      }
      const [task]=this.start({profileIds:[pick.id],url:platforms[p].url},false,owner,p);
      return {task,reused:false};
    }
    if (dashboard && (op === "save" || op === "forget")) return this.editPreset(op, params);
    if (op === "start") return { tasks: this.start(params,false,owner) };
    if (op === "tabs") {
      const p = this.options.profiles().find(p => p.id === params.profileId && p.running);
      if (!p) throw new SpaceError("请指定已打开的本地环境");
      const blocked=()=>[...this.tasks.values()].some(t=>t.view.profileId===p.id && !discoverable(t));
      if (blocked()) throw new SpaceError("环境已被其他会话占用");
      const lease = await this.options.acquire(p.id,false);
      try {
        const tabs = await (this.options.tabs ?? listTabs)(lease.ws);
        if (!this.options.current(p.id,lease.ws,lease.generation)) throw new SpaceError("环境已重启，请重新选择");
        if (blocked()) throw new SpaceError("环境已被其他会话占用");
        return { profileId:p.id,tabs:dashboard ? tabs : tabs.filter(t=>!this.pool.watchesTab(p.id,t.tabId)) };
      } finally { await lease.release(); }
    }
    if (op === "attach") return { tasks:this.start(params,true,owner) };
    const task = this.tasks.get(String(params.id));
    if (!task || !visible(task)) throw new SpaceError("任务不存在或已结束");
    const v = task.view;
    task.lastUse = Date.now();
    if (["read","fill","click","wait"].includes(op) && this.pool.pending(v.profileId)) {
      await this.pool.pending(v.profileId);
      if (task.closing || !this.tasks.has(v.id)) throw new SpaceError("任务已结束");
    }
    if (op === "dismissCleanup" && dashboard && v.cleanupPending && !task.closing) {
      this.tasks.delete(v.id);
      return { dismissed:true };
    }
    if (v.cleanupPending && op !== "stop" && op !== "inspect")
      throw new SpaceError("任务已停止，请检查待清理的资源");
    if (op === "wait") {
      return this.waitForChange(task,params);
    }
    if (op === "stop") {
      try { await this.stop(task); } catch (e) { throw new SpaceError(explain(e)); }
      return { stopped: true, disposition:task.disposition };
    }
    if (op === "pause" && (v.status === "ready" || v.status === "working")) {
      v.status = "paused";
      await task.work;
    } else if (op === "takeover" && dashboard && !v.headless && task.page && !task.closing &&
               (v.status === "ready" || v.status === "paused" || v.status === "failed")) {
      await this.stop(task, true);
      return { released: true };
    } else if (op === "resume" && dashboard && v.status === "paused" && task.page) {
      await task.work;
      if (task.closing || v.status !== "paused") throw new SpaceError("任务状态已改变");
      v.status = "ready";
      await this.run(task, { kind: "read" });
    } else if (op === "read" || op === "fill" || op === "click") {
      const mode = op === "click" ? params.waitFor : undefined;
      if (mode !== undefined && mode !== "reply" && mode !== "page")
        throw new SpaceError("等待类型无效，未执行点击");
      const after = mode ? revisions(task.result)?.[mode] : undefined;
      const failure = await this.run(task, { kind: op, ref: params.ref as string, text: op === "fill" ? params.text as string : undefined });
      if (failure && op === "click") {
        return { task:{...v}, outcome:failure.outcome, stable:false, after, notice:failure.message,
          ...(failure.outcome === "not_executed" ? { clicked:false } : {}) };
      }
      if (failure) throw new SpaceError(failure.message);
      if (v.error) throw new SpaceError(v.error);
      const receipt = { clicked:true, outcome:"executed", after };
      if (mode && after) {
        if (v.status !== "ready") return { task:{...v}, ...receipt, stable:false };
        try {
          return { ...(await this.waitForChange(task,{mode,after})), ...receipt };
        } catch {
          return { task:{...v}, ...receipt, stable:false, notice:"点击已执行，未确认结果。请先检查页面，不要重复提交" };
        }
      }
      if (op === "click") return { task:{...v}, ...receipt };
    } else if (op !== "inspect") throw new SpaceError("当前状态不支持该操作");
    return { task: { ...v }, snapshot: task.result, versions:revisions(task.result) };
  }

  tick(now = Date.now()) {
    this.pool.expire(now);
    if (!this.tasks.size && !this.pool.needsTimer()) {
      clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    for (const t of this.tasks.values()) {
      if (t.view.cleanupPending) continue;
      if (now - t.lastUse >= 30 * 60_000) { void this.stop(t).catch(() => {}); continue; }
      const v = t.view;
      if (!this.pool.pending(v.profileId) && v.interval && v.status === "ready" && now - v.updatedAt >= v.interval * 60_000)
        void this.run(t, { kind: "read" });
    }
    for (const id of this.pool.watched()) void this.refreshUsage(id).catch(()=>{});
  }

  async shutdown() {
    this.closing = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.pool.watched()].map(id=>this.pool.pending(id)));
    await Promise.allSettled([...this.tasks.values()].filter(t => !t.view.cleanupPending).map(t => this.stop(t)));
  }
}
