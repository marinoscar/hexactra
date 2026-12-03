//! A node agent's version and automatic update (#1296), over real HTTP: the
//! agent names its level on each poll, the fabric answers with the levels it
//! needs and the sessions open on the node, places no new session on a node
//! that is updating, and shows all of it on the host.

use std::time::Duration;

use hexactra_client::{ControlClient, HostClient, HostPollStatus, NodeHint, NodePollReport};
use hexactra_control::runtime::{self, ApiState, RuntimeStore};
use hexactra_core::remote::{
    AutoUpdateResult, AutoUpdateState, CreateSessionRequest, RegisterHostRequest, MIN_NODE_LEVEL,
    NODE_LEVEL,
};
use uuid::Uuid;

const OPERATOR: &str = "operator-token-0123456789abcdefgh";
const SHORT: Duration = Duration::from_millis(20);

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

fn status() -> HostPollStatus {
    HostPollStatus {
        browser_connected: true,
        on_demand: true,
        profiles: Some((vec!["default".into()], vec![])),
        accepts_commands: true,
        session_events: true,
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

fn report(updating: bool) -> NodePollReport {
    NodePollReport {
        level: NODE_LEVEL,
        build: Some("abc1234".into()),
        auto_update: AutoUpdateState::On,
        last_result: Some(AutoUpdateResult::Waiting),
        last_at: Some(1_700_000_000),
        updating,
    }
}

#[tokio::test]
async fn the_fabric_tells_the_agent_and_shows_the_node() {
    let url = start().await;
    let host = HostClient::new(&url, OPERATOR).unwrap();
    let client = ControlClient::new(&url, OPERATOR).unwrap();
    let id = register(&host, "node").await;

    // An older agent names nothing: the view says so.
    let (_, hint) = host.poll_node(id, &status(), None, SHORT).await.unwrap();
    assert_eq!(
        hint,
        Some(NodeHint {
            required: MIN_NODE_LEVEL,
            latest: NODE_LEVEL,
            sessions: 0
        })
    );
    let hosts = client.hosts().await.unwrap();
    let node = hosts[0].node.clone().unwrap();
    assert_eq!(node.level, None);
    assert_eq!(node.auto_update, AutoUpdateState::Unavailable);
    assert_eq!(node.required_level, MIN_NODE_LEVEL);

    // A current agent names its level, build and last check.
    host.poll_node(id, &status(), Some(&report(false)), SHORT)
        .await
        .unwrap();
    let node = client.hosts().await.unwrap()[0].node.clone().unwrap();
    assert_eq!(node.level, Some(NODE_LEVEL));
    assert_eq!(node.build.as_deref(), Some("abc1234"));
    assert_eq!(node.auto_update, AutoUpdateState::On);
    assert_eq!(node.last_result, Some(AutoUpdateResult::Waiting));
    assert_eq!(node.last_at.unwrap().timestamp(), 1_700_000_000);
    assert!(!node.updating);

    // A session on the node is counted in the answer.
    let s = client
        .create_session(&CreateSessionRequest {
            host_id: Some(id),
            ..Default::default()
        })
        .await
        .unwrap();
    let (_, hint) = host
        .poll_node(id, &status(), Some(&report(false)), SHORT)
        .await
        .unwrap();
    assert_eq!(hint.unwrap().sessions, 1);
    client.end_session(s.id).await.unwrap();
    let mut sessions = 1;
    for _ in 0..5 {
        let (_, hint) = host
            .poll_node(id, &status(), Some(&report(false)), SHORT)
            .await
            .unwrap();
        sessions = hint.unwrap().sessions;
    }
    assert_eq!(sessions, 0);

    // Updating: no new session is placed on the node, by name or by choice.
    host.poll_node(id, &status(), Some(&report(true)), SHORT)
        .await
        .unwrap();
    assert!(
        client.hosts().await.unwrap()[0]
            .node
            .clone()
            .unwrap()
            .updating
    );
    let err = client
        .create_session(&CreateSessionRequest {
            host_id: Some(id),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert!(err.to_string().contains("node_updating"), "{err}");
    assert!(client
        .create_session(&CreateSessionRequest::default())
        .await
        .is_err());
    // Back from the update: sessions again.
    host.poll_node(id, &status(), Some(&report(false)), SHORT)
        .await
        .unwrap();
    assert!(client
        .create_session(&CreateSessionRequest::default())
        .await
        .is_ok());
}
