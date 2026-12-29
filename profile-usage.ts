import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

// The dashboard only offers to clear these reproducible caches. Service
// workers and offline storage belong to the site, even when named CacheStorage.
const chromium = ["Default/Cache", "Default/Code Cache", "Default/GPUCache", "Default/DawnCache",
  "Default/DawnGraphiteCache", "Default/DawnWebGPUCache", "GrShaderCache", "ShaderCache", "GraphiteDawnCache"];
const firefox = ["cache2", "startupCache", "shader-cache"];

export interface ProfileUsage {
  total: number;
  cache: number;
  cookies: number;
  sites: number;
  other: number;
  partial: boolean;
}

function category(rel: string, ff: boolean): "cache" | "cookies" | "sites" | "other" {
  if ((ff ? firefox : chromium).some(dir => rel.startsWith(dir + "/"))) return "cache";
  if (ff ? /^cookies\.sqlite(?:-(?:wal|shm|journal))?$/.test(rel)
    : /^Default\/(?:Network\/)?Cookies(?:-(?:wal|shm|journal))?$/.test(rel)) return "cookies";
  if (ff ? rel.startsWith("storage/") || rel === "webappsstore.sqlite"
    : /^Default\/(?:Local Storage|Session Storage|IndexedDB|Service Worker|WebStorage|File System|databases)\//.test(rel)) return "sites";
  return "other";
}

function missing(error: unknown) { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }

// Resolve the configured root once. Never descend into a linked profile,
// junction, or redirected subdirectory, even for the read-only breakdown.
async function directory(path: string) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory() || resolve(await realpath(path)) !== resolve(path))
    throw new Error("Untrusted profile directory");
}

export async function measureProfile(base: string, ff: boolean): Promise<ProfileUsage> {
  const result: ProfileUsage = { total: 0, cache: 0, cookies: 0, sites: 0, other: 0, partial: false };
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop()!;
    const dir = join(base, rel);
    try {
      await directory(dir);
      const entries = await readdir(dir, { withFileTypes: true });
      // Limit outstanding metadata reads even when Cache contains thousands of files.
      for (let i = 0; i < entries.length; i += 12) {
        await Promise.all(entries.slice(i, i + 12).map(async entry => {
          const key = rel ? rel + "/" + entry.name : entry.name;
          if (entry.isSymbolicLink()) { result.partial = true; return; }
          if (entry.isDirectory()) { stack.push(key); return; }
          if (!entry.isFile()) return;
          try {
            const file = await lstat(join(dir, entry.name));
            if (!file.isFile()) { result.partial = true; return; }
            result[category(key, ff)] += file.size;
            result.total += file.size;
          } catch { result.partial = true; }
        }));
      }
    } catch (error) {
      if (!rel && missing(error)) return result; // Profile has never been launched.
      if (!rel) throw error;
      result.partial = true;
    }
  }
  return result;
}

export async function clearBrowserCache(base: string, ff: boolean, idle: () => boolean) {
  // Preflight every parent before removing anything. The request supplies no paths.
  const targets: string[] = [];
  await directory(base);
  for (const rel of ff ? firefox : chromium) {
    let path = base;
    try {
      for (const segment of rel.split("/")) {
        path = join(path, segment);
        await directory(path);
      }
      targets.push(path);
    } catch (error) { if (!missing(error)) throw error; }
  }
  for (const path of targets) {
    await directory(path);
    if (!idle()) throw new Error("Profile in use");
    await rm(path, { recursive: true, force: false });
  }
  return targets.length > 0;
}
