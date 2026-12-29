//! One lightweight stdio owner per client. The existing desktop service holds
//! the queue, tasks and browser connections. No global session or replay.
#[path = "../../runtime_wire.rs"]
mod wire;
use hmac::{Hmac, Mac};
use reqwest::blocking::{Client, Response};
use serde_json::{json, Value};
use sha2::Sha256;
use std::{env, fs, io::Read, path::PathBuf, time::Duration};
use wire::{valid_nonce, RuntimeDescriptor, RUNTIME_FILE, RUNTIME_PROTOCOL};

const OFFLINE: &str = "请先打开新版 AliasMode 单窗口版并使用本地工作区";
const UNKNOWN: &str = "操作结果未确认，请检查原任务，不要重复发送";

// Windows descriptors contain the process creation FILETIME. Checking it also
// rules out a stale file referring to a reused desktop PID.
fn process_start(pid: u32) -> Option<u64> {
    use windows::Win32::{
        Foundation::{CloseHandle, FILETIME},
        System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut start = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let result = GetProcessTimes(handle, &mut start, &mut exit, &mut kernel, &mut user);
        let _ = CloseHandle(handle);
        result.ok()?;
        Some((u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime))
    }
}

fn descriptor() -> Option<RuntimeDescriptor> {
    let path = env::var_os("ALIASMODE_RUNTIME_DESCRIPTOR")
        .map(PathBuf::from)
        .or_else(|| {
            Some(
                PathBuf::from(env::var_os("APPDATA")?)
                    .join("com.aliasmode.desktop")
                    .join(RUNTIME_FILE),
            )
        })?;
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(16385)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 16384 {
        return None;
    }
    let d: RuntimeDescriptor = serde_json::from_slice(&bytes).ok()?;
    if d.protocol != RUNTIME_PROTOCOL
        || d.app_version != env!("CARGO_PKG_VERSION")
        || d.readiness != "local"
        || d.port == 0
        || d.created_at == 0
        || !valid_nonce(&d.generation)
        || !valid_nonce(&d.nonce)
        || process_start(d.desktop_pid)?.to_string() != d.desktop_started_at
        || process_start(d.sidecar_pid).is_none()
    {
        return None;
    }
    Some(d)
}

fn bounded(response: Response, limit: u64) -> Option<Value> {
    if !response.status().is_success() || response.content_length().is_some_and(|v| v > limit) {
        return None;
    }
    let mut bytes = Vec::new();
    response.take(limit + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() > limit as usize {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn owner(key: &[u8; 32], meta: &Value) -> (&'static str, String) {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("fixed HMAC key");
    for (field, kind) in [("threadId", "thread"), ("sessionId", "session")] {
        if let Some(value) = meta[field]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 256)
        {
            mac.update(kind.as_bytes());
            mac.update(b"|");
            mac.update(value.as_bytes());
            return (kind, hex::encode(mac.finalize().into_bytes()));
        }
    }
    mac.update(b"stdio");
    ("client", hex::encode(mac.finalize().into_bytes()))
}

pub struct Bridge {
    client: Client,
    key: zeroize::Zeroizing<[u8; 32]>,
}

impl Bridge {
    pub fn new() -> Result<Self, reqwest::Error> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(120))
            .pool_max_idle_per_host(0)
            .build()?;
        Ok(Self {
            client,
            key: zeroize::Zeroizing::new(rand::random()),
        })
    }

    fn invoke(&self, op: &str, params: &Value) -> Result<Value, String> {
        let mut data = match params.get("arguments") {
            None => json!({}),
            Some(v) if v.is_object() => v.clone(),
            _ => return Err("Invalid tool arguments".into()),
        };
        let (kind, key) = owner(&self.key, &params["_meta"]);
        data["op"] = json!(op);
        data["callerKind"] = json!(kind);
        data["callerKey"] = json!(key);
        let d = descriptor().ok_or(OFFLINE)?;
        let base = format!("http://127.0.0.1:{}", d.port);
        let health = self
            .client
            .get(format!("{base}/ui/api/health"))
            .timeout(Duration::from_secs(2))
            .send()
            .ok()
            .and_then(|r| bounded(r, 16384))
            .ok_or(OFFLINE)?;
        if health["ok"] != true
            || health["version"] != d.app_version
            || health["instance"] != d.generation
        {
            return Err(OFFLINE.into());
        }
        // Never retry after dispatch, including a dropped response to a click.
        let response = self
            .client
            .post(format!("{base}/api/agent/v1/spaces"))
            .bearer_auth(&d.nonce)
            .header("x-aliasmode-instance", d.generation)
            .json(&data)
            .send()
            .map_err(|_| UNKNOWN)?;
        let reply = bounded(response, 16 * 1024 * 1024).ok_or(UNKNOWN)?;
        if reply["protocol"] != "aliasmode-agent-v1" || reply["id"] != 1 {
            return Err(UNKNOWN.into());
        }
        match reply["ok"].as_bool() {
            Some(true) => reply.get("result").cloned().ok_or_else(|| UNKNOWN.into()),
            Some(false) => Err(reply["error"]["message"]
                .as_str()
                .unwrap_or("AI Space failed")
                .to_owned()),
            None => Err(UNKNOWN.into()),
        }
    }

    pub fn call(&self, params: &Value, known: bool) -> Value {
        let op = params["name"]
            .as_str()
            .and_then(|s| s.strip_prefix("space_"))
            .unwrap_or("");
        let result = if known {
            self.invoke(op, params)
        } else {
            Err("Unknown Space tool".to_string())
        };
        let (text, failed) = match result {
            Ok(value) => {
                let failed = op=="click" && value["outcome"].as_str().is_some_and(|v|v!="executed");
                (value.to_string(),failed)
            }
            Err(message) if op=="click" => (json!({"outcome":"unknown","notice":"点击未确认。请检查页面，不要重复提交","message":message}).to_string(),true),
            Err(message) => (message,true),
        };
        let mut out = json!({"content":[{"type":"text","text":text}]});
        if failed {
            out["isError"] = json!(true);
        }
        out
    }
}

#[test]
fn owner_scope_and_precedence() {
    let a = owner(&[1; 32], &json!({"threadId":"a", "sessionId":"b"}));
    assert_eq!(a, owner(&[1; 32], &json!({"threadId":"a"})));
    assert_ne!(a, owner(&[2; 32], &json!({"threadId":"a"})));
    assert_ne!(a, owner(&[1; 32], &json!({"sessionId":"a"})));
    assert_eq!(
        owner(&[1; 32], &json!({"threadId":" ", "sessionId":"b"})).0,
        "session"
    );
    assert_eq!(owner(&[1; 32], &Value::Null).0, "client");
}
