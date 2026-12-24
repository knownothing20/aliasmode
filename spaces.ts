import { AgentControlSession, AGENT_CONTROL_PROTOCOL, type AgentControlDeps } from "./agent-control.ts";
import { BackgroundPage, SpaceError, spaceUrl, type SpaceAction, type SpacePage, type SpaceSnapshot } from "./space-page.ts";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type SpacePreset = { id: string; profileIds: string[]; url: string; interval: number };

export type SpaceView = {
  id: string; profileId: string; name: string; origin: string; headless: boolean;
  status: "starting" | "ready" | "working" | "paused" | "stopping" | "failed";
  interval: number; updatedAt: number; title?: string; error?: string;
};
type Lease = { ws: string; headless: boolean; release(): Promise<void> };
type Options = {
  presetsPath?: string;
  profiles(): { id: string; name: string; running: boolean }[];
  acquire(id: string, allowLaunch: boolean): Promise<Lease>;
  current(id: string, ws: string): boolean;
  page?: typeof BackgroundPage.create | ((ws: string, headless: boolean, origin: string) => Promise<SpacePage>);
};
type Task = {
  view: SpaceView; page?: SpacePage; lease?: Lease; result?: SpaceSnapshot;
  work?: Promise<void>; lastUse: number; closing?: Promise<void>;
};

export function desktopSpaces(deps: AgentControlDeps, root: string) {
  return new Spaces({
    presetsPath: join(root, "space-presets.json"),
    profiles: () => {
      const temporary = new Set(deps.store.listAgentTemporary());
      return deps.store.listProfiles().filter(p => !temporary.has(p.id) && p.engine !== "firefox" && p.chromiumRuntime === "aliasmode")
        .map(p => ({ id: p.id, name: p.name, running: !!deps.store.getLaunch(p.id) }));
    },
    current: (id, ws) => deps.store.getLaunch(id)?.ws === ws,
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
        return { ws: info.ws, headless: !!info.headless, async release() {
          await session.disconnect();
          if (info.ownedByConnection && deps.store.getLaunch(profileId)?.ws === info.ws)
            throw new SpaceError("任务已停止，未确认无界面浏览器已退出，请检查环境状态");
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

export class Spaces {
  private tasks = new Map<string, Task>();
  private closing = false;
  private timer: ReturnType<typeof setInterval>;
  constructor(private options: Options) {
    this.timer = setInterval(() => this.tick(), 5000);
    this.timer.unref?.();
  }

  busy(id: string) { return [...this.tasks.values()].some(t => t.view.profileId === id); }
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

  private start(params: Record<string, unknown>) {
    const ids = params.profileIds;
    const url = spaceUrl(params.url);
    const interval = params.interval ?? 0;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 8 || new Set(ids).size !== ids.length ||
        ids.some(id => typeof id !== "string") || this.tasks.size + ids.length > 8 ||
        typeof interval !== "number" || ![0,1,5,15].includes(interval))
      throw new SpaceError("最多同时运行 8 个不同的环境，请检查读取周期");
    const profiles = this.options.profiles();
    const batch = ids.map(id => {
      const p = profiles.find(p => p.id === id);
      if (!p || this.busy(id)) throw new SpaceError("环境不可用或已在运行任务");
      if (!p.running && params.allowLaunch !== true) throw new SpaceError("所选环境未打开，请先打开或允许无界面启动");
      return p;
    });
    return batch.map(p => {
      const view: SpaceView = { id: crypto.randomUUID(), profileId: p.id, name: p.name, origin: url.origin,
        headless: !p.running, status: "starting", updatedAt: Date.now(), interval };
      const task: Task = { view, lastUse: Date.now() };
      this.tasks.set(view.id, task);
      task.work = this.setup(task, url, params.allowLaunch === true);
      return { ...view };
    });
  }

  private async setup(task: Task, url: URL, launch: boolean) {
    const v = task.view;
    try {
      task.lease = await this.options.acquire(v.profileId, launch);
      if (task.closing) return;
      v.headless = task.lease.headless;
      this.check(task);
      task.page = await (this.options.page ?? BackgroundPage.create)(task.lease.ws, v.headless, url.origin);
      if (task.closing) return;
      await task.page.navigate(url.href);
      if (task.closing) return;
      await this.perform(task, { kind: "read" });
    } catch (error) {
      if (!task.closing) {
        v.status = "failed";
        v.error = explain(error);
        if (!task.page) {
          const lease = task.lease;
          task.lease = undefined;
          await lease?.release().catch(() => {});
        }
      }
    }
  }

  private check(task: Task) {
    if (!task.lease || !this.options.current(task.view.profileId, task.lease.ws))
      throw new SpaceError("环境已关闭或重启，请停止旧任务");
  }

  private async perform(task: Task, action: SpaceAction) {
    const v = task.view;
    try {
      this.check(task);
      const result = await task.page!.perform(action);
      if (v.status === "stopping") return;
      task.result = result ?? undefined;
      v.title = result?.title ?? v.title;
      v.error = undefined;
      if (v.status !== "paused") v.status = "ready";
    } catch (error) {
      if (v.status !== "stopping") {
        task.result = undefined;
        v.status = "paused";
        v.error = explain(error);
      }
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
    task.view.status = "stopping";
    return task.closing = (async () => {
      await task.work;
      try {
        if (task.page) {
          try {
            if (keep) {
              this.check(task);
              await task.page.reveal();
            }
          } finally { await task.page.dispose(keep); }
        }
      } finally {
        try { await task.lease?.release(); }
        finally { this.tasks.delete(task.view.id); }
      }
    })();
  }

  async request(op: string, params: Record<string, unknown>, dashboard = false): Promise<unknown> {
    if (this.closing) throw new SpaceError("工作空间已关闭");
    if (op === "list") return { tasks: this.list(), profiles: this.options.profiles(), ...(dashboard ? {presets:this.presets()} : {}) };
    if (dashboard && (op === "save" || op === "forget")) return this.editPreset(op, params);
    if (op === "start") return { tasks: this.start(params) };
    const task = this.tasks.get(String(params.id));
    if (!task) throw new SpaceError("任务不存在或已结束");
    const v = task.view;
    task.lastUse = Date.now();
    if (op === "stop") {
      try { await this.stop(task); } catch (e) { throw new SpaceError(explain(e)); }
      return { stopped: true };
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
      await this.run(task, { kind: op, ref: params.ref as string, text: op === "fill" ? params.text as string : undefined });
      if (v.error) throw new SpaceError(v.error);
    } else if (op !== "inspect") throw new SpaceError("当前状态不支持该操作");
    return { task: { ...v }, snapshot: task.result };
  }

  tick(now = Date.now()) {
    for (const t of this.tasks.values()) {
      if (now - t.lastUse >= 30 * 60_000) { void this.stop(t).catch(() => {}); continue; }
      const v = t.view;
      if (v.interval && v.status === "ready" && now - v.updatedAt >= v.interval * 60_000)
        void this.run(t, { kind: "read" });
    }
  }

  async shutdown() {
    this.closing = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.tasks.values()].map(t => this.stop(t)));
  }
}
