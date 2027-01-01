import {useEffect,useRef,useState} from "react";
import {createPortal} from "react-dom";
import {platforms,providerIds,type Platform} from "../ai-platforms.ts";
import type {PoolStatus} from "../ai-pool.ts";
import type {TabChoice} from "../space-page.ts";
import {spaceRequest} from "./api.ts";
import {useTranslation} from "./i18n.tsx";
import "./ai-pool.css";

type Row=Partial<PoolStatus>&{
  id:string;name:string;running:boolean;busy:boolean;checking:boolean;
  task?:{id:string;owner:string;status:string;lastUse:number;acquiredAt:number;cleanupPending?:boolean}
};
type Overview={rows:Row[];queue:{owner:string;provider:Platform;position:number;until:number}[]};
function time(ms:number) {return new Date(ms).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});}
function available(r:Row) {
  return r.provider && r.running && !r.busy && !r.paused && !r.checking && r.usage?.state!=="limited";
}
export function PoolButton() {
  const {t}=useTranslation();
  const [open,setOpen]=useState(false);
  return <>
    <button type="button" className="btn pool-trigger" onClick={()=>setOpen(true)}>
      <span aria-hidden="true">◈</span>{t("AI pool")}
    </button>
    {open && createPortal(<PoolDialog close={()=>setOpen(false)}/>,document.body)}
  </>;
}
function PoolDialog({close}:{close:()=>void}) {
  const {t}=useTranslation();
  const ref=useRef<HTMLDialogElement>(null);
  const seq=useRef(0);
  const [data,setData]=useState<Overview>({rows:[],queue:[]});
  const [filter,setFilter]=useState("");
  const [picker,setPicker]=useState<{id:string;tabs:TabChoice[]}>();
  const [error,setError]=useState("");
  const [offline,setOffline]=useState("");
  const [pending,setPending]=useState(false);
  const [release,setRelease]=useState("");
  async function refresh(){
    const n=++seq.current;
    try {
      const res=await spaceRequest<Overview>("pool");
      if(n===seq.current) {setData(res);setOffline("");}
    }catch(e){if(n===seq.current)setOffline(String(e));}
  }
  useEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    void refresh();
    const timer=setInterval(()=>{if (!document.hidden) void refresh();},3500);
    return ()=>{seq.current++;clearInterval(timer);dialog.close();};
  },[]);
  async function act(op:string,row:Row,input:Record<string,unknown>={}){
    setPending(true);setError("");setPicker(undefined);setRelease("");
    try{
      if(op==="tabs"){
        const result=await spaceRequest<{tabs:TabChoice[]}>("tabs",{profileId:row.id});
        const origin=new URL(platforms.gemini.url).origin;
        setPicker({id:row.id,tabs:result.tabs.filter(tab=>tab.origin===origin)});
      }else await spaceRequest(op,{profileId:row.id,...input});
    }catch(e){setError(String(e));}
    finally {await refresh();setPending(false);}
  }
  const rows=data.rows.filter(r=>!filter||r.provider===filter);
  const disabled=!!offline||pending;
  function status(r:Row){
    if(r.task?.cleanupPending) return t("Cleanup pending");
    if(r.task?.status==="failed") return t("Check task");
    if(r.busy) return r.task?.status==="paused"?t("Task paused"):t("In use");
    if(!r.provider) return t("Not enrolled");
    if(r.paused) return t("Disabled");
    if(!r.running) return t("Closed");
    if(r.usage?.state==="limited")return t("Limited");
    return r.checking?t("Checking"):t("Available");
  }
  return <dialog ref={ref} className="pool-dialog" aria-labelledby="pool-heading" onCancel={close}>
    <header><div><h2 id="pool-heading">{t("AI pool")}</h2>
      <p>{t("Select a platform to enroll a signed-in profile. One caller at a time.")}</p></div>
      <button type="button" className="btn ghost" onClick={close} aria-label={t("Close")}>×</button></header>
    <div className="pool-filter">
      {["",...providerIds].map(key=><button key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>
        {key?platforms[key as Platform].name:t("All")} <small>{data.rows.filter(r=>!key||r.provider===key).length}</small></button>)}
      <span>{t("Free")} <b>{data.rows.filter(available).length}</b>　{t("Busy")} <b>{data.rows.filter(r=>r.busy).length}</b>　{t("Queued")} <b>{data.queue.length}</b></span>
    </div>
    {(error||offline)&&<p className="pool-alert" role="alert">{offline||error}</p>}
    <div className="pool-scroll">
      <table><thead><tr>{[t("Profile"),t("Platform"),t("State"),t("Caller"),t("Remaining"),t("Actions")].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.map(r=>{
        const u=r.usage, task=r.task;
        return <tr key={r.id}>
          <td><strong title={r.name}>{r.name}</strong><small>{r.id}</small></td>
          <td><select value={r.provider??""} disabled={disabled||r.busy} aria-label={r.name+" "+t("Platform")}
            onChange={e=>void act("pool_config",r,{provider:e.target.value||null})}>
            <option value="">{t("Not enrolled")}</option>
            {providerIds.map(p=><option key={p} value={p}>{platforms[p].name}</option>)}
          </select></td>
          <td><span className={"pool-state "+(r.busy?"busy":available(r)?"free":"")}>{status(r)}</span></td>
          <td>{task?<><strong>{task.owner}</strong><small>{t("Last active {time}",{time:time(task.lastUse)})}</small></>:"—"}</td>
          <td>{u?.windows?.length?u.windows.map(w=><div key={w.hours} className="pool-meter">
            {w.hours===5?"5h":t("Week")} <strong>{w.remaining}%</strong>
            <meter min="0" max="100" value={w.remaining}/></div>):
            u?.state==="foreground"?t("Switch back to chat"):u?.state==="limited"?t("Limited"):
            u?.state==="unreadable"?t("Unavailable"):t("Unknown")}
            {u?.reset&&<small>{t("Resets {time}",{time:u.reset})}</small>}
            {r.checkedAt&&<small>{t("Checked {time}",{time:time(r.checkedAt)})}</small>}</td>
          <td><div className="pool-actions">
            {task && (release===task.id?<><button disabled={disabled} className="pool-danger" onClick={()=>void act("stop",r,{id:task.id})}>{t("Confirm stop")}</button>
              <button onClick={()=>setRelease("")}>{t("Cancel")}</button></>:
              <button disabled={disabled} onClick={()=>setRelease(task.id)}>{task.cleanupPending?t("Retry cleanup"):t("Release")}</button>)}
            {r.provider&&<button disabled={disabled} onClick={()=>void act("pool_config",r,{provider:r.provider,paused:!r.paused})}>{r.paused?t("Enable"):t("Disable allocation")}</button>}
            {r.watched?<><button disabled={disabled||r.checking} onClick={()=>void act("pool_refresh",r)}>{t("Check")}</button>
              <button disabled={disabled} onClick={()=>void act("pool_watch",r,{tabId:null})}>{t("Unlink")}</button></>:
              r.provider&&platforms[r.provider].usage&&r.running&&!r.busy&&<button disabled={disabled} onClick={()=>void act("tabs",r)}>{t("Link usage tab")}</button>}
          </div></td>
        </tr>;
      })}</tbody></table>
      {!rows.length&&<p className="pool-empty">{t("Select a platform in All to enroll profiles.")}</p>}
      {data.queue.map(q=><div className="pool-queue" key={q.position}>#{q.position}　{q.owner}　·　{platforms[q.provider].name}　·　{t("Queued until {time}",{time:time(q.until)})}</div>)}
    </div>
    {picker&&<div className="pool-picker">
      <button className="btn ghost" onClick={()=>setPicker(undefined)}>{t("Cancel")}</button>
      <b>{data.rows.find(r=>r.id===picker.id)?.name}</b>　{t("Open Usage limits in a second Gemini tab, switch back to chat, then choose that same account’s usage tab.") }
      {picker.tabs.map((tab,i)=><button key={tab.tabId} className="ai-tab-choice" disabled={disabled} onClick={()=>{
        const row=data.rows.find(r=>r.id===picker.id);
        if(row) void act("pool_watch",row,{tabId:tab.tabId});
      }}><b>#{i+1}</b><span>{tab.title||tab.origin}</span>{t("Link tab")}</button>)}
      {!picker.tabs.length&&<small>{t("No Gemini tabs found. Open one and try again.")}</small>}
    </div>}
    <footer>{t("Usage comes from a linked background tab, checked about once a minute. Unknown is not a guarantee. Disabling leaves active tasks alone.")}</footer>
  </dialog>;
}
