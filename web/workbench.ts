import type { UiProfile } from "./api.ts";

type WindowProfile = Pick<UiProfile, "id" | "engine" | "chromiumRuntime" | "running">;

export function canDock(p: WindowProfile | undefined): boolean {
  return p?.engine === "chromium" && p.chromiumRuntime === "aliasmode";
}

/** Start watching before the engine creates its window, even for parallel opens. */
export async function openInWorkbench<T extends { ok?: boolean; cancelled?: boolean }>(
  id: string,
  open: (id: string) => Promise<T>,
  send: (action: "open" | "cancel" | "ready", id: string) => Promise<unknown>,
): Promise<T> {
  await send("open", id);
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
