import { expect, test } from "bun:test";
import { canDock, createOpenGate, openInWorkbench, runWorkbenchBatch, workbenchSelection } from "./workbench.ts";

test("a double press registers only once, ignores re-entry during launch and unlocks after failures", async () => {
  const once = createOpenGate();
  const events: string[] = [];
  const duplicate = async () => { events.push("duplicate"); };
  const first = once(() => runWorkbenchBatch(["a", "b"], async () => { events.push("open"); },
    async id => { events.push(id); await once(duplicate); }, async () => {}));
  await once(duplicate);
  await first;
  await expect(once(async () => { throw new Error("disconnected"); })).rejects.toThrow("disconnected");
  await once(async () => { events.push("retry"); });
  expect(events).toEqual(["open", "a", "b", "retry"]);
});

test("Tauri registers and permits open_workbench only for the loopback dashboard", async () => {
  const rust = await Bun.file(new URL("../src-tauri/src/lib.rs", import.meta.url)).text();
  const source = await Bun.file(new URL("../src-tauri/permissions/window.toml", import.meta.url)).text();
  const { permission: permissions } = Bun.TOML.parse(source) as {
    permission: Array<{ identifier: string; commands: { allow: string[] } }>;
  };
  const grants = permissions.filter(p => p.commands.allow.includes("open_workbench"));
  expect(grants).toHaveLength(1);
  expect(grants[0]!.commands.allow).toEqual(["open_workbench"]);
  expect(rust.match(/generate_handler!\[([\s\S]*?)\]/)?.[1]).toMatch(/\bopen_workbench\b/);
  const grantsForWindow = rust.match(/CapabilityBuilder::new\([\s\S]*?(?=,\s*\))/g) ?? [];
  const allowed = grantsForWindow.filter(block => block.includes('.permission("' + grants[0]!.identifier + '")'));
  expect(allowed).toHaveLength(1);
  expect(allowed[0]).toContain('.window("main")');
  expect(allowed[0]).toContain('.remote(format!("{origin}/*"))');
  expect(rust).toContain('let origin = format!("http://127.0.0.1:{port}")');
});

const open = ["a", "b", "c", "d", "e"].map((id) => ({
  id, running: true, engine: "chromium" as const, chromiumRuntime: "aliasmode" as const,
}));

test("start watching each eligible window before the actual dashboard open, including concurrent rows", async () => {
  const events: string[] = [];
  const send = async (action: string, id: string) => { events.push(action + id); };
  await Promise.all(open.slice(0, 3).map(p => openInWorkbench(p.id, async (id) => {
    events.push("launch" + id);
    return { ok: true };
  }, send)));
  for (const id of ["a", "b", "c"]) {
    expect(events.filter(e => e.endsWith(id))).toEqual(["open" + id, "launch" + id, "ready" + id]);
  }
  expect(canDock({ ...open[0]!, running: false })).toBe(true);
  expect(canDock({ ...open[0]!, engine: "firefox" })).toBe(false);
  expect(canDock(undefined)).toBe(false);
});

test("register once, warm up, then finish each grouped launch before starting the next", async () => {
  const events: string[] = [];
  const send = async (action: string, id: string) => { events.push(action + id); };
  await runWorkbenchBatch(["a", "b", "c"],
    async ids => { events.push("register:" + ids.join("")); },
    async id => {
      await openInWorkbench(id, async () => {
        events.push("start" + id);
        await Promise.resolve();
        return { cancelled: id === "b" };
      }, send, true);
    },
    async ms => { expect(ms).toBeGreaterThan(0); events.push("warm"); });
  expect(events).toEqual(["register:abc", "warm", "starta", "readya", "startb", "cancelb", "startc", "readyc"]);
});

test("do not launch a hidden browser if batch registration fails", async () => {
  const calls: string[] = [];
  await expect(runWorkbenchBatch(["a", "b"], async () => { throw new Error("unavailable"); },
    async id => { calls.push(id); })).rejects.toThrow("unavailable");
  expect(calls).toEqual([]);
});

test("cancel pending workbench requests on failed or cancelled launches", async () => {
  const seen: string[] = [];
  const send = async (action: string) => { seen.push(action); };
  await openInWorkbench("a", async () => ({ cancelled: true }), send);
  await openInWorkbench("b", async () => ({ ok: false }), send);
  await expect(openInWorkbench("c", async () => { throw new Error("blocked"); }, send)).rejects.toThrow("blocked");
  expect(seen).toEqual(["open", "cancel", "open", "cancel", "open", "cancel"]);
});

test("group local profiles in dashboard order and pass only ids", () => {
  expect(workbenchSelection(new Set(["b", "a", "c"]), open.slice(0, 3), true)).toEqual(["a", "b", "c"]);
  expect(workbenchSelection(new Set(["a"]), [open[0]!], false)).toBeNull();
  expect(workbenchSelection(new Set(), [], true)).toBeNull();
  expect(workbenchSelection(new Set(open.map(p => p.id)), open, true)).toBeNull();
});

test("reject partial, duplicate, closed or mixed engine selections", () => {
  const selected = new Set(["a", "b"]);
  const a = open[0]!, b = open[1]!;
  expect(workbenchSelection(selected, [a], true)).toBeNull();
  expect(workbenchSelection(selected, [a, a], true)).toBeNull();
  expect(workbenchSelection(selected, [a, { ...b, running: false }], true)).toBeNull();
  expect(workbenchSelection(selected, [a, { ...b, engine: "firefox" }], true)).toBeNull();
  expect(workbenchSelection(selected, [a, { ...b, chromiumRuntime: undefined }], true)).toBeNull();
});
