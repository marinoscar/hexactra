//! One agent loop, and it is not in Rust (#588, `docs/decisions/one-agent-loop.md`), extended to phone
//! calls (epic E64 #1503, E64.23 #1526; decision record `console/docs/decisions/voice-calls.md`).
//!
//! The loop that plans and the voice model that talks on a call live in the console (TypeScript) and in the
//! voice worker (`console/apps/voice-worker`). The Rust side is the fabric: it executes browser and desktop
//! actions, it plans nothing, it calls no model and it places no call. Three rules over the workspace:
//!
//! 1. no crate is a planning loop, a model client or a call engine (by its name);
//! 2. no crate depends on a model or voice SDK (any dependency table of any manifest);
//! 3. no Rust source calls a model, a voice or telephony API, or plans a call (endpoints and symbols).
//!
//! Each rule is a function over text, so this file also proves that each one FIRES.

use std::fs;
use std::path::{Path, PathBuf};

/// Crate names that would be a second loop, a model client or a call engine.
const CRATE_NAME: &[&str] = &[
    "planning",
    "planner",
    "model-adapter",
    "model-client",
    "agent-run",
    "execution",
    "llm",
    "voice",
    "telephony",
    "call-engine",
    "phone",
];

/// Dependency names (prefixes) of model, voice and telephony SDKs.
const SDK: &[&str] = &[
    "async-openai",
    "openai",
    "anthropic",
    "llm",
    "ollama",
    "genai",
    "google-generative",
    "mistral",
    "langchain",
    "rig-core",
    "candle",
    "whisper",
    "tiktoken",
    "livekit",
    "twilio",
    "telnyx",
    "vonage",
    "plivo",
];

/// Source text that calls a model, a voice or telephony API, or plans a call.
const SOURCE: &[&str] = &[
    "api.openai.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "/chat/completions",
    "/v1/responses",
    "/v1/realtime",
    "livekit.cloud",
    "api.telnyx.com",
    "api.twilio.com",
    "fn place_call",
    "fn plan_call",
    "fn plan_next",
    "fn plan_step",
    "phone_call",
    "send_dtmf",
    "CallBrief",
    "voice_model",
    "VoiceModel",
    "CallEngine",
];

fn workspace() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

fn crate_dirs() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = fs::read_dir(workspace().join("crates"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.join("Cargo.toml").is_file())
        .collect();
    out.sort();
    out
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for e in entries {
        let p = e.unwrap().path();
        if p.is_dir() {
            if p.file_name().is_some_and(|n| n == "target") {
                continue;
            }
            rust_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

/// Rule 1 on one crate's directory name.
fn crate_name_violations(name: &str) -> Vec<String> {
    CRATE_NAME
        .iter()
        .filter(|w| name.contains(*w))
        .map(|w| format!("crate {name}: named like a loop, a model client or a call engine ({w})"))
        .collect()
}

/// The dependency names of a manifest (every table whose header names `dependencies`).
fn dependencies(manifest: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut inside = false;
    for line in manifest.lines() {
        let l = line.trim();
        if l.starts_with('[') {
            inside = l.contains("dependencies");
            // `[dependencies.foo]`
            if let Some(name) = l.trim_matches(['[', ']']).strip_prefix("dependencies.") {
                out.push(name.trim().to_string());
            }
            continue;
        }
        if !inside || l.is_empty() || l.starts_with('#') {
            continue;
        }
        let key = l
            .split(['=', '.'])
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches('"');
        if !key.is_empty() {
            out.push(key.to_string());
        }
    }
    out
}

/// Rule 2 on one manifest.
fn dependency_violations(rel: &str, manifest: &str) -> Vec<String> {
    dependencies(manifest)
        .into_iter()
        .filter(|d| SDK.iter().any(|s| d == s || d.starts_with(&format!("{s}-")) || d.starts_with(&format!("{s}_"))))
        .map(|d| format!("{rel}: depends on {d}, a model or voice SDK; the fabric calls no model and places no call"))
        .collect()
}

/// Rule 3 on one source.
fn source_violations(rel: &str, source: &str) -> Vec<String> {
    SOURCE
        .iter()
        .filter(|w| source.contains(*w))
        .map(|w| format!("{rel}: names {w}; models and calls are the console's and the voice worker's, never the fabric's"))
        .collect()
}

#[test]
fn no_crate_is_a_loop_a_model_client_or_a_call_engine() {
    let dirs = crate_dirs();
    assert!(dirs.len() > 10, "the crates were not found");
    let found: Vec<String> = dirs
        .iter()
        .flat_map(|d| crate_name_violations(&d.file_name().unwrap().to_string_lossy()))
        .collect();
    assert_eq!(found, Vec::<String>::new());
}

#[test]
fn no_crate_depends_on_a_model_or_voice_sdk() {
    let mut manifests: Vec<PathBuf> = crate_dirs().iter().map(|d| d.join("Cargo.toml")).collect();
    manifests.push(workspace().join("Cargo.toml"));
    manifests.push(workspace().join("tests/Cargo.toml"));
    let mut found = Vec::new();
    let mut seen = 0;
    for m in manifests {
        let text = fs::read_to_string(&m).unwrap();
        seen += dependencies(&text).len();
        found.extend(dependency_violations(
            &m.strip_prefix(workspace()).unwrap().display().to_string(),
            &text,
        ));
    }
    assert!(seen > 50, "the dependency tables were not read");
    assert_eq!(found, Vec::<String>::new());
}

#[test]
fn no_rust_source_calls_a_model_or_plans_a_call() {
    let mut files = Vec::new();
    for d in crate_dirs() {
        rust_files(&d, &mut files);
    }
    assert!(files.len() > 100, "the Rust sources were not found");
    let found: Vec<String> = files
        .iter()
        .flat_map(|p| {
            let rel = p.strip_prefix(workspace()).unwrap().display().to_string();
            source_violations(&rel, &fs::read_to_string(p).unwrap())
        })
        .collect();
    assert_eq!(found, Vec::<String>::new());
}

#[test]
fn each_rule_fires() {
    assert_eq!(crate_name_violations("hexactra-planning-loop").len(), 1);
    assert_eq!(crate_name_violations("hexactra-voice-worker").len(), 1);
    assert!(crate_name_violations("hexactra-agent").is_empty());

    let manifest = "[package]\nname = \"x\"\n\n[dependencies]\nserde.workspace = true\nasync-openai = \"0.28\"\n\n[target.'cfg(unix)'.dependencies]\nlivekit-api = \"0.4\"\n\n[dependencies.twilio]\nversion = \"1\"\n\n[features]\nopenai = []\n";
    assert_eq!(
        dependency_violations("crates/x/Cargo.toml", manifest).len(),
        3
    );
    assert!(dependency_violations(
        "crates/x/Cargo.toml",
        "[dependencies]\nserde = \"1\"\nreqwest = \"0.12\"\n"
    )
    .is_empty());

    assert_eq!(
        source_violations(
            "crates/x/src/lib.rs",
            "let url = \"https://api.openai.com/v1/chat/completions\";"
        )
        .len(),
        2
    );
    assert_eq!(
        source_violations("crates/x/src/call.rs", "pub fn place_call(to: &str) {}").len(),
        1
    );
    assert_eq!(
        source_violations(
            "crates/x/src/sip.rs",
            "const ROOM: &str = \"wss://x.livekit.cloud\";"
        )
        .len(),
        1
    );
    assert!(source_violations(
        "crates/x/src/lib.rs",
        "// Enter the code sent to your phone"
    )
    .is_empty());
}
