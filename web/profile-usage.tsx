import { useEffect, useRef, useState } from "react";
import { clearProfileBrowserCache, fetchProfileUsage, type UiProfile } from "./api.ts";
import { useTranslation } from "./i18n.tsx";
import type { ProfileUsage } from "../profile-usage.ts";

type Sizes = Map<string, ProfileUsage | null>;

export function formatUsage(bytes: number) {
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (bytes / 1024 ** unit).toFixed(unit === 0 ? 0 : 1) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][unit];
}

export function compareUsage(a: ProfileUsage | null | undefined, b: ProfileUsage | null | undefined, dir: number) {
  if (!a || !b) return Number(!!b) - Number(!!a);
  return (a.total - b.total) * dir;
}

export function usageSummary(rows: Pick<UiProfile, "id">[], sizes: Sizes) {
  let bytes = 0, incomplete = false, pending = 0, measured = 0;
  for (const { id } of rows) {
    const value = sizes.get(id);
    if (value === undefined) pending++;
    else if (value === null) incomplete = true;
    else { bytes += value.total; measured++; incomplete ||= value.partial; }
  }
  return { bytes, incomplete, pending, measured };
}

export function useProfileUsage(enabled: boolean, profiles: UiProfile[], visible = true) {
  const [sizes, setSizes] = useState<Sizes>(new Map());
  const [revision, setRevision] = useState(0);
  const [scanning, setScanning] = useState(false);
  // Roster polling replaces objects even when nothing changed. Only rescan
  // after an actual lifecycle change, entering the list or a manual refresh.
  const roster = enabled ? profiles.map(p => p.id + ":" + Number(p.running)).sort().join(",") : "";
  const completed = useRef<string | null>(null);
  useEffect(() => {
    const key = JSON.stringify([roster, revision]);
    if (!roster) completed.current = null;
    if (!visible || completed.current === key) {
      setScanning(false);
      return;
    }
    if (!roster) { setSizes(new Map()); setScanning(false); return; }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      setScanning(true);
      const ids = roster.split(",").map(row => row.split(":")[0]!);
      const next: Sizes = new Map();
      let cursor = 0;
      const worker = async () => {
        while (!signal.aborted && cursor < ids.length) {
          const id = ids[cursor++]!;
          const value = await fetchProfileUsage(id, signal).catch(() => null);
          if (signal.aborted) return;
          next.set(id, value);
          if (next.size % 10 === 0) setSizes(old => new Map([...old, ...next]));
        }
      };
      await Promise.all([worker(), worker()]);
      if (!signal.aborted) { completed.current = key; setSizes(next); setScanning(false); }
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [roster, revision, visible]);
  return { sizes, scanning, refresh: () => setRevision(n => n + 1) };
}

export function UsageDialog({ profile, value, busy, refresh, dismiss }: {
  profile: UiProfile; value?: ProfileUsage | null; busy: boolean; refresh: () => void; dismiss: () => void;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<"view" | "confirm" | "clearing" | "done" | "failed" | "empty">("view");
  const clearing = step === "clearing";
  const cancelButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (step === "confirm") {
      if (profile.running || busy || !value?.cache || value.partial) setStep("view");
      else cancelButton.current?.focus();
    }
  }, [step, profile.running, busy, value]);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const blocked = profile.running || busy || !value?.cache || value.partial || clearing || step === "done" || step === "empty";
  const clear = async () => {
    if (blocked) return;
    if (step !== "confirm") { setStep("confirm"); return; }
    setStep("clearing");
    try { setStep(await clearProfileBrowserCache(profile.id) ? "done" : "empty"); }
    catch { setStep("failed"); }
    finally { refresh(); }
  };
  const rows = [
    ["cache", t("Browser cache")], ["cookies", t("Cookie database")],
    ["sites", t("Site data")], ["other", t("Other profile files")],
  ] as const;
  return <dialog ref={dialog} className="modal usage-dialog" aria-labelledby="usage-title"
    onCancel={e => { e.preventDefault(); if (!clearing) dismiss(); }}>
    <header className="modal-head" id="usage-title">{t("Disk usage")} · {profile.name || profile.id}</header>
    <div className="modal-body">
      {value ? <>
        <strong className="usage-total">{value.partial && "≥ "}{formatUsage(value.total)}</strong>
        <div className="usage-track" aria-hidden="true">{rows.map(([key]) =>
          <i key={key} className={"usage-" + key} style={{ flexGrow: value[key] }} />)}</div>
        <div>{rows.map(([key, label]) => <div key={key} className="usage-row">
          <i className={"usage-" + key} />{label}<b>{formatUsage(value[key])}</b>
        </div>)}</div>
        <div className="muted">{t("Profile files only. Shared browser binaries are excluded.")}</div>
      </> : <span>{value === null ? t("Usage unavailable") : t("Measuring…")}</span>}
      <div role="status">
        {value?.partial ? t("Some files could not be measured.") : profile.running || busy ? t("Close this profile before clearing its cache.")
          : step === "confirm" ? t("Clear only browser caches? Pages may reload more slowly. Cookies and site storage are kept.")
          : clearing ? t("Clearing cache…") : step === "done" ? t("Browser cache cleared.")
          : step === "empty" ? t("No browser cache found.") : step === "failed" ? t("Could not finish clearing. Check that the profile is closed and refresh.") : null}
      </div>
    </div>
    <footer className="modal-foot">
      {step === "confirm" ? <>
        <button key="confirm" type="button" className="btn solid-danger" disabled={blocked} onClick={clear}>{t("Confirm clearing")}</button>
        <span className="spacer" />
        <button key="cancel" type="button" className="btn" ref={cancelButton} onClick={() => setStep("view")}>{t("Cancel")}</button>
      </> : <>
        <button key="refresh" type="button" className="btn" disabled={clearing} onClick={() => { setStep("view"); refresh(); }}>{t("Refresh")}</button>
        <span className="spacer" />
        <button type="button" className="btn" disabled={clearing} onClick={dismiss}>{t("Close")}</button>
        <button key="clear" type="button" className="btn danger" disabled={blocked} onClick={clear}>{t("Clear browser cache")}</button>
      </>}
    </footer>
  </dialog>;
}
