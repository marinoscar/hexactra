//! Architecture rules of the fabric's file actions (E57.24, #1158; epic
//! E57 #1133, design rules "Bytes travel by handle, never inside a control
//! message" and "No model text becomes a node path").
//!
//! Every file action the console can send, and the result of a pull, is
//! walked as JSON: no field can carry bytes or a node path, and a field a
//! caller adds (`path`, `bytes`) is dropped on the way in, never kept. The
//! key check is a function, so this file also proves that it FIRES.

use hexactra_core::downloads::DownloadPullResult;
use hexactra_core::remote::RemoteAction;
use serde_json::{json, Value};

/// A key that, on a file action or a pull result, would mean bytes or a
/// node path travel in a control message.
const FORBIDDEN: &[&str] = &[
    "bytes",
    "data",
    "content",
    "contents",
    "body",
    "base64",
    "blob",
    "path",
    "paths",
    "file_path",
    "dir",
    "directory",
    "filename",
];

/// Every key of `v`, at any depth.
fn keys(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Object(m) => {
            for (k, x) in m {
                out.push(k.clone());
                keys(x, out);
            }
        }
        Value::Array(a) => a.iter().for_each(|x| keys(x, out)),
        _ => {}
    }
}

fn forbidden_keys(v: &Value) -> Vec<String> {
    let mut all = Vec::new();
    keys(v, &mut all);
    all.into_iter()
        .filter(|k| FORBIDDEN.contains(&k.as_str()))
        .collect()
}

const SHA: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const TRANSFER: &str = "00000000-0000-4000-8000-000000000001";

/// One of each file action the console sends (E57.10, E57.11, E57.14, E57.15).
fn file_actions() -> Vec<Value> {
    vec![
        json!({ "type": "downloads_poll" }),
        json!({ "type": "downloads_poll", "since": 7 }),
        json!({ "type": "download_url", "url": "https://bank.example.test/statement.pdf" }),
        json!({ "type": "download_cancel", "download_id": 3 }),
        json!({ "type": "download_release", "download_id": 3 }),
        json!({ "type": "download_pull", "download_id": 3 }),
        json!({ "type": "print_pdf" }),
        json!({ "type": "print_pdf", "landscape": true, "background": false, "tab_id": 4 }),
        json!({ "type": "save_dialog_accept" }),
        json!({ "type": "save_pull", "save_id": TRANSFER }),
        json!({ "type": "upload_file", "target": { "selector": "#file" }, "files": [{ "transfer_id": TRANSFER, "name": "invoice.pdf", "size": 41, "sha256": SHA }] }),
        json!({ "type": "upload_file", "target": { "x": 10, "y": 20 }, "files": [{ "transfer_id": TRANSFER, "name": "a.txt", "size": 1, "sha256": SHA }], "tab_id": 2 }),
    ]
}

#[test]
fn no_file_action_carries_bytes_or_a_node_path() {
    for sent in file_actions() {
        let action: RemoteAction =
            serde_json::from_value(sent.clone()).unwrap_or_else(|e| panic!("{sent}: {e}"));
        let back = serde_json::to_value(&action).unwrap();
        assert_eq!(forbidden_keys(&back), Vec::<String>::new(), "{back}");
    }
}

#[test]
fn a_path_or_bytes_a_caller_adds_to_a_file_is_dropped_never_kept() {
    let sent = json!({ "type": "upload_file", "target": { "selector": "#file" }, "files": [{ "transfer_id": TRANSFER, "name": "invoice.pdf", "size": 41, "sha256": SHA, "path": "/etc/passwd", "bytes": "aGVsbG8=" }] });
    // Either refused or dropped: never a field of the action.
    if let Ok(action) = serde_json::from_value::<RemoteAction>(sent) {
        let back = serde_json::to_value(&action).unwrap();
        assert_eq!(forbidden_keys(&back), Vec::<String>::new(), "{back}");
        assert!(!back.to_string().contains("/etc/passwd"));
    }
    // An upload target is a selector or a point, nothing else (unknown fields are refused).
    let with_path = json!({ "type": "upload_file", "target": { "selector": "#f", "path": "/etc/passwd" }, "files": [{ "transfer_id": TRANSFER, "name": "a", "size": 1, "sha256": SHA }] });
    assert!(serde_json::from_value::<RemoteAction>(with_path).is_err());
}

#[test]
fn a_pull_result_is_a_handle_and_metadata() {
    let r = DownloadPullResult {
        transfer_id: TRANSFER.parse().unwrap(),
        size: 41,
        sha256: SHA.into(),
        name: "statement.pdf".into(),
        mime_hint: "application/pdf".into(),
        origin_domain: Some("bank.example.test".into()),
    };
    let v = serde_json::to_value(&r).unwrap();
    let mut all = Vec::new();
    keys(&v, &mut all);
    all.sort();
    assert_eq!(
        all,
        [
            "mime_hint",
            "name",
            "origin_domain",
            "sha256",
            "size",
            "transfer_id"
        ]
    );
}

#[test]
fn the_key_rule_fires() {
    assert_eq!(
        forbidden_keys(&json!({ "type": "upload_file", "files": [{ "path": "/x" }] })),
        ["path"]
    );
    assert_eq!(
        forbidden_keys(&json!({ "type": "x", "bytes": "AA==", "deep": { "content": 1 } })).len(),
        2
    );
    assert_eq!(
        forbidden_keys(&json!({ "type": "download_pull", "download_id": 1 })),
        Vec::<String>::new()
    );
}
