// Opt-in Windows regression. Only a fresh directory and locally fulfilled test documents.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { chromiumFingerprint, openCdp } from "../cdp.ts";
import { prepareWebRtcExtension, type WebRtcMode } from "../webrtc-privacy.ts";

const chrome = process.env.RTC_CHROME, base = process.env.RTC_TEMP;
if (!chrome || !base) throw Error("Set RTC_CHROME and RTC_TEMP to the test runtime and disposable workspace");
const root = mkdtempSync(join(base, "rtc-smoke-"));
const local = Object.values(networkInterfaces()).flatMap(list =>
  list?.filter(item => !item.internal).map(item => item.address.split("%")[0]!) ?? []);

async function probe() {
  const frame = document.createElement("iframe");
  frame.srcdoc = "<!doctype html><title>subframe</title>";
  await new Promise<void>(resolve => { frame.onload = () => resolve(); document.body.append(frame); });
  return Promise.all([window, frame.contentWindow!].map(async (win: any) => {
    const Native = win.RTCPeerConnection ?? win.webkitRTCPeerConnection;
    if (!Native) return { blocked: true };
    const options = { iceServers: [{ urls: "stun:127.0.0.1:9" }], iceTransportPolicy: "all" };
    const pc = new Native(options);
    try {
      const before = pc.getConfiguration().iceTransportPolicy;
      pc.setConfiguration(options);
      const after = pc.getConfiguration().iceTransportPolicy;
      const ice: string[] = [];
      pc.onicecandidate = (event: RTCPeerConnectionIceEvent) => {
        if (event.candidate) ice.push(event.candidate.candidate);
      };
      pc.createDataChannel("test");
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise(resolve => setTimeout(resolve, 1500));
      const stats = [...(await pc.getStats()).values()].filter(s => s.type === "local-candidate");
      return { blocked: false, before, after, ice, stats, sdp: pc.localDescription.sdp };
    } finally { pc.close(); }
  }));
}

async function run(mode: WebRtcMode) {
  const extension = prepareWebRtcExtension(root, mode);
  const data = join(root, "test-profile");
  // Never attach using a stale endpoint after the previous synthetic browser has exited.
  rmSync(join(data, "DevToolsActivePort"), { force: true });
  const proc = Bun.spawn([chrome!, "--headless=new", "--user-data-dir=" + data, "--remote-debugging-port=0",
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update",
    "--disable-sync", "--disable-background-mode", "--proxy-server=http://127.0.0.1:1",
    "--host-resolver-rules=MAP * ~NOTFOUND", "--use-fake-device-for-media-stream",
    "--fingerprint=123456789", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--fingerprint-webrtc-ip=203.0.113.7", ...(extension ? ["--load-extension=" + extension] : []),
    "about:blank"], { windowsHide: true, stderr: "ignore", stdout: "ignore" });
  let client: Awaited<ReturnType<typeof openCdp>> | undefined;
  try {
    for (let i = 0; i < 120; i++) {
      await Bun.sleep(100);
      const info = await Bun.file(join(data, "DevToolsActivePort")).text().catch(() => "");
      if (!info.includes("/devtools/browser/")) continue;
      const [port, suffix] = info.trim().split(/\r?\n/);
      const url = "ws://127.0.0.1:" + port + suffix;
      client = await openCdp(url, 3000).catch(() => undefined);
      if (!client) continue;
      for (const media of [false, true]) {
        if (media) await client.send("Browser.grantPermissions", {
          origin: "https://fingerprint.aliasmode.invalid", permissions: ["audioCapture", "videoCapture"],
        });
        const results = await chromiumFingerprint<Awaited<ReturnType<typeof probe>>>(url, "(" + probe.toString() + ")()", 7000);
        assert.equal(results.length, 2);
        for (const result of results) {
          assert.equal(result.blocked, mode === "blocked");
          if (!result.blocked) {
            const expected = mode === "relay" ? "relay" : "all";
            assert.equal(result.before, expected);
            assert.equal(result.after, expected);
            if (mode === "relay") {
              assert.equal(result.ice!.length, 0);
              assert.equal(result.stats!.length, 0);
              assert(!local.some(ip => result.sdp.includes(ip)));
            }
          }
        }
        console.log({ mode, media, documents: results.length, localAddressVisible: local.some(ip => JSON.stringify(results).includes(ip)) });
      }
      return;
    }
    throw Error("Isolated browser did not start");
  } finally {
    await client?.send("Browser.close").catch(() => {});
    client?.close();
    await Promise.race([proc.exited, Bun.sleep(5000)]);
    if (proc.exitCode === null) proc.kill();
    await proc.exited;
  }
}

// Reuse only the synthetic profile to catch stale extensions across mode switches.
for (const mode of ["relay", "blocked", "auto"] as const) await run(mode);
console.log("WebRTC regression passed");
