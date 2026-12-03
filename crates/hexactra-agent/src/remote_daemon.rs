//! Host agent daemon in attach mode (#177).
//!
//! Registers with the control plane, long-polls for operations and runs each
//! one in the operator's own Chrome through the [`BrowserBridge`]. Chrome is
//! not launched here: the Hexactra extension, installed in the operator's
//! normal profile, connects to the bridge through the native messaging host.

use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use hexactra_client::{ClientError, HostClient, HostPollStatus};
use hexactra_core::remote::{
    DispatchedCommand, DispatchedOperation, HostCommand, HostWork, OperationResult,
    ProfileStatusReport, RegisterHostRequest, DEFAULT_PROFILE,
};
use tracing::Instrument;
use uuid::Uuid;

use crate::browser_bridge::BrowserBridge;
use crate::desktop_tunnel::DesktopBridge;
use crate::pool::{BrowserPool, PoolConfig};
use crate::signin::{ReportRecorder, SigninCheck, SigninTracker};

/// Daemon configuration.
#[derive(Debug, Clone)]
pub struct DaemonConfig {
    /// Control plane base URL, e.g. `http://127.0.0.1:8787`.
    pub control_url: String,
    /// Bearer token.
    pub token: String,
    /// Display name for this host.
    pub host_name: String,
    /// File that persists this host's id across restarts.
    pub host_id_file: Option<PathBuf>,
    /// Bridge socket path.
    pub bridge_socket: PathBuf,
    /// Long-poll duration.
    pub poll_wait: Duration,
    /// Launch mode: the agent starts and supervises one browser per profile.
    pub launch: Option<PoolConfig>,
    /// Start the default profile's browser at startup instead of on the
    /// first operation.
    pub launch_eagerly: bool,
    /// Web viewer URL for this host's browser (reported to the control plane).
    pub viewer_url: Option<String>,
    /// How this host runs its browsers (reported to the control plane).
    pub mode: Option<hexactra_core::remote::HostMode>,
    /// The local desktop server the fabric may relay to (#338).
    pub desktop: Option<crate::desktop::DesktopTarget>,
    /// Agent files in attach mode (E57.9, #1143): the settings, and where
    /// the person's Chrome and download directory are looked for (their
    /// environment, and `--downloads-dir` when the owner names it). Launch
    /// mode takes its settings from the pool.
    pub files: crate::files::FilesConfig,
    pub attended: crate::files::AttendedEnv,
    /// Automatic updates (#1296): how this agent installs a newer release,
    /// and the release it checks. `None`: it reports its level only.
    pub auto_update: Option<AutoUpdate>,
}

/// Where automatic updates come from (#1296).
#[derive(Debug, Clone)]
pub struct AutoUpdate {
    pub cfg: crate::self_update::UpdaterConfig,
    /// The release base URL (https), from the agent's own configuration.
    pub release_url: String,
}

/// Starts the automatic updater (#1296). `installed` runs after an attended
/// install: it stops the agent so its service restarts it into the new one.
fn spawn_updater<F, Fut>(cfg: &DaemonConfig, installed: F)
where
    F: Fn() -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let Some(au) = cfg.auto_update.clone() else {
        return;
    };
    let release: Arc<dyn crate::self_update::Release> =
        match crate::self_update::HttpRelease::new(&au.release_url) {
            Ok(r) => Arc::new(r),
            Err(e) => {
                tracing::warn!(error = %e, "automatic updates off: the release URL is not usable");
                return;
            }
        };
    let updater = Arc::new(crate::self_update::Updater::new(
        au.cfg,
        crate::self_update::daemon_shared(),
    ));
    tokio::spawn(updater.run(release, installed));
}

/// The commit this agent was built from, for its poll (#1296).
fn own_build(cfg: &DaemonConfig) -> Option<String> {
    cfg.auto_update
        .as_ref()
        .and_then(|a| a.cfg.own())
        .map(|b| b.commit.chars().take(12).collect())
}

/// Polls with the agent's level and update state, and hands the fabric's
/// answer to the updater (#1296).
async fn poll_node(
    client: &HostClient,
    host_id: Uuid,
    status: &HostPollStatus,
    build: &Option<String>,
    wait: Duration,
) -> Result<Option<HostWork>, ClientError> {
    let shared = crate::self_update::daemon_shared();
    let report = shared.report(build.clone());
    let (work, hint) = client
        .poll_node(host_id, status, Some(&report), wait)
        .await?;
    shared.polled(hint, report.updating);
    let now = std::time::Instant::now();
    match &work {
        Some(HostWork::Operation(op)) => {
            shared
                .activity
                .lock()
                .unwrap()
                .begin(op.id, Some(op.session_id), now)
        }
        Some(HostWork::Command { command }) => {
            shared.activity.lock().unwrap().begin(command.id, None, now)
        }
        Some(HostWork::SessionClosed { session_closed }) => shared
            .activity
            .lock()
            .unwrap()
            .closed(session_closed.session_id, now),
        None => {}
    }
    Ok(work)
}

fn finished(id: Uuid) {
    crate::self_update::daemon_shared()
        .activity
        .lock()
        .unwrap()
        .end(id, std::time::Instant::now());
}

fn load_host_id(file: &Option<PathBuf>) -> Option<Uuid> {
    let f = file.as_ref()?;
    std::fs::read_to_string(f).ok()?.trim().parse().ok()
}

fn save_host_id(file: &Option<PathBuf>, id: Uuid) {
    if let Some(f) = file {
        if let Some(dir) = f.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Err(e) = std::fs::write(f, format!("{id}\n")) {
            tracing::warn!(error = %e, file = %f.display(), "could not persist host id");
        }
    }
}

async fn register(client: &HostClient, cfg: &DaemonConfig, previous: Option<Uuid>) -> Uuid {
    let mut backoff = Duration::from_secs(1);
    loop {
        let req = RegisterHostRequest {
            name: cfg.host_name.clone(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            host_id: previous,
            viewer_url: cfg.viewer_url.clone(),
            mode: cfg.mode,
            desktop: cfg.desktop.is_some(),
            bluetooth: crate::bluetooth::present(),
        };
        match client.register(&req).await {
            Ok(r) => {
                save_host_id(&cfg.host_id_file, r.host_id);
                tracing::info!(host_id = %r.host_id, url = %cfg.control_url, "registered with control plane");
                return r.host_id;
            }
            Err(e) => {
                tracing::warn!(error = %e, retry_in = ?backoff, "registration failed");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
    }
}

async fn report(client: &HostClient, host_id: Uuid, op_id: Uuid, result: &OperationResult) {
    finished(op_id);
    for attempt in 0..3u32 {
        match client.report(host_id, op_id, result).await {
            Ok(()) => return,
            // 404/409: the control plane no longer wants this result.
            Err(e @ ClientError::Api { .. }) => {
                tracing::warn!(error = %e, %op_id, "result rejected");
                return;
            }
            Err(e) => {
                tracing::warn!(error = %e, %op_id, attempt, "reporting result failed");
                tokio::time::sleep(Duration::from_millis(500 * (attempt as u64 + 1))).await;
            }
        }
    }
}

/// Span for one operation, continuing the trace that queued it (#215).
fn op_span(op: &DispatchedOperation) -> tracing::Span {
    let span = tracing::info_span!(
        "operation.execute",
        otel.name = %format!("execute {}", op.action.kind()),
        op_id = %op.id,
        kind = op.action.kind(),
        profile = %op.profile,
    );
    hexactra_otel::set_parent_from_traceparent(&span, op.traceparent.as_deref());
    span
}

fn command_span(c: &DispatchedCommand) -> tracing::Span {
    let span = tracing::info_span!(
        "host_command.execute",
        otel.name = %format!("host command {}", c.command.kind()),
        command_id = %c.id,
        kind = c.command.kind(),
    );
    hexactra_otel::set_parent_from_traceparent(&span, c.traceparent.as_deref());
    span
}

/// Why an attach-mode host cannot run a host command.
pub fn attach_mode_refusal(command: &HostCommand) -> String {
    format!(
        "{}: this host attaches to a Chrome you run yourself, so it cannot manage profiles or browsers; run the agent in launch mode (--browser) or manage the browser on that machine",
        command.kind()
    )
}

async fn report_command(client: &HostClient, host_id: Uuid, id: Uuid, result: &OperationResult) {
    finished(id);
    for attempt in 0..3u32 {
        match client.report_command(host_id, id, result).await {
            Ok(()) => return,
            Err(e @ ClientError::Api { .. }) => {
                tracing::warn!(error = %e, command_id = %id, "command result rejected");
                return;
            }
            Err(e) => {
                tracing::warn!(error = %e, command_id = %id, attempt, "reporting command result failed");
                tokio::time::sleep(Duration::from_millis(500 * (attempt as u64 + 1))).await;
            }
        }
    }
}

/// The newer actions this agent runs, named on every poll (`caps=`): the
/// control plane hands an action that needs one only to an agent that
/// names it, and answers `unsupported` itself otherwise (E57.15, #1149).
pub const HOST_CAPS: &[&str] = &[
    hexactra_core::remote::HOST_CAP_UPLOAD_FILE,
    hexactra_core::remote::HOST_CAP_DOWNLOAD_PULL,
    hexactra_core::remote::HOST_CAP_PRINT_PDF,
    hexactra_core::remote::HOST_CAP_SAVE_DIALOG,
    hexactra_core::remote::HOST_CAP_LIVE_FRAME,
];

/// The exit code after an attended self-update: not 0, so a service with
/// `Restart=on-failure` starts the new agent (EX_TEMPFAIL).
pub const RESTART_EXIT_CODE: i32 = 75;

/// Run until the process is stopped.
pub async fn run(cfg: DaemonConfig) -> Result<()> {
    let client = HostClient::new(&cfg.control_url, &cfg.token)
        .context("control plane URL")?
        .with_caps(HOST_CAPS);
    match cfg.launch.clone() {
        Some(pool_cfg) => run_launch_mode(cfg, client, pool_cfg).await,
        None => run_attach_mode(cfg, client).await,
    }
}

fn failure(msg: impl Into<String>) -> OperationResult {
    OperationResult {
        navigation_blocked: Vec::new(),
        downloads_started: Vec::new(),
        ok: false,
        result: None,
        error: Some(msg.into()),
    }
}

async fn wait_for_stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = term.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

/// The host id this agent is registered as (for the shutdown notice).
type CurrentHost = std::sync::Arc<std::sync::Mutex<Option<Uuid>>>;

fn set_current(c: &CurrentHost, id: Uuid) {
    *c.lock().unwrap_or_else(|e| e.into_inner()) = Some(id);
}

/// Tell the control plane this host is going away, so sessions are not
/// routed to it while its last poll is still fresh.
async fn announce_offline(client: &HostClient, current: &CurrentHost) {
    let id = *current.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(id) = id {
        let _ = tokio::time::timeout(Duration::from_secs(3), client.offline(id)).await;
    }
}

/// Send one sign-in report. Returns `Ok` when accepted, else the HTTP
/// status (`None`: no answer). The body holds account emails, so only the
/// profile count and the HTTP status are logged; a failure is logged once
/// per streak (`was_failing`).
async fn send_signin_report(
    client: &HostClient,
    host_id: Uuid,
    report: &ProfileStatusReport,
    was_failing: bool,
) -> Result<(), Option<u16>> {
    let profiles = report.profiles.len();
    let status = match tokio::time::timeout(
        Duration::from_secs(10),
        client.report_profile_status(host_id, report),
    )
    .await
    {
        Ok(Ok(())) => {
            tracing::debug!(profiles, "reported profile sign-in status");
            return Ok(());
        }
        Ok(Err(e)) => e.status(),
        Err(_) => None,
    };
    if was_failing {
        tracing::debug!(profiles, status = ?status, "reporting profile sign-in status failed again");
    } else if status == Some(404) {
        tracing::warn!(profiles, status = ?status, "reporting profile sign-in status failed: the control plane does not accept sign-in reports (older than the agent?); update the server; will retry");
    } else {
        tracing::warn!(profiles, status = ?status, "reporting profile sign-in status failed; will retry");
    }
    Err(status)
}

/// Report the profiles' sign-in status (E48, #928): whenever a check
/// changes a status, and with the cached status at least every `every` (a
/// poll cycle). `tick` runs the checks that are due and returns the
/// report. Runs beside the poll loop, so a slow or failing report never
/// delays polling.
async fn signin_reporter<F, Fut>(
    client: HostClient,
    current: CurrentHost,
    tracker: Arc<SigninTracker>,
    every: Duration,
    recorder: Option<ReportRecorder>,
    mut tick: F,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = ProfileStatusReport>,
{
    let mut failing = false;
    loop {
        let report = tick().await;
        let host_id = *current.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(host_id) = host_id {
            let sent = send_signin_report(&client, host_id, &report, failing).await;
            failing = sent.is_err();
            if let Some(r) = &recorder {
                r.record(sent.is_ok(), sent.err().flatten());
            }
        }
        tokio::select! {
            _ = tracker.changed() => {}
            _ = tokio::time::sleep(every) => {}
        }
    }
}

/// Attach mode's sign-in checks: the one `default` profile is the
/// operator's own Chrome, whose profile directory the agent does not know,
/// so only the extension's live check applies (offline is `unknown`).
fn spawn_attach_signin(
    bridge: &BrowserBridge,
    client: &HostClient,
    current: &CurrentHost,
    every: Duration,
) {
    let tracker = Arc::new(SigninTracker::new());
    {
        let tracker = tracker.clone();
        bridge.on_signin(Arc::new(move |c| tracker.set_live(DEFAULT_PROFILE, c)));
    }
    let bridge = bridge.clone();
    let t = tracker.clone();
    tokio::spawn(signin_reporter(
        client.clone(),
        current.clone(),
        tracker,
        every,
        None,
        move || {
            let bridge = bridge.clone();
            let t = t.clone();
            async move {
                let profiles = vec![DEFAULT_PROFILE.to_string()];
                let running = if bridge.is_connected() {
                    profiles.clone()
                } else {
                    vec![]
                };
                let now = tokio::time::Instant::now();
                let work = t.observe(&profiles, &running, now);
                for name in &work.offline {
                    t.browser_stopped(name);
                    t.set_offline(name, SigninCheck::unknown());
                }
                for name in &work.live {
                    if bridge.request_signin_check().await {
                        t.asked(name, now);
                    }
                }
                t.report(&profiles, &running)
            }
        },
    ));
}

/// Handles [`HostCommand::OpenDesktop`] in either mode: connects the local
/// desktop to the fabric, reporting `desktop_unavailable`, `desktop_busy`,
/// `vnc_unavailable` or `tunnel_failed` when it cannot.
fn spawn_open_desktop(
    desktop: &DesktopBridge,
    client: &HostClient,
    host_id: Uuid,
    command: DispatchedCommand,
) {
    let HostCommand::OpenDesktop {
        tunnel_id,
        actor_display_name,
        ..
    } = command.command
    else {
        return;
    };
    let desktop = desktop.clone();
    let client = client.clone();
    tokio::spawn(async move {
        let result = match desktop
            .open_for(host_id, tunnel_id, actor_display_name.as_deref())
            .await
        {
            Ok(()) => OperationResult {
                navigation_blocked: Vec::new(),
                downloads_started: Vec::new(),
                ok: true,
                result: Some(serde_json::json!({ "tunnel_id": tunnel_id })),
                error: None,
            },
            Err(e) => {
                tracing::warn!(%tunnel_id, error = %e, "could not open the desktop");
                failure(e.to_string())
            }
        };
        report_command(&client, host_id, command.id, &result).await;
    });
}

/// What the attach-mode worker runs, in the order the control plane handed it out (#1300).
enum Ordered {
    Op(hexactra_core::remote::DispatchedOperation, Uuid),
    Closed(hexactra_core::remote::SessionClosed, Uuid),
}

/// Attach mode: one browser (the operator's own Chrome) = the `default` profile.
async fn run_attach_mode(cfg: DaemonConfig, client: HostClient) -> Result<()> {
    let current: CurrentHost = Default::default();
    {
        let client = client.clone();
        let current = current.clone();
        tokio::spawn(async move {
            wait_for_stop_signal().await;
            tracing::info!("stopping");
            announce_offline(&client, &current).await;
            hexactra_otel::shutdown();
            std::process::exit(0);
        });
    }
    let bridge = BrowserBridge::bind(&cfg.bridge_socket)
        .await
        .context("starting browser bridge")?;
    // The person's own Chrome (#1144): a download no session owns is theirs,
    // and the extension leaves it entirely alone.
    bridge.set_download_policy(hexactra_core::downloads::DownloadPolicy::new(
        hexactra_core::downloads::BrowserMode::Attended,
    ));
    // Agent files (E57.9): in the person's own Chrome only `Hexactra/` in
    // their Downloads and the agent's staging directory are ever cleaned,
    // and no preference of theirs is written.
    let files = Arc::new(crate::files::NodeFiles::attended(
        &cfg.attended,
        cfg.files.clone(),
    ));
    let _janitor = files.spawn_janitor();
    // The pulls in flight and the transfers a failed one can resume (E57.11).
    let pulls = crate::download_pull::PullTracker::new();
    // The node's one keyboard, for the native file dialog of an upload.
    let desktop_input = Arc::new(tokio::sync::Mutex::new(()));
    let desktop = DesktopBridge::new(cfg.desktop.clone(), &cfg.control_url, &cfg.token);
    // The person's actions run in the order the control plane handed them
    // out, one at a time, on a worker of their own (#1300): the poll goes on
    // while one runs, so the live view's frames still come.
    let (ordered, mut ordered_rx) = tokio::sync::mpsc::unbounded_channel::<Ordered>();
    {
        let (client, bridge, files, pulls, desktop_input) = (
            client.clone(),
            bridge.clone(),
            files.clone(),
            pulls.clone(),
            desktop_input.clone(),
        );
        tokio::spawn(async move {
            while let Some(next) = ordered_rx.recv().await {
                let (op, host_id) = match next {
                    Ordered::Op(op, host_id) => (op, host_id),
                    Ordered::Closed(session_closed, host_id) => {
                        // The session ended (#1142): the browser forgets its tabs.
                        let told = session_closed.profile == DEFAULT_PROFILE
                            && bridge.session_closed(session_closed.session_id).await;
                        // And the node forgets its files (E57.9, #1143): what it
                        // staged and what it left in `Hexactra/`.
                        let files = files.clone();
                        let session = session_closed.session_id;
                        let swept = tokio::task::spawn_blocking(move || files.end_session(session))
                            .await
                            .unwrap_or_default();
                        // And its pulls let go of the transfers they left open
                        // (E57.11): the transfer store does not abort them itself.
                        let transfers_aborted = crate::download_pull::end_session(
                            &pulls,
                            &crate::download_pull::HostFabric {
                                client: client.clone(),
                                host_id,
                            },
                            session,
                        )
                        .await;
                        tracing::info!(session_id = %session_closed.session_id, told, files_removed = swept.files_removed, transfers_aborted, "session closed");
                        continue;
                    }
                };
                let span = op_span(&op);
                async {
                    // Expired while an earlier action was still running: the
                    // control plane has already given up on it (#382).
                    if chrono::Utc::now() >= op.deadline {
                        let result = failure(
                            "expired while an earlier action on this browser was still running; it did not run",
                        );
                        report(&client, host_id, op.id, &result).await;
                        return;
                    }
                    tracing::info!(op_id = %op.id, kind = op.action.kind(), "executing operation");
                    let result = if op.action.is_save_dialog() {
                        // The agent answers the native Save dialog itself
                        // (E57.14); allowed sites do not refuse it.
                        if op.profile != DEFAULT_PROFILE {
                            failure(format!(
                                "this host attaches to one browser (profile {DEFAULT_PROFILE:?}); profile {:?} is not available here",
                                op.profile
                            ))
                        } else {
                            crate::save_dialog::accept(
                                &crate::download_pull::PullCtx::new(
                                    client.clone(),
                                    host_id,
                                    pulls.clone(),
                                ),
                                &crate::save_dialog::XdotoolSaveDialogs,
                                &crate::save_dialog::BridgeSaveBrowser {
                                    bridge: &bridge,
                                    allowed_domains: &op.allowed_domains,
                                },
                                &desktop_input,
                                &files,
                                &crate::save_dialog::AcceptRequest {
                                    profile: DEFAULT_PROFILE,
                                    session: op.session_id,
                                    deadline: op.deadline,
                                },
                            )
                            .await
                        }
                    } else if crate::upload::parts(&op.action).is_some() {
                        // The agent fetches the files and sets them itself (E57.15).
                        if op.profile != DEFAULT_PROFILE {
                            failure(format!(
                                "this host attaches to one browser (profile {DEFAULT_PROFILE:?}); profile {:?} is not available here",
                                op.profile
                            ))
                        } else {
                            crate::upload::run_on_bridge(
                                &crate::upload::UploadCtx::new(client.clone(), host_id),
                                &files,
                                DEFAULT_PROFILE,
                                &bridge,
                                &desktop_input,
                                op.session_id,
                                op.id,
                                &op.action,
                                op.deadline,
                                &op.allowed_domains,
                            )
                            .await
                        }
                    } else if op.action.is_desktop() && !op.allowed_domains.is_empty() {
                        failure(crate::pool::DESKTOP_REFUSED)
                    } else if op.action.is_desktop() {
                        // The node's OS desktop (#366): the agent drives it itself,
                        // in attach mode (attended nodes) as in launch mode.
                        let left = (op.deadline - chrono::Utc::now())
                            .to_std()
                            .unwrap_or(Duration::ZERO)
                            .max(Duration::from_secs(1));
                        hexactra_desktop_input::xdotool::execute(&op.action, left).await
                    } else if op.profile != DEFAULT_PROFILE {
                        failure(format!(
                            "this host attaches to one browser (profile {DEFAULT_PROFILE:?}); profile {:?} is not available here",
                            op.profile
                        ))
                    } else {
                        bridge
                            .execute_for(
                                Some(op.session_id),
                                op.id,
                                &op.action,
                                op.deadline,
                                &op.allowed_domains,
                            )
                            .await
                    };
                    tracing::info!(op_id = %op.id, ok = result.ok, "operation finished");
                    report(&client, host_id, op.id, &result).await;
                }
                .instrument(span)
                .await;
            }
        });
    }
    let mut host_id = register(&client, &cfg, load_host_id(&cfg.host_id_file)).await;
    set_current(&current, host_id);
    spawn_attach_signin(&bridge, &client, &current, cfg.poll_wait);
    let build = own_build(&cfg);
    {
        // An attended install: stop so the service starts the new agent
        // (`Restart=on-failure`: a non-zero exit). The person's own Chrome
        // is theirs and is not restarted.
        let client = client.clone();
        let current = current.clone();
        spawn_updater(&cfg, move || {
            let client = client.clone();
            let current = current.clone();
            async move {
                announce_offline(&client, &current).await;
                hexactra_otel::shutdown();
                std::process::exit(RESTART_EXIT_CODE);
            }
        });
    }
    let mut backoff = Duration::from_secs(1);
    let mut was_connected = false;
    loop {
        let connected = bridge.is_connected();
        if connected != was_connected {
            tracing::info!(connected, "browser extension connection changed");
            was_connected = connected;
        }
        // Poll briefly while the extension is absent so the control plane
        // learns quickly when it connects.
        let wait = if connected {
            cfg.poll_wait
        } else {
            Duration::from_secs(2)
        };
        let status = HostPollStatus {
            browser_connected: connected,
            on_demand: false,
            accepts_commands: true,
            session_events: true,
            profiles: Some((
                vec![DEFAULT_PROFILE.to_string()],
                if connected {
                    vec![DEFAULT_PROFILE.to_string()]
                } else {
                    vec![]
                },
            )),
        };
        match poll_node(&client, host_id, &status, &build, wait).await {
            Ok(Some(HostWork::Command { command }))
                if matches!(command.command, HostCommand::OpenDesktop { .. }) =>
            {
                backoff = Duration::from_secs(1);
                spawn_open_desktop(&desktop, &client, host_id, command);
            }
            Ok(Some(HostWork::Command { command })) => {
                backoff = Duration::from_secs(1);
                tracing::info!(command_id = %command.id, kind = command.command.kind(), "refusing host command");
                let result = failure(attach_mode_refusal(&command.command));
                report_command(&client, host_id, command.id, &result).await;
            }
            Ok(Some(HostWork::SessionClosed { session_closed })) => {
                backoff = Duration::from_secs(1);
                // After the session's actions handed out before it (#1300).
                let _ = ordered.send(Ordered::Closed(session_closed, host_id));
            }
            Ok(Some(HostWork::Operation(op)))
                if op.action.download_pull_id().is_some() && op.profile == DEFAULT_PROFILE =>
            {
                // The agent streams the file itself (E57.11), as a task of
                // its own: a large pull does not hold up the next action.
                backoff = Duration::from_secs(1);
                let span = op_span(&op);
                let (client, bridge, files) = (client.clone(), bridge.clone(), files.clone());
                let ctx =
                    crate::download_pull::PullCtx::new(client.clone(), host_id, pulls.clone());
                tokio::spawn(
                    async move {
                        tracing::info!(op_id = %op.id, kind = op.action.kind(), "executing operation");
                        let browser = crate::download_pull::BridgeBrowser {
                            bridge: &bridge,
                            session: op.session_id,
                            allowed_domains: &op.allowed_domains,
                        };
                        let req = crate::download_pull::PullRequest {
                            profile: DEFAULT_PROFILE,
                            session: op.session_id,
                            op_id: op.id,
                            download_id: op.action.download_pull_id().unwrap_or_default(),
                            deadline: op.deadline,
                        };
                        let result = crate::download_pull::run(&ctx, &browser, &files, &req).await;
                        tracing::info!(op_id = %op.id, ok = result.ok, "operation finished");
                        report(&client, host_id, op.id, &result).await;
                    }
                    .instrument(span),
                );
            }
            Ok(Some(HostWork::Operation(op)))
                if op.action.is_live_frame() && op.profile == DEFAULT_PROFILE =>
            {
                // The live view's picture (#1300), as a task of its own: it
                // waits up to two seconds for a frame and must not hold up
                // the poll, nor the run's next action.
                backoff = Duration::from_secs(1);
                let span = op_span(&op);
                let (client, bridge) = (client.clone(), bridge.clone());
                tokio::spawn(
                    async move {
                        let result = bridge
                            .execute_for(
                                Some(op.session_id),
                                op.id,
                                &op.action,
                                op.deadline,
                                &op.allowed_domains,
                            )
                            .await;
                        report(&client, host_id, op.id, &result).await;
                    }
                    .instrument(span),
                );
            }
            Ok(Some(HostWork::Operation(op)))
                if matches!(
                    op.action,
                    hexactra_core::remote::RemoteAction::SavePull { .. }
                ) && op.profile == DEFAULT_PROFILE =>
            {
                // A saved file is streamed like a download (E57.14), as a
                // task of its own.
                backoff = Duration::from_secs(1);
                let span = op_span(&op);
                let (client, files) = (client.clone(), files.clone());
                let ctx =
                    crate::download_pull::PullCtx::new(client.clone(), host_id, pulls.clone());
                tokio::spawn(
                    async move {
                        tracing::info!(op_id = %op.id, kind = op.action.kind(), "executing operation");
                        let save_id = match op.action {
                            hexactra_core::remote::RemoteAction::SavePull { save_id } => save_id,
                            _ => Uuid::nil(),
                        };
                        let req = crate::save_dialog::SavePullRequest {
                            profile: DEFAULT_PROFILE,
                            session: op.session_id,
                            save_id,
                            deadline: op.deadline,
                        };
                        let result = crate::save_dialog::pull(&ctx, &files, &req).await;
                        tracing::info!(op_id = %op.id, ok = result.ok, "operation finished");
                        report(&client, host_id, op.id, &result).await;
                    }
                    .instrument(span),
                );
            }
            Ok(Some(HostWork::Operation(op))) => {
                backoff = Duration::from_secs(1);
                // In order, one at a time, by the worker below: the poll goes
                // on meanwhile, so a live frame (#1300) is not held up by a
                // long action.
                let _ = ordered.send(Ordered::Op(op, host_id));
            }
            Ok(None) => backoff = Duration::from_secs(1),
            Err(ClientError::Api { status: 404, .. }) => {
                tracing::warn!(
                    "control plane does not know this host (restarted?); re-registering"
                );
                host_id = register(&client, &cfg, Some(host_id)).await;
                set_current(&current, host_id);
            }
            Err(e) => {
                tracing::warn!(error = %e, retry_in = ?backoff, "polling failed");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
    }
}

/// Launch mode: a pool of browsers, one per profile, started on demand.
/// Operations run as separate tasks so profiles work in parallel.
async fn run_launch_mode(
    cfg: DaemonConfig,
    client: HostClient,
    pool_cfg: PoolConfig,
) -> Result<()> {
    let pool = BrowserPool::new(pool_cfg)?;
    // Agent files (E57.9): clean every profile's download and staging
    // directories now and every hour.
    let _janitor = pool.files().spawn_janitor();
    let desktop = DesktopBridge::new(cfg.desktop.clone(), &cfg.control_url, &cfg.token);
    let current: CurrentHost = Default::default();
    {
        // On SIGTERM/SIGINT (docker stop, reboot, Ctrl-C) close every
        // browser through its extension before exiting.
        let pool = pool.clone();
        let client = client.clone();
        let current = current.clone();
        tokio::spawn(async move {
            wait_for_stop_signal().await;
            tracing::info!("stopping: closing browsers");
            announce_offline(&client, &current).await;
            pool.shutdown().await;
            hexactra_otel::shutdown();
            std::process::exit(0);
        });
    }
    if cfg.launch_eagerly {
        if let Err(e) = pool.start(DEFAULT_PROFILE, Duration::from_secs(60)).await {
            tracing::error!(error = %e, "could not start the browser; will retry on the next operation");
        }
    }
    let mut host_id = register(&client, &cfg, load_host_id(&cfg.host_id_file)).await;
    set_current(&current, host_id);
    let build = own_build(&cfg);
    {
        // An attended install: close the browsers (they start again with the
        // new extension, checked at their start, #1255) and stop so the
        // service starts the new agent.
        let client = client.clone();
        let current = current.clone();
        let pool = pool.clone();
        spawn_updater(&cfg, move || {
            let (client, current, pool) = (client.clone(), current.clone(), pool.clone());
            async move {
                announce_offline(&client, &current).await;
                pool.shutdown().await;
                hexactra_otel::shutdown();
                std::process::exit(RESTART_EXIT_CODE);
            }
        });
    }
    {
        // Every profile's offline check runs on the first round (agent start).
        let pool = pool.clone();
        tokio::spawn(signin_reporter(
            client.clone(),
            current.clone(),
            pool.signin().clone(),
            cfg.poll_wait.min(Duration::from_secs(10)),
            Some(ReportRecorder::new(crate::signin::report_file(
                pool.profiles_dir(),
            ))),
            move || {
                let pool = pool.clone();
                async move { pool.signin_tick().await }
            },
        ));
    }
    let mut backoff = Duration::from_secs(1);
    loop {
        let status = HostPollStatus {
            browser_connected: pool.any_connected().await,
            on_demand: true,
            accepts_commands: true,
            session_events: true,
            profiles: Some((pool.profiles(), pool.running().await)),
        };
        // Short polls keep the reported running profiles fresh.
        let wait = cfg.poll_wait.min(Duration::from_secs(10));
        match poll_node(&client, host_id, &status, &build, wait).await {
            Ok(Some(HostWork::Command { command }))
                if matches!(command.command, HostCommand::OpenDesktop { .. }) =>
            {
                backoff = Duration::from_secs(1);
                spawn_open_desktop(&desktop, &client, host_id, command);
            }
            Ok(Some(HostWork::Command { command })) => {
                backoff = Duration::from_secs(1);
                tracing::info!(command_id = %command.id, kind = command.command.kind(), profile = ?command.command.profile(), "running host command");
                let pool = pool.clone();
                let client = client.clone();
                let span = command_span(&command);
                tokio::spawn(async move {
                    let result = pool.run_command(&command.command, command.deadline).await;
                    tracing::info!(command_id = %command.id, ok = result.ok, error = ?result.error, "host command finished");
                    report_command(&client, host_id, command.id, &result).await;
                }.instrument(span));
            }
            Ok(Some(HostWork::SessionClosed { session_closed })) => {
                backoff = Duration::from_secs(1);
                // The session ended (#1142): its browser forgets its tabs.
                let told = pool
                    .session_closed(&session_closed.profile, session_closed.session_id)
                    .await;
                // And the node forgets its files (E57.9, #1143): its staging
                // directory and its leftover downloads.
                let swept = pool.end_session_files(session_closed.session_id).await;
                // And its pulls let go of the transfers they left open
                // (E57.11): the transfer store does not abort them itself.
                let transfers_aborted = crate::download_pull::end_session(
                    pool.pulls(),
                    &crate::download_pull::HostFabric {
                        client: client.clone(),
                        host_id,
                    },
                    session_closed.session_id,
                )
                .await;
                tracing::info!(session_id = %session_closed.session_id, profile = %session_closed.profile, told, files_removed = swept.files_removed, transfers_aborted, "session closed");
            }
            Ok(Some(HostWork::Operation(op))) => {
                backoff = Duration::from_secs(1);
                if op.action.is_live_frame() {
                    tracing::debug!(op_id = %op.id, profile = %op.profile, "live frame");
                } else {
                    tracing::info!(op_id = %op.id, kind = op.action.kind(), profile = %op.profile, "executing operation");
                }
                let pool = pool.clone();
                let client = client.clone();
                let span = op_span(&op);
                tokio::spawn(async move {
                    let result = if crate::upload::parts(&op.action).is_some() {
                        // The agent fetches the files and sets them itself (E57.15).
                        pool.upload_file(
                            &crate::upload::UploadCtx::new(client.clone(), host_id),
                            op.session_id,
                            &op.profile,
                            op.id,
                            &op.action,
                            op.deadline,
                            &op.allowed_domains,
                        )
                        .await
                    } else if let hexactra_core::remote::RemoteAction::SaveDialogAccept {} = op.action {
                        // The agent answers the native Save dialog itself (E57.14).
                        pool.save_dialog_accept(
                            &crate::download_pull::PullCtx::new(
                                client.clone(),
                                host_id,
                                pool.pulls().clone(),
                            ),
                            op.session_id,
                            &op.profile,
                            op.deadline,
                            &op.allowed_domains,
                        )
                        .await
                    } else if let hexactra_core::remote::RemoteAction::SavePull { save_id } = op.action {
                        // And streams the file the page then wrote (E57.14).
                        pool.save_pull(
                            &crate::download_pull::PullCtx::new(
                                client.clone(),
                                host_id,
                                pool.pulls().clone(),
                            ),
                            op.session_id,
                            &op.profile,
                            save_id,
                            op.deadline,
                        )
                        .await
                    } else if let Some(download_id) = op.action.download_pull_id() {
                        // The agent streams the file itself (E57.11).
                        pool.download_pull(
                            &crate::download_pull::PullCtx::new(
                                client.clone(),
                                host_id,
                                pool.pulls().clone(),
                            ),
                            op.session_id,
                            &op.profile,
                            op.id,
                            download_id,
                            op.deadline,
                            &op.allowed_domains,
                        )
                        .await
                    } else {
                        let result = pool
                            .execute_for(
                                Some(op.session_id),
                                &op.profile,
                                op.id,
                                &op.action,
                                op.deadline,
                                &op.allowed_domains,
                            )
                            .await;
                        // Downloads the browser gave to no session (#1157),
                        // as any `downloads_poll` answer reports them: the
                        // metric, and the profile's count for the Doctor.
                        if result.ok
                            && matches!(op.action, hexactra_core::remote::RemoteAction::DownloadsPoll { .. })
                        {
                            let grew = pool.pulls().see_poll(&op.profile, result.result.as_ref());
                            pool.files().count_unattributed(&op.profile, grew, chrono::Utc::now());
                        }
                        result
                    };
                    if let Some(e) = &result.error {
                        if e.starts_with("browser unavailable") {
                            tracing::error!(error = %e, profile = %op.profile, "browser unavailable");
                        }
                    }
                    if !op.action.is_live_frame() {
                        tracing::info!(op_id = %op.id, ok = result.ok, "operation finished");
                    }
                    report(&client, host_id, op.id, &result).await;
                }.instrument(span));
            }
            Ok(None) => backoff = Duration::from_secs(1),
            Err(ClientError::Api { status: 404, .. }) => {
                tracing::warn!(
                    "control plane does not know this host (restarted?); re-registering"
                );
                host_id = register(&client, &cfg, Some(host_id)).await;
                set_current(&current, host_id);
            }
            Err(e) => {
                tracing::warn!(error = %e, retry_in = ?backoff, "polling failed");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hexactra_core::bridge::{read_frame, write_frame};
    use hexactra_core::remote::SigninState;
    use serde_json::{json, Value};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, UnixStream};
    use tokio::sync::mpsc;

    /// A control plane that records every request's path and JSON body and
    /// answers `status`.
    async fn fake_control(status: u16) -> (String, mpsc::UnboundedReceiver<(String, Value)>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    return;
                };
                let tx = tx.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    loop {
                        let head_end = buf.windows(4).position(|w| w == b"\r\n\r\n");
                        if let Some(end) = head_end {
                            let head = String::from_utf8_lossy(&buf[..end]).to_string();
                            let len: usize = head
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse().ok())?
                                })
                                .unwrap_or(0);
                            if buf.len() >= end + 4 + len {
                                let path = head
                                    .lines()
                                    .next()
                                    .and_then(|l| l.split(' ').nth(1))
                                    .unwrap_or("")
                                    .to_string();
                                let body = serde_json::from_slice(&buf[end + 4..end + 4 + len])
                                    .unwrap_or(Value::Null);
                                let _ = tx.send((path, body));
                                let reply = format!(
                                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}"
                                );
                                let _ = s.write_all(reply.as_bytes()).await;
                                return;
                            }
                        }
                        match s.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                });
            }
        });
        (url, rx)
    }

    /// A control plane that registers the host, hands out `work` one item
    /// per poll (then `204`), and records every request's path.
    async fn scripted_control(
        host: Uuid,
        work: Vec<Value>,
    ) -> (String, mpsc::UnboundedReceiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::unbounded_channel();
        let work = Arc::new(std::sync::Mutex::new(
            work.into_iter().collect::<std::collections::VecDeque<_>>(),
        ));
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    return;
                };
                let (tx, work) = (tx.clone(), work.clone());
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    loop {
                        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&buf[..end]).to_string();
                            let len: usize = head
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse().ok())?
                                })
                                .unwrap_or(0);
                            if buf.len() >= end + 4 + len {
                                let path = head
                                    .lines()
                                    .next()
                                    .and_then(|l| l.split(' ').nth(1))
                                    .unwrap_or("")
                                    .to_string();
                                let (status, body) = if path.ends_with("/register") {
                                    (200, json!({ "host_id": host }).to_string())
                                } else if path.contains("/next?") {
                                    let next = work.lock().unwrap().pop_front();
                                    match next {
                                        Some(w) => (200, w.to_string()),
                                        None => {
                                            tokio::time::sleep(Duration::from_millis(50)).await;
                                            (204, String::new())
                                        }
                                    }
                                } else {
                                    (200, "{}".to_string())
                                };
                                let _ = tx.send(path);
                                let reply = format!(
                                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                                    body.len()
                                );
                                let _ = s.write_all(reply.as_bytes()).await;
                                return;
                            }
                        }
                        match s.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                });
            }
        });
        (url, rx)
    }

    /// E57.8 (#1142): the daemon asks to hear session ends, puts each
    /// operation's session in its bridge frame, and passes a session's end
    /// on to the browser.
    #[tokio::test]
    async fn the_session_reaches_the_browser_and_so_does_its_end() {
        let host = Uuid::new_v4();
        let (session, other) = (Uuid::new_v4(), Uuid::new_v4());
        let op = |session: Uuid| {
            json!({
                "id": Uuid::new_v4(), "session_id": session, "profile": "default",
                "action": { "type": "tabs" },
                "deadline": chrono::Utc::now() + chrono::Duration::seconds(20),
            })
        };
        let (url, mut paths) = scripted_control(
            host,
            vec![
                op(session),
                op(other),
                json!({ "session_closed": { "session_id": session, "profile": "default" } }),
                // Another profile's session: this browser is not told.
                json!({ "session_closed": { "session_id": other, "profile": "work" } }),
                op(other),
            ],
        )
        .await;
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("b.sock");
        let cfg = DaemonConfig {
            control_url: url,
            token: "t".into(),
            host_name: "test".into(),
            host_id_file: None,
            bridge_socket: sock.clone(),
            poll_wait: Duration::from_millis(100),
            launch: None,
            launch_eagerly: false,
            viewer_url: None,
            mode: None,
            desktop: None,
            files: Default::default(),
            // The "person's" home is the test's own directory.
            attended: crate::files::AttendedEnv {
                home: dir.path().join("home"),
                ..Default::default()
            },
            auto_update: None,
        };
        // E57.9 (#1143): what the session staged and what it left in
        // `Hexactra/`, and another session's file beside them.
        let roots = crate::files::FileRoots::attended(&cfg.attended);
        let (upload, kept) = (Uuid::new_v4(), Uuid::new_v4());
        roots.create_staged(session, upload, "a.pdf").unwrap();
        roots.create_staged(kept, upload, "b.pdf").unwrap();
        std::fs::create_dir_all(roots.download_dir(session, 3)).unwrap();
        std::fs::write(roots.download_dir(session, 3).join("left.csv"), b"x").unwrap();
        let mine = roots.chrome_download_dir().join("mine.pdf");
        std::fs::write(&mine, b"the person's own file").unwrap();
        let daemon = tokio::spawn(run(cfg));

        // The extension, through the native host.
        let mut ext = loop {
            if let Ok(s) = UnixStream::connect(&sock).await {
                break s;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        write_frame(&mut ext, br#"{"type":"hello","version":"t"}"#, 1 << 20)
            .await
            .unwrap();
        let mut seen: Vec<Value> = Vec::new();
        while seen.len() < 4 {
            let f = tokio::time::timeout(Duration::from_secs(20), read_frame(&mut ext, 1 << 20))
                .await
                .expect("the agent stopped sending frames")
                .unwrap()
                .unwrap();
            let v: Value = serde_json::from_slice(&f).unwrap();
            if v["type"] == "request" {
                let resp =
                    json!({"type": "response", "id": v["id"], "ok": true, "result": {"tabs": []}});
                write_frame(&mut ext, resp.to_string().as_bytes(), 1 << 20)
                    .await
                    .unwrap();
                seen.push(v);
            } else if v["type"] == "session_closed" {
                seen.push(v);
            }
        }
        daemon.abort();
        assert_eq!(seen[0]["session_id"], json!(session.to_string()));
        assert_eq!(seen[1]["session_id"], json!(other.to_string()));
        assert_eq!(
            seen[2],
            json!({"type": "session_closed", "session_id": session.to_string()})
        );
        // The other profile's notice produced no frame: the next is the action.
        assert_eq!(seen[3]["type"], "request");
        assert_eq!(seen[3]["session_id"], json!(other.to_string()));

        // The ended session's files are gone from the node; another
        // session's, and the person's own file beside `Hexactra/`, stay.
        assert!(!roots.session_staging(session).exists());
        assert!(!roots.session_downloads(session).exists());
        assert!(roots.upload_dir(kept, upload).join("b.pdf").exists());
        assert_eq!(std::fs::read(&mine).unwrap(), b"the person's own file");

        let mut polled = false;
        while let Ok(p) = paths.try_recv() {
            if p.contains("/next?") {
                assert!(p.contains("session_events=true"), "{p}");
                polled = true;
            }
        }
        assert!(polled);
    }

    async fn next_report(rx: &mut mpsc::UnboundedReceiver<(String, Value)>) -> (String, Value) {
        tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .expect("no report reached the control plane")
            .unwrap()
    }

    #[tokio::test]
    async fn the_extensions_status_reaches_the_agent_and_is_reported() {
        let (url, mut reports) = fake_control(204).await;
        let client = HostClient::new(&url, "t").unwrap();
        let host = Uuid::new_v4();
        let current: CurrentHost = Default::default();
        set_current(&current, host);
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("b.sock");
        let bridge = BrowserBridge::bind(&sock).await.unwrap();
        spawn_attach_signin(&bridge, &client, &current, Duration::from_millis(100));

        // Nothing connected yet: the default profile is unknown.
        let (path, body) = next_report(&mut reports).await;
        assert_eq!(path, format!("/v1/hosts/{host}/profile-status"));
        assert_eq!(body["profiles"][0]["name"], "default");
        assert_eq!(body["profiles"][0]["signin"], "unknown");

        // The extension connects (through the native host) and is asked to
        // check; its answer is reported at once, not on the next cycle.
        let mut ext = UnixStream::connect(&sock).await.unwrap();
        write_frame(&mut ext, br#"{"type":"hello","version":"t"}"#, 1 << 20)
            .await
            .unwrap();
        let asked = loop {
            let f = tokio::time::timeout(Duration::from_secs(10), read_frame(&mut ext, 1 << 20))
                .await
                .expect("the agent never asked for a check")
                .unwrap()
                .unwrap();
            let v: Value = serde_json::from_slice(&f).unwrap();
            if v["type"] == "check_signin" {
                break v;
            }
        };
        assert_eq!(asked, json!({"type": "check_signin"}));
        // Cached reports keep coming every cycle; wait for the live result.
        let status = json!({"type": "profile_status", "signin": "expired",
            "accounts": [{"provider": "google", "email": "owner@example.com", "state": "expired"}]});
        write_frame(&mut ext, status.to_string().as_bytes(), 1 << 20)
            .await
            .unwrap();
        loop {
            let (_, body) = next_report(&mut reports).await;
            if body["profiles"][0]["signin"] == "expired" {
                assert_eq!(
                    body["profiles"][0]["accounts"],
                    json!([{"provider": "google", "email": "owner@example.com", "state": "expired"}])
                );
                assert!(body["profiles"][0]["checked_at"].is_string());
                break;
            }
        }
    }

    #[tokio::test]
    async fn a_failing_report_does_not_stop_reporting() {
        let (url, mut reports) = fake_control(500).await;
        let client = HostClient::new(&url, "t").unwrap();
        let current: CurrentHost = Default::default();
        set_current(&current, Uuid::new_v4());
        let tracker = Arc::new(SigninTracker::new());
        let t = tracker.clone();
        let dir = tempfile::tempdir().unwrap();
        let file = crate::signin::report_file(dir.path());
        tokio::spawn(signin_reporter(
            client,
            current,
            tracker,
            Duration::from_millis(50),
            Some(ReportRecorder::new(file.clone())),
            move || {
                let t = t.clone();
                async move {
                    t.set_offline("default", SigninCheck::unknown());
                    t.report(&["default".to_string()], &[])
                }
            },
        ));
        // Rejected every time, and still sent again on every cycle.
        for _ in 0..3 {
            let (_, body) = next_report(&mut reports).await;
            assert_eq!(body["profiles"][0]["signin"], SigninState::Unknown.as_str());
        }
        // The rejection is recorded for `doctor` (#998).
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let outcome = loop {
            if let Some(o) = crate::signin::read_report_outcome(&file) {
                break o;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "no outcome recorded"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        assert!(!outcome.ok);
        assert_eq!(outcome.http_status, Some(500));
    }
}
