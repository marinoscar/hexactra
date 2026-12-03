//! In-memory state for remote browser control: hosts, sessions and the
//! operation queue.
//!
//! State is process-local by design for the first vertical slice (#175): a
//! restart drops sessions and in-flight operations, and callers see them as
//! not found. Durable sessions and audit are follow-up work on epic #173.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use hexactra_core::remote::{
    valid_profile_name, AutoUpdateResult, AutoUpdateState, DispatchedOperation, HostMode, HostView,
    HostWork, NodeAgentView, OperationResult, OperationState, OperationView, ProfileAccount,
    ProfileSignin, ProfileStatus, ProfileStatusReport, RemoteAction, RemoteSessionStatus,
    SessionClosed, SessionView, SigninState, DEFAULT_PROFILE, MIN_NODE_LEVEL, NODE_LEVEL,
    REDACTED_TEXT,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{broadcast, watch, Notify};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::handoff::{HandoffEntry, RuntimeEvent};

/// A host counts as online if it polled within this window.
pub const HOST_ONLINE_WINDOW: Duration = Duration::from_secs(45);
/// Terminal operations older than this are pruned.
const OPERATION_RETENTION: Duration = Duration::from_secs(15 * 60);
/// Prune when the operation map grows past this size.
const PRUNE_THRESHOLD: usize = 1_000;

/// Errors raised by the store; mapped to HTTP statuses by the API layer.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum StoreError {
    #[error("{0} not found")]
    NotFound(&'static str),
    #[error("{0}")]
    Conflict(String),
    #[error("no online host with a connected browser")]
    NoHostAvailable,
    #[error("session is waiting for a human (handoff {0}); resolve or cancel it first")]
    HandoffPending(Uuid),
    #[error("{0}")]
    Invalid(String),
    #[error("invalid or already used response token")]
    Forbidden,
    #[error(
        "profile {0:?} not found on any online host; create it with --create (create_profile)"
    )]
    ProfileNotFound(String),
    /// The request is well formed but cannot apply (machine code, message).
    #[error("{1}")]
    Unprocessable(&'static str, String),
    /// A handoff's secret is not available: not answered, already used,
    /// erased or expired.
    #[error("{0}")]
    SecretUnavailable(String),
    /// A person controls this host's desktop (#342): new actions wait.
    #[error("a person is controlling this browser until {0}; try again after that")]
    TakeoverActive(DateTime<Utc>),
    /// Someone else holds the takeover lease.
    #[error("{0} is controlling this desktop")]
    TakeoverHeld(String),
}

/// What a host's agent said of its own version on its last poll (#1296).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NodeReport {
    pub level: Option<u32>,
    pub build: Option<String>,
    pub auto_update: AutoUpdateState,
    pub last_result: Option<AutoUpdateResult>,
    pub last_at: Option<DateTime<Utc>>,
    /// The agent is installing an update: no new session goes here.
    pub updating: bool,
}

impl NodeReport {
    fn view(&self) -> NodeAgentView {
        NodeAgentView {
            level: self.level,
            build: self.build.clone(),
            required_level: MIN_NODE_LEVEL,
            latest_level: NODE_LEVEL,
            auto_update: self.auto_update,
            last_result: self.last_result,
            last_at: self.last_at,
            updating: self.updating,
        }
    }
}

/// The code a session refused for an updating node starts with (#1296).
pub const NODE_UPDATING: &str = "node_updating";

pub(super) struct HostEntry {
    name: String,
    version: String,
    last_seen: DateTime<Utc>,
    browser_connected: bool,
    on_demand: bool,
    pub(super) viewer_url: Option<String>,
    pub(super) mode: Option<HostMode>,
    pub(super) desktop: bool,
    /// The machine has a Bluetooth adapter (#924); `None` when not reported.
    pub(super) bluetooth: Option<bool>,
    /// Profiles the host reported; empty means a host that only knows the
    /// default profile (older agents).
    pub(super) profiles: Vec<String>,
    pub(super) running_profiles: Vec<String>,
    /// Each profile's last reported sign-in status (E48, #927), by name.
    pub(super) signin: BTreeMap<String, ProfileSignin>,
    queue: VecDeque<Uuid>,
    pub(super) notify: Arc<Notify>,
    /// No new sessions are placed here (#213).
    pub(super) draining: bool,
    /// The agent polls with `commands=true` and can run host commands.
    pub(super) accepts_commands: bool,
    pub(super) command_queue: VecDeque<Uuid>,
    /// The agent polls with `session_events=true` (E57.8, #1142).
    session_events: bool,
    /// Newer actions the agent says it runs (`caps=` on its poll; E57.15,
    /// #1149). Not persisted: the next poll names them again.
    caps: BTreeSet<String>,
    /// Ended sessions the agent has not been told about yet; not persisted.
    ended_sessions: VecDeque<SessionClosed>,
    /// The agent's level and automatic update state, from its poll (#1296).
    /// Not persisted: the next poll names them again.
    pub(super) node: NodeReport,
    /// A person's takeover lease (#342); not persisted.
    pub(super) takeover: Option<super::takeover::Lease>,
}

/// Most capabilities kept from one host's poll.
const MAX_HOST_CAPS: usize = 32;

/// What an operation says when its host's agent is older than the action.
pub fn unsupported_by_host(kind: &str) -> String {
    format!(
        "{}: this node's agent is older than the {kind} action; update the node (hexactra agent update)",
        hexactra_core::remote::upload_error_codes::UNSUPPORTED
    )
}

/// Most ended-session notices kept for one host; the oldest is dropped.
const MAX_ENDED_SESSION_NOTICES: usize = 256;

struct OperationEntry {
    view: OperationView,
    deadline: DateTime<Utc>,
    tx: watch::Sender<OperationState>,
    /// Keep screenshot bytes inline in the result as well (migration flag).
    inline_artifacts: bool,
    /// Trace context of the request that queued it (#215).
    traceparent: Option<String>,
    /// Text of a `type_secret` or sensitive `type` action, held apart from
    /// the view (which shows `[secret]`) until the host takes it, and
    /// dropped (zeroed) when the operation ends without being dispatched.
    secret_text: Option<Zeroizing<String>>,
    /// The handoff secret a `type_secret` took, kept until the operation
    /// ends: it goes back to its handoff when the browser typed nothing
    /// (#1178), and is dropped (zeroed) otherwise.
    in_flight: Option<super::handoff::InFlightSecret>,
    /// Answered by the control plane itself (a secrets provider action,
    /// #590): never in a host's queue, and no host may report it.
    internal: bool,
}

/// The action a host runs: `type_secret` and sensitive `type` actions get
/// their real text back, as a plain `type`.
fn host_action(view: &RemoteAction, secret: Option<Zeroizing<String>>) -> RemoteAction {
    let Some(text) = secret else {
        return view.clone();
    };
    match view {
        RemoteAction::TypeSecret {
            selector,
            clear,
            submit,
            tab_id,
            ..
        } => RemoteAction::Type {
            selector: selector.clone(),
            text: String::clone(&text),
            clear: *clear,
            submit: *submit,
            sensitive: true,
            expect_origin: None,
            tab_id: *tab_id,
        },
        RemoteAction::Type {
            selector,
            clear,
            submit,
            expect_origin,
            tab_id,
            ..
        } => RemoteAction::Type {
            selector: selector.clone(),
            text: String::clone(&text),
            clear: *clear,
            submit: *submit,
            sensitive: true,
            expect_origin: expect_origin.clone(),
            tab_id: *tab_id,
        },
        RemoteAction::TypeKeys {
            expect_origin,
            tab_id,
            ..
        } => RemoteAction::TypeKeys {
            text: String::clone(&text),
            sensitive: true,
            expect_origin: expect_origin.clone(),
            tab_id: *tab_id,
        },
        other => other.clone(),
    }
}

#[derive(Default)]
pub(super) struct Inner {
    pub(super) hosts: HashMap<Uuid, HostEntry>,
    pub(super) sessions: HashMap<Uuid, SessionView>,
    operations: HashMap<Uuid, OperationEntry>,
    pub(super) handoffs: HashMap<Uuid, HandoffEntry>,
    pub(super) commands: HashMap<Uuid, super::host_commands::CommandEntry>,
    /// Sessions with a provider-fetched secret between its release and the
    /// end of typing, with how many (#590): no picture is taken then.
    secret_in_flight: HashMap<Uuid, usize>,
}

#[cfg(test)]
impl Inner {
    /// Whether an operation still holds secret text (None: unknown op).
    pub(super) fn operations_secret_held(&self, id: Uuid) -> Option<bool> {
        self.operations.get(&id).map(|o| o.secret_text.is_some())
    }
}

/// A host as persisted (no queue, no connection state).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct HostRecord {
    pub id: Uuid,
    pub name: String,
    pub version: String,
    pub last_seen: DateTime<Utc>,
    pub on_demand: bool,
    pub viewer_url: Option<String>,
    #[serde(default)]
    pub mode: Option<HostMode>,
    #[serde(default)]
    pub desktop: bool,
    #[serde(default)]
    pub bluetooth: Option<bool>,
    pub profiles: Vec<String>,
    #[serde(default)]
    pub draining: bool,
    /// Last known sign-in status per profile (E48), so a restart keeps it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub signin: Vec<ProfileSignin>,
}

/// Everything the store persists (#211). Operations are not persisted:
/// they are short-lived, and an operation in flight at a restart is
/// reported as timed out by the waiting caller anyway. Typed text and
/// screenshots therefore never reach disk.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct StoreSnapshot {
    pub hosts: Vec<HostRecord>,
    pub sessions: Vec<SessionView>,
    pub handoffs: Vec<super::handoff::HandoffRecord>,
}

/// Ended sessions older than this are not kept across restarts.
const ENDED_SESSION_RETENTION_DAYS: i64 = 7;

/// While alive, the session takes no screenshot (see
/// [`RuntimeStore::secret_guard`]).
pub(super) struct SecretGuard {
    store: RuntimeStore,
    session_id: Uuid,
}

impl Drop for SecretGuard {
    fn drop(&mut self) {
        let mut inner = self.store.lock();
        if let Some(n) = inner.secret_in_flight.get_mut(&self.session_id) {
            *n -= 1;
            if *n == 0 {
                inner.secret_in_flight.remove(&self.session_id);
            }
        }
    }
}

/// Shared runtime store.
#[derive(Clone)]
pub struct RuntimeStore {
    inner: Arc<Mutex<Inner>>,
    pub(super) events: broadcast::Sender<RuntimeEvent>,
    /// Content-free event log for `GET /v1/events`.
    pub log: super::events::EventLog,
    /// Screenshot bytes, served by handle (#214).
    pub artifacts: super::artifacts::ArtifactStore,
}

impl Default for RuntimeStore {
    fn default() -> Self {
        let (events, _) = broadcast::channel(256);
        Self {
            inner: Arc::new(Mutex::new(Inner::default())),
            events,
            log: Default::default(),
            artifacts: Default::default(),
        }
    }
}

/// Content-free operation event payload (no action arguments).
///
/// A `live_frame` (#1300) emits none: the live view asks several times a
/// second, which would push every other event out of the replay buffer.
fn op_event(v: &OperationView) -> serde_json::Value {
    json!({
        "op_id": v.id,
        "session_id": v.session_id,
        "host_id": v.host_id,
        "kind": v.action.kind(),
        "state": v.state,
        "error": v.error,
    })
}

/// Most profiles one sign-in report may carry (as for the poll's list).
const MAX_SIGNIN_PROFILES: usize = 100;
/// Most accounts kept per profile.
const MAX_SIGNIN_ACCOUNTS: usize = 10;

/// A reported profile status the store can keep, or `None`. The email is
/// length-checked and must look like an address; the provider is a short
/// lowercase word. A `signed_in` profile with no account is `unknown`
/// (the checks disagree), never `signed_out`.
fn clean_profile_signin(p: ProfileSignin) -> Option<ProfileSignin> {
    if !valid_profile_name(&p.name) {
        return None;
    }
    let accounts: Vec<ProfileAccount> = p
        .accounts
        .into_iter()
        .filter(|a| {
            !a.provider.is_empty()
                && a.provider.len() <= 32
                && a.provider
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
                && a.email.len() <= 320
                && a.email.contains('@')
                && !a.email.chars().any(|c| c.is_control() || c.is_whitespace())
        })
        .take(MAX_SIGNIN_ACCOUNTS)
        .collect();
    let signin = match p.signin {
        SigninState::SignedIn | SigninState::Expired if accounts.is_empty() => SigninState::Unknown,
        s => s,
    };
    Some(ProfileSignin {
        name: p.name,
        signin,
        accounts,
        checked_at: p.checked_at,
    })
}

fn host_view(id: Uuid, h: &HostEntry, now: DateTime<Utc>) -> HostView {
    let online = now
        .signed_duration_since(h.last_seen)
        .to_std()
        .map(|d| d <= HOST_ONLINE_WINDOW)
        .unwrap_or(true);
    HostView {
        id,
        name: h.name.clone(),
        version: h.version.clone(),
        online,
        browser_connected: online && h.browser_connected,
        on_demand: online && h.on_demand,
        viewer_url: h.viewer_url.clone(),
        mode: h.mode,
        desktop: h.desktop,
        bluetooth: h.bluetooth,
        profiles: h.known_profiles(),
        running_profiles: h.running_profiles.clone(),
        draining: h.draining,
        last_seen: h.last_seen,
        node: Some(h.node.view()),
        profile_status: h
            .known_profiles()
            .into_iter()
            .map(|name| {
                let running = h.running_profiles.iter().any(|r| r == &name);
                match h.signin.get(&name) {
                    Some(p) => ProfileStatus {
                        running,
                        signin: p.signin,
                        accounts: p.accounts.clone(),
                        checked_at: p.checked_at,
                        name,
                    },
                    None => ProfileStatus {
                        name,
                        running,
                        signin: SigninState::Unknown,
                        accounts: Vec::new(),
                        checked_at: None,
                    },
                }
            })
            .collect(),
    }
}

impl HostEntry {
    fn known_profiles(&self) -> Vec<String> {
        if self.profiles.is_empty() {
            vec![DEFAULT_PROFILE.to_string()]
        } else {
            self.profiles.clone()
        }
    }

    fn has_profile(&self, p: &str) -> bool {
        self.known_profiles().iter().any(|x| x == p)
    }
}

impl RuntimeStore {
    /// An operation event, except for a `live_frame` (#1300): see [`op_event`].
    fn op_log(&self, kind: &str, v: &OperationView) {
        if !v.action.is_live_frame() {
            self.log.emit(kind, op_event(v));
        }
    }

    /// Forget a finished `live_frame` (#1300) once its caller has the
    /// answer: a live picture is never kept, not even for the operation
    /// retention window. Any other operation is left alone.
    pub fn forget_live_frame(&self, id: Uuid) {
        let mut inner = self.lock();
        if inner
            .operations
            .get(&id)
            .is_some_and(|o| o.view.action.is_live_frame() && o.view.state.is_terminal())
        {
            inner.operations.remove(&id);
        }
    }

    pub fn new() -> Self {
        Self::default()
    }

    /// Snapshot for persistence.
    pub(super) fn export_snapshot(&self) -> StoreSnapshot {
        let inner = self.lock();
        let cutoff = Utc::now() - chrono::Duration::days(ENDED_SESSION_RETENTION_DAYS);
        let mut hosts: Vec<HostRecord> = inner
            .hosts
            .iter()
            .map(|(id, h)| HostRecord {
                id: *id,
                name: h.name.clone(),
                version: h.version.clone(),
                last_seen: h.last_seen,
                on_demand: h.on_demand,
                viewer_url: h.viewer_url.clone(),
                mode: h.mode,
                desktop: h.desktop,
                bluetooth: h.bluetooth,
                profiles: h.profiles.clone(),
                draining: h.draining,
                signin: h.signin.values().cloned().collect(),
            })
            .collect();
        hosts.sort_by_key(|h| h.id);
        let mut sessions: Vec<SessionView> = inner
            .sessions
            .values()
            .filter(|s| {
                s.status == RemoteSessionStatus::Active
                    || s.ended_at.map(|t| t > cutoff).unwrap_or(true)
            })
            .cloned()
            .collect();
        sessions.sort_by_key(|s| s.id);
        let handoffs = Self::export_handoffs(&inner);
        StoreSnapshot {
            hosts,
            sessions,
            handoffs,
        }
    }

    /// Restore from a snapshot (at startup, before serving). Hosts come back
    /// offline until they poll again; pending handoffs keep their expiry.
    pub(super) fn import_snapshot(&self, snap: StoreSnapshot) {
        let pending = {
            let mut inner = self.lock();
            for h in snap.hosts {
                inner.hosts.insert(
                    h.id,
                    HostEntry {
                        name: h.name,
                        version: h.version,
                        last_seen: h.last_seen,
                        browser_connected: false,
                        on_demand: h.on_demand,
                        viewer_url: h.viewer_url,
                        mode: h.mode,
                        desktop: h.desktop,
                        bluetooth: h.bluetooth,
                        profiles: h.profiles,
                        running_profiles: Vec::new(),
                        signin: h.signin.into_iter().map(|p| (p.name.clone(), p)).collect(),
                        queue: VecDeque::new(),
                        notify: Arc::new(Notify::new()),
                        draining: h.draining,
                        accepts_commands: false,
                        command_queue: VecDeque::new(),
                        session_events: false,
                        caps: BTreeSet::new(),
                        ended_sessions: VecDeque::new(),
                        node: NodeReport::default(),
                        takeover: None,
                    },
                );
            }
            for s in snap.sessions {
                inner.sessions.insert(s.id, s);
            }
            Self::import_handoffs(&mut inner, snap.handoffs)
        };
        for (id, expires_at) in pending {
            self.schedule_handoff_expiry(id, expires_at);
        }
    }

    /// Tests: whether an operation still holds a taken handoff secret.
    #[cfg(test)]
    pub(super) fn holds_in_flight_secret(&self, op_id: Uuid) -> bool {
        self.lock()
            .operations
            .get(&op_id)
            .is_some_and(|o| o.in_flight.is_some())
    }

    /// Tests: move the deadline of the handoff secret an operation took.
    #[cfg(test)]
    pub(super) fn set_in_flight_deadline(&self, op_id: Uuid, at: DateTime<Utc>) {
        if let Some(f) = self
            .lock()
            .operations
            .get_mut(&op_id)
            .and_then(|o| o.in_flight.as_mut())
        {
            f.set_deadline(at);
        }
    }

    pub(super) fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // A poisoned lock means a panic mid-update; the maps are still
        // structurally valid, so keep serving.
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ---------------------------------------------------------------- hosts

    /// Register (or re-register) a host agent.
    pub fn register_host(&self, requested: Option<Uuid>, name: String, version: String) -> Uuid {
        let mut inner = self.lock();
        let id = requested.unwrap_or_else(Uuid::new_v4);
        let now = Utc::now();
        match inner.hosts.get_mut(&id) {
            Some(h) => {
                h.name = name;
                h.version = version;
                h.last_seen = now;
                // A re-registering agent has a fresh bridge; it reports the
                // browser as connected on its next poll.
                h.browser_connected = false;
                h.on_demand = false;
            }
            None => {
                inner.hosts.insert(
                    id,
                    HostEntry {
                        name,
                        version,
                        last_seen: now,
                        browser_connected: false,
                        on_demand: false,
                        viewer_url: None,
                        mode: None,
                        desktop: false,
                        bluetooth: None,
                        profiles: Vec::new(),
                        running_profiles: Vec::new(),
                        signin: BTreeMap::new(),
                        queue: VecDeque::new(),
                        notify: Arc::new(Notify::new()),
                        draining: false,
                        accepts_commands: false,
                        command_queue: VecDeque::new(),
                        session_events: false,
                        caps: BTreeSet::new(),
                        ended_sessions: VecDeque::new(),
                        node: NodeReport::default(),
                        takeover: None,
                    },
                );
            }
        }
        drop(inner);
        self.log.emit("host.registered", json!({ "host_id": id }));
        id
    }

    /// Remove a host: its sessions end and queued work is cancelled.
    /// Returns false if the host was unknown.
    pub fn remove_host(&self, id: Uuid) -> bool {
        let sessions: Vec<Uuid> = {
            let mut inner = self.lock();
            if inner.hosts.remove(&id).is_none() {
                return false;
            }
            self.log.emit("host.removed", json!({ "host_id": id }));
            inner
                .sessions
                .values()
                .filter(|s| s.host_id == id && s.status == RemoteSessionStatus::Active)
                .map(|s| s.id)
                .collect()
        };
        for s in sessions {
            let _ = self.end_session(s);
        }
        true
    }

    /// Mark a host offline now (it announced shutdown). Its next poll or
    /// registration brings it back.
    pub fn set_host_offline(&self, id: Uuid) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let h = inner
            .hosts
            .get_mut(&id)
            .ok_or(StoreError::NotFound("host"))?;
        h.last_seen = DateTime::<Utc>::UNIX_EPOCH;
        h.browser_connected = false;
        h.running_profiles.clear();
        self.log.emit("host.offline", json!({ "host_id": id }));
        Ok(())
    }

    /// Record a host's viewer URL (from registration).
    pub fn set_host_viewer_url(&self, id: Uuid, url: Option<String>) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let h = inner
            .hosts
            .get_mut(&id)
            .ok_or(StoreError::NotFound("host"))?;
        h.viewer_url = url;
        Ok(())
    }

    /// Record how a host runs and whether it can share its desktop (from
    /// registration; an older agent reports neither).
    pub fn set_host_mode(
        &self,
        id: Uuid,
        mode: Option<HostMode>,
        desktop: bool,
    ) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let h = inner
            .hosts
            .get_mut(&id)
            .ok_or(StoreError::NotFound("host"))?;
        h.mode = mode;
        h.desktop = desktop;
        Ok(())
    }

    /// Record whether a host's machine has a Bluetooth adapter (#924), as it
    /// reported at registration; `None` when it did not say.
    pub fn set_host_bluetooth(&self, id: Uuid, bluetooth: Option<bool>) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let h = inner
            .hosts
            .get_mut(&id)
            .ok_or(StoreError::NotFound("host"))?;
        h.bluetooth = bluetooth;
        Ok(())
    }

    /// Record whether a host launches its browser on demand (from polls).
    pub fn set_host_on_demand(&self, id: Uuid, on_demand: bool) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let h = inner
            .hosts
            .get_mut(&id)
            .ok_or(StoreError::NotFound("host"))?;
        h.on_demand = on_demand;
        Ok(())
    }

    /// Record the newer actions a host's agent says it runs (`caps=` on its
    /// poll; E57.15, #1149). An action that needs one
    /// ([`RemoteAction::required_host_cap`]) is never handed to a host that
    /// did not name it: an older agent could not even read it.
    pub fn set_host_caps(&self, id: Uuid, caps: Vec<String>) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let h = inner
            .hosts
            .get_mut(&id)
            .ok_or(StoreError::NotFound("host"))?;
        h.caps = caps
            .into_iter()
            .filter(|c| c.len() <= 64)
            .take(MAX_HOST_CAPS)
            .collect();
        Ok(())
    }

    /// Record what a host's agent says of its version and automatic update
    /// on its poll (#1296).
    pub fn set_host_node(&self, id: Uuid, report: NodeReport) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let h = inner
            .hosts
            .get_mut(&id)
            .ok_or(StoreError::NotFound("host"))?;
        if h.node.updating != report.updating {
            self.log.emit(
                "host.updating",
                json!({ "host_id": id, "updating": report.updating }),
            );
        }
        h.node = report;
        Ok(())
    }

    /// Sessions open on a host now (#1296): its agent installs an update only
    /// when there are none.
    pub fn open_sessions_on(&self, id: Uuid) -> usize {
        self.lock()
            .sessions
            .values()
            .filter(|s| s.host_id == id && s.status == RemoteSessionStatus::Active)
            .count()
    }

    /// Record whether a host's agent wants to hear when a session ends
    /// (`session_events=true` on its poll; E57.8, #1142). An agent that
    /// stops asking loses the notices still waiting for it.
    pub fn set_host_session_events(&self, id: Uuid, wanted: bool) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let h = inner
            .hosts
            .get_mut(&id)
            .ok_or(StoreError::NotFound("host"))?;
        h.session_events = wanted;
        if !wanted {
            h.ended_sessions.clear();
        }
        Ok(())
    }

    /// Record the profiles a host has and which are running (from polls).
    pub fn set_host_profiles(
        &self,
        id: Uuid,
        profiles: Vec<String>,
        running: Vec<String>,
    ) -> Result<(), StoreError> {
        let clean = |v: Vec<String>| -> Vec<String> {
            let mut v: Vec<String> = v
                .into_iter()
                .filter(|p| valid_profile_name(p))
                .take(100)
                .collect();
            v.sort();
            v.dedup();
            v
        };
        let mut inner = self.lock();
        let h = inner
            .hosts
            .get_mut(&id)
            .ok_or(StoreError::NotFound("host"))?;
        h.profiles = clean(profiles);
        h.running_profiles = clean(running);
        Ok(())
    }

    /// Record the sign-in status the agent reported for some of its
    /// profiles (E48, #927). Invalid entries are dropped, not rejected, so
    /// one bad profile never hides the others. Emits a content-free
    /// `host.profile_signin` event (state only, never the email) for each
    /// profile whose state changed. Returns how many entries were kept.
    pub fn set_profile_signin(
        &self,
        id: Uuid,
        report: ProfileStatusReport,
    ) -> Result<usize, StoreError> {
        let mut changed = Vec::new();
        let mut kept = 0;
        {
            let mut inner = self.lock();
            let h = inner
                .hosts
                .get_mut(&id)
                .ok_or(StoreError::NotFound("host"))?;
            for p in report.profiles.into_iter().take(MAX_SIGNIN_PROFILES) {
                let Some(p) = clean_profile_signin(p) else {
                    continue;
                };
                kept += 1;
                let before = h.signin.get(&p.name).map(|x| x.signin);
                if before != Some(p.signin) {
                    changed.push((p.name.clone(), before, p.signin));
                }
                h.signin.insert(p.name.clone(), p);
            }
            // Forget profiles the host no longer has (it reported its list).
            if !h.profiles.is_empty() {
                let known = h.profiles.clone();
                h.signin.retain(|name, _| known.contains(name));
            }
        }
        for (profile, before, after) in changed {
            self.log.emit(
                "host.profile_signin",
                json!({
                    "host_id": id,
                    "profile": profile,
                    "signin": after.as_str(),
                    "previous": before.map(|b| b.as_str()),
                }),
            );
        }
        Ok(kept)
    }

    pub fn list_hosts(&self) -> Vec<HostView> {
        let inner = self.lock();
        let now = Utc::now();
        let mut v: Vec<_> = inner
            .hosts
            .iter()
            .map(|(id, h)| host_view(*id, h, now))
            .collect();
        v.sort_by_key(|h| std::cmp::Reverse(h.last_seen));
        v
    }

    /// Long-poll for the next operation for a host. Returns `Ok(None)` when
    /// nothing arrived within `wait`.
    pub async fn next_operation(
        &self,
        host_id: Uuid,
        browser_connected: bool,
        wait: Duration,
    ) -> Result<Option<DispatchedOperation>, StoreError> {
        Ok(
            match self
                .next_work(host_id, browser_connected, false, wait)
                .await?
            {
                Some(HostWork::Operation(op)) => Some(op),
                _ => None,
            },
        )
    }

    /// Long-poll for the next operation or, when the agent accepts them,
    /// host command (commands first).
    pub async fn next_work(
        &self,
        host_id: Uuid,
        browser_connected: bool,
        accepts_commands: bool,
        wait: Duration,
    ) -> Result<Option<HostWork>, StoreError> {
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            let notify = {
                let mut inner = self.lock();
                let now = Utc::now();
                let host = inner
                    .hosts
                    .get_mut(&host_id)
                    .ok_or(StoreError::NotFound("host"))?;
                let was_online = now
                    .signed_duration_since(host.last_seen)
                    .to_std()
                    .map(|d| d <= HOST_ONLINE_WINDOW)
                    .unwrap_or(true);
                let browser_changed = host.browser_connected != browser_connected;
                host.last_seen = now;
                host.browser_connected = browser_connected;
                host.accepts_commands = accepts_commands;
                let notify = host.notify.clone();
                if !was_online {
                    self.log.emit("host.online", json!({ "host_id": host_id }));
                }
                if browser_changed {
                    self.log.emit(
                        "host.browser",
                        json!({ "host_id": host_id, "connected": browser_connected }),
                    );
                }
                if accepts_commands {
                    if let Some(cmd) = Self::dispatch_next_command(&mut inner, host_id, &self.log) {
                        return Ok(Some(HostWork::Command { command: cmd }));
                    }
                }
                // A session that ended (#1142): the agent tells its browser.
                if let Some(session_closed) = inner
                    .hosts
                    .get_mut(&host_id)
                    .and_then(|h| h.ended_sessions.pop_front())
                {
                    return Ok(Some(HostWork::SessionClosed { session_closed }));
                }
                let host = inner
                    .hosts
                    .get_mut(&host_id)
                    .ok_or(StoreError::NotFound("host"))?;
                let mut queue = std::mem::take(&mut host.queue);
                let mut found = None;
                while let Some(op_id) = queue.pop_front() {
                    let queued_session = inner
                        .operations
                        .get(&op_id)
                        .filter(|op| op.view.state == OperationState::Queued)
                        .map(|op| op.view.session_id);
                    if let Some(session_id) = queued_session {
                        {
                            let (profile, allowed_domains) = inner
                                .sessions
                                .get(&session_id)
                                .map(|s| (s.profile.clone(), s.allowed_domains.clone()))
                                .unwrap_or_else(|| (DEFAULT_PROFILE.to_string(), Vec::new()));
                            let op = inner.operations.get_mut(&op_id).expect("checked above");
                            op.view.state = OperationState::Dispatched;
                            let _ = op.tx.send(OperationState::Dispatched);
                            self.op_log("operation.dispatched", &op.view);
                            found = Some(DispatchedOperation {
                                id: op.view.id,
                                session_id: op.view.session_id,
                                profile,
                                action: host_action(&op.view.action, op.secret_text.take()),
                                deadline: op.deadline,
                                traceparent: op.traceparent.clone(),
                                allowed_domains,
                            });
                            break;
                        }
                    }
                }
                if let Some(host) = inner.hosts.get_mut(&host_id) {
                    host.queue = queue;
                }
                if let Some(op) = found {
                    return Ok(Some(HostWork::Operation(op)));
                }
                notify
            };
            let notified = notify.notified();
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Ok(None);
            }
        }
    }

    // ------------------------------------------------------------- sessions

    /// Create a session on the default profile.
    pub fn create_session(
        &self,
        host_id: Option<Uuid>,
        label: Option<String>,
    ) -> Result<SessionView, StoreError> {
        self.create_session_for(host_id, label, None, false)
    }

    /// Create a session on a profile. Without `host_id`, picks an online host
    /// that has the profile (preferring one where it is running); with
    /// `create_profile`, an on-demand host may create it.
    pub fn create_session_for(
        &self,
        host_id: Option<Uuid>,
        label: Option<String>,
        profile: Option<String>,
        create_profile: bool,
    ) -> Result<SessionView, StoreError> {
        self.create_session_with(host_id, label, profile, create_profile, &[])
    }

    /// [`Self::create_session_for`] with the session's allowed sites (#508),
    /// normalized here; an invalid entry is a `400`.
    pub fn create_session_with(
        &self,
        host_id: Option<Uuid>,
        label: Option<String>,
        profile: Option<String>,
        create_profile: bool,
        allowed_domains: &[String],
    ) -> Result<SessionView, StoreError> {
        self.create_session_owned(
            host_id,
            label,
            profile,
            create_profile,
            allowed_domains,
            None,
        )
    }

    /// [`Self::create_session_with`] for a session that belongs to an owner
    /// (the console's user id), whose registered secrets providers its
    /// provider actions use (#590).
    pub fn create_session_owned(
        &self,
        host_id: Option<Uuid>,
        label: Option<String>,
        profile: Option<String>,
        create_profile: bool,
        allowed_domains: &[String],
        owner_id: Option<String>,
    ) -> Result<SessionView, StoreError> {
        let allowed_domains =
            hexactra_core::site_policy::normalize_allowed_domains(allowed_domains)
                .map_err(StoreError::Invalid)?;
        let profile = profile.unwrap_or_else(|| DEFAULT_PROFILE.to_string());
        if !valid_profile_name(&profile) {
            return Err(StoreError::Invalid(
                "profile names are 1-32 characters: lowercase letters, digits, '-' and '_'".into(),
            ));
        }
        let mut inner = self.lock();
        let now = Utc::now();
        let host_id = match host_id {
            Some(id) => {
                let h = inner.hosts.get(&id).ok_or(StoreError::NotFound("host"))?;
                if h.draining {
                    return Err(StoreError::Conflict(
                        "host is draining: it takes no new sessions (undrain it first)".into(),
                    ));
                }
                if h.node.updating {
                    return Err(StoreError::Conflict(format!(
                        "{NODE_UPDATING}: the node is installing an agent update and takes no new session for a minute; try again"
                    )));
                }
                if !h.has_profile(&profile) {
                    let on_demand = host_view(id, h, now).on_demand;
                    if !create_profile {
                        return Err(StoreError::ProfileNotFound(profile));
                    }
                    if !on_demand {
                        return Err(StoreError::Invalid(
                            "this host attaches to a browser you run; it cannot create profiles"
                                .into(),
                        ));
                    }
                }
                id
            }
            None => {
                let usable: Vec<(HostView, bool, bool)> = inner
                    .hosts
                    .iter()
                    .filter(|(_, h)| !h.node.updating)
                    .map(|(id, h)| {
                        (
                            host_view(*id, h, now),
                            h.has_profile(&profile),
                            h.running_profiles.iter().any(|r| r == &profile),
                        )
                    })
                    .filter(|(v, _, _)| (v.browser_connected || v.on_demand) && !v.draining)
                    .collect();
                if usable.is_empty() {
                    return Err(StoreError::NoHostAvailable);
                }
                // Spread sessions: among hosts with the profile, home nodes
                // before the bundled container (it browses from a datacenter
                // IP, #385), then running ones, then the one with the fewest
                // active sessions, then the most recently seen. Without the
                // load term every session of a profile landed on one host
                // (scripts/load/fabric-load.mjs).
                let home = |v: &HostView| v.mode != Some(HostMode::Container);
                let current = |v: &HostView| {
                    v.node
                        .as_ref()
                        .map(|n| n.level.unwrap_or(0) >= n.required_level)
                        .unwrap_or(false)
                };
                let mut load: HashMap<Uuid, usize> = HashMap::new();
                for s in inner.sessions.values() {
                    if s.status == RemoteSessionStatus::Active {
                        *load.entry(s.host_id).or_default() += 1;
                    }
                }
                let with = usable
                    .iter()
                    .filter(|(_, has, _)| *has)
                    .max_by_key(|(v, _, running)| {
                        (
                            home(v),
                            // A node at the level this fabric needs before an
                            // older one (#1296).
                            current(v),
                            *running,
                            std::cmp::Reverse(load.get(&v.id).copied().unwrap_or(0)),
                            v.last_seen,
                        )
                    })
                    .map(|(v, _, _)| v.id);
                match with {
                    Some(id) => id,
                    None if create_profile => usable
                        .iter()
                        .filter(|(v, _, _)| v.on_demand)
                        .max_by_key(|(v, _, _)| (home(v), v.last_seen))
                        .map(|(v, _, _)| v.id)
                        .ok_or_else(|| {
                            StoreError::Invalid(
                                "no on-demand host is online to create the profile".into(),
                            )
                        })?,
                    None => return Err(StoreError::ProfileNotFound(profile)),
                }
            }
        };
        let session = SessionView {
            id: Uuid::new_v4(),
            host_id,
            profile,
            status: RemoteSessionStatus::Active,
            label,
            created_at: now,
            ended_at: None,
            allowed_domains,
            owner_id,
        };
        inner.sessions.insert(session.id, session.clone());
        self.log.emit(
            "session.created",
            json!({ "session_id": session.id, "host_id": session.host_id, "profile": session.profile, "allowed_domains": session.allowed_domains }),
        );
        Ok(session)
    }

    pub fn get_session(&self, id: Uuid) -> Result<SessionView, StoreError> {
        self.lock()
            .sessions
            .get(&id)
            .cloned()
            .ok_or(StoreError::NotFound("session"))
    }

    pub fn list_sessions(&self) -> Vec<SessionView> {
        let mut v: Vec<_> = self.lock().sessions.values().cloned().collect();
        v.sort_by_key(|s| std::cmp::Reverse(s.created_at));
        v
    }

    /// End a session and cancel its queued operations.
    pub fn end_session(&self, id: Uuid) -> Result<SessionView, StoreError> {
        let mut inner = self.lock();
        let now = Utc::now();
        let session = inner
            .sessions
            .get_mut(&id)
            .ok_or(StoreError::NotFound("session"))?;
        let just_ended = session.status == RemoteSessionStatus::Active;
        if just_ended {
            session.status = RemoteSessionStatus::Ended;
            session.ended_at = Some(now);
        }
        let ended = session.clone();
        // Tell the host's agent, when it asked to hear (#1142), so the
        // browser forgets the session's tabs. Never queued for an agent
        // that does not ask: an older one could not read the notice.
        if just_ended {
            if let Some(h) = inner
                .hosts
                .get_mut(&ended.host_id)
                .filter(|h| h.session_events)
            {
                if h.ended_sessions.len() >= MAX_ENDED_SESSION_NOTICES {
                    h.ended_sessions.pop_front();
                }
                h.ended_sessions.push_back(SessionClosed {
                    session_id: id,
                    profile: ended.profile.clone(),
                });
                h.notify.notify_one();
            }
        }
        for op in inner.operations.values_mut() {
            if op.view.session_id == id && op.view.state == OperationState::Queued {
                op.secret_text = None;
                op.in_flight = None;
                op.view.state = OperationState::Cancelled;
                op.view.error = Some("session ended".into());
                op.view.completed_at = Some(now);
                let _ = op.tx.send(OperationState::Cancelled);
                self.op_log("operation.cancelled", &op.view);
            }
        }
        self.log.emit(
            "session.ended",
            json!({ "session_id": id, "host_id": ended.host_id, "profile": ended.profile }),
        );
        let cancelled = Self::cancel_session_handoffs(&mut inner, id, now);
        drop(inner);
        for ev in cancelled {
            self.publish(ev);
        }
        Ok(ended)
    }

    // ----------------------------------------------------------- operations

    /// Queue an action for a session's host.
    pub fn enqueue(
        &self,
        session_id: Uuid,
        action: RemoteAction,
        timeout: Duration,
    ) -> Result<(OperationView, watch::Receiver<OperationState>), StoreError> {
        self.enqueue_with(session_id, action, timeout, false)
    }

    /// Queue an action; `inline_artifacts` keeps screenshot data in the
    /// result next to the artifact handle.
    ///
    /// A `type_secret` action consumes its handoff's secret here; the text
    /// of it, or of a `type` action with `sensitive: true`, is held apart
    /// from the operation view, which reports it as `[secret]`.
    pub fn enqueue_with(
        &self,
        session_id: Uuid,
        mut action: RemoteAction,
        timeout: Duration,
        inline_artifacts: bool,
    ) -> Result<(OperationView, watch::Receiver<OperationState>), StoreError> {
        let mut secret_text = match &mut action {
            RemoteAction::Type {
                text,
                sensitive: true,
                ..
            }
            | RemoteAction::TypeKeys {
                text,
                sensitive: true,
                ..
            } => Some(Zeroizing::new(std::mem::replace(
                text,
                REDACTED_TEXT.to_string(),
            ))),
            _ => None,
        };
        let mut inner = self.lock();
        let session = inner
            .sessions
            .get(&session_id)
            .ok_or(StoreError::NotFound("session"))?;
        if session.status != RemoteSessionStatus::Active {
            return Err(StoreError::Conflict("session has ended".into()));
        }
        // A picture of the page changes nothing on it, so it is still taken
        // while the session waits for its person or a person holds the
        // desktop: that is when they most need to see it (#525). Not while a
        // secret is being asked for: what they type must not be captured.
        // A marked screenshot draws on the page for a moment, so it is not one of them.
        // `mask` (#539) does not change this: a masked plain screenshot is
        // still a look, and the secret-handoff refusal applies to it too.
        // A run recording (epic #755) changes nothing on the page either. It
        // withholds nothing (the owner's decision, #882): every record action
        // passes, also while a secret is asked for or typed.
        let recording_control = matches!(
            action,
            RemoteAction::RecordStart { .. }
                | RemoteAction::RecordPull { .. }
                | RemoteAction::RecordPause { .. }
                | RemoteAction::RecordStop { .. }
        );
        // The live view's picture (#1300) is a plain screenshot by another
        // road: the same rule, refused while a secret is asked for.
        let looks_only = recording_control
            || matches!(
                action,
                RemoteAction::Screenshot { marks: false, .. }
                    | RemoteAction::DesktopScreenshot
                    | RemoteAction::LiveFrame { .. }
            );
        if let Some(h) = Self::pending_handoff(&inner, session_id) {
            if !looks_only || (!recording_control && Self::handoff_asks_secret(&inner, h)) {
                return Err(StoreError::HandoffPending(h));
            }
        }
        // Not while a value a provider released is being typed (#590): a
        // picture then could show it. The host runs a session's actions in
        // order, so a picture queued earlier still runs before the typing.
        // The page as a PDF (#1148) is such a picture too.
        if inner.secret_in_flight.contains_key(&session_id) && action.pictures_page() {
            return Err(StoreError::Conflict(
                "a secret is being typed into this session: no screenshot until it is done".into(),
            ));
        }
        let host_id = session.host_id;
        if let Some(until) = inner
            .hosts
            .get(&host_id)
            .and_then(|h| h.takeover.as_ref())
            .filter(|l| l.expires_at > Utc::now())
            .map(|l| l.expires_at)
        {
            if !looks_only {
                return Err(StoreError::TakeoverActive(until));
            }
        }
        if !inner.hosts.contains_key(&host_id) {
            return Err(StoreError::NotFound("host"));
        }
        let now = Utc::now();
        let deadline = now + chrono::Duration::from_std(timeout).unwrap_or_default();
        // Version skew is typed (epic #1133): an agent that did not name the
        // capability is older than the action and could not even read it,
        // so it is never queued for it. The operation fails at once (before
        // a secret is taken: nothing was typed, so none is used up).
        let missing_cap = action.required_host_cap().filter(|cap| {
            !inner
                .hosts
                .get(&host_id)
                .is_some_and(|h| h.caps.contains(*cap))
        });
        if missing_cap.is_some() {
            let error = unsupported_by_host(action.kind());
            return Ok(self.insert_refused(&mut inner, session_id, host_id, action, error, now));
        }
        // Last check: the secret is consumed only if the action is queued.
        // It stays with the operation until it ends (#1178).
        let mut in_flight = None;
        let used_handoff = match &action {
            RemoteAction::TypeSecret { handoff_id, .. } => {
                let held = Self::take_held_secret(&mut inner, *handoff_id, Some(session_id), now)?;
                let taken = super::handoff::InFlightSecret {
                    handoff_id: *handoff_id,
                    held,
                };
                secret_text = Some(taken.text());
                in_flight = Some(taken);
                Some(*handoff_id)
            }
            _ => None,
        };
        let view = OperationView {
            id: Uuid::new_v4(),
            session_id,
            host_id,
            action,
            state: OperationState::Queued,
            result: None,
            error: None,
            created_at: now,
            completed_at: None,
            navigation_blocked: Vec::new(),
            downloads_started: Vec::new(),
        };
        let (tx, rx) = watch::channel(OperationState::Queued);
        inner.operations.insert(
            view.id,
            OperationEntry {
                view: view.clone(),
                deadline,
                tx,
                inline_artifacts,
                traceparent: hexactra_otel::current_traceparent(),
                secret_text,
                in_flight,
                internal: false,
            },
        );
        let host = inner
            .hosts
            .get_mut(&host_id)
            .ok_or(StoreError::NotFound("host"))?;
        host.queue.push_back(view.id);
        host.notify.notify_one();
        self.op_log("operation.queued", &view);
        if let Some(handoff_id) = used_handoff {
            self.log.emit(
                "handoff.secret_used",
                json!({ "handoff_id": handoff_id, "session_id": session_id, "op_id": view.id }),
            );
        }
        if inner.operations.len() > PRUNE_THRESHOLD {
            Self::prune(&mut inner, now);
        }
        Ok((view, rx))
    }

    /// Record an operation that failed before it was queued, with a typed
    /// error: the caller reads it like any failed operation.
    fn insert_refused(
        &self,
        inner: &mut Inner,
        session_id: Uuid,
        host_id: Uuid,
        action: RemoteAction,
        error: String,
        now: DateTime<Utc>,
    ) -> (OperationView, watch::Receiver<OperationState>) {
        let view = OperationView {
            id: Uuid::new_v4(),
            session_id,
            host_id,
            action,
            state: OperationState::Failed,
            result: None,
            error: Some(error),
            created_at: now,
            completed_at: Some(now),
            navigation_blocked: Vec::new(),
            downloads_started: Vec::new(),
        };
        let (tx, rx) = watch::channel(OperationState::Failed);
        inner.operations.insert(
            view.id,
            OperationEntry {
                view: view.clone(),
                deadline: now,
                tx,
                inline_artifacts: false,
                traceparent: hexactra_otel::current_traceparent(),
                secret_text: None,
                in_flight: None,
                internal: true,
            },
        );
        self.op_log("operation.failed", &view);
        (view, rx)
    }

    /// An action of an active session that is refused with a typed error
    /// before anything is queued (E57.15: a file of an `upload_file` that
    /// is not this session's): a failed operation, never handed to a host.
    pub fn refuse(
        &self,
        session_id: Uuid,
        action: RemoteAction,
        error: String,
    ) -> Result<(OperationView, watch::Receiver<OperationState>), StoreError> {
        let mut inner = self.lock();
        let session = inner
            .sessions
            .get(&session_id)
            .ok_or(StoreError::NotFound("session"))?;
        if session.status != RemoteSessionStatus::Active {
            return Err(StoreError::Conflict("session has ended".into()));
        }
        let host_id = session.host_id;
        Ok(self.insert_refused(&mut inner, session_id, host_id, action, error, Utc::now()))
    }

    /// Whose session this is (the console's user id), if it has an owner.
    pub fn session_owner(&self, session_id: Uuid) -> Result<Option<String>, StoreError> {
        self.lock()
            .sessions
            .get(&session_id)
            .map(|s| s.owner_id.clone())
            .ok_or(StoreError::NotFound("session"))
    }

    /// Start an operation the control plane answers itself (a secrets
    /// provider action, #590). It is checked like any action (session
    /// active, no handoff pending, no takeover) but never queued for a host:
    /// the caller runs it and ends it with [`Self::finish_internal`].
    pub(super) fn begin_internal(
        &self,
        session_id: Uuid,
        action: RemoteAction,
        timeout: Duration,
    ) -> Result<OperationView, StoreError> {
        let mut inner = self.lock();
        let session = inner
            .sessions
            .get(&session_id)
            .ok_or(StoreError::NotFound("session"))?;
        if session.status != RemoteSessionStatus::Active {
            return Err(StoreError::Conflict("session has ended".into()));
        }
        if let Some(h) = Self::pending_handoff(&inner, session_id) {
            return Err(StoreError::HandoffPending(h));
        }
        let host_id = session.host_id;
        let now = Utc::now();
        if let Some(until) = inner
            .hosts
            .get(&host_id)
            .and_then(|h| h.takeover.as_ref())
            .filter(|l| l.expires_at > now)
            .map(|l| l.expires_at)
        {
            return Err(StoreError::TakeoverActive(until));
        }
        if !inner.hosts.contains_key(&host_id) {
            return Err(StoreError::NotFound("host"));
        }
        let view = OperationView {
            id: Uuid::new_v4(),
            session_id,
            host_id,
            action,
            state: OperationState::Dispatched,
            result: None,
            error: None,
            created_at: now,
            completed_at: None,
            navigation_blocked: Vec::new(),
            downloads_started: Vec::new(),
        };
        let (tx, _rx) = watch::channel(OperationState::Dispatched);
        inner.operations.insert(
            view.id,
            OperationEntry {
                view: view.clone(),
                deadline: now + chrono::Duration::from_std(timeout).unwrap_or_default(),
                tx,
                inline_artifacts: false,
                traceparent: hexactra_otel::current_traceparent(),
                secret_text: None,
                in_flight: None,
                internal: true,
            },
        );
        self.op_log("operation.queued", &view);
        self.op_log("operation.dispatched", &view);
        if inner.operations.len() > PRUNE_THRESHOLD {
            Self::prune(&mut inner, now);
        }
        Ok(view)
    }

    /// End an operation started with [`Self::begin_internal`]: `Ok(result)`
    /// succeeds it, `Err(error)` fails it (the error is `<code>: <message>`).
    pub(super) fn finish_internal(
        &self,
        op_id: Uuid,
        outcome: Result<serde_json::Value, String>,
    ) -> Result<OperationView, StoreError> {
        let mut inner = self.lock();
        let op = inner
            .operations
            .get_mut(&op_id)
            .filter(|o| o.internal)
            .ok_or(StoreError::NotFound("operation"))?;
        if op.view.state.is_terminal() {
            return Ok(op.view.clone());
        }
        let state = match outcome {
            Ok(result) => {
                op.view.result = Some(result);
                OperationState::Succeeded
            }
            Err(error) => {
                op.view.error = Some(error);
                OperationState::Failed
            }
        };
        op.view.state = state;
        op.view.completed_at = Some(Utc::now());
        let _ = op.tx.send(state);
        super::metrics::operation_finished(&op.view);
        self.op_log(
            if state == OperationState::Succeeded {
                "operation.succeeded"
            } else {
                "operation.failed"
            },
            &op.view,
        );
        Ok(op.view.clone())
    }

    /// Drop a finished operation's result (a tab listing read only to learn
    /// one origin does not need to stay readable).
    pub(super) fn discard_result(&self, op_id: Uuid) {
        if let Some(op) = self.lock().operations.get_mut(&op_id) {
            op.view.result = None;
        }
    }

    /// Mark a session as having a secret between release and typed (#590)
    /// until the guard drops, on every path.
    pub(super) fn secret_guard(&self, session_id: Uuid) -> SecretGuard {
        *self.lock().secret_in_flight.entry(session_id).or_default() += 1;
        SecretGuard {
            store: self.clone(),
            session_id,
        }
    }

    fn prune(inner: &mut Inner, now: DateTime<Utc>) {
        let keep = chrono::Duration::from_std(OPERATION_RETENTION).unwrap_or_default();
        inner.operations.retain(|_, op| {
            !op.view.state.is_terminal()
                || op
                    .view
                    .completed_at
                    .map(|t| now.signed_duration_since(t) < keep)
                    .unwrap_or(true)
        });
    }

    pub fn get_operation(&self, id: Uuid) -> Result<OperationView, StoreError> {
        self.lock()
            .operations
            .get(&id)
            .map(|o| o.view.clone())
            .ok_or(StoreError::NotFound("operation"))
    }

    pub fn subscribe(&self, id: Uuid) -> Result<watch::Receiver<OperationState>, StoreError> {
        self.lock()
            .operations
            .get(&id)
            .map(|o| o.tx.subscribe())
            .ok_or(StoreError::NotFound("operation"))
    }

    /// Record a host's result. Only the host the operation was dispatched to
    /// may report it, and only once.
    pub fn complete(
        &self,
        host_id: Uuid,
        op_id: Uuid,
        result: OperationResult,
    ) -> Result<OperationView, StoreError> {
        let mut inner = self.lock();
        let op = inner
            .operations
            .get_mut(&op_id)
            .ok_or(StoreError::NotFound("operation"))?;
        if op.view.host_id != host_id || op.internal {
            return Err(StoreError::NotFound("operation"));
        }
        if op.view.state != OperationState::Dispatched {
            return Err(StoreError::Conflict(format!(
                "operation is {:?}, not dispatched",
                op.view.state
            )));
        }
        let state = if result.ok {
            OperationState::Succeeded
        } else {
            OperationState::Failed
        };
        op.secret_text = None;
        // A `type_secret` the browser refused before typing anything gives
        // its secret back to the handoff, to be typed once on the right field
        // (#1178). Every other outcome drops it (zeroed).
        let give_back = op.in_flight.take().filter(|_| {
            !result.ok
                && result
                    .error
                    .as_deref()
                    .is_some_and(|e| e.contains(super::handoff::NOTHING_WAS_TYPED))
        });
        op.view.state = state;
        op.view.result = result.result;
        if !result.navigation_blocked.is_empty() {
            // Bounded: the browser reports at most a page of them per action.
            let blocked: Vec<_> = result.navigation_blocked.into_iter().take(50).collect();
            for b in &blocked {
                self.log.emit(
                    "session.navigation_blocked",
                    json!({ "session_id": op.view.session_id, "operation_id": op.view.id, "host": b.host, "at": b.at }),
                );
            }
            op.view.navigation_blocked = blocked;
        }
        if !result.downloads_started.is_empty() {
            // Downloads that began for this session since its previous action
            // (#1144). The event keeps the id and the size, never the name.
            let started: Vec<_> = result
                .downloads_started
                .into_iter()
                .take(hexactra_core::downloads::MAX_DOWNLOADS_STARTED)
                .collect();
            for d in &started {
                self.log.emit(
                    "session.download_started",
                    json!({ "session_id": op.view.session_id, "operation_id": op.view.id, "download_id": d.download_id, "total_bytes": d.total_bytes }),
                );
            }
            op.view.downloads_started = started;
        }
        if result.ok && op.view.action.returns_artifact() {
            if let Some(r) = op.view.result.as_mut() {
                Self::store_screenshot(&self.artifacts, op.view.session_id, r, op.inline_artifacts);
            }
        }
        op.view.error = if result.ok {
            None
        } else {
            Some(result.error.unwrap_or_else(|| "action failed".into()))
        };
        op.view.completed_at = Some(Utc::now());
        let _ = op.tx.send(state);
        super::metrics::operation_finished(&op.view);
        self.op_log(
            if state == OperationState::Succeeded {
                "operation.succeeded"
            } else {
                "operation.failed"
            },
            &op.view,
        );
        let view = op.view.clone();
        if let Some(back) = give_back {
            let handoff_id = back.handoff_id;
            if Self::return_handoff_secret(&mut inner, back, Utc::now()) {
                self.log.emit(
                    "handoff.secret_returned",
                    json!({ "handoff_id": handoff_id, "session_id": view.session_id, "op_id": view.id }),
                );
            }
        }
        Ok(view)
    }

    /// Move a screenshot's base64 `data` into the artifact store and put a
    /// handle (`artifact_id`, `mime`, `size`) in the result instead.
    fn store_screenshot(
        artifacts: &super::artifacts::ArtifactStore,
        session_id: Uuid,
        result: &mut serde_json::Value,
        inline: bool,
    ) {
        use base64::Engine;
        let Some(data) = result.get("data").and_then(|d| d.as_str()) else {
            return;
        };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) else {
            return;
        };
        let mime = result
            .get("mime")
            .and_then(|m| m.as_str())
            .unwrap_or("image/jpeg")
            .to_string();
        let size = bytes.len();
        if size == 0 {
            // A recording pull with nothing new: no artifact, no handle.
            if let Some(obj) = result.as_object_mut() {
                obj.remove("data");
                obj.insert("mime".into(), json!(mime));
                obj.insert("size".into(), json!(0));
            }
            return;
        }
        let a = artifacts.put(session_id, &mime, bytes);
        if let Some(obj) = result.as_object_mut() {
            if !inline {
                obj.remove("data");
            }
            obj.insert("mime".into(), json!(mime));
            obj.insert("artifact_id".into(), json!(a.id));
            obj.insert("size".into(), json!(size));
            obj.insert("expires_at".into(), json!(a.expires_at));
        }
    }

    /// Mark an operation timed out if it is still pending.
    pub fn time_out(&self, op_id: Uuid) -> Option<OperationView> {
        let mut inner = self.lock();
        let op = inner.operations.get_mut(&op_id)?;
        if !op.view.state.is_terminal() {
            op.secret_text = None;
            op.in_flight = None;
            let was_dispatched = op.view.state == OperationState::Dispatched;
            op.view.state = OperationState::TimedOut;
            op.view.error = Some(if was_dispatched {
                "host did not report a result in time; the action may have run".into()
            } else {
                "no host picked up the action in time; it did not run".into()
            });
            op.view.completed_at = Some(Utc::now());
            let _ = op.tx.send(OperationState::TimedOut);
            super::metrics::operation_finished(&op.view);
            self.op_log("operation.timed_out", &op.view);
        }
        Some(op.view.clone())
    }

    /// Wait until an operation is terminal or `wait` elapses; on expiry the
    /// operation is marked timed out when `expire` is true.
    pub async fn wait_for(
        &self,
        op_id: Uuid,
        mut rx: watch::Receiver<OperationState>,
        wait: Duration,
        expire: bool,
    ) -> Result<OperationView, StoreError> {
        let finished = tokio::time::timeout(wait, async {
            loop {
                if rx.borrow_and_update().is_terminal() {
                    return;
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await
        .is_ok();
        if !finished && expire {
            return self
                .time_out(op_id)
                .ok_or(StoreError::NotFound("operation"));
        }
        self.get_operation(op_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_mode_survives_a_snapshot_and_old_records_load() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "mini-pc".into(), "0".into());
        s.set_host_mode(h, Some(HostMode::Attended), true).unwrap();
        let snap = s.export_snapshot();
        let json = serde_json::to_string(&snap).unwrap();

        let restored = RuntimeStore::new();
        restored.import_snapshot(serde_json::from_str(&json).unwrap());
        let v = &restored.list_hosts()[0];
        assert_eq!(v.mode, Some(HostMode::Attended));
        assert!(v.desktop);

        // A record saved before #336 has neither field.
        let old: HostRecord = serde_json::from_value(json!({
            "id": h, "name": "n", "version": "0", "last_seen": Utc::now(),
            "on_demand": false, "viewer_url": null, "profiles": []
        }))
        .unwrap();
        assert_eq!(old.mode, None);
        assert!(!old.desktop);
        assert_eq!(
            s.set_host_mode(Uuid::new_v4(), None, false).unwrap_err(),
            StoreError::NotFound("host")
        );
    }

    // #924: the Bluetooth report survives a restart; a record saved before it has none.
    #[test]
    fn host_bluetooth_survives_a_snapshot_and_old_records_have_none() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "mini-pc".into(), "0".into());
        assert_eq!(s.list_hosts()[0].bluetooth, None);
        s.set_host_bluetooth(h, Some(true)).unwrap();
        let json = serde_json::to_string(&s.export_snapshot()).unwrap();
        let restored = RuntimeStore::new();
        restored.import_snapshot(serde_json::from_str(&json).unwrap());
        assert_eq!(restored.list_hosts()[0].bluetooth, Some(true));
        let old: HostRecord = serde_json::from_value(json!({
            "id": h, "name": "n", "version": "0", "last_seen": Utc::now(),
            "on_demand": false, "viewer_url": null, "profiles": []
        }))
        .unwrap();
        assert_eq!(old.bluetooth, None);
        assert_eq!(
            s.set_host_bluetooth(Uuid::new_v4(), Some(false))
                .unwrap_err(),
            StoreError::NotFound("host")
        );
    }

    fn nav() -> RemoteAction {
        RemoteAction::Navigate {
            url: "https://example.test".into(),
            tab_id: None,
        }
    }

    #[tokio::test]
    async fn session_requires_connected_host() {
        let s = RuntimeStore::new();
        assert_eq!(
            s.create_session(None, None).unwrap_err(),
            StoreError::NoHostAvailable
        );
        let h = s.register_host(None, "h".into(), "0".into());
        // Registered but browser not connected yet.
        assert!(s.create_session(None, None).is_err());
        assert!(s
            .next_operation(h, true, Duration::from_millis(1))
            .await
            .unwrap()
            .is_none());
        assert_eq!(s.create_session(None, None).unwrap().host_id, h);
        // Re-registration clears the browser flag until the next poll.
        s.register_host(Some(h), "h".into(), "0".into());
        assert!(!s.list_hosts()[0].browser_connected);
    }

    fn google(email: &str, state: SigninState) -> ProfileAccount {
        ProfileAccount {
            provider: "google".into(),
            email: email.into(),
            state,
        }
    }

    #[test]
    fn profiles_are_unknown_until_the_agent_reports() {
        // An older agent reports profiles on the poll but never a status.
        let s = RuntimeStore::new();
        let h = s.register_host(None, "h".into(), "0".into());
        let v = &s.list_hosts()[0];
        assert_eq!(v.profile_status.len(), 1);
        assert_eq!(v.profile_status[0].name, "default");
        assert_eq!(v.profile_status[0].signin, SigninState::Unknown);
        s.set_host_profiles(
            h,
            vec!["default".into(), "work".into()],
            vec!["work".into()],
        )
        .unwrap();
        let v = &s.list_hosts()[0];
        let names: Vec<_> = v.profile_status.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(
            names,
            v.profiles.iter().map(String::as_str).collect::<Vec<_>>()
        );
        assert!(v
            .profile_status
            .iter()
            .all(|p| p.signin == SigninState::Unknown));
        assert!(
            v.profile_status
                .iter()
                .find(|p| p.name == "work")
                .unwrap()
                .running
        );
    }

    #[test]
    fn profile_signin_report_is_cleaned_and_merged() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "h".into(), "0".into());
        s.set_host_profiles(h, vec!["default".into(), "work".into()], vec![])
            .unwrap();
        let mut events = s.log.subscribe_from(None).0;
        let kept = s
            .set_profile_signin(
                h,
                ProfileStatusReport {
                    profiles: vec![
                        ProfileSignin {
                            name: "default".into(),
                            signin: SigninState::SignedIn,
                            accounts: vec![google("owner@example.com", SigninState::SignedIn)],
                            checked_at: Some(Utc::now()),
                        },
                        // Signed in with no usable account: the checks disagree.
                        ProfileSignin {
                            name: "work".into(),
                            signin: SigninState::SignedIn,
                            accounts: vec![google("not an email", SigninState::SignedIn)],
                            checked_at: None,
                        },
                        ProfileSignin {
                            name: "../bad".into(),
                            signin: SigninState::SignedOut,
                            accounts: vec![],
                            checked_at: None,
                        },
                    ],
                },
            )
            .unwrap();
        assert_eq!(kept, 2);
        let v = &s.list_hosts()[0];
        let by = |n: &str| {
            v.profile_status
                .iter()
                .find(|p| p.name == n)
                .unwrap()
                .clone()
        };
        assert_eq!(by("default").signin, SigninState::SignedIn);
        assert_eq!(by("default").accounts[0].email, "owner@example.com");
        assert_eq!(by("work").signin, SigninState::Unknown);
        assert!(by("work").accounts.is_empty());
        // A later partial report leaves other profiles alone.
        s.set_profile_signin(
            h,
            ProfileStatusReport {
                profiles: vec![ProfileSignin {
                    name: "work".into(),
                    signin: SigninState::SignedOut,
                    accounts: vec![],
                    checked_at: Some(Utc::now()),
                }],
            },
        )
        .unwrap();
        let v = &s.list_hosts()[0];
        let by = |n: &str| {
            v.profile_status
                .iter()
                .find(|p| p.name == n)
                .unwrap()
                .clone()
        };
        assert_eq!(by("default").signin, SigninState::SignedIn);
        assert_eq!(by("work").signin, SigninState::SignedOut);
        // Change events carry the state, never the email.
        let mut seen = Vec::new();
        while let Ok(e) = events.try_recv() {
            let j = serde_json::to_string(&e).unwrap();
            assert!(!j.contains("owner@example.com"), "{j}");
            if j.contains("host.profile_signin") {
                seen.push(j);
            }
        }
        assert_eq!(seen.len(), 3, "{seen:?}");
        // A profile the host drops is forgotten.
        s.set_host_profiles(h, vec!["default".into()], vec![])
            .unwrap();
        s.set_profile_signin(h, ProfileStatusReport::default())
            .unwrap();
        assert_eq!(s.list_hosts()[0].profile_status.len(), 1);
    }

    #[tokio::test]
    async fn on_demand_host_takes_sessions_while_browser_is_stopped() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "h".into(), "0".into());
        assert!(s.create_session(None, None).is_err());
        s.set_host_on_demand(h, true).unwrap();
        s.set_host_viewer_url(h, Some("https://viewer.example.test/".into()))
            .unwrap();
        let v = &s.list_hosts()[0];
        assert!(v.on_demand && !v.browser_connected);
        assert_eq!(
            v.viewer_url.as_deref(),
            Some("https://viewer.example.test/")
        );
        assert_eq!(s.create_session(None, None).unwrap().host_id, h);
    }

    #[tokio::test]
    async fn automatic_choice_prefers_home_nodes_over_the_container() {
        let s = RuntimeStore::new();
        let container = s.register_host(None, "local".into(), "0".into());
        s.set_host_mode(container, Some(HostMode::Container), true)
            .unwrap();
        s.set_host_on_demand(container, true).unwrap();
        // Only the container: it takes the session.
        assert_eq!(s.create_session(None, None).unwrap().host_id, container);
        // A home node joins, with the profile and more load than the container.
        let home = s.register_host(None, "mini-pc".into(), "0".into());
        s.set_host_mode(home, Some(HostMode::Unattended), true)
            .unwrap();
        s.set_host_on_demand(home, true).unwrap();
        s.create_session(Some(home), None).unwrap();
        s.create_session(Some(home), None).unwrap();
        for _ in 0..3 {
            assert_eq!(s.create_session(None, None).unwrap().host_id, home);
        }
        // Disabled (draining) hosts are never chosen automatically.
        s.enqueue_host_command(
            home,
            hexactra_core::remote::HostCommand::Drain { enabled: true },
            Duration::from_secs(1),
        )
        .unwrap();
        assert_eq!(s.create_session(None, None).unwrap().host_id, container);
        s.enqueue_host_command(
            container,
            hexactra_core::remote::HostCommand::Drain { enabled: true },
            Duration::from_secs(1),
        )
        .unwrap();
        assert_eq!(
            s.create_session(None, None).unwrap_err(),
            StoreError::NoHostAvailable
        );
    }

    #[tokio::test]
    async fn offline_hosts_get_no_sessions() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "h".into(), "0".into());
        s.next_operation(h, true, Duration::from_millis(1))
            .await
            .unwrap();
        s.set_host_offline(h).unwrap();
        assert!(!s.list_hosts()[0].online);
        assert_eq!(
            s.create_session(None, None).unwrap_err(),
            StoreError::NoHostAvailable
        );
        s.next_operation(h, true, Duration::from_millis(1))
            .await
            .unwrap();
        assert!(s.create_session(None, None).is_ok());
    }

    #[tokio::test]
    async fn sessions_spread_across_hosts_with_the_profile() {
        let s = RuntimeStore::new();
        let hosts: Vec<Uuid> = (0..3)
            .map(|i| s.register_host(None, format!("h{i}"), "0".into()))
            .collect();
        for h in &hosts {
            s.set_host_on_demand(*h, true).unwrap();
            s.set_host_profiles(*h, vec!["work".into()], vec!["work".into()])
                .unwrap();
        }
        let mut per_host: HashMap<Uuid, usize> = HashMap::new();
        for _ in 0..9 {
            let v = s
                .create_session_for(None, None, Some("work".into()), false)
                .unwrap();
            *per_host.entry(v.host_id).or_default() += 1;
        }
        assert_eq!(per_host.len(), 3);
        assert!(per_host.values().all(|n| *n == 3), "{per_host:?}");
        // An ended session frees its slot.
        let first = s.list_sessions()[0].clone();
        s.end_session(first.id).unwrap();
        let next = s
            .create_session_for(None, None, Some("work".into()), false)
            .unwrap();
        assert_eq!(next.host_id, first.host_id);
    }

    #[tokio::test]
    async fn sessions_route_by_profile() {
        let s = RuntimeStore::new();
        // An attach-mode desktop (default profile only) and an on-demand VPS.
        let desktop = s.register_host(None, "desktop".into(), "0".into());
        s.next_operation(desktop, true, Duration::from_millis(1))
            .await
            .unwrap();
        let vps = s.register_host(None, "vps".into(), "0".into());
        s.set_host_on_demand(vps, true).unwrap();
        s.set_host_profiles(
            vps,
            vec!["default".into(), "travel".into(), "Bad/Name".into()],
            vec!["travel".into()],
        )
        .unwrap();
        let v = s.list_hosts().into_iter().find(|h| h.id == vps).unwrap();
        assert_eq!(v.profiles, vec!["default", "travel"]);
        assert_eq!(v.running_profiles, vec!["travel"]);

        let t = s
            .create_session_for(None, None, Some("travel".into()), false)
            .unwrap();
        assert_eq!((t.host_id, t.profile.as_str()), (vps, "travel"));

        // Unknown profile: refused unless created, and only on-demand hosts create.
        assert_eq!(
            s.create_session_for(None, None, Some("work".into()), false)
                .unwrap_err(),
            StoreError::ProfileNotFound("work".into())
        );
        let w = s
            .create_session_for(None, None, Some("work".into()), true)
            .unwrap();
        assert_eq!(w.host_id, vps);
        assert!(matches!(
            s.create_session_for(Some(desktop), None, Some("work".into()), true),
            Err(StoreError::Invalid(_))
        ));
        assert!(matches!(
            s.create_session_for(None, None, Some("Work!".into()), true),
            Err(StoreError::Invalid(_))
        ));

        // The operation carries the session's profile.
        let (op, _) = s
            .enqueue(t.id, RemoteAction::Tabs, Duration::from_secs(5))
            .unwrap();
        let d = s
            .next_operation(vps, true, Duration::from_millis(50))
            .await
            .unwrap()
            .unwrap();
        assert_eq!((d.id, d.profile.as_str()), (op.id, "travel"));
    }

    #[tokio::test]
    async fn operation_round_trip() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "h".into(), "0".into());
        let sess = s.create_session(Some(h), None).unwrap();
        let (op, rx) = s.enqueue(sess.id, nav(), Duration::from_secs(5)).unwrap();
        let s2 = s.clone();
        let host = tokio::spawn(async move {
            let d = s2
                .next_operation(h, true, Duration::from_secs(5))
                .await
                .unwrap()
                .unwrap();
            s2.complete(
                h,
                d.id,
                OperationResult {
                    navigation_blocked: Vec::new(),
                    downloads_started: Vec::new(),
                    ok: true,
                    result: Some(serde_json::json!({"url": "https://example.test/"})),
                    error: None,
                },
            )
            .unwrap();
        });
        let done = s
            .wait_for(op.id, rx, Duration::from_secs(5), true)
            .await
            .unwrap();
        host.await.unwrap();
        assert_eq!(done.state, OperationState::Succeeded);
        assert!(done.result.is_some());
        // Second report is refused.
        assert!(matches!(
            s.complete(
                h,
                op.id,
                OperationResult {
                    navigation_blocked: Vec::new(),
                    downloads_started: Vec::new(),
                    ok: true,
                    result: None,
                    error: None
                }
            ),
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn queued_operation_times_out_and_is_not_dispatched() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "h".into(), "0".into());
        let sess = s.create_session(Some(h), None).unwrap();
        let (op, rx) = s
            .enqueue(sess.id, nav(), Duration::from_millis(20))
            .unwrap();
        let done = s
            .wait_for(op.id, rx, Duration::from_millis(20), true)
            .await
            .unwrap();
        assert_eq!(done.state, OperationState::TimedOut);
        assert!(s
            .next_operation(h, true, Duration::from_millis(1))
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn allowed_domains_are_normalized_dispatched_and_blocks_reported() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "h".into(), "0".into());
        assert!(matches!(
            s.create_session_with(Some(h), None, None, false, &["*.bad".into()]),
            Err(StoreError::Invalid(_))
        ));
        let sess = s
            .create_session_with(
                Some(h),
                None,
                None,
                false,
                &["Example.COM".into(), "https://example.com/x".into()],
            )
            .unwrap();
        assert_eq!(sess.allowed_domains, vec!["example.com".to_string()]);
        let (op, _rx) = s.enqueue(sess.id, nav(), Duration::from_secs(5)).unwrap();
        let d = s
            .next_operation(h, true, Duration::from_millis(1))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(d.allowed_domains, vec!["example.com".to_string()]);
        let at = Utc::now();
        let done = s
            .complete(
                h,
                op.id,
                OperationResult {
                    ok: true,
                    result: None,
                    error: None,
                    navigation_blocked: vec![hexactra_core::remote::BlockedNavigation {
                        host: "evil.test".into(),
                        at,
                    }],
                    downloads_started: vec![
                        hexactra_core::downloads::DownloadStarted {
                            download_id: 7,
                            name: "report.csv".into(),
                            total_bytes: Some(19),
                        };
                        60
                    ],
                },
            )
            .unwrap();
        // #1144: the downloads that began come back on the operation, bounded.
        assert_eq!(
            done.downloads_started.len(),
            hexactra_core::downloads::MAX_DOWNLOADS_STARTED
        );
        assert_eq!(done.downloads_started[0].name, "report.csv");
        assert_eq!(done.navigation_blocked.len(), 1);
        assert_eq!(done.navigation_blocked[0].host, "evil.test");
        // A session without a list dispatches none.
        let open = s.create_session(Some(h), None).unwrap();
        assert!(open.allowed_domains.is_empty());
    }

    #[tokio::test]
    async fn other_host_cannot_report() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "h".into(), "0".into());
        let other = s.register_host(None, "o".into(), "0".into());
        let sess = s.create_session(Some(h), None).unwrap();
        let (op, _rx) = s.enqueue(sess.id, nav(), Duration::from_secs(5)).unwrap();
        s.next_operation(h, true, Duration::from_millis(1))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            s.complete(
                other,
                op.id,
                OperationResult {
                    navigation_blocked: Vec::new(),
                    downloads_started: Vec::new(),
                    ok: true,
                    result: None,
                    error: None
                }
            )
            .unwrap_err(),
            StoreError::NotFound("operation")
        );
    }

    #[tokio::test]
    async fn ending_session_cancels_queue() {
        let s = RuntimeStore::new();
        let h = s.register_host(None, "h".into(), "0".into());
        let sess = s.create_session(Some(h), None).unwrap();
        let (op, _rx) = s.enqueue(sess.id, nav(), Duration::from_secs(5)).unwrap();
        s.end_session(sess.id).unwrap();
        assert_eq!(
            s.get_operation(op.id).unwrap().state,
            OperationState::Cancelled
        );
        assert!(matches!(
            s.enqueue(sess.id, nav(), Duration::from_secs(1)),
            Err(StoreError::Conflict(_))
        ));
    }
}
