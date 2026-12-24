import type { UiProfile } from "./api.ts";

type WindowProfile = Pick<UiProfile, "id" | "engine" | "chromiumRuntime" | "running">;

/** Never silently drop unsupported, stopped or missing profiles from the selection. */
export function workbenchSelection(
  selected: ReadonlySet<string>,
  open: readonly WindowProfile[],
  localWindowsDesktop: boolean,
): string[] | null {
  if (!localWindowsDesktop || !selected.size || selected.size > 4 || selected.size !== open.length) return null;
  if (!open.every((p) => selected.has(p.id) && p.running && p.engine === "chromium" && p.chromiumRuntime === "aliasmode")) return null;
  const ids = open.map((p) => p.id);
  return new Set(ids).size === selected.size ? ids : null;
}
