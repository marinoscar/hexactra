//! A 500 MiB `download_pull` with flat memory (E57.11, #1145).
//!
//! In a test binary of its own, with one test: the process's peak resident
//! memory is read before and after, and nothing else may run meanwhile.
//! The file is sparse (no disk is used); the fabric counts the parts and
//! lets go of them, as a store that spools to disk does.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use chrono::Utc;
use hexactra_agent::browser_bridge::BrowserBridge;
use hexactra_agent::download_pull::{
    self, BridgeBrowser, PullCtx, PullFabric, PullRequest, PullTracker,
};
use hexactra_agent::files::{FilesConfig, NodeFiles};
use hexactra_client::ClientError;
use hexactra_core::bridge::{read_frame, write_frame};
use hexactra_core::downloads::DownloadPullResult;
use hexactra_core::transfer::{
    TransferDirection, TransferState, TransferView, TRANSFER_FILE_MAX_BYTES, TRANSFER_PART_SIZE,
};
use serde_json::{json, Value};
use tokio::net::UnixStream;
use uuid::Uuid;

const SIZE: u64 = 500 * 1024 * 1024;
/// sha256 of 500 MiB of zero bytes (`head -c 524288000 /dev/zero | sha256sum`).
const SHA_OF_ZEROS: &str = "a08a92258f621b55d08ad1e84c90c2ea6286fc6b6c9a4dfa7156afb16c190170";
/// What the pull may add to the process's peak memory: a few parts of
/// 8 MiB, nowhere near the file.
const MAX_GROWTH_KB: u64 = 64 * 1024;

/// Peak resident set size of this process, in kB.
fn peak_rss_kb() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("VmHWM:"))
        .and_then(|v| v.trim().trim_end_matches("kB").trim().parse().ok())
        .expect("VmHWM")
}

struct CountingFabric {
    id: Uuid,
    bytes: AtomicU64,
    parts: AtomicU64,
    largest_part: AtomicU64,
}

impl CountingFabric {
    fn view(&self, session: Uuid, size: u64, state: TransferState) -> TransferView {
        TransferView {
            transfer_id: self.id,
            session_id: session,
            direction: TransferDirection::Up,
            state,
            size,
            received: 0,
            part_size: TRANSFER_PART_SIZE,
            parts: 0,
            received_parts: Vec::new(),
            sha256: None,
            abort_reason: None,
            created_at: Utc::now(),
            expires_at: Utc::now(),
        }
    }
}

#[async_trait::async_trait]
impl PullFabric for CountingFabric {
    async fn create(&self, session: Uuid, size: u64) -> Result<TransferView, ClientError> {
        Ok(self.view(session, size, TransferState::Open))
    }
    async fn state(&self, _transfer: Uuid) -> Result<TransferView, ClientError> {
        Err(ClientError::Decode("not asked".into()))
    }
    async fn put_part(&self, _transfer: Uuid, n: u32, bytes: Bytes) -> Result<(), ClientError> {
        assert_eq!(n as u64, self.parts.fetch_add(1, Ordering::SeqCst));
        self.bytes.fetch_add(bytes.len() as u64, Ordering::SeqCst);
        self.largest_part
            .fetch_max(bytes.len() as u64, Ordering::SeqCst);
        Ok(())
    }
    async fn complete(&self, _t: Uuid, _sha256: String) -> Result<TransferView, ClientError> {
        Ok(self.view(Uuid::nil(), SIZE, TransferState::Complete))
    }
    async fn abort(&self, _transfer: Uuid) -> Result<(), ClientError> {
        Ok(())
    }
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_500_mib_pull_keeps_memory_flat() {
    let dir = tempfile::tempdir().unwrap();
    let files = Arc::new(NodeFiles::per_profile(
        &dir.path().join("profiles"),
        FilesConfig {
            files_keep_hours: 24,
            files_min_free_bytes: 0,
        },
    ));
    let roots = files.roots("default").unwrap();
    let session = Uuid::new_v4();
    let path = roots.download_dir(session, 7).join("video.bin");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    // Sparse: 500 MiB of zeros that take no disk.
    std::fs::File::create(&path).unwrap().set_len(SIZE).unwrap();

    let sock = dir.path().join("run/bridge.sock");
    let bridge = BrowserBridge::bind(&sock).await.unwrap();
    let ext = UnixStream::connect(&sock).await.unwrap();
    let (mut rd, mut wr) = ext.into_split();
    write_frame(&mut wr, br#"{"type":"hello","version":"9.9"}"#, 1 << 20)
        .await
        .unwrap();
    assert!(bridge.wait_connected(Duration::from_secs(5)).await);
    {
        let path = path.clone();
        tokio::spawn(async move {
            while let Ok(Some(f)) = read_frame(&mut rd, 1 << 20).await {
                let req: Value = serde_json::from_slice(&f).unwrap();
                let result = match req["action"]["type"].as_str() {
                    Some("downloads_poll") => json!({ "downloads": [{
                        "download_id": 7, "state": "complete", "rule": "request_tab", "name": "video.bin",
                        "mime": "application/octet-stream", "bytes_received": SIZE, "total_bytes": SIZE, "path": path,
                    }], "cursor": 1, "unattributed_total": 0 }),
                    _ => json!({ "download_id": 7, "released": true, "file_removed": false }),
                };
                let resp =
                    json!({ "type": "response", "id": req["id"], "ok": true, "result": result });
                let _ = write_frame(&mut wr, resp.to_string().as_bytes(), 1 << 20).await;
            }
        });
    }
    let fabric = Arc::new(CountingFabric {
        id: Uuid::new_v4(),
        bytes: AtomicU64::new(0),
        parts: AtomicU64::new(0),
        largest_part: AtomicU64::new(0),
    });
    let ctx = PullCtx {
        fabric: fabric.clone(),
        tracker: PullTracker::new(),
        max_file_bytes: TRANSFER_FILE_MAX_BYTES,
    };
    let browser = BridgeBrowser {
        bridge: &bridge,
        session,
        allowed_domains: &[],
    };
    let req = PullRequest {
        profile: "default",
        session,
        op_id: Uuid::new_v4(),
        download_id: 7,
        deadline: Utc::now() + chrono::Duration::seconds(600),
    };

    let before = peak_rss_kb();
    let r = download_pull::run(&ctx, &browser, &files, &req).await;
    let after = peak_rss_kb();

    assert!(r.ok, "{:?}", r.error);
    let got: DownloadPullResult = serde_json::from_value(r.result.unwrap()).unwrap();
    assert_eq!(got.size, SIZE);
    assert_eq!(got.sha256, SHA_OF_ZEROS);
    assert_eq!(fabric.bytes.load(Ordering::SeqCst), SIZE);
    assert_eq!(
        fabric.parts.load(Ordering::SeqCst),
        SIZE.div_ceil(TRANSFER_PART_SIZE)
    );
    assert_eq!(
        fabric.largest_part.load(Ordering::SeqCst),
        TRANSFER_PART_SIZE
    );
    assert!(!path.exists());
    let grew = after.saturating_sub(before);
    assert!(
        grew < MAX_GROWTH_KB,
        "peak memory grew by {grew} kB while 500 MiB were pulled (before {before} kB, after {after} kB)"
    );
    println!("500 MiB pulled; peak memory grew by {grew} kB");
}
