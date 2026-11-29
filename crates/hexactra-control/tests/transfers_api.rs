//! The transfer store over real HTTP (E57.7, #1141): both directions, the
//! host and client doors, who may reach what, typed refusals and `Range`.

use std::time::Duration;

use hexactra_client::{ClientError, ControlClient, HostClient};
use hexactra_control::runtime::transfers::TransferStore;
use hexactra_control::runtime::{self, ApiState, RuntimeStore};
use hexactra_core::remote::{CreateSessionRequest, RegisterHostRequest};
use hexactra_core::transfer::{CreateTransferRequest, TransferDirection, TransferState};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const OPERATOR: &str = "operator-token-0123456789abcdefgh";
/// A small part size, so a few kilobytes are several parts.
const PART: u64 = 1024;

struct Server {
    url: String,
    transfers: TransferStore,
}

async fn start_with(transfers: TransferStore) -> Server {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let mut state = ApiState::new(RuntimeStore::new(), OPERATOR);
    state.transfers = transfers.clone();
    tokio::spawn(runtime::serve(listener, state, std::future::pending()));
    Server { url, transfers }
}

async fn start() -> Server {
    start_with(TransferStore::temporary_with(|c| {
        c.part_size = PART;
        c.max_bytes = 64 * 1024;
        c.total_bytes = 100 * 1024;
    }))
    .await
}

struct Node {
    id: Uuid,
    token: String,
    client: HostClient,
}

/// Enroll a host with its own credential and bring it online.
async fn node(url: &str, name: &str) -> Node {
    let operator = ControlClient::new(url, OPERATOR).unwrap();
    let e = operator
        .create_enrollment(Some(name), Some(Duration::from_secs(600)))
        .await
        .unwrap();
    let e = HostClient::enroll(url, e["enrollment_token"].as_str().unwrap(), name, "1.0")
        .await
        .unwrap();
    let client = HostClient::new(url, &e.host_token).unwrap();
    client
        .register(&RegisterHostRequest {
            name: name.into(),
            version: "1.0".into(),
            host_id: None,
            viewer_url: None,
            mode: None,
            desktop: false,
            bluetooth: None,
        })
        .await
        .unwrap();
    client
        .next(e.host_id, true, Duration::from_millis(10))
        .await
        .unwrap();
    Node {
        id: e.host_id,
        token: e.host_token,
        client,
    }
}

async fn session(url: &str, host: &Node, owner: Option<&str>) -> Uuid {
    ControlClient::new(url, OPERATOR)
        .unwrap()
        .create_session(&CreateSessionRequest {
            host_id: Some(host.id),
            owner_id: owner.map(str::to_string),
            ..Default::default()
        })
        .await
        .unwrap()
        .id
}

fn data(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i * 31 % 251) as u8).collect()
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn code(e: ClientError) -> (u16, String) {
    match e {
        ClientError::Api { status, code, .. } => (status, code),
        other => panic!("not an API error: {other}"),
    }
}

fn refused(status: u16, code: &str) -> (u16, String) {
    (status, code.to_string())
}

fn spool_files(s: &Server) -> usize {
    std::fs::read_dir(&s.transfers.config().dir)
        .map(|d| d.count())
        .unwrap_or(0)
}

async fn read_all(resp: reqwest::Response) -> Vec<u8> {
    resp.bytes().await.unwrap().to_vec()
}

#[tokio::test]
async fn up_the_node_sends_and_the_console_reads() {
    let s = start().await;
    let host = node(&s.url, "home").await;
    let sid = session(&s.url, &host, Some("owner-a")).await;
    let console = ControlClient::new(&s.url, OPERATOR).unwrap();
    let bytes = data(2500);

    let t = host
        .client
        .create_transfer(host.id, sid, bytes.len() as u64, None)
        .await
        .unwrap();
    assert_eq!(t.direction, TransferDirection::Up);
    assert_eq!((t.parts, t.part_size, t.session_id), (3, PART, sid));
    let id = t.transfer_id;
    for (n, part) in bytes.chunks(PART as usize).enumerate() {
        host.client
            .put_transfer_part(host.id, id, n as u32, part.to_vec())
            .await
            .unwrap();
    }
    // The console sees it arrive, but cannot read before it is complete.
    let seen = console.transfer(id, Some("owner-a")).await.unwrap();
    assert_eq!((seen.state, seen.received), (TransferState::Open, 2500));
    assert_eq!(
        code(
            console
                .transfer_content(id, Some("owner-a"), 0)
                .await
                .unwrap_err()
        ),
        refused(409, "transfer_not_complete")
    );
    let done = host
        .client
        .complete_transfer(host.id, id, Some(sha(&bytes)))
        .await
        .unwrap();
    assert_eq!(done.state, TransferState::Complete);
    assert_eq!(done.sha256.as_deref(), Some(sha(&bytes).as_str()));

    let resp = console
        .transfer_content(id, Some("owner-a"), 0)
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let h = resp.headers();
    assert_eq!(h["content-type"], "application/octet-stream");
    assert_eq!(h["content-length"], "2500");
    assert_eq!(h["accept-ranges"], "bytes");
    assert_eq!(h["cache-control"], "no-store");
    assert_eq!(h["x-content-type-options"], "nosniff");
    assert_eq!(read_all(resp).await, bytes);

    // The console deletes it once stored: the spool file goes at once.
    assert_eq!(spool_files(&s), 1);
    console.delete_transfer(id, Some("owner-a")).await.unwrap();
    assert_eq!(spool_files(&s), 0);
    assert_eq!(
        code(console.transfer(id, Some("owner-a")).await.unwrap_err()),
        refused(404, "not_found")
    );
}

#[tokio::test]
async fn down_the_console_sends_and_the_node_reads_resuming_with_range() {
    let s = start().await;
    let host = node(&s.url, "home").await;
    let sid = session(&s.url, &host, Some("owner-a")).await;
    let console = ControlClient::new(&s.url, OPERATOR).unwrap();
    let bytes = data(3000);
    let owner = Some("owner-a");

    let t = console
        .create_transfer(
            sid,
            &CreateTransferRequest {
                direction: TransferDirection::Down,
                size: 3000,
                sha256: Some(sha(&bytes)),
                owner_id: Some("owner-a".into()),
            },
        )
        .await
        .unwrap();
    let id = t.transfer_id;
    // Out of order.
    for n in [2usize, 0, 1] {
        let part = bytes.chunks(PART as usize).nth(n).unwrap().to_vec();
        console
            .put_transfer_part(id, owner, n as u32, part)
            .await
            .unwrap();
    }
    // The node sees which parts arrived and what to expect.
    let seen = host.client.transfer(host.id, id).await.unwrap();
    assert_eq!(seen.received_parts, vec![0, 1, 2]);
    assert_eq!(seen.size, 3000);
    assert_eq!(
        code(
            host.client
                .transfer_content(host.id, id, 0)
                .await
                .unwrap_err()
        ),
        refused(409, "transfer_not_complete")
    );
    console.complete_transfer(id, owner, None).await.unwrap();

    // A download that broke after 1234 bytes resumes from there.
    let whole = host.client.transfer_content(host.id, id, 0).await.unwrap();
    let mut got = read_all(whole).await;
    got.truncate(1234);
    let rest = host
        .client
        .transfer_content(host.id, id, got.len() as u64)
        .await
        .unwrap();
    assert_eq!(rest.status(), 206);
    assert_eq!(rest.headers()["content-range"], "bytes 1234-2999/3000");
    assert_eq!(rest.headers()["content-length"], "1766");
    got.extend(read_all(rest).await);
    assert_eq!(sha(&got), sha(&bytes));

    // A closed range, and one past the end.
    let http = reqwest::Client::new();
    let url = format!("{}/v1/hosts/{}/transfers/{id}/content", s.url, host.id);
    let r = http
        .get(&url)
        .bearer_auth(&host.token)
        .header("Range", "bytes=10-19")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 206);
    assert_eq!(read_all(r).await, bytes[10..20]);
    let r = http
        .get(&url)
        .bearer_auth(&host.token)
        .header("Range", "bytes=3000-")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 416);
    assert_eq!(r.headers()["content-range"], "bytes */3000");
    let body: serde_json::Value = r.json().await.unwrap();
    assert_eq!(body["error"], "range_not_satisfiable");
}

#[tokio::test]
async fn a_repeated_part_passes_with_the_same_bytes_and_is_refused_with_others() {
    let s = start().await;
    let host = node(&s.url, "home").await;
    let sid = session(&s.url, &host, None).await;
    let bytes = data(1500);
    let id = host
        .client
        .create_transfer(host.id, sid, 1500, None)
        .await
        .unwrap()
        .transfer_id;
    let first = bytes[..1024].to_vec();
    host.client
        .put_transfer_part(host.id, id, 0, first.clone())
        .await
        .unwrap();
    let again = host
        .client
        .put_transfer_part(host.id, id, 0, first.clone())
        .await
        .unwrap();
    assert_eq!(again.received, 1024);
    let mut other = first;
    other[100] ^= 0xff;
    assert_eq!(
        code(
            host.client
                .put_transfer_part(host.id, id, 0, other)
                .await
                .unwrap_err()
        ),
        refused(409, "transfer_part_conflict")
    );
    // A short part is refused and can be sent again.
    assert_eq!(
        code(
            host.client
                .put_transfer_part(host.id, id, 1, bytes[1024..1400].to_vec())
                .await
                .unwrap_err()
        ),
        refused(400, "transfer_part_invalid")
    );
    // Complete names what is missing.
    assert_eq!(
        code(
            host.client
                .complete_transfer(host.id, id, None)
                .await
                .unwrap_err()
        ),
        refused(409, "transfer_incomplete")
    );
    host.client
        .put_transfer_part(host.id, id, 1, bytes[1024..].to_vec())
        .await
        .unwrap();
    let done = host
        .client
        .complete_transfer(host.id, id, None)
        .await
        .unwrap();
    // The stored bytes are the first ones sent.
    assert_eq!(done.sha256.as_deref(), Some(sha(&bytes).as_str()));
}

#[tokio::test]
async fn over_the_size_the_cap_or_the_budget_is_refused_and_leaves_no_file() {
    let s = start().await;
    let host = node(&s.url, "home").await;
    let sid = session(&s.url, &host, None).await;
    let console = ControlClient::new(&s.url, OPERATOR).unwrap();
    let down = |size: u64| CreateTransferRequest {
        direction: TransferDirection::Down,
        size,
        sha256: None,
        owner_id: None,
    };

    // Over the cap for one transfer: nothing is created.
    assert_eq!(
        code(
            host.client
                .create_transfer(host.id, sid, 64 * 1024 + 1, None)
                .await
                .unwrap_err()
        ),
        refused(413, "transfer_too_large")
    );
    assert_eq!(
        code(
            console
                .create_transfer(sid, &down(64 * 1024 + 1))
                .await
                .unwrap_err()
        ),
        refused(413, "transfer_too_large")
    );
    assert_eq!(spool_files(&s), 0);

    // Over the declared size: the transfer is aborted and its file removed.
    let id = host
        .client
        .create_transfer(host.id, sid, 1500, None)
        .await
        .unwrap()
        .transfer_id;
    host.client
        .put_transfer_part(host.id, id, 0, vec![1u8; 1024])
        .await
        .unwrap();
    assert_eq!(spool_files(&s), 1);
    assert_eq!(
        code(
            host.client
                .put_transfer_part(host.id, id, 1, vec![1u8; 477])
                .await
                .unwrap_err()
        ),
        refused(413, "transfer_size_exceeded")
    );
    assert_eq!(spool_files(&s), 0);
    let gone = console.transfer(id, None).await.unwrap();
    assert_eq!(gone.state, TransferState::Aborted);
    assert_eq!(gone.abort_reason.as_deref(), Some("transfer_size_exceeded"));
    assert_eq!(
        code(
            host.client
                .put_transfer_part(host.id, id, 0, vec![1u8; 1024])
                .await
                .unwrap_err()
        ),
        refused(409, "transfer_aborted")
    );
    // A part number past the end is the same refusal.
    let id = host
        .client
        .create_transfer(host.id, sid, 1500, None)
        .await
        .unwrap()
        .transfer_id;
    assert_eq!(
        code(
            host.client
                .put_transfer_part(host.id, id, 2, vec![1u8; 1])
                .await
                .unwrap_err()
        ),
        refused(413, "transfer_size_exceeded")
    );
    assert_eq!(spool_files(&s), 0);

    // Over the total budget (100 KiB): refused, and the file is not made.
    let a = console
        .create_transfer(sid, &down(60 * 1024))
        .await
        .unwrap();
    assert_eq!(
        code(
            host.client
                .create_transfer(host.id, sid, 41 * 1024, None)
                .await
                .unwrap_err()
        ),
        refused(507, "transfer_budget_exceeded")
    );
    assert_eq!(spool_files(&s), 1);
    // Deleting frees the budget.
    console.delete_transfer(a.transfer_id, None).await.unwrap();
    host.client
        .create_transfer(host.id, sid, 41 * 1024, None)
        .await
        .unwrap();

    // A wrong sha256 is refused at complete and the file removed.
    let id = console
        .create_transfer(
            sid,
            &CreateTransferRequest {
                sha256: Some(sha(b"something else")),
                ..down(4)
            },
        )
        .await
        .unwrap()
        .transfer_id;
    console
        .put_transfer_part(id, None, 0, b"abcd".to_vec())
        .await
        .unwrap();
    let before = spool_files(&s);
    assert_eq!(
        code(console.complete_transfer(id, None, None).await.unwrap_err()),
        refused(422, "transfer_sha256_mismatch")
    );
    assert_eq!(spool_files(&s), before - 1);
    assert_eq!(
        code(
            console
                .create_transfer(
                    sid,
                    &CreateTransferRequest {
                        sha256: Some("not-a-hash".into()),
                        ..down(4)
                    }
                )
                .await
                .unwrap_err()
        ),
        refused(400, "invalid_request")
    );
}

#[tokio::test]
async fn a_host_reaches_only_transfers_of_sessions_on_it() {
    let s = start().await;
    let home = node(&s.url, "home").await;
    let other = node(&s.url, "other").await;
    let sid = session(&s.url, &home, Some("owner-a")).await;
    let console = ControlClient::new(&s.url, OPERATOR).unwrap();
    let owner = Some("owner-a");

    // An `up` transfer the home node is sending, and a complete `down` one.
    let up = home
        .client
        .create_transfer(home.id, sid, 4, None)
        .await
        .unwrap()
        .transfer_id;
    let down = console
        .create_transfer(
            sid,
            &CreateTransferRequest {
                direction: TransferDirection::Down,
                size: 4,
                sha256: None,
                owner_id: Some("owner-a".into()),
            },
        )
        .await
        .unwrap()
        .transfer_id;
    console
        .put_transfer_part(down, owner, 0, b"file".to_vec())
        .await
        .unwrap();
    console.complete_transfer(down, owner, None).await.unwrap();

    let not_found = refused(404, "not_found");
    let forbidden = refused(403, "forbidden");
    // The other host, on its own routes: the transfers do not exist for it.
    for id in [up, down] {
        assert_eq!(
            code(other.client.transfer(other.id, id).await.unwrap_err()),
            not_found
        );
        assert_eq!(
            code(
                other
                    .client
                    .put_transfer_part(other.id, id, 0, b"evil".to_vec())
                    .await
                    .unwrap_err()
            ),
            not_found
        );
        assert_eq!(
            code(
                other
                    .client
                    .transfer_content(other.id, id, 0)
                    .await
                    .unwrap_err()
            ),
            not_found
        );
        assert_eq!(
            code(
                other
                    .client
                    .complete_transfer(other.id, id, None)
                    .await
                    .unwrap_err()
            ),
            not_found
        );
        assert_eq!(
            code(other.client.abort_transfer(other.id, id).await.unwrap_err()),
            not_found
        );
        // With the home host's id in the path, its credential is refused.
        assert_eq!(
            code(other.client.transfer(home.id, id).await.unwrap_err()),
            forbidden
        );
        assert_eq!(
            code(
                other
                    .client
                    .put_transfer_part(home.id, id, 0, b"evil".to_vec())
                    .await
                    .unwrap_err()
            ),
            forbidden
        );
        assert_eq!(
            code(
                other
                    .client
                    .transfer_content(home.id, id, 0)
                    .await
                    .unwrap_err()
            ),
            forbidden
        );
    }
    // It cannot open a transfer for a session on another host either.
    assert_eq!(
        code(
            other
                .client
                .create_transfer(other.id, sid, 4, None)
                .await
                .unwrap_err()
        ),
        not_found
    );
    assert_eq!(
        code(
            other
                .client
                .create_transfer(home.id, sid, 4, None)
                .await
                .unwrap_err()
        ),
        forbidden
    );
    // A host credential cannot use the client routes at all.
    let as_client = ControlClient::new(&s.url, &home.token).unwrap();
    assert_eq!(
        code(as_client.transfer(up, owner).await.unwrap_err()),
        forbidden
    );
    assert_eq!(
        code(
            as_client
                .transfer_content(down, owner, 0)
                .await
                .unwrap_err()
        ),
        forbidden
    );

    // Each side has one role: the node reads `down` and writes `up`.
    assert_eq!(
        code(
            home.client
                .put_transfer_part(home.id, down, 0, b"file".to_vec())
                .await
                .unwrap_err()
        ),
        refused(409, "transfer_wrong_direction")
    );
    assert_eq!(
        code(home.client.abort_transfer(home.id, down).await.unwrap_err()),
        refused(409, "transfer_wrong_direction")
    );
    assert_eq!(
        code(
            console
                .put_transfer_part(up, owner, 0, b"file".to_vec())
                .await
                .unwrap_err()
        ),
        refused(409, "transfer_wrong_direction")
    );

    // Nothing the other host tried changed anything.
    let resp = home
        .client
        .transfer_content(home.id, down, 0)
        .await
        .unwrap();
    assert_eq!(read_all(resp).await, b"file");
    home.client
        .put_transfer_part(home.id, up, 0, b"data".to_vec())
        .await
        .unwrap();
    let done = home
        .client
        .complete_transfer(home.id, up, None)
        .await
        .unwrap();
    assert_eq!(done.sha256.as_deref(), Some(sha(b"data").as_str()));
    // The node gives one up: aborted, and the console reads why.
    let up2 = home
        .client
        .create_transfer(home.id, sid, 4, None)
        .await
        .unwrap()
        .transfer_id;
    home.client.abort_transfer(home.id, up2).await.unwrap();
    let seen = console.transfer(up2, owner).await.unwrap();
    assert_eq!(seen.state, TransferState::Aborted);
    assert_eq!(seen.abort_reason.as_deref(), Some("aborted_by_writer"));
}

#[tokio::test]
async fn a_client_reaches_only_transfers_of_the_owner_it_acts_for() {
    let s = start().await;
    let host = node(&s.url, "home").await;
    let sid_a = session(&s.url, &host, Some("owner-a")).await;
    let sid_none = session(&s.url, &host, None).await;
    let operator = ControlClient::new(&s.url, OPERATOR).unwrap();
    let service_token = operator.create_service_token("console").await.unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();
    let console = ControlClient::new(&s.url, &service_token).unwrap();
    let request = |direction, owner: Option<&str>| CreateTransferRequest {
        direction,
        size: 4,
        sha256: None,
        owner_id: owner.map(str::to_string),
    };

    // Creating for a session needs that session's owner.
    for wrong in [Some("owner-b"), None] {
        assert_eq!(
            code(
                console
                    .create_transfer(sid_a, &request(TransferDirection::Down, wrong))
                    .await
                    .unwrap_err()
            ),
            refused(403, "forbidden")
        );
    }
    assert_eq!(
        code(
            console
                .create_transfer(sid_none, &request(TransferDirection::Down, Some("owner-a")))
                .await
                .unwrap_err()
        ),
        refused(403, "forbidden")
    );
    assert_eq!(
        code(
            console
                .create_transfer(Uuid::new_v4(), &request(TransferDirection::Down, None))
                .await
                .unwrap_err()
        ),
        refused(404, "not_found")
    );

    let down = console
        .create_transfer(sid_a, &request(TransferDirection::Down, Some("owner-a")))
        .await
        .unwrap()
        .transfer_id;
    let up = host
        .client
        .create_transfer(host.id, sid_a, 4, None)
        .await
        .unwrap()
        .transfer_id;
    host.client
        .put_transfer_part(host.id, up, 0, b"mine".to_vec())
        .await
        .unwrap();
    host.client
        .complete_transfer(host.id, up, None)
        .await
        .unwrap();

    // Acting for another owner, or for none, the transfers do not exist.
    let not_found = refused(404, "not_found");
    for wrong in [Some("owner-b"), None] {
        assert_eq!(
            code(console.transfer(down, wrong).await.unwrap_err()),
            not_found
        );
        assert_eq!(
            code(
                console
                    .put_transfer_part(down, wrong, 0, b"evil".to_vec())
                    .await
                    .unwrap_err()
            ),
            not_found
        );
        assert_eq!(
            code(
                console
                    .complete_transfer(down, wrong, None)
                    .await
                    .unwrap_err()
            ),
            not_found
        );
        assert_eq!(
            code(console.transfer_content(up, wrong, 0).await.unwrap_err()),
            not_found
        );
        assert_eq!(
            code(console.delete_transfer(up, wrong).await.unwrap_err()),
            not_found
        );
    }
    // The owner's own calls work, and nothing was changed or deleted.
    let resp = console
        .transfer_content(up, Some("owner-a"), 0)
        .await
        .unwrap();
    assert_eq!(read_all(resp).await, b"mine");
    let seen = console.transfer(down, Some("owner-a")).await.unwrap();
    assert_eq!((seen.state, seen.received), (TransferState::Open, 0));

    // No token, no transfer; and a transfer id opens nothing else.
    let http = reqwest::Client::new();
    for path in [
        format!("/v1/transfers/{up}"),
        format!("/v1/transfers/{up}/content"),
        format!("/v1/hosts/{}/transfers/{up}/content", host.id),
    ] {
        let r = http.get(format!("{}{path}", s.url)).send().await.unwrap();
        assert_eq!(r.status(), 401, "{path}");
    }
    for path in [
        format!("/v1/transfers/{up}/content/../../sessions"),
        format!("/v1/transfers/{up}/parts/..%2F..%2Fetc%2Fpasswd"),
        "/v1/transfers/..%2F..%2Fetc%2Fpasswd/content".to_string(),
        format!("/v1/artifacts/{up}"),
    ] {
        let r = http
            .get(format!("{}{path}?owner_id=owner-a", s.url))
            .bearer_auth(&service_token)
            .send()
            .await
            .unwrap();
        assert!(
            matches!(r.status().as_u16(), 400 | 404 | 405),
            "{path}: {}",
            r.status()
        );
    }
}

#[tokio::test]
async fn an_ended_session_takes_no_new_transfer() {
    let s = start().await;
    let host = node(&s.url, "home").await;
    let sid = session(&s.url, &host, None).await;
    let console = ControlClient::new(&s.url, OPERATOR).unwrap();
    console.end_session(sid).await.unwrap();
    assert_eq!(
        code(
            host.client
                .create_transfer(host.id, sid, 4, None)
                .await
                .unwrap_err()
        ),
        refused(409, "conflict")
    );
    assert_eq!(
        code(
            console
                .create_transfer(
                    sid,
                    &CreateTransferRequest {
                        direction: TransferDirection::Down,
                        size: 4,
                        sha256: None,
                        owner_id: None,
                    }
                )
                .await
                .unwrap_err()
        ),
        refused(409, "conflict")
    );
}

#[tokio::test]
async fn expired_transfers_are_removed_by_the_server_s_janitor() {
    let s = start_with(TransferStore::temporary_with(|c| {
        c.ttl = Duration::from_millis(200);
    }))
    .await;
    // The server's janitor runs every 30 s; this one stands in for it at
    // test speed (the store's own tests cover the janitor task).
    s.transfers.spawn_janitor(Duration::from_millis(50));
    let host = node(&s.url, "home").await;
    let sid = session(&s.url, &host, None).await;
    let id = host
        .client
        .create_transfer(host.id, sid, 4, None)
        .await
        .unwrap()
        .transfer_id;
    host.client
        .put_transfer_part(host.id, id, 0, b"data".to_vec())
        .await
        .unwrap();
    assert_eq!(spool_files(&s), 1);
    for _ in 0..100 {
        if spool_files(&s) == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(spool_files(&s), 0);
    assert_eq!(
        code(host.client.transfer(host.id, id).await.unwrap_err()),
        refused(404, "not_found")
    );
}

#[tokio::test]
async fn a_refused_part_still_gets_its_answer_when_the_body_is_large() {
    // The real part size: 8 MiB bodies.
    let s = start_with(TransferStore::temporary()).await;
    let host = node(&s.url, "home").await;
    let sid = session(&s.url, &host, None).await;
    let part = vec![7u8; 8 * 1024 * 1024];
    // An unknown transfer: refused before a byte of the body is read.
    for _ in 0..3 {
        assert_eq!(
            code(
                host.client
                    .put_transfer_part(host.id, Uuid::new_v4(), 0, part.clone())
                    .await
                    .unwrap_err()
            ),
            refused(404, "not_found")
        );
    }
    // More bytes than declared: refused part way through the body.
    let id = host
        .client
        .create_transfer(host.id, sid, 1024 * 1024, None)
        .await
        .unwrap()
        .transfer_id;
    assert_eq!(
        code(
            host.client
                .put_transfer_part(host.id, id, 0, part.clone())
                .await
                .unwrap_err()
        ),
        refused(413, "transfer_size_exceeded")
    );
    assert_eq!(
        code(
            host.client
                .put_transfer_part(host.id, id, 0, part)
                .await
                .unwrap_err()
        ),
        refused(409, "transfer_aborted")
    );
    assert_eq!(spool_files(&s), 0);
}
