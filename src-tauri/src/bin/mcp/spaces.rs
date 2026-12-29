//! Use the shipped SDK to negotiate versions and get the authoritative tool
//! list. After discovery all clients share the running desktop backend.
#[path = "shared.rs"]
mod shared;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

struct Host {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Host {
    fn start(command: &mut Command) -> io::Result<Self> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        super::supervise(&child);
        Ok(Self {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
            child,
        })
    }

    fn exchange(&mut self, line: &[u8]) -> io::Result<Vec<u8>> {
        self.input.write_all(line)?;
        let mut reply = Vec::new();
        if self.output.read_until(b'\n', &mut reply)? == 0 {
            return Err(io::Error::other("Spaces closed during discovery"));
        }
        Ok(reply)
    }

    // The first non-discovery frame and everything after it pass through once,
    // in order. Keep both directions independent for cancellation and streaming.
    fn forward(mut self, first: &[u8]) -> io::Result<i32> {
        self.input.write_all(first)?;
        std::thread::spawn(move || {
            let _ = io::copy(&mut io::stdin().lock(), &mut self.input);
        });
        io::copy(&mut self.output, &mut io::stdout().lock())?;
        Ok(self.child.wait()?.code().unwrap_or(1))
    }
}

fn next() -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    // Larger requests go straight into forwarding, including the remaining
    // bytes still buffered by the process-wide stdin reader.
    io::stdin()
        .lock()
        .take(65536)
        .read_until(b'\n', &mut line)?;
    Ok(line)
}

fn frame(line: &[u8]) -> Value {
    if line.last() == Some(&b'\n') {
        if let Ok(v) = serde_json::from_slice::<Value>(line) {
            if v["jsonrpc"] == "2.0" && (v["params"].is_null() || v["params"].is_object()) {
                return v;
            }
        }
    }
    Value::Null
}

fn request(v: &Value, name: &str) -> bool {
    v["method"] == name && (v["id"].is_string() || v["id"].is_number())
}

fn success(reply: &[u8], id: &Value) -> bool {
    let v = frame(reply);
    v["id"] == *id && v["result"].is_object()
}

// Only identical discovery parameters can reuse the SDK response. A new
// cursor or any other request resumes normal SDK handling.
fn idle_reply(message: &Value, discovery: &Value, result: &Value) -> Option<Value> {
    let result = if request(message, "ping") {
        json!({})
    } else if request(message, "tools/list") && message["params"] == discovery["params"] {
        result.clone()
    } else {
        return None;
    };
    Some(json!({"jsonrpc":"2.0","id":message["id"],"result":result}))
}

pub(super) fn run(mut command: Command) -> io::Result<i32> {
    let init = next()?;
    if init.is_empty() {
        return Ok(0);
    }
    let mut host = Host::start(&mut command)?;
    let hello = frame(&init);
    if !request(&hello, "initialize") {
        return host.forward(&init);
    }
    let response = host.exchange(&init)?;
    io::stdout().write_all(&response)?;
    if !success(&response, &hello["id"]) {
        return host.forward(&[]);
    }
    let ready = next()?;
    let notification = frame(&ready);
    if notification["method"] != "notifications/initialized" || notification.get("id").is_some() {
        return host.forward(&ready);
    }
    host.input.write_all(&ready)?;
    // Resolve the static catalog privately. No helper should be held while an
    // initialized client waits, pings or sends its first call without listing.
    let list = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{}}\n";
    let discovery = frame(list);
    let tools = host.exchange(list)?;
    if !success(&tools, &discovery["id"]) {
        return Err(io::Error::other("Spaces tool catalog unavailable"));
    }
    drop(host.input);
    host.child.wait()?;
    drop(host.output);
    drop(host.child);
    let catalog = frame(&tools);
    serve(&discovery, &catalog["result"])
}

fn serve(discovery: &Value, catalog: &Value) -> io::Result<i32> {
    use std::sync::Arc;
    let mut bridge = None;
    let mut pending: Vec<(Value, std::thread::JoinHandle<()>)> = Vec::new();
    let mut input = io::stdin().lock();
    loop {
        let mut line = Vec::new();
        (&mut input)
            .take(1024 * 1024 + 1)
            .read_until(b'\n', &mut line)?;
        if line.is_empty() {
            for (_, thread) in pending {
                let _ = thread.join();
            }
            return Ok(0);
        }
        if line.len() > 1024 * 1024 {
            if !line.ends_with(b"\n") {
                input.skip_until(b'\n')?;
            }
            writeln!(
                io::stdout(),
                "{}",
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Request too large"}})
            )?;
            continue;
        }
        let message = frame(&line);
        if let Some(reply) = idle_reply(&message, discovery, catalog) {
            writeln!(io::stdout(), "{reply}")?;
            continue;
        }
        let id = message["id"].clone();
        if id.is_null() {
            continue;
        }
        pending.retain(|(_, thread)| !thread.is_finished());
        let error = if request(&message, "tools/list") {
            writeln!(
                io::stdout(),
                "{}",
                json!({"jsonrpc":"2.0","id":id,"result":catalog})
            )?;
            continue;
        } else if !request(&message, "tools/call") {
            json!({"code":-32601,"message":"Method not found"})
        } else if pending.len() >= 16 || pending.iter().any(|(key, _)| *key == id) {
            json!({"code":-32000,"message":"Busy or duplicate request ID"})
        } else if !message["params"]["name"].is_string() {
            json!({"code":-32602,"message":"Invalid tool name"})
        } else {
            if bridge.is_none() {
                bridge = Some(Arc::new(shared::Bridge::new().map_err(io::Error::other)?));
            }
            let client = Arc::clone(bridge.as_ref().unwrap());
            let known = catalog["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|t| t["name"] == message["params"]["name"]));
            let task_id = id.clone();
            let thread = std::thread::spawn(move || {
                let result = client.call(&message["params"], known);
                let reply = json!({"jsonrpc":"2.0","id":task_id,"result":result});
                let _ = writeln!(io::stdout().lock(), "{reply}");
            });
            pending.push((id, thread));
            continue;
        };
        writeln!(
            io::stdout(),
            "{}",
            json!({"jsonrpc":"2.0","id":id,"error":error})
        )?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_repeat_discovery_and_ping_can_stay_idle() {
        let list = json!({"id":1,"method":"tools/list","params":{}});
        let tools = json!({"tools":[]});
        let mut next = list.clone();
        next["id"] = json!("two");
        let reply = idle_reply(&next, &list, &tools).unwrap();
        assert_eq!(reply["id"], "two");
        assert_eq!(reply["result"], tools);
        next["params"] = json!({"cursor":"new"});
        assert!(idle_reply(&next, &list, &tools).is_none());
        for method in ["tools/call", "notifications/cancelled", "initialize"] {
            next["method"] = json!(method);
            next["params"] = json!({});
            assert!(idle_reply(&next, &list, &tools).is_none());
        }
    }

    #[test]
    fn only_complete_requests_qualify_for_local_ping() {
        let line = b"{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"ping\"}\n";
        assert!(request(&frame(line), "ping"));
        assert!(!request(&frame(&line[..line.len() - 1]), "ping"));
        assert!(!request(&json!({"method":"ping"}), "ping"));
        assert!(!request(&json!({"method":"tools/call","id":0}), "ping"));
    }
}
