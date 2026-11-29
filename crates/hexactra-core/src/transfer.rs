//! Wire types of the fabric transfer store (E57.7, #1141): files move
//! between a node and the console by handle, in parts, never inside a
//! control message (`docs/decisions/agent-files.md`, section 9).
//!
//! `up` is node to console (a download leaving the node); `down` is console
//! to node (a file to upload to a website). The writing side sends parts
//! and completes; the other side reads the content once it is complete.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Size of every part but the last: 8 MiB. Part `n` starts at
/// `n × TRANSFER_PART_SIZE`; parts are numbered from 0.
pub const TRANSFER_PART_SIZE: u64 = 8 * 1024 * 1024;
/// Largest file the product moves (the owner's decision, epic #1133).
pub const TRANSFER_FILE_MAX_BYTES: u64 = 500 * 1024 * 1024;
/// Default cap on one transfer: the largest file plus one part.
pub const TRANSFER_MAX_BYTES: u64 = TRANSFER_FILE_MAX_BYTES + TRANSFER_PART_SIZE;
/// Default cap on the declared sizes of all live transfers together.
pub const TRANSFER_TOTAL_BYTES: u64 = 4 * 1024 * 1024 * 1024;
/// Default lifetime of a transfer, from its creation.
pub const TRANSFER_TTL_SECS: u64 = 60 * 60;

/// Which way the bytes go.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferDirection {
    /// Node to console: the host writes, a client reads.
    Up,
    /// Console to node: a client writes, the host reads.
    Down,
}

impl TransferDirection {
    pub fn as_str(self) -> &'static str {
        match self {
            TransferDirection::Up => "up",
            TransferDirection::Down => "down",
        }
    }
}

/// Where a transfer is.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferState {
    /// Parts are being written.
    Open,
    /// Every part arrived and the size and sha256 were checked; readable.
    Complete,
    /// Given up (refused bytes, a failed check, or the writer's abort); its
    /// bytes are gone.
    Aborted,
}

/// `POST /v1/sessions/{id}/transfers` (client).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateTransferRequest {
    pub direction: TransferDirection,
    /// Exact size of the file in bytes.
    pub size: u64,
    /// Expected sha256 of the whole file (64 hex characters), checked at
    /// `complete`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// The owner the caller acts for. Must equal the session's owner
    /// (absent for a session without one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
}

/// `POST /v1/hosts/{host_id}/sessions/{session_id}/transfers` (host): always
/// an `up` transfer.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostCreateTransferRequest {
    /// Exact size of the file in bytes.
    pub size: u64,
    /// Expected sha256 of the whole file, when already known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

/// Body of `POST …/complete` (optional).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompleteTransferRequest {
    /// The sha256 the writer computed while sending. The control plane
    /// computes its own over the spooled bytes and refuses a difference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

/// A transfer as the API returns it. Never holds bytes, a path or the owner.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferView {
    /// The handle. Unguessable; a capability for this transfer only.
    pub transfer_id: Uuid,
    pub session_id: Uuid,
    pub direction: TransferDirection,
    pub state: TransferState,
    /// Declared size in bytes.
    pub size: u64,
    /// Bytes of the parts received so far.
    pub received: u64,
    /// Size of every part but the last.
    pub part_size: u64,
    /// How many parts the transfer has (`ceil(size / part_size)`).
    pub parts: u32,
    /// Numbers of the parts received, ascending (to resume a broken send).
    pub received_parts: Vec<u32>,
    /// sha256 of the whole file: the control plane's own, once complete.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// Why an aborted transfer was aborted (an error code).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub abort_reason: Option<String>,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

/// Number of parts of a file of `size` bytes.
pub fn transfer_part_count(size: u64, part_size: u64) -> u64 {
    size.div_ceil(part_size.max(1))
}

/// Exact length part `n` must have, or `None` when the file has no part `n`.
pub fn transfer_part_len(size: u64, part_size: u64, n: u64) -> Option<u64> {
    let start = n.checked_mul(part_size)?;
    (start < size).then(|| part_size.min(size - start))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn part_arithmetic() {
        assert_eq!(transfer_part_count(0, 8), 0);
        assert_eq!(transfer_part_count(1, 8), 1);
        assert_eq!(transfer_part_count(16, 8), 2);
        assert_eq!(transfer_part_count(17, 8), 3);
        assert_eq!(transfer_part_len(17, 8, 0), Some(8));
        assert_eq!(transfer_part_len(17, 8, 2), Some(1));
        assert_eq!(transfer_part_len(17, 8, 3), None);
        assert_eq!(transfer_part_len(16, 8, 2), None);
        assert_eq!(transfer_part_len(0, 8, 0), None);
        assert_eq!(transfer_part_len(u64::MAX, 8, u64::MAX), None);
        // 500 MiB is 63 parts of 8 MiB (62 full and one of 4 MiB).
        assert_eq!(
            transfer_part_count(TRANSFER_FILE_MAX_BYTES, TRANSFER_PART_SIZE),
            63
        );
    }

    #[test]
    fn wire_names() {
        let v = serde_json::to_value(CreateTransferRequest {
            direction: TransferDirection::Down,
            size: 3,
            sha256: None,
            owner_id: None,
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({ "direction": "down", "size": 3 }));
        assert_eq!(
            serde_json::to_value(TransferState::Aborted).unwrap(),
            "aborted"
        );
    }
}
