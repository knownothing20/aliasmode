use serde::{Deserialize, Serialize};

pub const RUNTIME_PROTOCOL: &str = "aliasmode-runtime-v1";
pub const RUNTIME_FILE: &str = "agent-runtime.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDescriptor {
    pub protocol: String,
    pub app_version: String,
    pub generation: String,
    pub nonce: String,
    pub port: u16,
    pub desktop_pid: u32,
    pub desktop_started_at: String,
    pub sidecar_pid: u32,
    pub readiness: String,
    pub created_at: u64,
}

pub fn valid_nonce(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}
