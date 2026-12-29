import { providerIds } from "./ai-platforms.ts";
import catalog from "./contracts/spaces-tools.json";
import { ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, test } from "bun:test";
import { sharedSpacesRequest, SHARED_SPACES_PATH } from "./shared-spaces.ts";
import { AgentControlHub, type AgentControlDeps } from "./agent-control.ts";

const nonce = "a".repeat(64), generation = "b".repeat(64);
function request(overrides: Record<string,string> = {}, extra: Record<string,unknown> = {}) {
  const body = JSON.stringify({op:"pool", callerKind:"thread", callerKey:"c".repeat(64), ...extra});
  return new Request("http://127.0.0.1" + SHARED_SPACES_PATH, {
    method:"POST", body, headers:{
      authorization: "Bearer " + nonce, "content-type":"application/json",
      "content-length": String(Buffer.byteLength(body)), "x-aliasmode-instance":generation, ...overrides,
    },
  });
}

test("shared Spaces rejects browser, stale, unauthenticated and oversized requests before dispatch", async () => {
  const hub = {connect():never {throw new Error("no connection permitted");}};
  for (const change of [{origin:"http://127.0.0.1"}, {authorization:"Bearer bad"},
      {"x-aliasmode-instance":"d".repeat(64)}, {"content-type":"text/plain"},
      {"content-length":"1200000"}, {"transfer-encoding":"chunked"}] as Record<string,string>[]) {
    const response = await sharedSpacesRequest(request(change),nonce,generation,hub);
    expect(response.status).toBeGreaterThanOrEqual(400);
  }
});

test("shared calls use separate sessions and can never dispatch another control method", async () => {
  const ops: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release=resolve;});
  const hub = new AgentControlHub({spaces:{
    async request(op:string,_params:unknown,_dashboard:boolean,owner:{key:string}) {
      ops.push(op);
      if (owner.key.startsWith("c")) await gate;
      return {value:owner.key[0]};
    },
  }} as unknown as AgentControlDeps);
  const slow = sharedSpacesRequest(request({}, {method:"profiles.delete"}),nonce,generation,hub);
  const fast = await sharedSpacesRequest(request({}, {callerKey:"d".repeat(64)}),nonce,generation,hub);
  expect(await fast.json()).toMatchObject({ok:true,result:{value:"d"}});
  release();
  expect(await (await slow).json()).toMatchObject({ok:true,result:{value:"c"}});
  expect(ops).toEqual(["pool","pool"]);
});

test("Windows and SDK discovery share valid, unique tools and all registered providers", () => {
  const tools = catalog.map(tool => ToolSchema.parse(tool));
  expect<unknown>(tools).toEqual(catalog);
  expect(new Set(tools.map(t => t.name)).size).toBe(tools.length);
  for (const name of ["space_claim", "space_cancel"]) {
    expect(tools.find(t => t.name === name)?.inputSchema.properties?.provider)
      .toEqual({ type: "string", enum: providerIds });
  }
});
