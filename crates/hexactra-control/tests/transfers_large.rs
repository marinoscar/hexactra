//! A 500 MiB transfer in each direction over real HTTP with flat memory
//! (E57.7, #1141). Alone in its own test binary, so the resident memory it
//! measures is this test's and the server's, nothing else's.
//!
//! The bytes are generated part by part and hashed as they are read back;
//! neither end ever holds more than one 8 MiB part.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use hexactra_client::{ControlClient, HostClient};
use hexactra_control::runtime::transfers::{TransferConfig, TransferStore};
use hexactra_control::runtime::{self, ApiState, RuntimeStore};
use hexactra_core::remote::{CreateSessionRequest, RegisterHostRequest};
use hexactra_core::transfer::{
    CreateTransferRequest, TransferDirection, TransferState, TRANSFER_FILE_MAX_BYTES,
    TRANSFER_PART_SIZE,
};
use sha2::{Digest, Sha256};

const OPERATOR: &str = "operator-token-0123456789abcdefgh";
const SIZE: u64 = TRANSFER_FILE_MAX_BYTES;
const MIB: u64 = 1024 * 1024;
/// "Flat": far below the file's size. The process may grow by a few parts'
/// worth of buffers (one 8 MiB part on each end, sockets, allocator slack).
const MAX_GROWTH: u64 = 96 * MIB;

/// Resident memory of this process, in bytes (Linux).
fn resident() -> u64 {
    let statm = std::fs::read_to_string("/proc/self/statm").expect("/proc/self/statm");
    let pages: u64 = statm.split_whitespace().nth(1).unwrap().parse().unwrap();
    pages * 4096
}

/// Part `n` of the generated file: a fixed pattern stamped with the part's
/// number, so every part differs and a misplaced part changes the hash.
fn fill_part(buf: &mut [u8], n: u64) {
    for (i, chunk) in buf.chunks_mut(8).enumerate() {
        let v = (n << 32 | i as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let bytes = v.to_le_bytes();
        chunk.copy_from_slice(&bytes[..chunk.len()]);
    }
}

fn part_len(n: u64) -> usize {
    TRANSFER_PART_SIZE.min(SIZE - n * TRANSFER_PART_SIZE) as usize
}

/// sha256 of the generated file, computed without holding it.
fn expected_sha256() -> String {
    let mut h = Sha256::new();
    let mut buf = vec![0u8; TRANSFER_PART_SIZE as usize];
    for n in 0..SIZE.div_ceil(TRANSFER_PART_SIZE) {
        let part = &mut buf[..part_len(n)];
        fill_part(part, n);
        h.update(&*part);
    }
    hex::encode(h.finalize())
}

/// Read a content response chunk by chunk: its length and sha256.
async fn drain(mut resp: reqwest::Response) -> (u64, String) {
    let mut h = Sha256::new();
    let mut len = 0u64;
    while let Some(chunk) = resp.chunk().await.unwrap() {
        len += chunk.len() as u64;
        h.update(&chunk);
    }
    (len, hex::encode(h.finalize()))
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn five_hundred_mebibytes_each_way_with_flat_memory() {
    let dir = tempfile::tempdir().unwrap();
    let transfers = TransferStore::open(TransferConfig::new(dir.path())).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let mut state = ApiState::new(RuntimeStore::new(), OPERATOR);
    state.transfers = transfers.clone();
    tokio::spawn(runtime::serve(listener, state, std::future::pending()));

    let console = ControlClient::new(&url, OPERATOR).unwrap();
    let host = HostClient::new(&url, OPERATOR).unwrap();
    let host_id = host
        .register(&RegisterHostRequest {
            name: "home".into(),
            version: "1.0".into(),
            host_id: None,
            viewer_url: None,
            mode: None,
            desktop: false,
            bluetooth: None,
        })
        .await
        .unwrap()
        .host_id;
    host.next(host_id, true, Duration::from_millis(10))
        .await
        .unwrap();
    let sid = console
        .create_session(&CreateSessionRequest {
            host_id: Some(host_id),
            ..Default::default()
        })
        .await
        .unwrap()
        .id;
    let parts = SIZE.div_ceil(TRANSFER_PART_SIZE);
    assert_eq!(parts, 63);
    let want = expected_sha256();
    let mut buf = vec![0u8; TRANSFER_PART_SIZE as usize];

    // Warm up both paths with one part, so the baseline already has the
    // connection pool, the runtime's threads and one part's buffers.
    fill_part(&mut buf, 0);
    let warm = host
        .create_transfer(host_id, sid, TRANSFER_PART_SIZE, None)
        .await
        .unwrap()
        .transfer_id;
    host.put_transfer_part(host_id, warm, 0, buf.clone())
        .await
        .unwrap();
    host.complete_transfer(host_id, warm, None).await.unwrap();
    drain(console.transfer_content(warm, None, 0).await.unwrap()).await;
    console.delete_transfer(warm, None).await.unwrap();

    // Sample resident memory for the whole run.
    let baseline = resident();
    let peak = Arc::new(AtomicU64::new(baseline));
    let stop = Arc::new(AtomicBool::new(false));
    let sampler = {
        let (peak, stop) = (peak.clone(), stop.clone());
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                peak.fetch_max(resident(), Ordering::Relaxed);
                std::thread::sleep(Duration::from_millis(10));
            }
        })
    };
    let started = Instant::now();

    // Up: the node sends 500 MiB, the console reads it back.
    let up = host
        .create_transfer(host_id, sid, SIZE, None)
        .await
        .unwrap()
        .transfer_id;
    for n in 0..parts {
        let part = &mut buf[..part_len(n)];
        fill_part(part, n);
        host.put_transfer_part(host_id, up, n as u32, part.to_vec())
            .await
            .unwrap();
    }
    let done = host
        .complete_transfer(host_id, up, Some(want.clone()))
        .await
        .unwrap();
    assert_eq!(done.state, TransferState::Complete);
    assert_eq!(done.received, SIZE);
    assert_eq!(done.sha256.as_deref(), Some(want.as_str()));
    let spooled = std::fs::metadata(dir.path().join(format!("{up}.transfer"))).unwrap();
    assert_eq!(spooled.len(), SIZE);
    let (len, got) = drain(console.transfer_content(up, None, 0).await.unwrap()).await;
    assert_eq!((len, got.as_str()), (SIZE, want.as_str()));
    // A read that resumes in the middle gets the rest.
    let from = 300 * MIB + 17;
    let resp = console.transfer_content(up, None, from).await.unwrap();
    assert_eq!(resp.status(), 206);
    assert_eq!(drain(resp).await.0, SIZE - from);
    console.delete_transfer(up, None).await.unwrap();
    let up_secs = started.elapsed().as_secs_f64();

    // Down: the console sends 500 MiB, the node reads it.
    let down = console
        .create_transfer(
            sid,
            &CreateTransferRequest {
                direction: TransferDirection::Down,
                size: SIZE,
                sha256: Some(want.clone()),
                owner_id: None,
            },
        )
        .await
        .unwrap()
        .transfer_id;
    for n in 0..parts {
        let part = &mut buf[..part_len(n)];
        fill_part(part, n);
        console
            .put_transfer_part(down, None, n as u32, part.to_vec())
            .await
            .unwrap();
    }
    let done = console.complete_transfer(down, None, None).await.unwrap();
    assert_eq!(done.sha256.as_deref(), Some(want.as_str()));
    let (len, got) = drain(host.transfer_content(host_id, down, 0).await.unwrap()).await;
    assert_eq!((len, got.as_str()), (SIZE, want.as_str()));
    console.delete_transfer(down, None).await.unwrap();

    stop.store(true, Ordering::Relaxed);
    sampler.join().unwrap();
    let peak = peak.load(Ordering::Relaxed);
    let growth = peak.saturating_sub(baseline);
    println!(
        "500 MiB up in {up_secs:.1} s, both ways in {:.1} s; resident memory: baseline {} MiB, peak {} MiB (growth {} MiB)",
        started.elapsed().as_secs_f64(),
        baseline / MIB,
        peak / MIB,
        growth / MIB,
    );
    assert!(
        growth < MAX_GROWTH,
        "resident memory grew by {} MiB while moving 500 MiB twice (limit {} MiB)",
        growth / MIB,
        MAX_GROWTH / MIB
    );
    // Nothing is left on disk.
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}
