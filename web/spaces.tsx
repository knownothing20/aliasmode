import { useEffect, useRef, useState } from "react";
import type { SpaceView, SpacePreset } from "../spaces.ts";
import type { SpaceSnapshot } from "../space-page.ts";
import { spaceRequest } from "./api.ts";
import "./spaces.css";

type Roster = { tasks: SpaceView[]; profiles: { id: string; name: string; running: boolean }[]; presets: SpacePreset[] };
const labels = {
  starting: ["正在打开","Opening"], ready: ["就绪","Ready"], working: ["执行中","Working"],
  paused: ["已暂停","Paused"], stopping: ["停止中","Stopping"], failed: ["需处理","Failed"],
};

export function SpacesPage({ initial, zh, onScripts }: { initial: Set<string>; zh: boolean; onScripts: () => void }) {
  const tr = (cn:string, en:string) => zh ? cn : en;
  const [data, setData] = useState<Roster>({ tasks:[], profiles:[], presets:[] });
  const [chosen, setChosen] = useState([...initial]);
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
    setBusy(true);
    setError("");
    try {
      const result = await spaceRequest<{task:SpaceView; snapshot?:SpaceSnapshot}>(op,input);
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
  return <div className="workspace"><div className="spaces-body">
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
    {(error || offline) && <div role="alert" className="modal-err">{offline || error}</div>}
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
              <small>{task.headless ? tr("无界面","Headless") : tr("后台标签","Tab")} · {new Date(task.updatedAt).toLocaleTimeString()} {task.interval ? " · "+task.interval+" min" : ""}</small></div>
            <div className="spaces-tools">
              {available && (detail?.task.id === id ? <button className="btn" onClick={()=>setDetail(undefined)}>{tr("收起","Hide")}</button> : action("inspect",tr("查看","View")))}
              {status === "ready" && action("read",tr("读取","Read"))}
              {(status==="ready" || status==="working") && action("pause",tr("暂停","Pause"))}
              {status==="paused" && action("resume",tr("继续","Resume"))}
              {!task.headless && (available || status==="failed") && action("takeover",tr("接管","Take over"))}
              {status!=="stopping" && action("stop",tr("停止","Stop"))}
            </div>
          </div>
          {task.error && <p className="spaces-error">{task.error}</p>}
          {detail?.task.id === id && <details open className="spaces-preview"><summary>{detail.snapshot?.title || task.origin} · {new Date(detail.task.updatedAt).toLocaleTimeString()}</summary>
            <pre>{detail.snapshot?.text || tr("暂无快照，请重新读取。","No snapshot. Read the page again.")}</pre></details>}
        </article>;
      })}
    </section>
    <p className="spaces-note">{tr("暂停会等待当前一步结束。接管会把标签交给你并结束自动化。停止会关闭后台任务页，保留前台标签。30 分钟无人操作后自动回收，定时读取不会延长时间。","Pause waits for the current step. Taking over preserves the tab and ends automation. Stop closes the background task page and keeps visible tabs. Tasks expire after 30 minutes of inactivity, including scheduled reads.")}</p>
  </div></div>;
}
