import {
  AGENT_CONTROL_MAX_MESSAGE_BYTES, AGENT_CONTROL_PROTOCOL, validAgentAuthorization,
  type AgentControlHub,
} from "./agent-control.ts";

// Internal Windows stdio bridge. The desktop already owns the only Spaces
// registry. A request gets a fresh agent session, never a shared owner.
export const SHARED_SPACES_PATH = "/api/agent/v1/spaces";

export async function sharedSpacesRequest(
  req: Request, nonce: string, generation: string, hub: Pick<AgentControlHub, "connect">,
) {
  const h = req.headers;
  if (req.method !== "POST" || h.has("origin") || h.has("transfer-encoding") ||
      h.get("content-type") !== "application/json" || !validAgentAuthorization(h.get("authorization"), nonce) ||
      h.get("x-aliasmode-instance") !== generation) return new Response(null, { status: 403 });
  const size = Number(h.get("content-length"));
  if (!Number.isInteger(size) || size <= 0 || size > AGENT_CONTROL_MAX_MESSAGE_BYTES)
    return new Response(null, { status: 413 });
  const raw = await req.arrayBuffer();
  if (raw.byteLength !== size) return new Response(null, { status: 400 });
  let params;
  try { params = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(raw)); }
  catch { return new Response(null, { status: 400 }); }
  if (!params || typeof params !== "object" || Array.isArray(params))
    return new Response(null, { status: 400 });
  // Do not accept a method or a session identifier from the transport.
  const body = JSON.stringify({protocol:AGENT_CONTROL_PROTOCOL, id:1, method:"spaces.request", params});
  if (Buffer.byteLength(body) > AGENT_CONTROL_MAX_MESSAGE_BYTES) return new Response(null, {status:413});
  const session = hub.connect();
  try {
    return Response.json(await session.enqueue(body), {headers:{"cache-control":"no-store"}});
  } finally {
    await session.disconnect();
  }
}
