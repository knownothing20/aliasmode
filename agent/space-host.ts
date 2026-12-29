import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { ALIASMODE_VERSION } from "../version.ts";
import { discoverRuntime } from "./runtime-client.mjs";
import { createHmac, randomBytes } from "node:crypto";
import type { Owner } from "../ai-pool.ts";
import catalog from "../contracts/spaces-tools.json";

// Keep the capability inside this stdio host across per-call runtime reconnects.
// Never accept identity from tool arguments, persist raw client IDs or return keys.
const namespace=randomBytes(32);
export function callerFor(meta?:Record<string,unknown>):Owner {
  for (const [field,kind] of [["threadId","thread"],["sessionId","session"]] as const) {
    const value=meta?.[field];
    if (typeof value==="string" && value.trim() && value.length<=256)
      return {kind,key:createHmac("sha256",namespace).update(kind+"|"+value).digest("hex")};
  }
  return {kind:"client",key:createHmac("sha256",namespace).update("stdio").digest("hex")};
}

// Shared with the Windows stdio launcher. Neither discovery path needs a running desktop.
const tools = catalog.map(tool => ToolSchema.parse(tool));

export async function serveSpaces() {
  // Tool discovery must not launch the desktop app or open a browser.
  const server = new Server({ name: "aliasmode-spaces", version: ALIASMODE_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({params}) => {
    try {
      const tool = tools.find(t => t.name === params.name);
      if (!tool) throw new Error("Unknown Space tool");
      const {client} = await discoverRuntime({ version: ALIASMODE_VERSION, autoLaunch:false });
      try {
        const caller=callerFor(params._meta);
        const result = await client.call("spaces.request", { ...params.arguments, op:tool.name.slice(6),
          callerKey:caller.key,callerKind:caller.kind });
        const failedClick = tool.name === "space_click" && result?.outcome && result.outcome !== "executed";
        return { ...(failedClick ? {isError:true} : {}), content:[{type:"text", text:JSON.stringify(result)}]};
      } finally { await client.close(); }
    } catch (err) {
      const message = err instanceof Error ? err.message : "AI Space failed";
      return {isError:true, content:[{type:"text", text:params.name === "space_click"
        ? JSON.stringify({outcome:"unknown",notice:"点击未确认。请检查页面，不要重复提交",message}) : message}]};
    }
  });
  await server.connect(new StdioServerTransport());
}
