import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "./i18n.tsx";
import { compareUsage, formatUsage, usageSummary, UsageDialog } from "./profile-usage.tsx";
import type { UiProfile } from "./api.ts";

const one = { total: 1024, cache: 1000, cookies: 10, sites: 10, other: 4, partial: false };
const two = { ...one, total: 10000000, partial: true };

test("profile usage sorts by bytes and leaves unknown rows last in both directions", () => {
  expect(compareUsage(one, two, 1)).toBeLessThan(0);
  expect(compareUsage(one, two, -1)).toBeGreaterThan(0);
  for (const dir of [-1, 1]) {
    expect(compareUsage(null, one, dir)).toBeGreaterThan(0);
    expect(compareUsage(two, undefined, dir)).toBeLessThan(0);
  }
  expect(formatUsage(1024)).toBe("1.0 KiB");
  expect(formatUsage(0)).toBe("0 B");
  expect(formatUsage(1572864)).toBe("1.5 MiB");
});

test("profile usage total excludes stale rows and distinguishes pending, unknown and partial", () => {
  const sizes = new Map([["a", one], ["b", two], ["c", null], ["deleted", one]]);
  expect(usageSummary(["a", "b", "c", "d"].map(id => ({ id })), sizes))
    .toEqual({ bytes: one.total + two.total, incomplete: true, pending: 1, measured: 2 });
  expect(usageSummary([{ id: "a" }], sizes)).toEqual({ bytes: 1024, incomplete: false, pending: 0, measured: 1 });
});

test("profile usage dialog restricts cleanup to idle profiles with a complete nonempty cache", () => {
  const render = (running: boolean, busy: boolean, value = one) => renderToStaticMarkup(<I18nProvider>
    <UsageDialog profile={{ running, id: "demo", name: "Example" } as UiProfile} value={value}
      busy={busy} refresh={() => {}} dismiss={() => {}} />
  </I18nProvider>);
  const locked = /class="btn danger" disabled/;
  expect(render(false, false)).toContain("1.0 KiB");
  expect(render(false, false)).not.toMatch(locked);
  expect(render(true, false)).toMatch(locked);
  expect(render(false, true)).toMatch(locked);
  expect(render(false, false, two)).toMatch(locked);
  expect(render(false, false, { ...one, cache: 0 })).toMatch(locked);
});
