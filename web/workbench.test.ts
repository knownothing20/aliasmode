import { expect, test } from "bun:test";
import { workbenchSelection } from "./workbench.ts";

const open = ["a", "b", "c", "d", "e"].map((id) => ({
  id, running: true, engine: "chromium" as const, chromiumRuntime: "aliasmode" as const,
}));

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
