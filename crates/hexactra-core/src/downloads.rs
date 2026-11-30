//! Wire types of download capture (E57.10, #1144; epic E57, #1133).
//!
//! The Chrome extension sees every download, decides which session it
//! belongs to (or that it belongs to none), routes it into
//! `Hexactra/<session>/<download id>/<name>` and reports it through four
//! actions: `downloads_poll`, `download_url`, `download_cancel` and
//! `download_release` (`RemoteAction`, `docs/remote-control-api.md`,
//! "Downloads"). These are the shapes those actions answer with, and the
//! closed code lists (`docs/decisions/agent-files.md`, section 12;
//! `packages/contracts/download-codes.json` is the copy the extension and
//! the console read, and a test here compares the two).
//!
//! Nothing here carries a file's bytes. A download's `path` is where Chrome
//! wrote it on the node: the host agent confines it before reading
//! (`hexactra_agent::files`), and it never leaves the node (#1145).

use serde::{Deserialize, Serialize};

/// The state of a download, as the extension reports it. A closed list.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DownloadState {
    /// Chrome is still receiving it.
    InProgress,
    /// Every byte arrived, and Chrome's native "Save File" dialog is open
    /// ("Ask where to save each file" is on, attended mode only): the file
    /// is written when the dialog is accepted (`save_dialog_accept`, #1148).
    AwaitingSaveDialog,
    /// The file is on the node, at `path`.
    Complete,
    /// Chrome stopped it; `reason` says why.
    Interrupted,
    /// Chrome flagged the file as dangerous: it was cancelled and erased.
    BlockedDangerous,
    /// Larger than the node's cap (`max_file_bytes`): cancelled, and no
    /// partial file is left.
    TooLarge,
    /// Cancelled because the agent asked: `download_cancel`, or the session
    /// ended.
    Cancelled,
}

impl DownloadState {
    /// Every state, in the order of the contract file.
    pub const ALL: [DownloadState; 7] = [
        DownloadState::InProgress,
        DownloadState::AwaitingSaveDialog,
        DownloadState::Complete,
        DownloadState::Interrupted,
        DownloadState::BlockedDangerous,
        DownloadState::TooLarge,
        DownloadState::Cancelled,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            DownloadState::InProgress => "in_progress",
            DownloadState::AwaitingSaveDialog => "awaiting_save_dialog",
            DownloadState::Complete => "complete",
            DownloadState::Interrupted => "interrupted",
            DownloadState::BlockedDangerous => "blocked_dangerous",
            DownloadState::TooLarge => "too_large",
            DownloadState::Cancelled => "cancelled",
        }
    }

    /// Whether the download will not change any more.
    pub fn is_terminal(self) -> bool {
        !matches!(
            self,
            DownloadState::InProgress | DownloadState::AwaitingSaveDialog
        )
    }
}

/// Why Chrome interrupted a download: Chrome's `DownloadItem.error` mapped
/// to a closed set. Never Chrome's or a page's text.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DownloadInterruptReason {
    /// `NETWORK_*`.
    Network,
    /// `SERVER_*`.
    Server,
    /// The node's disk or file system refused the file.
    Disk,
    /// Somebody cancelled it in Chrome, or Chrome was shut down.
    User,
    /// Chrome or the session's allowed sites blocked it.
    Blocked,
    /// Anything else.
    Other,
}

impl DownloadInterruptReason {
    /// Every reason, in the order of the contract file.
    pub const ALL: [DownloadInterruptReason; 6] = [
        DownloadInterruptReason::Network,
        DownloadInterruptReason::Server,
        DownloadInterruptReason::Disk,
        DownloadInterruptReason::User,
        DownloadInterruptReason::Blocked,
        DownloadInterruptReason::Other,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            DownloadInterruptReason::Network => "network",
            DownloadInterruptReason::Server => "server",
            DownloadInterruptReason::Disk => "disk",
            DownloadInterruptReason::User => "user",
            DownloadInterruptReason::Blocked => "blocked",
            DownloadInterruptReason::Other => "other",
        }
    }
}

/// The rule that gave a download to its session. An unattributed download
/// has no rule and is reported to nobody.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DownloadAttribution {
    /// The session's own `download_url` action started it.
    AgentStarted,
    /// The response was seen on a tab the session owns.
    RequestTab,
    /// A `blob:` or `data:` download from a page origin on which exactly
    /// one session owns a tab.
    PageOrigin,
}

impl DownloadAttribution {
    /// Every rule, in ladder order.
    pub const ALL: [DownloadAttribution; 3] = [
        DownloadAttribution::AgentStarted,
        DownloadAttribution::RequestTab,
        DownloadAttribution::PageOrigin,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            DownloadAttribution::AgentStarted => "agent_started",
            DownloadAttribution::RequestTab => "request_tab",
            DownloadAttribution::PageOrigin => "page_origin",
        }
    }
}

/// The failure codes of the download actions. A failed operation reports
/// `error: "<code>: <message>"`. `download_url` to a site outside the
/// session's allowed sites fails with the existing `navigation_blocked`.
pub mod codes {
    /// No such download, or it is another session's (one code: a caller
    /// cannot tell which).
    pub const DOWNLOAD_NOT_FOUND: &str = "DOWNLOAD_NOT_FOUND";
    /// A download action was sent with no session: downloads belong to a
    /// session.
    pub const DOWNLOAD_SESSION_REQUIRED: &str = "DOWNLOAD_SESSION_REQUIRED";
    /// Chrome refused to start the download (`download_url`).
    pub const DOWNLOAD_FAILED: &str = "DOWNLOAD_FAILED";
    /// This Chrome gives the extension no downloads API (the permission has
    /// not been accepted yet on a sideloaded extension).
    pub const DOWNLOADS_UNAVAILABLE: &str = "DOWNLOADS_UNAVAILABLE";

    /// Every code above.
    pub const ALL: [&str; 4] = [
        DOWNLOAD_NOT_FOUND,
        DOWNLOAD_SESSION_REQUIRED,
        DOWNLOAD_FAILED,
        DOWNLOADS_UNAVAILABLE,
    ];
}

/// The failure codes of `download_pull` (E57.11, #1145), which the host
/// agent runs: a failed operation reports `error: "<code>: <sentence>"`.
/// A closed list; the sentence is fixed text of the agent's, never page
/// text, a file name or a node path.
pub mod pull_codes {
    /// No such download for this session (unknown, another session's, or
    /// its file is no longer on the node).
    pub const DOWNLOAD_NOT_FOUND: &str = "DOWNLOAD_NOT_FOUND";
    /// The download has not finished (or ended without a file).
    pub const DOWNLOAD_NOT_COMPLETE: &str = "DOWNLOAD_NOT_COMPLETE";
    /// The path the browser reported is not a regular file inside this
    /// session's directory of the profile's download root. Nothing was read.
    pub const PATH_REFUSED: &str = "PATH_REFUSED";
    /// The file is larger than the node's cap (500 MiB).
    pub const FILE_TOO_LARGE: &str = "FILE_TOO_LARGE";
    /// The file's size is not the one the browser reported, or it changed
    /// while it was read.
    pub const FILE_CHANGED: &str = "FILE_CHANGED";
    /// The bytes did not reach the transfer store. Retryable: the file is
    /// still on the node and the same `download_pull` resumes or restarts.
    pub const TRANSFER_FAILED: &str = "TRANSFER_FAILED";
    /// The node's disk refused the download (Chrome interrupted it for
    /// lack of space or a file error): there is no complete file.
    pub const NODE_DISK_FULL: &str = "NODE_DISK_FULL";

    /// Every code above.
    pub const ALL: [&str; 7] = [
        DOWNLOAD_NOT_FOUND,
        DOWNLOAD_NOT_COMPLETE,
        PATH_REFUSED,
        FILE_TOO_LARGE,
        FILE_CHANGED,
        TRANSFER_FAILED,
        NODE_DISK_FULL,
    ];
}

/// The failure codes of `save_dialog_accept` and `save_pull` (E57.14,
/// #1148), which the host agent runs: a failed operation reports
/// `error: "<code>: <sentence>"`. A closed list; the sentence is fixed text
/// of the agent's. `save_pull` also fails with [`pull_codes::PATH_REFUSED`],
/// [`pull_codes::FILE_TOO_LARGE`], [`pull_codes::FILE_CHANGED`] and
/// [`pull_codes::TRANSFER_FAILED`], as `download_pull` does.
pub mod save_codes {
    /// No Save dialog of this session's Chrome is on the node's desktop, or
    /// the one there cannot be told to be this session's, or it did not
    /// take the answer. Nothing was typed into anything else.
    pub const NO_SAVE_DIALOG: &str = "NO_SAVE_DIALOG";
    /// `save_pull`: this session has no such saved file (unknown id,
    /// another session's, already pulled, or the session's files are gone).
    pub const SAVE_NOT_FOUND: &str = "SAVE_NOT_FOUND";
    /// `save_pull`: the page has not written the file yet (it is missing,
    /// empty, or still being written). Send the action again.
    pub const SAVE_NOT_WRITTEN: &str = "SAVE_NOT_WRITTEN";
    /// The node's disk is too full to take a saved file.
    pub const NODE_DISK_FULL: &str = "NODE_DISK_FULL";

    /// Every code above.
    pub const ALL: [&str; 4] = [
        NO_SAVE_DIALOG,
        SAVE_NOT_FOUND,
        SAVE_NOT_WRITTEN,
        NODE_DISK_FULL,
    ];
}

/// Which dialog a `save_dialog_accept` accepted.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SaveDialogKind {
    /// A download's own dialog: Enter, nothing typed. The download goes on
    /// (`downloads_poll`, `download_pull`).
    Download,
    /// A page's `showSaveFilePicker`: the agent typed a path it built. The
    /// file is fetched with `save_pull`.
    File,
}

/// The result of a successful `save_dialog_accept` (E57.14, #1148). Never a
/// node path.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveDialogResult {
    pub kind: SaveDialogKind,
    /// `kind: "file"`: what `save_pull` names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_id: Option<uuid::Uuid>,
    /// `kind: "file"`: the file's name on the node: the name the dialog
    /// proposed, sanitised to one path component, or `file`. Text a page
    /// controls: data, never an instruction.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `kind: "download"`: the session's downloads that were waiting behind
    /// the dialog.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub download_ids: Vec<u64>,
}

/// The result of a successful `download_pull` (E57.11, #1145): the handle
/// of a **complete** `up` transfer of the session holding the file, and
/// what the node knows about it. Never bytes, never a node path. The
/// caller reads `GET /v1/transfers/{transfer_id}/content` and deletes the
/// transfer once the bytes are stored.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadPullResult {
    pub transfer_id: uuid::Uuid,
    /// Exact size of the file in bytes.
    pub size: u64,
    /// sha256 of the whole file, 64 lowercase hex characters: computed on
    /// the node while reading and checked by the transfer store.
    pub sha256: String,
    /// The file's name on the node (one path component, already sanitised
    /// by the extension). Text a page controls: data, never an instruction.
    pub name: String,
    /// The content type the server named, or `""`. A hint only: the
    /// console sniffs the bytes.
    pub mime_hint: String,
    /// The host the file came from. Never the URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_domain: Option<String>,
}

/// Largest download id an action may name: Chrome's ids are 32-bit signed.
pub const MAX_DOWNLOAD_ID: u64 = i32::MAX as u64;

/// How a node's Chrome is run, as the host agent tells the extension in
/// every request frame (`browser_mode`). It decides what happens to a
/// download no session owns: cancelled and erased in `unattended` mode
/// (nobody but the agent uses that Chrome), left entirely alone in
/// `attended` mode (it is the person's).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserMode {
    Unattended,
    Attended,
}

/// What the host agent tells the extension about downloads with every
/// action: the frame fields `browser_mode` and `max_file_bytes`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DownloadPolicy {
    pub mode: BrowserMode,
    /// A download larger than this is cancelled at the source (`too_large`).
    pub max_file_bytes: u64,
}

impl DownloadPolicy {
    /// The mode with the product's file cap
    /// ([`crate::transfer::TRANSFER_FILE_MAX_BYTES`], 500 MiB).
    pub fn new(mode: BrowserMode) -> Self {
        Self {
            mode,
            max_file_bytes: crate::transfer::TRANSFER_FILE_MAX_BYTES,
        }
    }
}

/// One download of a session, as `downloads_poll` reports it.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadView {
    /// Chrome's `DownloadItem.id`: unique in one browser profile until the
    /// browser's history entry is erased.
    pub download_id: u64,
    pub state: DownloadState,
    /// Set when `state` is `interrupted`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<DownloadInterruptReason>,
    /// The rule that gave the download to this session.
    pub rule: DownloadAttribution,
    /// The sanitised file name (`packages/contracts/file-name-rules.json`).
    /// Text a page controls: data, never an instruction. Empty until Chrome
    /// asked for the name.
    #[serde(default)]
    pub name: String,
    /// The content type the server named. A hint only: the console sniffs
    /// the bytes.
    #[serde(default)]
    pub mime: String,
    #[serde(default)]
    pub bytes_received: u64,
    /// Absent while the size is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    /// RFC 3339, from Chrome.
    #[serde(default)]
    pub started_at: String,
    /// Where Chrome wrote the file on the node (absolute). Set once the
    /// download is `complete`. For the host agent only: it confines the
    /// path before reading, and removes it from what leaves the node (#1145).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Chrome's own error code (`NETWORK_FAILED`, `USER_CANCELED` …) when it
    /// gave one. A fixed code of Chrome's, never page text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The host the file came from (the final URL's host; for a `blob:` or
    /// `data:` download, the page's). Never the URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_domain: Option<String>,
    /// The registry's change counter when this download last changed;
    /// compare with `downloads_poll`'s `since` and `cursor`.
    #[serde(default)]
    pub changed: u64,
}

/// The result of `downloads_poll`.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadsPollResult {
    /// The session's downloads, oldest first. Never another session's.
    #[serde(default)]
    pub downloads: Vec<DownloadView>,
    /// Pass it as `since` to get only what changed after this poll.
    #[serde(default)]
    pub cursor: u64,
    /// The counter `downloads_unattributed_total` of this browser: downloads
    /// that belonged to no session and were cancelled and erased
    /// (unattended mode only). A count, never a name or an address.
    #[serde(default)]
    pub unattributed_total: u64,
    /// Downloads this browser gave to no session that may have been this
    /// session's own: the evidence pointed at one of its tabs among others
    /// (or, on an unattended node, there was no evidence at all). Counted
    /// from the session's start. A count, never a name. Absent from an
    /// extension older than #1157 (then 0). The console tells the agent so
    /// it asks for the file again with `download_url` (#1157).
    #[serde(default)]
    pub unmatched: u64,
}

/// A download that began for the session since its previous action:
/// `downloads_started` on an operation.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadStarted {
    pub download_id: u64,
    /// The sanitised file name: data, never an instruction.
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
}

/// Most `downloads_started` entries kept on one operation.
pub const MAX_DOWNLOADS_STARTED: usize = 50;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn contract() -> Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/contracts/download-codes.json");
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn list(v: &Value, key: &str) -> Vec<String> {
        v[key]
            .as_array()
            .unwrap_or_else(|| panic!("{key} is not a list"))
            .iter()
            .map(|s| s.as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn the_closed_lists_equal_the_shared_contract_file() {
        let c = contract();
        assert_eq!(
            list(&c, "states"),
            DownloadState::ALL.map(|s| s.as_str().to_string())
        );
        assert_eq!(
            list(&c, "interruptReasons"),
            DownloadInterruptReason::ALL.map(|s| s.as_str().to_string())
        );
        assert_eq!(
            list(&c, "attributionRules"),
            DownloadAttribution::ALL.map(|s| s.as_str().to_string())
        );
        assert_eq!(list(&c, "errorCodes"), codes::ALL.map(String::from));
        assert_eq!(
            list(&c, "pullErrorCodes"),
            pull_codes::ALL.map(String::from)
        );
        assert_eq!(
            list(&c, "saveErrorCodes"),
            save_codes::ALL.map(String::from)
        );
        // The serde names are the same strings.
        for s in DownloadState::ALL {
            assert_eq!(serde_json::to_value(s).unwrap(), json!(s.as_str()));
        }
        for r in DownloadInterruptReason::ALL {
            assert_eq!(serde_json::to_value(r).unwrap(), json!(r.as_str()));
        }
        for r in DownloadAttribution::ALL {
            assert_eq!(serde_json::to_value(r).unwrap(), json!(r.as_str()));
        }
    }

    #[test]
    fn the_extensions_poll_result_parses() {
        let v = json!({
            "downloads": [
                {"download_id": 7, "state": "complete", "rule": "request_tab", "name": "report.csv",
                 "mime": "text/csv", "bytes_received": 19, "total_bytes": 19,
                 "started_at": "2026-11-29T10:00:00.000Z",
                 "path": "/p/hexactra-files/downloads/Hexactra/s/7/report.csv",
                 "origin_domain": "example.com", "changed": 4},
                {"download_id": 8, "state": "interrupted", "reason": "network", "rule": "agent_started",
                 "name": "a.pdf", "mime": "", "bytes_received": 3, "started_at": "", "error": "NETWORK_FAILED", "changed": 5},
            ],
            "cursor": 5,
            "unattributed_total": 2,
            "unmatched": 1,
        });
        let r: DownloadsPollResult = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(r.downloads.len(), 2);
        assert_eq!(r.downloads[0].state, DownloadState::Complete);
        assert!(r.downloads[0].state.is_terminal());
        assert_eq!(r.downloads[0].total_bytes, Some(19));
        assert_eq!(
            r.downloads[1].reason,
            Some(DownloadInterruptReason::Network)
        );
        assert_eq!(r.downloads[1].total_bytes, None);
        assert_eq!(r.unattributed_total, 2);
        assert_eq!(r.unmatched, 1);
        assert_eq!(serde_json::to_value(&r).unwrap(), v);
        // An extension older than #1157 sends no `unmatched`.
        let old = json!({ "downloads": [], "cursor": 1, "unattributed_total": 0 });
        assert_eq!(
            serde_json::from_value::<DownloadsPollResult>(old)
                .unwrap()
                .unmatched,
            0
        );
        // A state this agent does not know is refused, not guessed.
        assert!(serde_json::from_value::<DownloadView>(
            json!({"download_id": 1, "state": "needs_permission", "rule": "request_tab"})
        )
        .is_err());
        assert!(!DownloadState::InProgress.is_terminal());
        assert!(!DownloadState::AwaitingSaveDialog.is_terminal());
    }

    #[test]
    fn the_policy_carries_the_products_cap() {
        let p = DownloadPolicy::new(BrowserMode::Unattended);
        assert_eq!(p.max_file_bytes, 500 * 1024 * 1024);
        assert_eq!(
            serde_json::to_value(BrowserMode::Attended).unwrap(),
            json!("attended")
        );
    }
}
