import { openCdp, type CdpConnection } from "./cdp.ts";

export type SpaceAction = { kind: "read" | "fill" | "click"; ref?: string; text?: string };
export type SpaceSnapshot = {
  title: string;
  text: string;
  controls: { ref: string; role: string; label: string }[];
};
export type SpacePage = Pick<BackgroundPage, "navigate" | "perform" | "reveal" | "dispose">;

export class SpaceError extends Error {}

export function spaceUrl(raw: unknown): URL {
  if (typeof raw !== "string" || raw.length > 4096) throw new SpaceError("需要完整的网页地址");
  let url: URL;
  try { url = new URL(raw); } catch { throw new SpaceError("网页地址无效"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
    throw new SpaceError("仅支持不含凭据的 HTTP(S) 地址");
  return url;
}

// Run fixed code in a separate JS world. Keep node handles there, never
// re-resolve a stale reference by index in a changed document.
function inPage(action: SpaceAction, origin: string, hidden: boolean, prefix: string) {
  if (location.origin !== origin) return { error: "页面已跳转到其他站点，请人工检查" };
  if (!hidden && document.visibilityState === "visible") return { error: "页面正在前台，请切回其他标签后继续" };
  const state = globalThis as typeof globalThis & { spaceNodes?: Map<string, HTMLElement> };
  const safe = (element: HTMLElement) => element.isConnected && element.getClientRects().length &&
    element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
    !element.closest("[inert],[aria-hidden=true],[aria-disabled=true]") &&
    !element.matches(":disabled,input[type=password],input[type=file],input[type=hidden],[autocomplete*=password i],[autocomplete*=one-time-code i],[autocomplete*=cc- i]");
  if (action.kind !== "read") {
    const target = state.spaceNodes?.get(action.ref!);
    if (!target || !safe(target)) return { error: "元素已变化，请重新读取" };
    state.spaceNodes?.clear();
    if (action.kind === "fill") {
      if (target.isContentEditable && target.hasAttribute("contenteditable")) {
        // Select only inside this tab's editor. Native editing keeps the editor's
        // undo stack and input events without sending OS keys or using paste.
        target.focus({ preventScroll: true });
        const selection = document.getSelection();
        if (!selection || document.activeElement !== target || !safe(target))
          return { error: "编辑器无法获得焦点，请检查页面" };
        selection.selectAllChildren(target);
        if (!document.execCommand("insertText", false, action.text!))
          return { error: "编辑器没有确认输入，请检查页面" };
        return { done: true };
      }
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) ||
          target.readOnly || !["text", "search", "email", "url", "tel", "textarea"].includes(target.type))
        return { error: "只支持普通文本输入框" };
      target.value = action.text!;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      const anchor = target.closest("a");
      if (anchor && (anchor.target && anchor.target !== "_self" || anchor.origin !== origin || anchor.hasAttribute("download")))
        return { error: "不自动打开新窗口、下载或跨站链接" };
      if (target.closest("form")?.target && target.closest("form")?.target !== "_self")
        return { error: "请手动处理弹出窗口" };
      target.click();
    }
    return { done: true };
  }
  const nodes = new Map<string, HTMLElement>();
  state.spaceNodes = nodes;
  const controls = [];
  for (const el of document.querySelectorAll<HTMLElement>('a[href],button,input,textarea,[role=button],[role=link],[contenteditable]:not([contenteditable=false])')) {
    if (!safe(el)) continue;
    const ref = prefix + "-" + (nodes.size + 1);
    nodes.set(ref, el);
    const label = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.innerText || el.title || "";
    controls.push({ ref, role: el.getAttribute("role") || (el.isContentEditable ? "textbox" : el.localName), label: label.trim().slice(0, 140) });
    if (nodes.size >= 100) break;
  }
  return { title: document.title.slice(0, 200), text: document.body?.innerText.slice(0, 16000) ?? "", controls };
}

export class BackgroundPage {
  private constructor(private cdp: CdpConnection, private target: string, private session: string,
    private headless: boolean, private origin: string) {}

  static async create(ws: string, headless: boolean, origin: string): Promise<BackgroundPage> {
    const cdp = await openCdp(ws, 15000);
    let targetId: string | undefined;
    try {
      if (!headless && !(await cdp.send("Target.getTargets")).targetInfos.some((t: {type:string}) => t.type === "page"))
        throw new SpaceError("请先打开一个普通标签页");
      const created = await cdp.send("Target.createTarget", { url: "about:blank", background: true });
      if (!created.targetId) throw new SpaceError("未创建独立页面");
      targetId = created.targetId;
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      if (!sessionId) throw new SpaceError("无法连接独立页面");
      await cdp.send("Page.enable", {}, sessionId);
      return new BackgroundPage(cdp, created.targetId, sessionId, headless, origin);
    } catch (err) {
      if (targetId) await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
      cdp.close();
      throw err;
    }
  }

  async navigate(url: string) {
    const loaded = this.cdp.once("Page.domContentEventFired", this.session);
    loaded.catch(() => {});
    const response = await this.cdp.send("Page.navigate", { url }, this.session);
    if (response.errorText || response.isDownload) throw new SpaceError("页面加载失败或触发下载 " +
      (/^net::ERR_[A-Z0-9_]+$/.test(response.errorText) ? response.errorText : ""));
    await loaded;
  }

  async perform(action: SpaceAction): Promise<SpaceSnapshot | null> {
    const send = (method: string, params: object) => this.cdp.send(method, params, this.session);
    const { frameTree } = await send("Page.getFrameTree", {});
    if (spaceUrl(frameTree.frame.url).origin !== this.origin) throw new SpaceError("页面已跳转到其他站点，请人工检查");
    const { executionContextId } = await send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id, worldName: "aliasmode-space-" + this.target,
    });
    const args = [action, this.origin, this.headless, crypto.randomUUID()].map(value => ({ value }));
    const { result, exceptionDetails } = await send("Runtime.callFunctionOn", {
      executionContextId, functionDeclaration: inPage.toString(), arguments: args, returnByValue: true,
    });
    if (exceptionDetails || !result?.value) throw new SpaceError("页面在操作中发生变化，请检查后再继续");
    if (result.value.error) throw new SpaceError(result.value.error);
    return action.kind === "read" ? result.value : null;
  }

  async reveal() { await this.cdp.send("Target.activateTarget", { targetId: this.target }); }
  async dispose(keep: boolean) {
    try {
      if (!keep) {
        const { targetInfos } = await this.cdp.send("Target.getTargets");
        const pages = targetInfos.filter((t: {type:string}) => t.type === "page");
        if (pages.some((t: {targetId:string}) => t.targetId === this.target)) {
          if (!this.headless) {
            const page = pages.find((t: {targetId:string}) => t.targetId === this.target);
            if (!pages.some((t: typeof page) => t.targetId !== this.target && t.browserContextId === page.browserContextId))
              throw new SpaceError("这是最后一个标签，已保留窗口");
            const visible = await this.cdp.send("Runtime.evaluate", {
              expression: "document.visibilityState", returnByValue: true,
            }, this.session);
            if (visible.result?.value !== "hidden") throw new SpaceError("已停止任务，正在显示的标签已保留");
          }
          const result = await this.cdp.send("Target.closeTarget", { targetId: this.target });
          if (!result.success) throw new SpaceError("无法确认后台页已关闭");
        }
      }
    } finally { this.cdp.close(); }
  }
}
