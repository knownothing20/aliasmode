//! Windows Spaces stdio transport. Discovery and control frames stay in this
//! process, including clients that ping or query metadata during initialization.
//! Never fall back to a permanent SDK subprocess for a different frame order.
#[path = "shared.rs"]
mod shared;
use serde_json::{json, Value};
use std::{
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
    Ignore,
    Call,
}

#[derive(Default)]
struct Session {
    phase: Phase,
    tools: Option<Value>,
}

impl Session {
    fn tools(&mut self) -> &Value {
        self.tools
            .get_or_insert_with(|| serde_json::from_str(TOOLS).expect("embedded tool catalog"))
    }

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
            Some("tools/list") => json!({"tools": self.tools()}),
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
        Action::Reply(json!({"jsonrpc":"2.0","id":id,"result":result}))
    }
}

pub(super) fn run() -> io::Result<i32> {
    let mut session = Session::default();
    // Keep the connection's identity even across completely idle periods.
    // Only active workers hold the HTTP client and its runtime thread.
    let mut identity = None;
    let mut bridge = Weak::<shared::Bridge>::new();
    let mut pending: Vec<(Value, std::thread::JoinHandle<()>)> = Vec::new();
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
            Action::Call => {}
        }
        let id = message["id"].clone();
        if pending.len() >= MAX_CALLS || pending.iter().any(|(key, _)| *key == id) {
            writeln!(
                io::stdout(),
                "{}",
                error(&id, -32000, "Busy or duplicate request ID")
            )?;
            continue;
        }
        let known = session
            .tools()
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == message["params"]["name"]);
        if !known {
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
        let task_id = id.clone();
        let thread = std::thread::spawn(move || {
            let result = client.call(&message["params"]);
            drop(client);
            let reply = json!({"jsonrpc":"2.0","id":task_id,"result":result});
            let _ = writeln!(io::stdout().lock(), "{reply}");
        });
        pending.push((id, thread));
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
        let Action::Reply(v) = session.handle(&msg) else {
            panic!("expected response")
        };
        v
    }

    #[test]
    fn negotiates_like_the_sdk_and_does_not_load_tools_for_ping() {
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
            assert!(s.tools.is_none());
        }
    }

    #[test]
    fn interleaved_discovery_cannot_switch_to_an_sdk_process() {
        let mut s = Session::default();
        reply(&mut s, init(VERSIONS[0]));
        let list = json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"_meta":{"progressToken":"x"}}});
        let catalog = reply(&mut s, list.clone());
        assert!(catalog["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "space_pool"));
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
