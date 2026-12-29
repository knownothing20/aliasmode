import { dlopen } from "bun:ffi";

// Only this process, never a browser, another MCP client or a system-wide trim.
// Cold pages remain backed by Windows and can fault back on the next request.
export function reduceIdleResidency(): void {
  if (process.platform !== "win32") return;
  Bun.gc(true);
  const kernel = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: "u64" },
    K32EmptyWorkingSet: { args: ["u64"], returns: "i32" },
  });
  try {
    kernel.symbols.K32EmptyWorkingSet(kernel.symbols.GetCurrentProcess());
  } finally {
    kernel.close();
  }
}

// One pass after a quiet interval. If a browser is still running, wait for
// it to close. Never fight the OS with a periodic working-set purge.
export class TrayIdle {
  private timer?: ReturnType<typeof setTimeout>;
  private hidden = false;
  constructor(private readonly idle: () => boolean, private readonly release = reduceIdleResidency,
    private readonly delay = 8_000, private readonly retry = 30_000) {}

  setHidden(hidden: boolean) {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (hidden) this.schedule(this.delay);
  }

  private schedule(ms: number) {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.hidden) return;
      try {
        if (!this.idle()) return this.schedule(this.retry);
        this.release();
      } catch { /* Unsupported runtime or unknown activity: leave the service running. */ }
    }, ms);
    this.timer.unref?.();
  }
}
