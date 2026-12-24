import { useEffect, useRef, useState } from "react";
import type { SpaceView, SpacePreset } from "../spaces.ts";
import type { SpaceSnapshot, TabChoice } from "../space-page.ts";
import { spaceRequest } from "./api.ts";
import { useConfirm } from "./confirm.tsx";
import "./spaces.css";

type Roster = { tasks: SpaceView[]; profiles: { id: string; name: string; running: boolean }[]; presets: SpacePreset[] };
const labels = {
  starting: ["正在打开","Opening"], ready: ["就绪","Ready"], working: ["执行中","Working"],
  paused: ["已暂停","Paused"], stopping: ["停止中","Stopping"], failed: ["需处理","Failed"],
};

export function TabControls({ initial, zh, onScripts, onHide }: {
  initial: string[]; zh: boolean; onScripts: () => void; onHide: () => void;
}) {
  const [tasks,setTasks] = useState<SpaceView[]>([]);
  const [expanded,setExpanded] = useState(false);
  useEffect(() => {
    if (initial.length) setExpanded(true);
  },[initial]);
  useEffect(() => {
    if (expanded) return;
    let active = true;
    const poll = async () => {
      if (document.hidden) return;
      try {
        const result = await spaceRequest<{tasks:SpaceView[]}>("status");
        if (active) setTasks(result.tasks);
      } catch { /* The desktop service may be restarting. */ }
    };
    void poll();
    const timer = setInterval(poll,3500);
    return () => { active=false; clearInterval(timer); };
  },[expanded]);
  if (!expanded) return tasks.length ? <div className="toolbar syncbar">
    <strong>{zh ? "AI 控制" : "AI controls"} · {tasks.length}</strong>
    <span className="ai-summary">{tasks.map(t => t.name+" · "+labels[t.status][zh ? 0 : 1]).join("　")}</span>
    <button type="button" className="btn" onClick={()=>setExpanded(true)}>{zh ? "管理" : "Manage"}</button>
  </div> : null;
  return <ControlPanel key={initial.join(",")} initial={initial} zh={zh} onScripts={onScripts}
    close={current => { setTasks(current); setExpanded(false); onHide(); }} />;
}

function ControlPanel({initial,zh,onScripts,close}:{
  initial:string[]; zh:boolean; onScripts:()=>void; close:(tasks:SpaceView[])=>void;
}) {
  const tr = (cn:string, en:string) => zh ? cn : en;
  const confirm = useConfirm();
  const [notice,setNotice] = useState("");
  const [data, setData] = useState<Roster>({ tasks:[], profiles:[], presets:[] });
  const [chosen, setChosen] = useState([...initial]);
  const [tabs,setTabs] = useState<{profileId:string;tabs:TabChoice[]}>();
  const [url, setUrl] = useState("");
  const [allowLaunch, setLaunch] = useState(false);
  const [interval, setIntervalMinutes] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error,setError] = useState("");
  const [offline,setOffline] = useState("");
  const [detail, setDetail] = useState<{task:SpaceView; snapshot?: SpaceSnapshot}>();
  const sequence = useRef(0);

  async function refresh() {
    const request = ++sequence.current;
    try {
      const response = await spaceRequest<Roster>("list");
      if (request === sequence.current) {
        setData(response);
        setOffline("");
      }
    } catch(e) { if (request === sequence.current) setOffline(String(e)); }
  }
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 2500);
    return () => { clearInterval(timer); sequence.current++; };
  }, []);
  async function act(op:string, input: Record<string,unknown>) {
    if (op === "dismissCleanup" && !await confirm({
      title:tr("移除待清理记录","Dismiss cleanup record"),
      message:tr("不会关闭网页或浏览器。请先检查并手动处理残留资源，移除后无法再通过此任务清理。","No tabs or browser will close. Check leftover resources first. This task cannot be retried after removal."),
      confirmLabel:tr("移除记录","Dismiss"), danger:true,
    })) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (op === "tabs") {
        setTabs(undefined);
        setTabs(await spaceRequest<{profileId:string;tabs:TabChoice[]}>(op,input));
        return;
      }
      const result = await spaceRequest<{task:SpaceView; snapshot?:SpaceSnapshot; disposition?:string}>(op,input);
      if (op === "stop" && result.disposition && result.disposition !== "closed")
        setNotice(result.disposition === "changed" ? tr("环境或页面已变化，未关闭新实例。","The target changed. The new instance was left alone.") :
          tr("已断开控制，原标签已保留。","Disconnected. The tab was kept open."));
      if (op === "attach") setTabs(undefined);
      if (op === "start") { setChosen([]); setLaunch(false); }
      if (op === "inspect" || op === "read") setDetail(result);
      else if (detail?.task.id === input.id) setDetail(undefined);
    } catch(e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { await refresh(); setBusy(false); }
  }
  const used = new Set(data.tasks.map(task => task.profileId));
  const selected = data.profiles.filter(p => chosen.includes(p.id) && !used.has(p.id));
  const payload = { url, interval, profileIds: selected.map(p => p.id) };
  const needLaunch = selected.some(p => !p.running);
  const valid = !!url.trim() && !!selected.length && selected.length + used.size <= 8 && !offline && !busy;
  const periods = [0,1,5,15];
  return <div className="spaces-body">
    <header className="ai-title"><h2>{tr("AI 控制","AI controls")}</h2>
      <button type="button" className="btn ghost" onClick={()=>close(data.tasks)}>{tr("收起","Collapse")}</button></header>
    {initial.length > 0 && <section className="ai-attach">
      <p>{tr("Codex 可直接连接已打开的网页。也可在这里指定标签，停止后保留原页。","Codex can connect directly. Choose an open tab here to pin it. Stopping keeps it open.")}</p>
      {data.profiles.filter(p=>initial.includes(p.id) && !used.has(p.id)).map(p=>
        <div key={p.id}>
          <div className="spaces-row"><strong>{p.name}</strong>
            {p.running ? <button type="button" disabled={busy} className="btn" onClick={()=>void act("tabs",{profileId:p.id})}>
              {tr("选择标签","Choose tab")}</button> : <small>{tr("请先打开环境，或使用下方后台模式","Open the profile first or use background mode")}</small>}
          </div>
          {tabs?.profileId === p.id && (!tabs.tabs.length ? <small>{tr("还没有可连接的网页","No web tabs")}</small> :
            tabs.tabs.map(t=><button className="ai-tab-choice" key={t.tabId} disabled={busy} type="button"
              onClick={()=>void act("attach",{profileId:p.id,tabId:t.tabId})}>
              <span>{t.title || t.origin}</span><small>{t.origin}</small><b>{tr("连接","Attach")}</b>
            </button>))}
        </div>)}
      {!!data.profiles.length && initial.some(id=>!data.profiles.some(p=>p.id===id)) &&
        <p>{tr("部分所选环境不支持 AI 控制。仅支持本地 AliasMode Chromium。","Some profiles are unsupported. Local AliasMode Chromium only.")}</p>}
    </section>}
    <details className="ai-background"><summary>{tr("新建后台标签、模板与定时读取","New background tabs, templates and scheduled reads")}</summary>
    <section className="spaces-create">
      <header><h2>{tr("新建后台任务","New background task")}</h2>
        <button className="btn ghost" onClick={onScripts}>{tr("脚本与计划","Scripts & schedules")} ↗</button></header>
      <p>{tr("每个环境打开一个专属标签，沿用该环境的登录状态。Codex 可以通过 MCP 操作这些页面。","Each task opens its own tab with the profile’s login. Codex can work on these tabs via MCP.")}</p>
      {data.presets.length > 0 && <div className="spaces-saved">{data.presets.map(p =>
        <span key={p.id}><button title={p.url} onClick={() => {
          setChosen(p.profileIds); setUrl(p.url); setIntervalMinutes(p.interval); setLaunch(false);
        }}>{new URL(p.url).hostname} · {p.profileIds.length}</button>
        <button disabled={busy} aria-label={tr("移除模板","Remove preset")} onClick={() => void act("forget",{id:p.id})}>×</button></span>)}</div>}
      <div className="spaces-fields">
        <label>{tr("目标网页","Page URL")}<input className="input" type="url" placeholder="https://gemini.google.com/app" value={url} onChange={e=>setUrl(e.target.value)} /></label>
        <label>{tr("读取页面内容","Read page")}<select className="select" value={interval} onChange={e=>setIntervalMinutes(Number(e.target.value))}>
          {periods.map(n=><option key={n} value={n}>{n ? tr("每 "+n+" 分钟","Every "+n+" min") : tr("打开时读取一次","Once on open")}</option>)}
        </select></label>
      </div>
      <div className="spaces-sub">{tr("选择环境","Choose profiles")} · {selected.length} / 8</div>
      <div className="spaces-profiles">{data.profiles.map(p =>
        <label key={p.id} title={p.name+" · "+p.id}>
          <input type="checkbox" disabled={used.has(p.id)} checked={chosen.includes(p.id) && !used.has(p.id)} onChange={e=>setChosen(e.target.checked ? [...chosen,p.id] : chosen.filter(id=>id!==p.id))} />
          <span>{p.name}</span><small>{used.has(p.id) ? tr("占用中","Busy") : p.running ? tr("已打开","Open") : tr("未打开","Closed")}</small>
        </label>)}
        {!data.profiles.length && !offline && <p>{tr("仅支持本地 AliasMode Chromium 环境。","Local AliasMode Chromium profiles only.")}</p>}
      </div>
      <div className="spaces-actions">
        <label><input type="checkbox" checked={allowLaunch} onChange={e=>setLaunch(e.target.checked)} />{tr("允许无界面启动未打开的环境","Allow closed profiles to start headless")}</label>
        <button type="button" className="btn" disabled={!valid} onClick={()=>void act("save",payload)}>{tr("保存为模板","Save preset")}</button>
        <button type="button" className="btn primary" disabled={!valid || (needLaunch && !allowLaunch)} onClick={()=>void act("start",{...payload,allowLaunch})}>{tr("后台运行","Start")} · {selected.length}</button>
      </div>
      {needLaunch && <p>{tr("无界面任务无法切换到前台。如需人工接管，请先正常打开环境。","Open profiles normally first if you need a visible handoff. Headless tasks have no window.")}</p>}
    </section>
    </details>
    {(error || offline) && <div role="alert" className="modal-err">{offline || error}</div>}
    {notice && <p role="status">{notice}</p>}
    <section className="spaces-tasks">
      <header><h2>{tr("任务中心","Tasks")} <small>{data.tasks.length}</small></h2><button className="btn ghost" disabled={busy} onClick={()=>void refresh()}>{tr("刷新","Refresh")}</button></header>
      {!data.tasks.length && <div className="spaces-empty"><strong>{tr("暂无后台任务","No tasks running")}</strong>
        <p>{tr("在这里查看结果、暂停任务，或接管浏览器标签。","Results and controls appear here when you start a task.")}</p></div>}
      {data.tasks.map(task => {
        const {status, id} = task;
        const available = status === "ready" || status === "paused";
        const action = (op:string, label:string) => <button className="btn" disabled={busy} onClick={()=>void act(op,{id})}>{label}</button>;
        return <article key={id}>
          <div className="spaces-row">
            <div className="spaces-name"><strong title={task.profileId}>{task.name}</strong><small title={task.origin}>{task.origin}</small></div>
            <div className="spaces-info"><span className={"spaces-state "+status}>{labels[status][zh ? 0 : 1]}</span>
              <small>{task.existingTab ? tr("已有标签","Existing tab") : task.headless ? tr("无界面","Headless") : tr("后台标签","Tab")} · {new Date(task.updatedAt).toLocaleTimeString()} {task.interval ? " · "+task.interval+" min" : ""}</small></div>
            <div className="spaces-tools">
              {available && (detail?.task.id === id ? <button className="btn" onClick={()=>setDetail(undefined)}>{tr("收起","Hide")}</button> : action("inspect",tr("查看","View")))}
              {status === "ready" && action("read",tr("读取","Read"))}
              {(status==="ready" || status==="working") && action("pause",tr("暂停","Pause"))}
              {status==="paused" && action("resume",tr("继续","Resume"))}
              {!task.headless && available && action("takeover",tr("接管","Take over"))}
              {status!=="stopping" && (task.cleanupPending ? <>
                {action("stop",tr("重试清理","Retry cleanup"))}
                {action("dismissCleanup",tr("移除记录","Dismiss"))}
              </> : action("stop",task.existingTab ? tr("断开","Detach") : tr("停止","Stop")))}
            </div>
          </div>
          {task.error && <p className="spaces-error">{task.cleanupPending && tr("清理未确认 · ","Cleanup unconfirmed · ")}{task.error}</p>}
          {detail?.task.id === id && <details open className="spaces-preview"><summary>{detail.snapshot?.title || task.origin} · {new Date(detail.task.updatedAt).toLocaleTimeString()}</summary>
            <pre>{detail.snapshot?.text || tr("暂无快照，请重新读取。","No snapshot. Read the page again.")}</pre></details>}
        </article>;
      })}
    </section>
    <p className="spaces-note">{tr("断开会保留已有标签。停止后台任务会关闭它新建的后台页。暂停会等待当前一步结束。30 分钟无人操作后自动结束，定时读取不续期。","Detach keeps existing tabs. Stop closes newly created background pages. Pause waits for the current step. Tasks expire after 30 minutes without interaction.")}</p>
  </div>;
}
