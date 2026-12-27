import type { UiProfile } from "./api.ts";

type WindowProfile = Pick<UiProfile, "id" | "engine" | "chromiumRuntime" | "running">;

// Claim the whole operation synchronously, including the first native "show"
// and the last refresh. React's disabled state only takes effect on render.
export function createOpenGate() {
  let pending = false;
  return async (start: () => Promise<void>) => {
    if (pending) return;
    pending = true;
    try { await start(); }
    finally { pending = false; }
  };
}

export function canDock(p: WindowProfile | undefined): boolean {
  return p?.engine === "chromium" && p.chromiumRuntime === "aliasmode";
}

/** Register the whole group before launching any Chromium process. */
export async function runWorkbenchBatch(
  ids: string[],
  register: (ids: string[]) => Promise<unknown>,
  run: (id: string) => Promise<void>,
  pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
) {
  if (!ids.length) return;
  await register(ids);
  // Allow the native UI thread and its process discovery to warm up.
  await pause(450);
  for (const id of ids) await run(id);
}

/** Start watching before the engine creates its window. */
export async function openInWorkbench<T extends { ok?: boolean; cancelled?: boolean }>(
  id: string,
  open: (id: string) => Promise<T>,
  send: (action: "open" | "cancel" | "ready", id: string) => Promise<unknown>,
  registered = false,
): Promise<T> {
  if (!registered) await send("open", id);
  let result: T;
  try {
    result = await open(id);
  } catch (error) {
    await send("cancel", id).catch(() => {});
    throw error;
  }
  await send(result?.ok === false || result?.cancelled ? "cancel" : "ready", id);
  return result;
}

/** Never silently drop unsupported, stopped or missing profiles from the selection. */
export function workbenchSelection(
  selected: ReadonlySet<string>,
  open: readonly WindowProfile[],
  localWindowsDesktop: boolean,
): string[] | null {
  if (!localWindowsDesktop || !selected.size || selected.size > 4 || selected.size !== open.length) return null;
  if (!open.every((p) => selected.has(p.id) && p.running && canDock(p))) return null;
  const ids = open.map((p) => p.id);
  return new Set(ids).size === selected.size ? ids : null;
}
