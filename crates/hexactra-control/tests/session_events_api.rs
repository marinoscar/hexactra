//! A host learns that a session ended (E57.8, #1142), over real HTTP.

use std::time::Duration;

use hexactra_client::{ControlClient, HostClient, HostPollStatus};
use hexactra_control::runtime::{self, ApiState, RuntimeStore};
use hexactra_core::remote::{CreateSessionRequest, HostWork, RegisterHostRequest, RemoteAction};
use uuid::Uuid;

const OPERATOR: &str = "operator-token-0123456789abcdefgh";

async fn start() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(runtime::serve(
        listener,
        ApiState::new(RuntimeStore::new(), OPERATOR),
        std::future::pending(),
    ));
    url
}

fn status(session_events: bool) -> HostPollStatus {
    HostPollStatus {
        browser_connected: true,
        on_demand: true,
        profiles: Some((vec!["default".into(), "work".into()], vec![])),
        accepts_commands: true,
        session_events,
    }
}

async fn register(host: &HostClient, name: &str) -> Uuid {
    host.register(&RegisterHostRequest {
        name: name.into(),
        version: "0".into(),
        host_id: None,
        viewer_url: None,
        mode: None,
        desktop: false,
        bluetooth: None,
    })
    .await
    .unwrap()
    .host_id
}

const SHORT: Duration = Duration::from_millis(20);

#[tokio::test]
async fn an_agent_that_asks_hears_each_session_end_once() {
    let url = start().await;
    let host = HostClient::new(&url, OPERATOR).unwrap();
    let client = ControlClient::new(&url, OPERATOR).unwrap();
    let id = register(&host, "node").await;
    assert_eq!(host.poll(id, &status(true), SHORT).await.unwrap(), None);

    let a = client
        .create_session(&CreateSessionRequest {
            host_id: Some(id),
            ..Default::default()
        })
        .await
        .unwrap();
    let b = client
        .create_session(&CreateSessionRequest {
            host_id: Some(id),
            profile: Some("work".into()),
            ..Default::default()
        })
        .await
        .unwrap();

    // The operation names its session (what the agent puts in the frame).
    let queued = {
        let client = client.clone();
        tokio::spawn(async move {
            client
                .act(a.id, RemoteAction::Tabs, Some(Duration::from_millis(300)))
                .await
        })
    };
    let Some(HostWork::Operation(op)) = host
        .poll(id, &status(true), Duration::from_secs(5))
        .await
        .unwrap()
    else {
        panic!("expected the operation");
    };
    assert_eq!(op.session_id, a.id);
    let _ = queued.await;

    client.end_session(a.id).await.unwrap();
    client.end_session(b.id).await.unwrap();
    // Ending an ended session again says nothing new.
    client.end_session(a.id).await.unwrap();

    let mut heard = Vec::new();
    while let Some(work) = host.poll(id, &status(true), SHORT).await.unwrap() {
        match work {
            HostWork::SessionClosed { session_closed } => {
                heard.push((session_closed.session_id, session_closed.profile))
            }
            other => panic!("unexpected work: {other:?}"),
        }
    }
    assert_eq!(
        heard,
        vec![(a.id, "default".to_string()), (b.id, "work".to_string())]
    );
}

/// An agent from before #1142 never asks, so it is never handed a notice it
/// could not read: its poll stays empty.
#[tokio::test]
async fn an_agent_that_does_not_ask_is_never_told() {
    let url = start().await;
    let host = HostClient::new(&url, OPERATOR).unwrap();
    let client = ControlClient::new(&url, OPERATOR).unwrap();
    let id = register(&host, "old-node").await;
    assert_eq!(host.poll(id, &status(false), SHORT).await.unwrap(), None);
    let s = client
        .create_session(&CreateSessionRequest {
            host_id: Some(id),
            ..Default::default()
        })
        .await
        .unwrap();
    client.end_session(s.id).await.unwrap();
    assert_eq!(host.poll(id, &status(false), SHORT).await.unwrap(), None);
    // The older client's plain poll, too.
    assert_eq!(host.next_with(id, true, true, SHORT).await.unwrap(), None);
}

#[test]
fn the_notice_is_told_apart_from_an_operation_and_a_command() {
    let id = Uuid::new_v4();
    let work: HostWork = serde_json::from_value(serde_json::json!({
        "session_closed": { "session_id": id, "profile": "work" }
    }))
    .unwrap();
    match work {
        HostWork::SessionClosed { session_closed } => {
            assert_eq!(session_closed.session_id, id);
            assert_eq!(session_closed.profile, "work");
        }
        other => panic!("read as {other:?}"),
    }
}
