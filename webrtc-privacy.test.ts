import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigStore, parseAppConfig } from "./app-config.ts";
import { ProfileStore } from "./store.ts";
import { handleUiRequest } from "./ui.ts";
import { prepareWebRtcExtension } from "./webrtc-privacy.ts";

test("WebRTC settings reject cross-origin/invalid updates and persist independently of IP checks", async () => {
  const store = new ProfileStore(":memory:");
  const appConfig = new AppConfigStore(join(mkdtempSync(join(tmpdir(), "rtc-config-")), "config.json"));
  appConfig.write({ ...appConfig.read(), mode: "local", ipCheckOff: true });
  const post = async (mode: unknown, origin = "http://localhost") => (await handleUiRequest(
    new Request("http://localhost/ui/api/webrtc-privacy", {
      method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ mode }),
    }), {} as never, store, null, { appConfig },
  ))!.status;
  try {
    expect(await post("auto", "https://invalid.example")).toBe(403);
    expect(await post("invalid")).toBe(400);
    expect(parseAppConfig({ ...appConfig.read(), webRtcMode: "invalid" }).webRtcMode).toBeUndefined();
    for (const mode of ["blocked", "auto", "relay"]) {
      expect(await post(mode)).toBe(200);
      expect(appConfig.read()).toMatchObject({ ipCheckOff: true, webRtcMode: mode });
    }
    appConfig.setMode("cloud", "https://example.invalid");
    expect(await post("auto")).toBe(403);
  } finally { store.close(); }
});

test("WebRTC helper does not reuse a modified script or overwrite a running mode", () => {
  const root = mkdtempSync(join(tmpdir(), "rtc-ext-"));
  expect(prepareWebRtcExtension(root, "auto")).toBeUndefined();
  const dir = prepareWebRtcExtension(root, "relay")!;
  expect(prepareWebRtcExtension(root, "blocked")).not.toBe(dir);
  expect(prepareWebRtcExtension(root, "relay")).toBe(dir);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  expect(manifest.permissions).toBeUndefined();
  expect(manifest.content_scripts[0]).toMatchObject({ world: "MAIN", run_at: "document_start", all_frames: true });
  writeFileSync(join(dir, "privacy.js"), "changed");
  expect(() => prepareWebRtcExtension(root, "relay")).toThrow("integrity");
});
