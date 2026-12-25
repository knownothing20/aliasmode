import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type WebRtcMode = "auto" | "relay" | "blocked";

export function isWebRtcMode(value: unknown): value is WebRtcMode {
  return value === "auto" || value === "relay" || value === "blocked";
}

// Separate from the credential helper. No background worker, privileges, storage or network.
// Only regular web documents, including matching subframes and their inherited origins.
const manifest = JSON.stringify({
  manifest_version: 3, name: "AliasMode WebRTC Privacy", version: "1.0.0",
  content_scripts: [{
    matches: ["http://*/*", "https://*/*"], js: ["privacy.js"], world: "MAIN",
    run_at: "document_start", all_frames: true, match_origin_as_fallback: true,
  }],
});

// Restrict ICE gathering itself. Filtering candidate events alone still lets getStats()
// expose the interface address when the site has a media permission.
const relay = `(() => {
  const Native = window.RTCPeerConnection;
  if (!Native) return;
  const create = Object.create, construct = Reflect.construct, apply = Reflect.apply;
  const restrict = config => create(config ?? null, {
    iceTransportPolicy: { value: "relay", enumerable: true },
    iceCandidatePoolSize: { value: 0, enumerable: true }
  });
  const proto = Native.prototype;
  const configure = proto.setConfiguration;
  const Guarded = new Proxy(Native, {
    construct(target, args, newTarget) {
      args[0] = restrict(args[0]);
      return construct(target, args, newTarget);
    }
  });
  proto.setConfiguration = function(config) {
    return apply(configure, this, [restrict(config)]);
  };
  proto.constructor = Guarded;
  window.RTCPeerConnection = Guarded;
  if ("webkitRTCPeerConnection" in window) window.webkitRTCPeerConnection = Guarded;
})();`;

const blocked = `(() => {
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
    if (name in window) Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
  }
})();`;

/** Content-addressed so a new launch cannot change a running profile's policy. */
export function prepareWebRtcExtension(root: string, mode: WebRtcMode): string | undefined {
  if (mode === "auto") return undefined;
  const script = mode === "blocked" ? blocked : relay;
  const hash = createHash("sha256").update(manifest).update(script).digest("hex").slice(0, 20);
  const dir = join(root, "webrtc-" + hash);
  if (dir.includes(",")) throw new Error("WebRTC extension path cannot contain commas");
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(dir).isDirectory()) throw new Error("Unsafe WebRTC extension directory");
  for (const [name, body] of [["privacy.js", script], ["manifest.json", manifest]] as const) {
    const path = join(dir, name);
    if (!existsSync(path)) writeFileSync(path, body, { flag: "wx" });
    if (!lstatSync(path).isFile() || readFileSync(path, "utf8") !== body) {
      throw new Error("WebRTC extension integrity check failed");
    }
  }
  return dir;
}
