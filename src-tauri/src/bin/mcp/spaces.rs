//! Windows Spaces stdio transport. Discovery and control frames stay in this
//! process, including clients that ping or query metadata during initialization.
//! Never fall back to a permanent SDK subprocess for a different frame order.
#[path = "shared.rs"]
mod shared;
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    io::{self, BufRead, Read, Write},
    sync::{Arc, Weak},
};

const MAX_FRAME: usize = 1024 * 1024;
const MAX_CALLS: usize = 16;
const TOOLS: &str = include_str!("../../../../contracts/spaces-tools.json");
// Ordered newest first, matching the bundled SDK's negotiation policy.
const VERSIONS: &[&str] = &[
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];

#[derive(serde::Deserialize)]
struct ToolName<'a> {
    #[serde(borrow)]
    name: Cow<'a, str>,
}

fn is_known_tool(name: &str) -> bool {
    serde_json::from_str::<Vec<ToolName<'_>>>(TOOLS)
        .expect("embedded tool catalog")
        .iter()
        .any(|tool| tool.name.as_ref() == name)
}

fn write_tool_list(mut output: impl Write, id: &Value) -> io::Result<()> {
    write!(
        output,
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"tools\":"
    )?;
    // The embedded catalog is JSON. Its physical line breaks are whitespace outside strings.
    for line in TOOLS.split(['\r', '\n']) {
        output.write_all(line.as_bytes())?;
    }
    writeln!(output, "}}}}")
}

fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

#[derive(Default, PartialEq)]
enum Phase {
    #[default]
    New,
    Negotiated,
    Ready,
}

enum Action {
    Reply(Value),
    ListTools,
    Ignore,
    Call,
}

#[derive(Default)]
struct Session {
    phase: Phase,
}

impl Session {
    fn handle(&mut self, msg: &Value) -> Action {
        let id = &msg["id"];
        let method = msg["method"].as_str();
        if msg["jsonrpc"] != "2.0" || method.is_none() {
            // Ignore responses to server requests. Never turn a response into a call.
            if msg["jsonrpc"] == "2.0"
                && (msg.get("result").is_some() || msg.get("error").is_some())
            {
                return Action::Ignore;
            }
            return Action::Reply(error(&Value::Null, -32600, "Invalid request"));
        }
        let params = &msg["params"];
        if id.is_null() {
            if method == Some("notifications/initialized")
                && self.phase == Phase::Negotiated
                && (params.is_null() || params.is_object())
            {
                self.phase = Phase::Ready;
            }
            return Action::Ignore;
        }
        if !(id.is_string() || id.is_number()) {
            return Action::Reply(error(&Value::Null, -32600, "Invalid request ID"));
        }
        if !(params.is_object() || params.is_null()) {
            return Action::Reply(error(id, -32602, "Invalid params"));
        }
        let result = match method {
            Some("ping") => json!({}),
            Some("initialize") if self.phase == Phase::New => {
                let info = &params["clientInfo"];
                let Some(version) = params["protocolVersion"].as_str() else {
                    return Action::Reply(error(id, -32602, "Missing protocol version"));
                };
                if !params["capabilities"].is_object()
                    || !info["name"].is_string()
                    || !info["version"].is_string()
                {
                    return Action::Reply(error(id, -32602, "Invalid client info or capabilities"));
                }
                self.phase = Phase::Negotiated;
                json!({
                    "protocolVersion": if VERSIONS.contains(&version) { version } else { VERSIONS[0] },
                    "capabilities":{"tools":{}},
                    "serverInfo":{"name":"aliasmode-spaces","version":env!("CARGO_PKG_VERSION")}
                })
            }
            Some("initialize") => return Action::Reply(error(id, -32600, "Already initialized")),
            _ if self.phase == Phase::New => {
                return Action::Reply(error(id, -32002, "Not initialized"))
            }
            Some("tools/list") => return Action::ListTools,
            Some("tools/call") => {
                if self.phase != Phase::Ready {
                    return Action::Reply(error(id, -32002, "Not initialized"));
                }
                if !params["name"].is_string()
                    || params.get("_meta").is_some_and(|v| !v.is_object())
                {
                    return Action::Reply(error(id, -32602, "Invalid tool params"));
                }
                return Action::Call;
            }
            _ => return Action::Reply(error(id, -32601, "Method not found")),
        };
        let mut reply = json!({"jsonrpc":"2.0","id":id});
        reply["result"] = result;
        Action::Reply(reply)
    }
}

pub(super) fn run() -> io::Result<i32> {
    let mut session = Session::default();
    // Keep the connection's identity even across completely idle periods.
    // Only active workers hold the HTTP client and its runtime thread.
    let mut identity = None;
    let mut bridge = Weak::<shared::Bridge>::new();
    // Finished workers release their IDs even when the next read blocks indefinitely.
    let mut pending: Vec<(Weak<Value>, std::thread::JoinHandle<()>)> = Vec::new();
    let mut input = io::stdin().lock();
    loop {
        let mut line = Vec::new();
        (&mut input)
            .take(MAX_FRAME as u64 + 1)
            .read_until(b'\n', &mut line)?;
        if line.is_empty() {
            for (_, thread) in pending {
                let _ = thread.join();
            }
            return Ok(0);
        }
        if !line.ends_with(b"\n") || line.len() > MAX_FRAME {
            if !line.ends_with(b"\n") {
                input.skip_until(b'\n')?;
            }
            writeln!(
                io::stdout(),
                "{}",
                error(&Value::Null, -32600, "Incomplete or oversized frame")
            )?;
            continue;
        }
        let Ok(message) = serde_json::from_slice::<Value>(&line) else {
            writeln!(
                io::stdout(),
                "{}",
                error(&Value::Null, -32700, "Parse error")
            )?;
            continue;
        };
        pending.retain(|(_, thread)| !thread.is_finished());
        match session.handle(&message) {
            Action::Ignore => continue,
            Action::Reply(reply) => {
                writeln!(io::stdout(), "{reply}")?;
                continue;
            }
            Action::ListTools => {
                write_tool_list(io::stdout().lock(), &message["id"])?;
                continue;
            }
            Action::Call => {}
        }
        let id = &message["id"];
        if pending.len() >= MAX_CALLS
            || pending.iter().any(|(key, _)| {
                key.upgrade()
                    .is_some_and(|active_id| active_id.as_ref() == id)
            })
        {
            writeln!(
                io::stdout(),
                "{}",
                error(id, -32000, "Busy or duplicate request ID")
            )?;
            continue;
        }
        let name = message["params"]["name"]
            .as_str()
            .expect("validated tool name");
        if !is_known_tool(name) {
            let result =
                json!({"isError":true,"content":[{"type":"text","text":"Unknown Space tool"}]});
            writeln!(
                io::stdout(),
                "{}",
                json!({"jsonrpc":"2.0","id":id,"result":result})
            )?;
            continue;
        }
        let client = if let Some(client) = bridge.upgrade() {
            client
        } else {
            let key =
                identity.get_or_insert_with(|| Arc::new(zeroize::Zeroizing::new(rand::random())));
            let client = Arc::new(shared::Bridge::new(Arc::clone(key)).map_err(io::Error::other)?);
            bridge = Arc::downgrade(&client);
            client
        };
        let id = Arc::new(id.clone());
        let pending_id = Arc::downgrade(&id);
        let thread = std::thread::spawn(move || {
            let result = client.call(&message["params"]);
            drop(client);
            let reply = json!({"jsonrpc":"2.0","id":id.as_ref(),"result":result});
            let _ = writeln!(io::stdout().lock(), "{reply}");
        });
        pending.push((pending_id, thread));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init(version: &str) -> Value {
        json!({"jsonrpc":"2.0","id":"init","method":"initialize","params":{
            "protocolVersion":version,"capabilities":{},"clientInfo":{"name":"fixture","version":"1"}
        }})
    }

    fn reply(session: &mut Session, msg: Value) -> Value {
        match session.handle(&msg) {
            Action::Reply(reply) => reply,
            Action::ListTools => {
                let mut frame = Vec::new();
                write_tool_list(&mut frame, &msg["id"]).unwrap();
                serde_json::from_slice(&frame).unwrap()
            }
            _ => panic!("expected response"),
        }
    }

    #[test]
    fn tool_list_is_one_ndjson_frame_with_the_original_catalog() {
        let id = json!("quoted \"id\"\nnext line");
        let mut frame = Vec::new();
        write_tool_list(&mut frame, &id).unwrap();
        assert_eq!(frame.pop(), Some(b'\n'));
        assert!(!frame.contains(&b'\n') && !frame.contains(&b'\r'));
        let reply: Value = serde_json::from_slice(&frame).unwrap();
        let tools: Value = serde_json::from_str(TOOLS).unwrap();
        assert_eq!(
            reply,
            json!({"jsonrpc":"2.0","id":id,"result":{"tools":tools}})
        );
    }

    #[test]
    fn negotiates_like_the_sdk_and_answers_ping() {
        for version in VERSIONS.iter().copied().chain(["future"]) {
            let mut s = Session::default();
            let hello = reply(&mut s, init(version));
            assert_eq!(hello["id"], "init");
            assert_eq!(
                hello["result"]["protocolVersion"],
                if version == "future" {
                    VERSIONS[0]
                } else {
                    version
                }
            );
            assert_eq!(hello["result"]["capabilities"], json!({"tools":{}}));
            assert_eq!(
                reply(&mut s, json!({"jsonrpc":"2.0","id":0,"method":"ping"}))["result"],
                json!({})
            );
        }
    }

    #[test]
    fn interleaved_discovery_cannot_switch_to_an_sdk_process() {
        let mut s = Session::default();
        reply(&mut s, init(VERSIONS[0]));
        let list = json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"_meta":{"progressToken":"x"}}});
        let catalog = reply(&mut s, list.clone());
        let tools = catalog["result"]["tools"].as_array().unwrap();
        assert!(tools.iter().any(|tool| tool["name"] == "space_pool"));
        for tool in tools {
            assert!(is_known_tool(tool["name"].as_str().unwrap()));
        }
        assert!(!is_known_tool("unknown_space_tool"));
        for method in [
            "notifications/initialized",
            "notifications/cancelled",
            "notifications/roots/list_changed",
        ] {
            assert!(matches!(
                s.handle(&json!({"jsonrpc":"2.0","method":method,"params":{}})),
                Action::Ignore
            ));
        }
        assert_eq!(
            reply(
                &mut s,
                json!({"jsonrpc":"2.0","id":1,"method":"resources/list"})
            )["error"]["code"],
            -32601
        );
        assert_eq!(reply(&mut s, list), catalog);
        assert!(matches!(s.handle(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"space_list"}})),Action::Call));
    }

    #[test]
    fn rejects_uninitialized_or_malformed_calls_without_dispatch() {
        let mut s = Session::default();
        let mut call =
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"space_pool"}});
        assert_eq!(reply(&mut s, call.clone())["error"]["code"], -32002);
        let mut invalid = init(VERSIONS[0]);
        invalid["params"]["clientInfo"] = Value::Null;
        assert_eq!(reply(&mut s, invalid)["error"]["code"], -32602);
        reply(&mut s, init(VERSIONS[0]));
        assert_eq!(reply(&mut s, call.clone())["error"]["code"], -32002);
        s.handle(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
        assert_eq!(reply(&mut s, init(VERSIONS[0]))["error"]["code"], -32600);
        call["params"]["_meta"] = json!("invalid");
        assert_eq!(reply(&mut s, call.clone())["error"]["code"], -32602);
        call["id"] = Value::Null;
        assert!(matches!(s.handle(&call), Action::Ignore));
    }
}
