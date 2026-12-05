//! Wire contract for remote browser control (epic #173).
//!
//! These types are shared by the control plane, the host agent, the CLI, the
//! MCP server and the Chrome extension (which mirrors them in TypeScript).
//! The flow is:
//!
//! ```text
//! client --POST /v1/sessions/{id}/actions--> control plane
//! host agent --GET /v1/hosts/{id}/next (long-poll)--> control plane
//! host agent --native messaging--> extension --> page
//! host agent --POST /v1/operations/{id}/result--> control plane --> client
//! ```
//!
//! Hexactra is a human emulator for its owner (epic #366): the agent may do
//! anything a person at the machine could do. That includes running
//! JavaScript in the page (`evaluate`), trusted mouse and keyboard input by
//! position (`click_at`, `mouse`, `drag`, `scroll_at`, `type_keys`, `key`),
//! marked screenshots for vision, and the node's whole OS desktop
//! (`desktop_*`, executed by the host agent itself, never the extension).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

/// Maximum length of a CSS selector accepted from a remote caller.
pub const MAX_SELECTOR_LEN: usize = 2_000;
/// Maximum text a single `type` action may carry.
pub const MAX_TYPE_TEXT_LEN: usize = 100_000;
/// Maximum wait a single `wait_for` action may request.
pub const MAX_WAIT_MS: u64 = 60_000;
/// Maximum URL length accepted for navigation.
pub const MAX_URL_LEN: usize = 8_192;

/// The error code of an action the node's browser extension does not know
/// (version skew: the extension is older than the agent). The operation's
/// `error` starts with it (`unsupported: unsupported action <kind> ...`); the
/// console maps it to `node_outdated` and tells the owner to update the node.
pub const UNSUPPORTED: &str = "unsupported";

/// What an extension answers for an action it does not know.
const EXTENSION_UNSUPPORTED_PREFIX: &str = "unsupported action";

/// The typed `unsupported` error for an extension's answer to an action it
/// does not know; `None` for any other error text. The extension's own words
/// are kept after the code, so an older console that looks for
/// "unsupported action" still finds it.
pub fn unsupported_error(extension_error: &str) -> Option<String> {
    let rest = extension_error.strip_prefix(EXTENSION_UNSUPPORTED_PREFIX)?;
    let kind: String = rest
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_')
        .take(64)
        .collect();
    Some(format!(
        "{UNSUPPORTED}: {EXTENSION_UNSUPPORTED_PREFIX} {kind} (this node's browser extension is older than its agent: update the node)"
    ))
}
/// Maximum JavaScript source a single `evaluate` action may carry.
pub const MAX_SCRIPT_LEN: usize = 200_000;
/// Largest coordinate (CSS or screen pixels) a positional action accepts.
pub const MAX_COORD: i64 = 100_000;
/// Longest key name or chord (`Enter`, `ctrl+shift+t`).
pub const MAX_KEY_LEN: usize = 64;
/// Modifier names accepted by `click_at` and `key`.
pub const MODIFIERS: &[&str] = &["alt", "ctrl", "meta", "shift"];

/// A mouse button.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MouseButton {
    #[default]
    Left,
    Middle,
    Right,
}

impl MouseButton {
    fn is_left(&self) -> bool {
        *self == MouseButton::Left
    }
}

/// A low-level mouse operation (`mouse` action).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MouseOp {
    /// Move the pointer (hover).
    Move,
    /// Press a button.
    Down,
    /// Release a button.
    Up,
}
/// What the control plane stores, reports and logs in place of a secret
/// typed by `type_secret` or a `type` action with `sensitive: true`.
pub const REDACTED_TEXT: &str = "[secret]";

/// What a secrets provider stores (E37, #590). Only `login` is implemented
/// by the first providers; the enum exists so the contract does not change
/// when identity details and cards arrive.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    #[default]
    Login,
    Identity,
    Card,
}

/// One field of one stored item. A provider releases a single field per
/// call; there is no call that returns two.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretField {
    // Logins.
    Username,
    Password,
    // Identity details.
    FullName,
    DateOfBirth,
    IdType,
    IdNumber,
    IdIssuingCountry,
    AddressLine1,
    AddressLine2,
    City,
    Region,
    PostalCode,
    Country,
    Phone,
    Email,
    // Cards.
    CardNumber,
    ExpMonth,
    ExpYear,
    HolderName,
    SecurityCode,
}

impl SecretField {
    /// Whether the fabric types this field only into an `https` page, whatever
    /// the provider says (E37.6): government ID numbers, a full date of birth,
    /// card numbers and security codes. A provider may flag more fields as
    /// sensitive in its lookup (that decides **where** they may be typed); this
    /// fixed list decides what is refused on an insecure page.
    pub fn requires_https(&self) -> bool {
        matches!(
            self,
            SecretField::DateOfBirth
                | SecretField::IdNumber
                | SecretField::CardNumber
                | SecretField::SecurityCode
        )
    }

    /// The wire name, for audit events and logs (never a value).
    pub fn as_str(&self) -> &'static str {
        match self {
            SecretField::Username => "username",
            SecretField::Password => "password",
            SecretField::FullName => "full_name",
            SecretField::DateOfBirth => "date_of_birth",
            SecretField::IdType => "id_type",
            SecretField::IdNumber => "id_number",
            SecretField::IdIssuingCountry => "id_issuing_country",
            SecretField::AddressLine1 => "address_line1",
            SecretField::AddressLine2 => "address_line2",
            SecretField::City => "city",
            SecretField::Region => "region",
            SecretField::PostalCode => "postal_code",
            SecretField::Country => "country",
            SecretField::Phone => "phone",
            SecretField::Email => "email",
            SecretField::CardNumber => "card_number",
            SecretField::ExpMonth => "exp_month",
            SecretField::ExpYear => "exp_year",
            SecretField::HolderName => "holder_name",
            SecretField::SecurityCode => "security_code",
        }
    }
}

/// Why a value is released; recorded for the owner.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretPurpose {
    /// Signing in.
    #[default]
    Login,
    /// Creating an account.
    Signup,
    /// Changing a password.
    PasswordChange,
    /// Entering a one-time code.
    Mfa,
    /// Filling a form with identity details.
    Form,
    /// Paying with a card.
    Purchase,
    /// Saving a login the owner typed in by hand and that worked (Vault's
    /// agent contract 1.3). Only ever sent to a provider's create route.
    SaveLogin,
}

impl SecretPurpose {
    /// The wire name, for audit events and logs.
    pub fn as_str(&self) -> &'static str {
        match self {
            SecretPurpose::Login => "login",
            SecretPurpose::Signup => "signup",
            SecretPurpose::PasswordChange => "password_change",
            SecretPurpose::Mfa => "mfa",
            SecretPurpose::Form => "form",
            SecretPurpose::Purchase => "purchase",
            SecretPurpose::SaveLogin => "save_login",
        }
    }
}

/// How an item's origins relate to the page it was looked up for.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchKind {
    /// One of the item's origins equals the page's origin. The only kind a
    /// value is ever released for.
    Exact,
    /// Same registrable domain, different origin. For information only:
    /// never fillable.
    Site,
}

/// What a provider says about an item the owner opened to the agent. Never
/// a value (a login's username is not secret).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ItemSummary {
    /// The provider's id for the item.
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// The origins the item is for (`scheme://host[:port]`).
    #[serde(default)]
    pub origins: Vec<String>,
    pub match_kind: MatchKind,
    /// A one-time code can be produced for the item.
    #[serde(default)]
    pub has_code: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<DateTime<Utc>>,
    /// The fields of an identity item (E37.6): a key, a label and whether it
    /// is sensitive and usable on this page. Never a value. Empty for a login.
    /// For an identity item `match_kind` is `exact` when the page's origin is
    /// on the item's allowed list (where its sensitive fields may be typed).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<FieldSummary>,
    /// What a saved card is (E37.7): brand, last four, expiry and the grant
    /// it is listed under. Absent for a login and an identity item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<CardSummary>,
}

/// One field of an identity item as a lookup lists it: what it is called and
/// where it may be typed. Never its value, never its length.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldSummary {
    pub key: SecretField,
    /// What the owner calls it (`Date of birth`).
    pub label: String,
    /// Released only to a site on the item's allowed list (exact origin).
    pub sensitive: bool,
    /// A fill of this field on the page the lookup was for would be allowed:
    /// not sensitive, or sensitive and the page's origin is on the list.
    pub usable_here: bool,
}

/// Which part of a date a `select_from_provider` action chooses, when a date
/// of birth is split into three selects.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelectPart {
    Day,
    Month,
    Year,
}

/// The grant a card is listed under for the merchant on screen (E37.7): what
/// the owner allowed in the provider. Never a number or a code.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardGrantSummary {
    /// The most a purchase may be, as a decimal with two places (`"500.00"`).
    pub max_amount: String,
    /// ISO 4217, upper case.
    pub currency: String,
    /// Whether the security code may be released under this grant.
    pub includes_security_code: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
}

/// What a lookup says about a saved card (E37.7): its brand, the last four
/// digits, the expiry and the merchant grant it is listed under. **Never the
/// number, never the security code.**
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brand: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last4: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exp_month: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exp_year: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant: Option<CardGrantSummary>,
}

/// One card field a `type_card_field` action types (E37.7). `expiry` is
/// composed inside the fabric from the two released parts (`MM/YY`) for a
/// page that has one combined input; it is never returned.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CardField {
    Number,
    Expiry,
    ExpMonth,
    ExpYear,
    HolderName,
    PostalCode,
    SecurityCode,
}

impl CardField {
    /// The wire name, for audit events and logs (never a value).
    pub fn as_str(&self) -> &'static str {
        match self {
            CardField::Number => "number",
            CardField::Expiry => "expiry",
            CardField::ExpMonth => "exp_month",
            CardField::ExpYear => "exp_year",
            CardField::HolderName => "holder_name",
            CardField::PostalCode => "postal_code",
            CardField::SecurityCode => "security_code",
        }
    }
}

/// A point in a page's viewport, in CSS pixels.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewportPoint {
    pub x: i64,
    pub y: i64,
}

/// `result` of a `secrets_lookup` action: the page's origin as the browser
/// reported it, and what the owner's provider offers for it. Never a value.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretsLookupResult {
    pub origin: String,
    /// The provider that answered.
    pub provider: String,
    pub items: Vec<ItemSummary>,
}

/// `result` of `type_from_provider` and `type_code_from_provider`: that the
/// value was typed, and for a code when it expires. Never the value, never
/// its length.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderTypedResult {
    pub typed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    /// How the node typed it (E59.13, #1321): `os` (the node's own keyboard,
    /// the browser's debugger detached), `keys` (trusted keys through the
    /// browser) or `synthetic` (a script, the last resort). Absent from an
    /// older node.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// Why the node's own keyboard was not used (#1377): the node's short
    /// code (`window_not_focused`, `pointer_missed`, ...), nothing after it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os_fallback: Option<String>,
}

/// `result` of `select_from_provider`: that an option was chosen. Never the
/// value, never which option.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderSelectedResult {
    pub selected: bool,
}

/// `result` of `type_card_field`: that the field was typed and, when it was
/// typed into an embedded payment frame, that frame's origin as the fabric
/// found it. Never the value, never its length.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardTypedResult {
    pub typed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_origin: Option<String>,
}

/// The failure codes of the provider actions. An operation that fails with
/// one reports `error: "<code>: <message>"`.
pub mod provider_error_codes {
    /// The session has no owner, or the owner has no such provider registered.
    pub const NO_PROVIDER: &str = "no_provider";
    /// The owner has several providers and the action named none.
    pub const PROVIDER_REQUIRED: &str = "provider_required";
    /// The item is missing, not the owner's, or not opened to the agent
    /// (one code: a caller cannot tell which).
    pub const NOT_FOUND: &str = "not_found";
    /// The page's origin is not exactly one of the item's.
    pub const ORIGIN_MISMATCH: &str = "origin_mismatch";
    /// The provider's kill switch is off.
    pub const DISABLED: &str = "disabled";
    /// Too many calls; the message says when to try again.
    pub const RATE_LIMITED: &str = "rate_limited";
    /// The provider could not be reached or answered badly.
    pub const UNAVAILABLE: &str = "unavailable";
    /// The provider's token was refused: it must be connected again.
    pub const UNAUTHORIZED: &str = "unauthorized";
    /// The provider refused for another reason (its own code follows).
    pub const REFUSED: &str = "refused";
    /// The tab's URL could not be read, or is not a page a value may be
    /// typed into (not `https`, or `http` on loopback).
    pub const ORIGIN_UNAVAILABLE: &str = "origin_unavailable";
    /// The target is in a frame of another origin.
    pub const CROSS_ORIGIN_FRAME: &str = "cross_origin_frame";
    /// The value was fetched but the browser could not type it.
    pub const TYPING_FAILED: &str = "typing_failed";
    /// The provider cannot produce what was asked (for example a code for
    /// an item without one).
    pub const UNSUPPORTED: &str = "unsupported";
    /// A sensitive field (an ID number, a date of birth, a card number) is
    /// only typed into an `https` page (E37.6).
    pub const INSECURE_ORIGIN: &str = "insecure_origin";
    /// `select_from_provider`: the target is not a `<select>`, or none of its
    /// options is the stored value.
    pub const NO_OPTION: &str = "no_option";
    /// `type_card_field`: the purchase is more than the grant's maximum
    /// (E37.7).
    pub const AMOUNT_EXCEEDED: &str = "amount_exceeded";
    /// `type_card_field`: the purchase's currency is not the grant's.
    pub const CURRENCY_MISMATCH: &str = "currency_mismatch";
    /// `type_card_field`: the grant does not include the security code.
    pub const SECURITY_CODE_NOT_GRANTED: &str = "security_code_not_granted";
    /// `type_card_field`: the merchant's grant has expired.
    pub const GRANT_EXPIRED: &str = "grant_expired";
    /// `type_card_field`: the grant's period limit or the card's daily cap of
    /// releases is reached.
    pub const LIMIT_REACHED: &str = "limit_reached";
    /// The provider's card release is switched off.
    pub const CARDS_DISABLED: &str = "cards_disabled";
    /// `type_card_field`: the target is in a frame and its origin cannot be
    /// determined (or is not `https`); nothing was typed.
    pub const FRAME_UNKNOWN: &str = "frame_unknown";
    /// A login's password is only typed into a password field (E37.10): the
    /// target is not an `input` of type `password` (nor a text input the page
    /// presents as one); nothing was fetched or typed.
    pub const TARGET_NOT_PASSWORD: &str = "target_not_password";
    /// `save-login`: the owner already has a secret with that name; ask for
    /// another (E37.4b).
    pub const NAME_TAKEN: &str = "name_taken";
}

/// The provider implementations a registration can name.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretsProviderKind {
    /// A Vault, reached over HTTPS with an access token the console mints.
    Vault,
    /// A provider that lives in the console (no address of its own): the
    /// fabric calls back to `base_url` on an internal route.
    Console,
    /// A fixed fixture, compiled only for tests and the `test-provider`
    /// feature.
    Test,
}

/// `PUT /v1/secrets-providers/{owner_id}/{provider}`: which provider an
/// owner's sessions use and what the fabric needs to call it. The token is
/// Secret Material: held in memory only, never written to the state
/// database, never returned, never logged.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct RegisterSecretsProviderRequest {
    pub kind: SecretsProviderKind,
    /// Where the provider is (`https`, or `http` on loopback).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// The access token the provider takes. Write only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    /// When the token stops working; the registration is dropped then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    /// Provider-specific, non-secret settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<Value>,
}

impl std::fmt::Debug for RegisterSecretsProviderRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisterSecretsProviderRequest")
            .field("kind", &self.kind)
            .field("base_url", &self.base_url)
            .field(
                "access_token",
                &self.access_token.as_ref().map(|_| "[secret]"),
            )
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

/// A registered provider as reported to clients: never its token.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretsProviderView {
    pub owner_id: String,
    pub provider: String,
    pub kind: SecretsProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    pub registered_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
}

/// Longest name a saved login may be given.
pub const MAX_SAVE_LOGIN_NAME: usize = 200;

/// `POST /v1/secrets-providers/{owner_id}/{provider}/save-login` (E37.4b):
/// save the sign-in the owner typed into a `credentials` handoff, so the next
/// run does not ask. The control plane takes the password from its own memory
/// (a handoff created with `offer_save`); the caller never holds it.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveLoginRequest {
    /// The answered `credentials` handoff that holds the password.
    pub handoff_id: Uuid,
    /// What the owner calls the login (1-200 characters, one line).
    pub name: String,
    /// The origin of the sign-in page, as the caller read it from the
    /// browser (`https`, or `http` on loopback). The provider binds the login
    /// to exactly this origin.
    pub origin: String,
    /// The run the save belongs to, for the audit trail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// What the owner sees as the app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_label: Option<String>,
}

impl SaveLoginRequest {
    /// Check bounds before anything is taken from memory.
    pub fn validate(&self) -> Result<(), ActionValidationError> {
        let n = self.name.trim().chars().count();
        if n == 0 || n > MAX_SAVE_LOGIN_NAME {
            return invalid(format!("name must be 1-{MAX_SAVE_LOGIN_NAME} characters"));
        }
        if self.name.chars().any(char::is_control) {
            return invalid("name must be one line of text");
        }
        if self.origin.trim().is_empty() || self.origin.len() > MAX_URL_LEN {
            return invalid("origin is required");
        }
        Ok(())
    }
}

/// What a save answers: that it was saved and the provider's id of the new
/// login. Never the password.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveLoginResult {
    pub saved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
}

/// A single bounded browser operation.
///
/// `tab_id` is optional everywhere: when absent the extension uses the active
/// tab of the last focused window.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RemoteAction {
    /// Navigate a tab to an `http(s)` URL (or `about:blank`).
    Navigate {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Click the first element matching a CSS selector.
    Click {
        selector: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Type text into an input, textarea or contenteditable element.
    Type {
        selector: String,
        text: String,
        /// Clear the existing value first.
        #[serde(default)]
        clear: bool,
        /// Press Enter / submit the enclosing form after typing.
        #[serde(default)]
        submit: bool,
        /// The text is sensitive (a password, a code): the control plane
        /// sends it to the host but stores and reports it as `[secret]`.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        sensitive: bool,
        /// The origin (`scheme://host[:port]`) the tab's top-level document
        /// must be on at the moment of typing (E37.10, #625). The control
        /// plane sets it for a provider action from the origin it verified;
        /// the extension compares it with the tab's URL and, when it differs,
        /// types nothing and fails with `origin_mismatch: ...`. Absent for an
        /// ordinary `type`; a host or extension that predates it ignores it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expect_origin: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Type the secret a person gave to a `secret` handoff of this session.
    /// The control plane resolves the value itself and consumes it: the
    /// caller never sees it, and the operation is reported without it. The
    /// host receives an ordinary `type` action.
    TypeSecret {
        handoff_id: Uuid,
        selector: String,
        /// Clear the existing value first.
        #[serde(default)]
        clear: bool,
        /// Press Enter / submit the enclosing form after typing.
        #[serde(default)]
        submit: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Ask the session owner's secrets provider which items it offers for the
    /// page's origin (E37, #590). The control plane reads the tab's top-level
    /// URL itself, so the model cannot name an origin. Result:
    /// [`SecretsLookupResult`]; never a value. Answered by the control plane,
    /// not the host.
    SecretsLookup {
        #[serde(default)]
        kind: ItemKind,
        /// The provider to ask; omit when the owner has only one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        /// The run the call belongs to, for the audit trail.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        /// What the owner sees as the app (audit trail).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Fetch one field of one item from the owner's provider and type it
    /// into the target with trusted input, then wipe it (E37, #590). The
    /// control plane re-reads the tab's origin at that moment and sends it
    /// to the provider; the value is never returned, logged or stored. The
    /// target is a `selector` in the top-level document, or a `point` that
    /// must not land in a frame of another origin. Result:
    /// [`ProviderTypedResult`].
    TypeFromProvider {
        item_id: String,
        field: SecretField,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        point: Option<ViewportPoint>,
        #[serde(default)]
        purpose: SecretPurpose,
        /// Clear the existing value first.
        #[serde(default)]
        clear: bool,
        /// Press Enter after typing.
        #[serde(default)]
        submit: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Like `type_from_provider`, with a one-time code fetched immediately
    /// before typing. Result: [`ProviderTypedResult`] with `expires_at`.
    TypeCodeFromProvider {
        item_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        point: Option<ViewportPoint>,
        /// Clear the existing value first.
        #[serde(default)]
        clear: bool,
        /// Press Enter after typing.
        #[serde(default)]
        submit: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Type one field of a saved card into the target (E37.7), under the
    /// owner's merchant grant. Like `type_from_provider`, and stricter: the
    /// page must be `https`; the fabric reads the tab's **top-level** origin
    /// (the merchant) itself and, when the target is inside an embedded frame
    /// (a `point` on a payment processor's iframe), that frame's origin too,
    /// and passes both to the provider with the purchase's `amount` and
    /// `currency`; it refuses when it cannot determine a frame's origin. The
    /// caller never names an origin. `field: expiry` composes `MM/YY` from the
    /// two released parts. A card field is never submitted. Result:
    /// [`CardTypedResult`]; never the value.
    TypeCardField {
        item_id: String,
        field: CardField,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        point: Option<ViewportPoint>,
        /// The purchase's amount: a decimal with at most two places.
        amount: String,
        /// The purchase's currency: ISO 4217, three letters.
        currency: String,
        /// Clear the existing value first.
        #[serde(default)]
        clear: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Choose the `<select>` option that matches one field of one item from
    /// the owner's provider (E37.6): a country, or the day, month or year of a
    /// date of birth split into three selects (`part`). The control plane
    /// reads the page's origin, lists the select's options, asks the provider
    /// for the value bound to that origin, picks the matching option itself
    /// and wipes the value. Result: [`ProviderSelectedResult`]; never the
    /// value, never which option. Failure `no_option` when nothing matches.
    SelectFromProvider {
        item_id: String,
        field: SecretField,
        selector: String,
        /// For a date field in separate selects: `day`, `month` or `year`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        part: Option<SelectPart>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Press a key (e.g. `Enter`, `Escape`, `Tab`, `ArrowDown`) on the focused
    /// element or on `selector` when given.
    Press {
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Scroll the page by a delta, or scroll `selector` into view.
    Scroll {
        #[serde(default)]
        dx: i64,
        #[serde(default)]
        dy: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Capture the visible area of a tab. Result: `{ "mime": ..., "data": <base64> }`
    /// (the control plane swaps `data` for an artifact handle). The image is
    /// in CSS pixels, so its coordinates are the ones `click_at` takes. With
    /// `marks`, interactive elements are boxed and numbered in the image and
    /// the result lists them: `marks: [{ n, selector, x, y, w, h, text }]`.
    /// With `mask` (#539), the extension covers passwords, one-time codes,
    /// card, account and routing numbers and the other patterns of
    /// `packages/contracts/sensitive-patterns.json` with opaque boxes in the
    /// page *before* the picture is taken, and the result carries `masked`
    /// (how many boxes). A page it cannot mask fails the action with
    /// `mask_unavailable`; it never falls back to an unmasked picture. Images,
    /// canvases and videos are not read (a canvas over half the viewport is
    /// covered whole). See [`ScreenshotResult`].
    Screenshot {
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        marks: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        mask: bool,
        /// With `marks`, the inspector marks (E55.1): also the elements in
        /// open shadow roots and same-origin frames, with deep selectors
        /// (`host >>> inner`), and the result's `coverage`. Absent: the
        /// marks are as before.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        deep: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Run JavaScript in the page's main world and return its JSON value
    /// (`{ "value": ... }`). The script is an expression or a block whose
    /// last expression is the value; `await_promise` awaits a returned promise.
    Evaluate {
        script: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        await_promise: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// A trusted click at viewport CSS-pixel coordinates.
    ClickAt {
        x: i64,
        y: i64,
        #[serde(default, skip_serializing_if = "MouseButton::is_left")]
        button: MouseButton,
        /// 2 for a double click.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        click_count: Option<u32>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        modifiers: Vec<String>,
        /// Also say what was hit (E55.3): the result's `hit` is what
        /// `inspect` would answer for the point, read before the click.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        report: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// A trusted pointer move (hover), press or release.
    Mouse {
        op: MouseOp,
        x: i64,
        y: i64,
        #[serde(default, skip_serializing_if = "MouseButton::is_left")]
        button: MouseButton,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// A trusted drag from one point to another.
    Drag {
        from_x: i64,
        from_y: i64,
        to_x: i64,
        to_y: i64,
        /// Intermediate pointer moves (default 10).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        steps: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// A trusted mouse-wheel scroll at a point.
    ScrollAt {
        x: i64,
        y: i64,
        #[serde(default)]
        dx: i64,
        #[serde(default)]
        dy: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Trusted typing at the focused element, as a keyboard would.
    TypeKeys {
        text: String,
        /// The text is sensitive (typed by a provider action): the control
        /// plane sends it to the host but stores and reports it as `[secret]`.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        sensitive: bool,
        /// As for `type`: the origin the tab's top-level document must be on
        /// when the keys are sent (E37.10).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expect_origin: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// One trusted key press, with modifiers (`key: "a", modifiers: ["ctrl"]`).
    Key {
        key: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        modifiers: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Capture the node's whole desktop (host agent). Screen pixels.
    DesktopScreenshot,
    /// Click on the node's desktop at screen coordinates (host agent).
    DesktopClick {
        x: i64,
        y: i64,
        #[serde(default, skip_serializing_if = "MouseButton::is_left")]
        button: MouseButton,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        click_count: Option<u32>,
    },
    /// Move the desktop pointer (host agent).
    DesktopMove { x: i64, y: i64 },
    /// Drag on the desktop (host agent).
    DesktopDrag {
        from_x: i64,
        from_y: i64,
        to_x: i64,
        to_y: i64,
    },
    /// Type text into whatever has the desktop focus (host agent).
    DesktopType { text: String },
    /// Press a key chord on the desktop, xdotool style: `Return`, `ctrl+l`,
    /// `alt+F4` (host agent).
    DesktopKey { key: String },
    /// Scroll the desktop by wheel clicks, optionally after moving to a point
    /// (host agent). Positive `dy` scrolls down.
    DesktopScroll {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        x: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        y: Option<i64>,
        dy: i64,
    },
    /// Read visible text of the page or of `selector`.
    Text {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_chars: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// List interactive elements (links, buttons, inputs) with selectors an
    /// agent can use in follow-up actions.
    Elements {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_elements: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// What is at a point (E55.3): the element under viewport CSS-pixel
    /// coordinates, through open shadow roots and same-origin frames, climbed
    /// to the nearest interactive element. Result: `{ found, tag, role, name,
    /// type, placeholder, state, selector, frame, shadow, box, clickable }`.
    /// Reads only.
    Inspect {
        x: i64,
        y: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Wait until an element matching `selector` exists.
    WaitFor {
        selector: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// List open tabs.
    Tabs,
    /// Open a new tab (optionally at a URL) and make it active.
    NewTab {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
    },
    /// Make a tab active and focus its window.
    ActivateTab { tab_id: i64 },
    /// Close a tab.
    CloseTab { tab_id: i64 },
    /// History back.
    Back {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// History forward.
    Forward {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Reload a tab.
    Reload {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Start recording the tab as video (epic #755, `docs/decisions/run-recordings.md`).
    /// The extension runs a CDP screencast of the tab and encodes it to WebM
    /// (VP8) in an offscreen document. **The video is not masked**: it is the
    /// owner's opt-in run recording, never a trace image, and it withholds
    /// nothing (#882): frames are left out only while the recording is
    /// paused. Result: `{ "recording_id": ... }`. One recording
    /// per tab; a second start on the same tab fails with `recording_active`.
    RecordStart {
        /// Widest frame, in CSS pixels (320–1920, default 1280).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_width: Option<u32>,
        /// JPEG quality of the screencast frames (10–100, default 70).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quality: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Take the encoded bytes written since the last pull. Result:
    /// `{ "mime": "video/webm", "data": <base64>, "seq": n, "frames": n,
    /// "bytes_total": n, "duration_ms": n }` (at most 8 MiB of `data`; the
    /// control plane swaps `data` for an artifact handle, as for a
    /// screenshot). The chunks, in `seq` order, concatenate into one WebM file.
    RecordPull { recording_id: String },
    /// Pause (`paused: true`) or resume the recording: no frame is kept while
    /// it is paused (a secret request is open).
    RecordPause { recording_id: String, paused: bool },
    /// Stop the recording and return its last bytes, like `record_pull`, with
    /// `"done": true`. The screencast ends and the encoder is released.
    RecordStop { recording_id: String },
    /// The newest picture of the session's tab for the console's live view
    /// (E59.9, #1300): the extension runs a CDP screencast of the tab while
    /// someone asks (it stops on its own ~1.2 s after the last ask) and
    /// answers with the first frame newer than `after`, waiting up to
    /// `wait_ms`; when the page does not move it captures one, so a still
    /// page still gives a frame a second. Result: `{ "seq": n, "mime":
    /// "image/jpeg", "data": <base64>, "width", "height", "captured_at":
    /// <ms epoch> }`, or `{ "seq": after, "withheld": true }` while a
    /// sensitive value is being typed. **Not masked, like the live
    /// screenshot it replaces** (it shows what the person watching would
    /// see on the node); refused like a plain screenshot while a secret is
    /// asked for or a provider's value is on its way. Never stored: the
    /// bytes stay inline (no artifact) and the operation is forgotten as
    /// soon as it is answered. It runs beside the session's other actions
    /// (not in their order), so it never delays the run.
    LiveFrame {
        /// The `seq` of the frame the caller already has (0: none).
        #[serde(default)]
        after: u64,
        /// Longest wait for a newer frame (100-2000 ms, default 800).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wait_ms: Option<u32>,
        /// Widest frame, in CSS pixels (320-1920, default 1920).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_width: Option<u32>,
        /// JPEG quality (10-100, default 85).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quality: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// The session's downloads, with their state (E57.10, #1144). Answered
    /// by the browser extension from its registry; never another session's
    /// download. Result: [`crate::downloads::DownloadsPollResult`]
    /// (`{ downloads: [...], cursor, unattributed_total, unmatched }`).
    DownloadsPoll {
        /// The `cursor` of an earlier poll: only downloads that changed
        /// after it are returned. Absent: all of the session's downloads.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        since: Option<u64>,
    },
    /// Start a download of `url` (http or https) with the profile's cookies,
    /// for a file Chrome would show inline (a PDF, an image, text) or any
    /// direct address. Bound by the session's allowed sites
    /// (`navigation_blocked`). Result: `{ "download_id": n }`; follow it
    /// with `downloads_poll`.
    DownloadUrl { url: String },
    /// Cancel one of the session's downloads. Result:
    /// `{ "download_id": n, "state": "cancelled" }` (or the state it had
    /// already ended in). `DOWNLOAD_NOT_FOUND` for another session's.
    DownloadCancel { download_id: u64 },
    /// Forget one of the session's downloads: remove the file if it is still
    /// on the node and erase Chrome's history entry. The host agent sends it
    /// after it moved the bytes (#1145). Result:
    /// `{ "download_id": n, "released": true, "file_removed": bool }`.
    DownloadRelease { download_id: u64 },
    /// Move one of the session's finished downloads off the node (E57.11,
    /// #1145; `docs/decisions/agent-files.md`, sections 9 and 10). Run by
    /// the **host agent**, not by the extension: it asks the extension for
    /// the download (it must be this session's and `complete`), confines the
    /// reported path to the profile's download root, streams the file to an
    /// `up` transfer of the session in 8 MiB parts while computing its
    /// sha256, completes the transfer, and only then deletes the file and
    /// has the extension forget the download (`download_release`). The
    /// result ([`crate::downloads::DownloadPullResult`]) is a handle and
    /// metadata: never bytes, never a node path. A failure is one of
    /// [`crate::downloads::pull_codes`]; after `TRANSFER_FAILED` the file is
    /// still on the node and the same action may be sent again.
    DownloadPull { download_id: u64 },
    /// Put files into a page's file field, as a person's pick does (E57.15,
    /// #1149; `docs/decisions/agent-files.md`, section 7). The control
    /// message carries handles and metadata only, never bytes: each file is
    /// a complete `down` transfer of this session, which the host agent
    /// fetches into its staging directory, checks (size and sha256) and
    /// hands to the browser by path. The staged copies are deleted when the
    /// action ends, however it ends. Result: [`UploadFileResult`]. A failure
    /// is `error: "<CODE>: <message>"` with a code of [`upload_error_codes`].
    UploadFile {
        /// The file field, or the button or drop zone that takes the file.
        target: UploadTarget,
        /// 1 to [`MAX_UPLOAD_FILES`] files, in the order the page gets them.
        files: Vec<UploadFileRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Save what the tab shows as a PDF (E57.14, #1148;
    /// `docs/decisions/agent-files.md`, section 13). Answered by the
    /// extension: `Page.printToPDF` through the debugger (a plain command,
    /// no CDP domain is enabled), and the PDF is then saved as a download of
    /// this session (`agent_started`), so it lands in the session's download
    /// directory and leaves the node like any download (`downloads_poll`,
    /// `download_pull`). The PDF is never returned inline. Result:
    /// `{ "download_id": n }`. It is a picture of the page: refused while a
    /// secret handoff is pending and while a provider's secret is typed.
    PrintPdf {
        /// Landscape pages. Absent: portrait.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        landscape: Option<bool>,
        /// Print background colours and images. Absent: yes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        background: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// Accept the native Save dialog of the session's browser (E57.14,
    /// #1148; `docs/decisions/agent-files.md`, section 8). Run by the
    /// **host agent** on the node's desktop, under the desktop mutex, with
    /// `xdotool` and an argument vector. It names nothing: no path, no file
    /// name. Two dialogs exist:
    ///
    /// - a download's own dialog ("Ask where to save each file"; the
    ///   download is `awaiting_save_dialog`): Enter is pressed and nothing
    ///   is typed, because the dialog already points at the routed path.
    ///   Result [`SaveDialogResult`] with `kind: "download"`; the download
    ///   then completes and is pulled as usual;
    /// - the dialog of a page's `showSaveFilePicker`: the agent types a
    ///   path **it built** inside the session's own directory on the node
    ///   and presses Enter. Result `kind: "file"` with a `save_id`; the
    ///   page then writes the file, and `save_pull` moves it off the node.
    ///
    /// Allowed in a session confined to allowed sites (unlike `desktop_*`):
    /// it acts only on a dialog window of the session's own Chrome. With no
    /// such dialog on screen it fails `NO_SAVE_DIALOG` and types nothing.
    SaveDialogAccept {},
    /// Move a file a page saved through its Save dialog off the node
    /// (E57.14, #1148): `save_id` is the one `save_dialog_accept` returned
    /// to this session. Run by the **host agent** like `download_pull`,
    /// with the same result ([`crate::downloads::DownloadPullResult`]) and
    /// the same resume after `TRANSFER_FAILED`. `SAVE_NOT_WRITTEN` while
    /// the page has not finished writing the file: send it again.
    SavePull { save_id: Uuid },
    /// Sign in with a Hexactra passkey (E47.4, #942). Answered by the control
    /// plane: it arms the tab, presses `selector`, reads the WebAuthn request
    /// the page made, checks its RP ID against the origin the browser reports,
    /// asks the owner's provider for a matching passkey, signs the challenge
    /// and answers the page. The operation reports `{ signed_in: true, rp_id }`;
    /// with no matching passkey the request goes to the browser untouched and
    /// the action fails `no_passkey`. Never a key, a signature or a challenge.
    PasskeySignIn {
        selector: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_label: Option<String>,
    },
    /// Add a Hexactra passkey to the site (E47.4): presses `selector` (the
    /// site's "add a passkey" button), makes a P-256 key pair for the page's
    /// WebAuthn `create` request, keeps it in the owner's provider and answers
    /// the page. Reports `{ created: true, rp_id, user_name }`.
    PasskeyCreate {
        selector: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_label: Option<String>,
    },
    /// The extension holds the tab's next WebAuthn request of `kind` (`get` or
    /// `create`) for the control plane, for 15 s (E47.4). Queued only by the
    /// control plane for a passkey action.
    WebauthnArm {
        kind: WebauthnKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
    },
    /// The request the armed tab holds, waiting up to `wait_ms`:
    /// `{ request: { id, kind, origin, rp_id, challenge, ... } | null }`. The
    /// origin is the tab's, as Chrome reports it.
    WebauthnPending {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
        wait_ms: u64,
    },
    /// Answer the held request with `credential`, or give it to the browser
    /// untouched (`passthrough`).
    WebauthnResolve {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        credential: Option<serde_json::Value>,
        #[serde(default)]
        passthrough: bool,
    },
}

/// Which WebAuthn call a tab is armed for (E47.4).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebauthnKind {
    Get,
    Create,
}

/// Validation failure for a remote action.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct ActionValidationError(pub String);

/// A download is fetched over http or https only: `download_url` sends the
/// profile's cookies, and a `file:`, `data:` or `blob:` address is not a
/// place a session downloads from (#1144).
fn check_download_url(url: &str) -> Result<(), ActionValidationError> {
    check_navigable_url(url)?;
    let lower = url.trim().to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(ActionValidationError(
            "download_url takes an http or https address".into(),
        ));
    }
    Ok(())
}

/// A download id is Chrome's: a 32-bit signed integer, never negative.
fn check_download_id(id: u64) -> Result<(), ActionValidationError> {
    if id > crate::downloads::MAX_DOWNLOAD_ID {
        return Err(ActionValidationError(format!(
            "download_id must be at most {}",
            crate::downloads::MAX_DOWNLOAD_ID
        )));
    }
    Ok(())
}

/// A recording id is the extension's own: 1–64 ASCII letters, digits, `-` or `_`.
fn check_recording_id(id: &str) -> Result<(), ActionValidationError> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ActionValidationError(
            "recording_id must be 1-64 letters, digits, - or _".into(),
        ));
    }
    Ok(())
}

fn check_selector(selector: &str) -> Result<(), ActionValidationError> {
    if selector.trim().is_empty() {
        return Err(ActionValidationError("selector must not be empty".into()));
    }
    if selector.len() > MAX_SELECTOR_LEN {
        return Err(ActionValidationError(format!(
            "selector longer than {MAX_SELECTOR_LEN} characters"
        )));
    }
    Ok(())
}

/// Any URL a person could type in the address bar may be opened (`http(s)`,
/// `file:`, `chrome:`, `data:`, `about:`, extension pages...), except
/// `javascript:`: run script with `evaluate` instead.
pub fn check_navigable_url(url: &str) -> Result<(), ActionValidationError> {
    if url.len() > MAX_URL_LEN {
        return Err(ActionValidationError(format!(
            "url longer than {MAX_URL_LEN} characters"
        )));
    }
    let lower = url.trim().to_ascii_lowercase();
    if lower.starts_with("javascript:") {
        return Err(ActionValidationError(
            "javascript: URLs are not opened: use the evaluate action".into(),
        ));
    }
    let Some(colon) = lower.find(':') else {
        return Err(ActionValidationError("url has no scheme".into()));
    };
    let scheme = &lower[..colon];
    if scheme.is_empty()
        || !scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        || !scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.')
    {
        return Err(ActionValidationError("url has no valid scheme".into()));
    }
    if scheme == "http" || scheme == "https" {
        let rest = &lower[colon + 1..];
        let host = rest.strip_prefix("//").unwrap_or(rest);
        if host.is_empty() || host.starts_with('/') {
            return Err(ActionValidationError("url has no host".into()));
        }
    }
    Ok(())
}

fn check_point(x: i64, y: i64) -> Result<(), ActionValidationError> {
    if !(0..=MAX_COORD).contains(&x) || !(0..=MAX_COORD).contains(&y) {
        return Err(ActionValidationError(format!(
            "coordinates must be between 0 and {MAX_COORD}"
        )));
    }
    Ok(())
}

fn check_delta(d: i64) -> Result<(), ActionValidationError> {
    if d.abs() > MAX_COORD {
        return Err(ActionValidationError(format!(
            "scroll delta must be at most {MAX_COORD}"
        )));
    }
    Ok(())
}

fn check_key(key: &str) -> Result<(), ActionValidationError> {
    if key.is_empty() || key.len() > MAX_KEY_LEN {
        return Err(ActionValidationError(format!(
            "key must be 1-{MAX_KEY_LEN} characters"
        )));
    }
    if key.chars().any(char::is_control) {
        return Err(ActionValidationError(
            "key must not contain control characters".into(),
        ));
    }
    Ok(())
}

fn check_modifiers(modifiers: &[String]) -> Result<(), ActionValidationError> {
    for m in modifiers {
        if !MODIFIERS.contains(&m.as_str()) {
            return Err(ActionValidationError(format!(
                "unknown modifier {m:?}: use {}",
                MODIFIERS.join(", ")
            )));
        }
    }
    Ok(())
}

fn check_text(text: &str) -> Result<(), ActionValidationError> {
    if text.len() > MAX_TYPE_TEXT_LEN {
        return Err(ActionValidationError(format!(
            "text longer than {MAX_TYPE_TEXT_LEN} characters"
        )));
    }
    Ok(())
}

/// The most an `expect_origin` may be: an origin is a scheme, a host and a port.
const MAX_ORIGIN_LEN: usize = 300;

/// `expect_origin` is `scheme://host[:port]`: no path, query or fragment, so a
/// URL (which can carry a token) is never put in an action.
fn check_expect_origin(origin: Option<&str>) -> Result<(), ActionValidationError> {
    let Some(o) = origin else { return Ok(()) };
    let rest = o
        .strip_prefix("https://")
        .or_else(|| o.strip_prefix("http://"));
    let bad = o.len() > MAX_ORIGIN_LEN
        || rest.is_none_or(|r| r.is_empty() || r.contains(['/', '?', '#', '@', ' ']));
    if bad {
        return Err(ActionValidationError(
            "expect_origin must be scheme://host[:port]".into(),
        ));
    }
    Ok(())
}

/// The most a purchase may be: 10,000,000.00 (Vault's own ceiling).
pub const MAX_CARD_AMOUNT: f64 = 10_000_000.0;

/// A purchase's amount: a positive decimal with at most two places and at most
/// [`MAX_CARD_AMOUNT`] (`"42.50"`, `"7"`).
pub fn check_amount(amount: &str) -> Result<(), ActionValidationError> {
    let bad = || {
        ActionValidationError(
            "amount must be a positive decimal with at most two places, at most 10000000.00".into(),
        )
    };
    let (whole, frac) = amount.split_once('.').unwrap_or((amount, ""));
    let digits = |p: &str| p.bytes().all(|b| b.is_ascii_digit());
    if whole.is_empty() || whole.len() > 8 || !digits(whole) || frac.len() > 2 || !digits(frac) {
        return Err(bad());
    }
    match amount.parse::<f64>() {
        Ok(v) if v > 0.0 && v <= MAX_CARD_AMOUNT => Ok(()),
        _ => Err(bad()),
    }
}

/// A currency: three upper-case ASCII letters (ISO 4217).
pub fn check_currency(currency: &str) -> Result<(), ActionValidationError> {
    if currency.len() == 3 && currency.bytes().all(|b| b.is_ascii_uppercase()) {
        Ok(())
    } else {
        Err(ActionValidationError(
            "currency must be three upper-case letters (ISO 4217)".into(),
        ))
    }
}

/// Longest provider item id.
pub const MAX_ITEM_ID_LEN: usize = 256;
/// Longest run id, provider id or client label on a provider action.
pub const MAX_PROVIDER_META_LEN: usize = 128;

fn check_item_id(id: &str) -> Result<(), ActionValidationError> {
    if id.trim().is_empty() || id.len() > MAX_ITEM_ID_LEN || id.chars().any(char::is_control) {
        return Err(ActionValidationError(format!(
            "item_id must be 1-{MAX_ITEM_ID_LEN} characters without control characters"
        )));
    }
    Ok(())
}

/// A provider id: 1-64 characters, lowercase letters, digits, `-` and `_`.
pub fn valid_provider_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-' || *c == b'_')
}

fn check_provider_meta(
    provider: &Option<String>,
    run_id: &Option<String>,
    client_label: &Option<String>,
) -> Result<(), ActionValidationError> {
    if let Some(p) = provider {
        if !valid_provider_id(p) {
            return Err(ActionValidationError(
                "provider must be 1-64 characters: lowercase letters, digits, '-' and '_'".into(),
            ));
        }
    }
    for (name, v) in [("run_id", run_id), ("client_label", client_label)] {
        if let Some(v) = v {
            if v.len() > MAX_PROVIDER_META_LEN || v.chars().any(char::is_control) {
                return Err(ActionValidationError(format!(
                    "{name} must be at most {MAX_PROVIDER_META_LEN} characters without control characters"
                )));
            }
        }
    }
    Ok(())
}

// ------------------------------------------------------------------------
// upload_file (E57.15, #1149)

/// Most files one `upload_file` action sets.
pub const MAX_UPLOAD_FILES: usize = 10;
/// Longest file name, in bytes (one path component on the node).
pub const MAX_UPLOAD_NAME_BYTES: usize = 255;
/// Longest an `upload_file` action may take: the node first fetches the
/// files (up to ten of 500 MiB over a home line).
pub const MAX_UPLOAD_TIMEOUT_MS: u64 = 30 * 60 * 1000;
/// What a host agent that runs `upload_file` names in its poll
/// (`caps=upload_file`). The control plane answers `unsupported` itself for
/// a host that does not: an older agent cannot even read the action.
pub const HOST_CAP_UPLOAD_FILE: &str = "upload_file";
/// What a host agent that runs `download_pull` names in its poll (E57.11,
/// #1145), as [`HOST_CAP_UPLOAD_FILE`] does for `upload_file`.
pub const HOST_CAP_DOWNLOAD_PULL: &str = "download_pull";
/// What a host agent whose extension saves a page as a PDF names in its
/// poll (E57.14, #1148).
pub const HOST_CAP_PRINT_PDF: &str = "print_pdf";
/// What a host agent that answers a native Save dialog and pulls the saved
/// file names in its poll (`save_dialog_accept`, `save_pull`; E57.14).
pub const HOST_CAP_SAVE_DIALOG: &str = "save_dialog";
/// What a host agent that runs `live_frame` beside a session's other
/// actions names in its poll (E59.9, #1300). An older agent would run it in
/// the session's order (holding up the run), so it never gets one.
pub const HOST_CAP_LIVE_FRAME: &str = "live_frame";
/// Longest `wait_ms` of a `live_frame`.
pub const MAX_LIVE_FRAME_WAIT_MS: u32 = 2_000;
/// Longest a `download_pull` action may take: up to 500 MiB leave the node
/// over a home line.
pub const MAX_DOWNLOAD_PULL_TIMEOUT_MS: u64 = 30 * 60 * 1000;

/// What `upload_file` acts on: an element by selector (a deep selector
/// `host >>> inner` enters open shadow roots and same-origin frames), or a
/// point of the viewport in CSS pixels (what a mark resolves to).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum UploadTarget {
    Selector { selector: String },
    Point { x: i64, y: i64 },
}

/// One file of an `upload_file` action: a handle and what the node checks
/// the fetched bytes against. Never bytes, never a path.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadFileRef {
    /// A complete `down` transfer of this session (`POST
    /// /v1/sessions/{id}/transfers`).
    pub transfer_id: Uuid,
    /// The name the site reads. Sanitised again on the node
    /// ([`sanitize_upload_name`]); it becomes the staged file's name.
    pub name: String,
    /// Exact size in bytes.
    pub size: u64,
    /// sha256 of the whole file, 64 lowercase hex characters.
    pub sha256: String,
}

/// How the files reached the page (`docs/decisions/agent-files.md`,
/// section 7). The result always names the one used.
pub mod upload_mechanisms {
    /// `DOM.setFileInputFiles` on the `<input type=file>` the target is or
    /// controls.
    pub const INPUT: &str = "input";
    /// The page opened a file chooser on a trusted click; Chrome's
    /// interception answered it. No native dialog.
    pub const CHOOSER: &str = "chooser";
    /// A trusted file drag onto the target.
    pub const DROP: &str = "drop";
    /// The node's native file dialog, typed into by the host agent.
    pub const NATIVE_CHOOSER: &str = "native_chooser";
    pub const ALL: &[&str] = &[INPUT, CHOOSER, DROP, NATIVE_CHOOSER];
}

/// Result of a successful `upload_file`.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadFileResult {
    /// How many files the page's field holds.
    pub set: u32,
    /// One of [`upload_mechanisms`].
    pub mechanism: String,
    /// The field's `accept` attribute, when it has one (`.pdf,image/*`), so
    /// the caller can tell a file the site will not take.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field_accepts: Option<String>,
    /// Whether the field's files were read back after setting them. `false`
    /// only for `native_chooser` on a page with no file input to read (it
    /// called `showOpenFilePicker`): the dialog took the path and closed.
    pub verified: bool,
}

/// The closed list of `upload_file` failures: `error` starts with one of
/// them and a colon. Never page text.
pub mod upload_error_codes {
    /// The target is not, and does not lead to, anything that takes a file.
    pub const NO_FILE_FIELD: &str = "NO_FILE_FIELD";
    /// More than one file for a field that takes one.
    pub const FIELD_SINGLE: &str = "FIELD_SINGLE";
    /// The file field is disabled.
    pub const FIELD_DISABLED: &str = "FIELD_DISABLED";
    /// The field does not hold the files after they were set.
    pub const FILES_NOT_SET: &str = "FILES_NOT_SET";
    /// The extension has no access to file URLs and no native dialog opened.
    pub const FILE_ACCESS_OFF: &str = "FILE_ACCESS_OFF";
    /// No native file chooser of this session's Chrome was found, or it is
    /// one the agent does not know how to answer.
    pub const CHOOSER_NOT_FOUND: &str = "CHOOSER_NOT_FOUND";
    /// A file could not be fetched from the transfer store (unknown,
    /// another session's, not complete, a broken read).
    pub const TRANSFER_FAILED: &str = "TRANSFER_FAILED";
    /// The fetched bytes do not have the declared size or sha256.
    pub const FILE_CORRUPT: &str = "FILE_CORRUPT";
    /// The node's disk is under its floor.
    pub const NODE_DISK_FULL: &str = "NODE_DISK_FULL";
    /// The node (its agent or its extension) is older than the action.
    pub const UNSUPPORTED: &str = "unsupported";
    pub const ALL: &[&str] = &[
        NO_FILE_FIELD,
        FIELD_SINGLE,
        FIELD_DISABLED,
        FILES_NOT_SET,
        FILE_ACCESS_OFF,
        CHOOSER_NOT_FOUND,
        TRANSFER_FAILED,
        FILE_CORRUPT,
        NODE_DISK_FULL,
        UNSUPPORTED,
    ];
}

/// A file name safe to be one path component on a node and to be typed
/// into a file dialog: the last path component of `name`, without control
/// characters, `"`, a backslash or a leading `.` or `~`, trimmed, at most
/// [`MAX_UPLOAD_NAME_BYTES`] bytes (cut on a character boundary, keeping
/// the extension). Empty when nothing is left.
pub fn sanitize_upload_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = last
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '"' | '\u{2028}' | '\u{2029}'))
        .collect();
    let cleaned = cleaned.trim().trim_start_matches(['.', '~']).trim_start();
    if cleaned.len() <= MAX_UPLOAD_NAME_BYTES {
        return cleaned.to_string();
    }
    // Too long: keep a short extension, cut the stem.
    let (stem, ext) = match cleaned.rfind('.') {
        Some(i) if i > 0 && cleaned.len() - i <= 16 => cleaned.split_at(i),
        _ => (cleaned, ""),
    };
    let mut cut = MAX_UPLOAD_NAME_BYTES - ext.len();
    while !stem.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}{ext}", stem[..cut].trim_end())
}

fn check_upload(
    target: &UploadTarget,
    files: &[UploadFileRef],
) -> Result<(), ActionValidationError> {
    match target {
        UploadTarget::Selector { selector } => check_selector(selector)?,
        UploadTarget::Point { x, y } => check_point(*x, *y)?,
    }
    if files.is_empty() || files.len() > MAX_UPLOAD_FILES {
        return Err(ActionValidationError(format!(
            "files must hold 1 to {MAX_UPLOAD_FILES} files"
        )));
    }
    let mut names = std::collections::BTreeSet::new();
    let mut transfers = std::collections::BTreeSet::new();
    for f in files {
        if f.size > crate::transfer::TRANSFER_FILE_MAX_BYTES {
            return Err(ActionValidationError(format!(
                "a file may be at most {} bytes",
                crate::transfer::TRANSFER_FILE_MAX_BYTES
            )));
        }
        if f.sha256.len() != 64
            || !f
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(ActionValidationError(
                "sha256 must be 64 lowercase hex characters".into(),
            ));
        }
        if f.name.len() > 4 * MAX_UPLOAD_NAME_BYTES {
            return Err(ActionValidationError("a file name is too long".into()));
        }
        let name = sanitize_upload_name(&f.name);
        if name.is_empty() {
            return Err(ActionValidationError(
                "a file name must hold at least one usable character".into(),
            ));
        }
        if !names.insert(name) {
            return Err(ActionValidationError(
                "two files of one upload cannot have the same name".into(),
            ));
        }
        if !transfers.insert(f.transfer_id) {
            return Err(ActionValidationError(
                "a transfer can be named once in an upload".into(),
            ));
        }
    }
    Ok(())
}

fn check_clicks(click_count: Option<u32>) -> Result<(), ActionValidationError> {
    match click_count {
        Some(n) if n == 0 || n > 3 => Err(ActionValidationError(
            "click_count must be 1, 2 or 3".into(),
        )),
        _ => Ok(()),
    }
}

impl RemoteAction {
    /// Short, content-free name used in logs and telemetry. Never includes
    /// typed text, selectors or URLs.
    pub fn kind(&self) -> &'static str {
        match self {
            RemoteAction::Navigate { .. } => "navigate",
            RemoteAction::Click { .. } => "click",
            RemoteAction::Type { .. } => "type",
            RemoteAction::TypeSecret { .. } => "type_secret",
            RemoteAction::SecretsLookup { .. } => "secrets_lookup",
            RemoteAction::TypeFromProvider { .. } => "type_from_provider",
            RemoteAction::TypeCodeFromProvider { .. } => "type_code_from_provider",
            RemoteAction::SelectFromProvider { .. } => "select_from_provider",
            RemoteAction::TypeCardField { .. } => "type_card_field",
            RemoteAction::Press { .. } => "press",
            RemoteAction::Scroll { .. } => "scroll",
            RemoteAction::Screenshot { .. } => "screenshot",
            RemoteAction::Text { .. } => "text",
            RemoteAction::Elements { .. } => "elements",
            RemoteAction::Inspect { .. } => "inspect",
            RemoteAction::WaitFor { .. } => "wait_for",
            RemoteAction::Tabs => "tabs",
            RemoteAction::NewTab { .. } => "new_tab",
            RemoteAction::ActivateTab { .. } => "activate_tab",
            RemoteAction::CloseTab { .. } => "close_tab",
            RemoteAction::Back { .. } => "back",
            RemoteAction::Forward { .. } => "forward",
            RemoteAction::Reload { .. } => "reload",
            RemoteAction::Evaluate { .. } => "evaluate",
            RemoteAction::ClickAt { .. } => "click_at",
            RemoteAction::Mouse { .. } => "mouse",
            RemoteAction::Drag { .. } => "drag",
            RemoteAction::ScrollAt { .. } => "scroll_at",
            RemoteAction::TypeKeys { .. } => "type_keys",
            RemoteAction::Key { .. } => "key",
            RemoteAction::DesktopScreenshot => "desktop_screenshot",
            RemoteAction::DesktopClick { .. } => "desktop_click",
            RemoteAction::DesktopMove { .. } => "desktop_move",
            RemoteAction::DesktopDrag { .. } => "desktop_drag",
            RemoteAction::DesktopType { .. } => "desktop_type",
            RemoteAction::DesktopKey { .. } => "desktop_key",
            RemoteAction::DesktopScroll { .. } => "desktop_scroll",
            RemoteAction::RecordStart { .. } => "record_start",
            RemoteAction::RecordPull { .. } => "record_pull",
            RemoteAction::RecordPause { .. } => "record_pause",
            RemoteAction::RecordStop { .. } => "record_stop",
            RemoteAction::LiveFrame { .. } => "live_frame",
            RemoteAction::DownloadsPoll { .. } => "downloads_poll",
            RemoteAction::DownloadUrl { .. } => "download_url",
            RemoteAction::DownloadCancel { .. } => "download_cancel",
            RemoteAction::DownloadRelease { .. } => "download_release",
            RemoteAction::DownloadPull { .. } => "download_pull",
            RemoteAction::UploadFile { .. } => "upload_file",
            RemoteAction::PrintPdf { .. } => "print_pdf",
            RemoteAction::SaveDialogAccept {} => "save_dialog_accept",
            RemoteAction::SavePull { .. } => "save_pull",
            RemoteAction::PasskeySignIn { .. } => "passkey_sign_in",
            RemoteAction::PasskeyCreate { .. } => "passkey_create",
            RemoteAction::WebauthnArm { .. } => "webauthn_arm",
            RemoteAction::WebauthnPending { .. } => "webauthn_pending",
            RemoteAction::WebauthnResolve { .. } => "webauthn_resolve",
        }
    }

    /// Whether the host agent executes this action on its OS desktop itself,
    /// instead of handing it to the browser extension.
    pub fn is_desktop(&self) -> bool {
        matches!(
            self,
            RemoteAction::DesktopScreenshot
                | RemoteAction::DesktopClick { .. }
                | RemoteAction::DesktopMove { .. }
                | RemoteAction::DesktopDrag { .. }
                | RemoteAction::DesktopType { .. }
                | RemoteAction::DesktopKey { .. }
                | RemoteAction::DesktopScroll { .. }
        )
    }

    /// Whether the control plane answers this action itself, from the
    /// session owner's secrets provider, instead of handing it to a host.
    pub fn is_provider_action(&self) -> bool {
        matches!(
            self,
            RemoteAction::SecretsLookup { .. }
                | RemoteAction::TypeFromProvider { .. }
                | RemoteAction::TypeCodeFromProvider { .. }
                | RemoteAction::SelectFromProvider { .. }
                | RemoteAction::TypeCardField { .. }
                | RemoteAction::PasskeySignIn { .. }
                | RemoteAction::PasskeyCreate { .. }
        )
    }

    /// The poll capability a host agent must name before the control plane
    /// hands it this action (`caps=` on `GET /v1/hosts/{id}/next`); `None`
    /// for the actions every agent has. A host without it gets no such
    /// action: the operation fails `unsupported` at once (version skew is
    /// typed, epic #1133).
    pub fn required_host_cap(&self) -> Option<&'static str> {
        match self {
            RemoteAction::UploadFile { .. } => Some(HOST_CAP_UPLOAD_FILE),
            RemoteAction::DownloadPull { .. } => Some(HOST_CAP_DOWNLOAD_PULL),
            RemoteAction::PrintPdf { .. } => Some(HOST_CAP_PRINT_PDF),
            RemoteAction::SaveDialogAccept {} | RemoteAction::SavePull { .. } => {
                Some(HOST_CAP_SAVE_DIALOG)
            }
            RemoteAction::LiveFrame { .. } => Some(HOST_CAP_LIVE_FRAME),
            _ => None,
        }
    }

    /// The longest `timeout_ms` this action may ask for, when it is more
    /// than the control plane's default cap.
    pub fn max_timeout_ms(&self) -> Option<u64> {
        match self {
            RemoteAction::UploadFile { .. } => Some(MAX_UPLOAD_TIMEOUT_MS),
            RemoteAction::DownloadPull { .. } | RemoteAction::SavePull { .. } => {
                Some(MAX_DOWNLOAD_PULL_TIMEOUT_MS)
            }
            _ => None,
        }
    }

    /// The extension's WebAuthn actions (E47.4): queued only by the control
    /// plane inside a passkey action, never accepted from an API caller.
    pub fn is_webauthn_internal(&self) -> bool {
        matches!(
            self,
            RemoteAction::WebauthnArm { .. }
                | RemoteAction::WebauthnPending { .. }
                | RemoteAction::WebauthnResolve { .. }
        )
    }

    /// Whether a successful result carries an image (`mime` + base64 `data`)
    /// that the control plane moves into the artifact store.
    pub fn returns_image(&self) -> bool {
        matches!(
            self,
            RemoteAction::Screenshot { .. } | RemoteAction::DesktopScreenshot
        )
    }

    /// Whether a successful result carries bytes (`mime` + base64 `data`)
    /// that the control plane moves into the artifact store: an image, or a
    /// chunk of a run recording.
    pub fn returns_artifact(&self) -> bool {
        self.returns_image() || self.is_recording_chunk()
    }

    /// Whether this action returns a chunk of a run recording (video, never
    /// masked; epic #755).
    pub fn is_recording_chunk(&self) -> bool {
        matches!(
            self,
            RemoteAction::RecordPull { .. } | RemoteAction::RecordStop { .. }
        )
    }

    /// `download_pull` (E57.11, #1145): run by the host agent itself, which
    /// streams the file to the transfer store; the extension never carries
    /// the bytes. Its download id, or `None` for any other action.
    pub fn download_pull_id(&self) -> Option<u64> {
        match self {
            RemoteAction::DownloadPull { download_id } => Some(*download_id),
            _ => None,
        }
    }

    /// `save_dialog_accept` and `save_pull` (E57.14, #1148): run by the
    /// host agent itself, on the node's desktop and its disk.
    pub fn is_save_dialog(&self) -> bool {
        matches!(
            self,
            RemoteAction::SaveDialogAccept {} | RemoteAction::SavePull { .. }
        )
    }

    /// Whether the result is a picture of the page that is not masked: a
    /// screenshot, or the page as a PDF (#1148). Never taken while a secret
    /// a provider released is being typed.
    pub fn pictures_page(&self) -> bool {
        matches!(
            self,
            RemoteAction::Screenshot { .. }
                | RemoteAction::DesktopScreenshot
                | RemoteAction::PrintPdf { .. }
                | RemoteAction::LiveFrame { .. }
        )
    }

    /// `live_frame` (E59.9, #1300): a picture for the console's live view.
    /// It runs beside the session's other actions, its bytes stay inline and
    /// the control plane forgets the operation once it is answered.
    pub fn is_live_frame(&self) -> bool {
        matches!(self, RemoteAction::LiveFrame { .. })
    }

    /// The download actions (E57.10, #1144): answered by the browser
    /// extension from its registry, and always for one session.
    pub fn is_download(&self) -> bool {
        matches!(
            self,
            RemoteAction::DownloadsPoll { .. }
                | RemoteAction::DownloadUrl { .. }
                | RemoteAction::DownloadCancel { .. }
                | RemoteAction::DownloadRelease { .. }
        )
    }

    /// Validate bounds and URL policy before an action is queued.
    pub fn validate(&self) -> Result<(), ActionValidationError> {
        match self {
            RemoteAction::Navigate { url, .. } => check_navigable_url(url),
            RemoteAction::NewTab { url: Some(url) } => check_navigable_url(url),
            RemoteAction::Click { selector, .. } | RemoteAction::TypeSecret { selector, .. } => {
                check_selector(selector)
            }
            RemoteAction::PasskeySignIn {
                selector,
                run_id,
                client_label,
                ..
            }
            | RemoteAction::PasskeyCreate {
                selector,
                run_id,
                client_label,
                ..
            } => {
                check_selector(selector)?;
                for (name, v) in [("run_id", run_id), ("client_label", client_label)] {
                    if let Some(v) = v {
                        if v.len() > MAX_PROVIDER_META_LEN || v.chars().any(char::is_control) {
                            return Err(ActionValidationError(format!(
                                "{name} must be at most {MAX_PROVIDER_META_LEN} characters without control characters"
                            )));
                        }
                    }
                }
                Ok(())
            }
            RemoteAction::WebauthnArm { .. }
            | RemoteAction::WebauthnPending { .. }
            | RemoteAction::WebauthnResolve { .. } => Err(ActionValidationError(
                "webauthn actions are the control plane's own (use passkey_sign_in or passkey_create)".into(),
            )),
            RemoteAction::Type {
                selector,
                text,
                expect_origin,
                ..
            } => {
                check_selector(selector)?;
                check_expect_origin(expect_origin.as_deref())?;
                check_text(text)
            }
            RemoteAction::SecretsLookup {
                provider,
                run_id,
                client_label,
                ..
            } => check_provider_meta(provider, run_id, client_label),
            RemoteAction::TypeFromProvider {
                item_id,
                selector,
                point,
                provider,
                run_id,
                client_label,
                ..
            }
            | RemoteAction::TypeCodeFromProvider {
                item_id,
                selector,
                point,
                provider,
                run_id,
                client_label,
                ..
            } => {
                check_item_id(item_id)?;
                check_provider_meta(provider, run_id, client_label)?;
                match (selector, point) {
                    (Some(_), Some(_)) => Err(ActionValidationError(
                        "give a selector or a point, not both".into(),
                    )),
                    (None, None) => Err(ActionValidationError(
                        "give a selector or a point to type into".into(),
                    )),
                    (Some(s), None) => check_selector(s),
                    (None, Some(p)) => check_point(p.x, p.y),
                }
            }
            RemoteAction::TypeCardField {
                item_id,
                selector,
                point,
                amount,
                currency,
                provider,
                run_id,
                client_label,
                ..
            } => {
                check_item_id(item_id)?;
                check_provider_meta(provider, run_id, client_label)?;
                check_amount(amount)?;
                check_currency(currency)?;
                match (selector, point) {
                    (Some(_), Some(_)) => Err(ActionValidationError(
                        "give a selector or a point, not both".into(),
                    )),
                    (None, None) => Err(ActionValidationError(
                        "give a selector or a point to type into".into(),
                    )),
                    (Some(s), None) => check_selector(s),
                    (None, Some(p)) => check_point(p.x, p.y),
                }
            }
            RemoteAction::SelectFromProvider {
                item_id,
                selector,
                field,
                part,
                provider,
                run_id,
                client_label,
                ..
            } => {
                check_item_id(item_id)?;
                check_provider_meta(provider, run_id, client_label)?;
                if part.is_some() && *field != SecretField::DateOfBirth {
                    return Err(ActionValidationError(
                        "part is only for date_of_birth".into(),
                    ));
                }
                check_selector(selector)
            }
            RemoteAction::Evaluate { script, .. } => {
                if script.trim().is_empty() {
                    return Err(ActionValidationError("script must not be empty".into()));
                }
                if script.len() > MAX_SCRIPT_LEN {
                    return Err(ActionValidationError(format!(
                        "script longer than {MAX_SCRIPT_LEN} characters"
                    )));
                }
                Ok(())
            }
            RemoteAction::ClickAt {
                x,
                y,
                click_count,
                modifiers,
                ..
            } => {
                check_point(*x, *y)?;
                check_clicks(*click_count)?;
                check_modifiers(modifiers)
            }
            RemoteAction::Mouse { x, y, .. }
            | RemoteAction::Inspect { x, y, .. }
            | RemoteAction::DesktopMove { x, y } => check_point(*x, *y),
            RemoteAction::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
                steps,
                ..
            } => {
                check_point(*from_x, *from_y)?;
                check_point(*to_x, *to_y)?;
                if steps.unwrap_or(1) == 0 || steps.unwrap_or(1) > 100 {
                    return Err(ActionValidationError("steps must be 1-100".into()));
                }
                Ok(())
            }
            RemoteAction::DesktopDrag {
                from_x,
                from_y,
                to_x,
                to_y,
            } => {
                check_point(*from_x, *from_y)?;
                check_point(*to_x, *to_y)
            }
            RemoteAction::ScrollAt { x, y, dx, dy, .. } => {
                check_point(*x, *y)?;
                check_delta(*dx)?;
                check_delta(*dy)
            }
            RemoteAction::TypeKeys {
                text,
                expect_origin,
                ..
            } => {
                if text.is_empty() {
                    return Err(ActionValidationError("text must not be empty".into()));
                }
                check_expect_origin(expect_origin.as_deref())?;
                check_text(text)
            }
            RemoteAction::DesktopType { text } => {
                if text.is_empty() {
                    return Err(ActionValidationError("text must not be empty".into()));
                }
                check_text(text)
            }
            RemoteAction::Key { key, modifiers, .. } => {
                check_key(key)?;
                check_modifiers(modifiers)
            }
            RemoteAction::DesktopKey { key } => check_key(key),
            RemoteAction::RecordStart {
                max_width, quality, ..
            } => {
                if let Some(w) = max_width {
                    if !(320..=1920).contains(w) {
                        return Err(ActionValidationError("max_width must be 320-1920".into()));
                    }
                }
                if let Some(q) = quality {
                    if !(10..=100).contains(q) {
                        return Err(ActionValidationError("quality must be 10-100".into()));
                    }
                }
                Ok(())
            }
            RemoteAction::LiveFrame {
                wait_ms,
                max_width,
                quality,
                ..
            } => {
                if let Some(w) = wait_ms {
                    if !(100..=MAX_LIVE_FRAME_WAIT_MS).contains(w) {
                        return Err(ActionValidationError("wait_ms must be 100-2000".into()));
                    }
                }
                if let Some(w) = max_width {
                    if !(320..=1920).contains(w) {
                        return Err(ActionValidationError("max_width must be 320-1920".into()));
                    }
                }
                if let Some(q) = quality {
                    if !(10..=100).contains(q) {
                        return Err(ActionValidationError("quality must be 10-100".into()));
                    }
                }
                Ok(())
            }
            RemoteAction::RecordPull { recording_id }
            | RemoteAction::RecordPause { recording_id, .. }
            | RemoteAction::RecordStop { recording_id } => check_recording_id(recording_id),
            RemoteAction::DownloadsPoll { .. } => Ok(()),
            RemoteAction::DownloadUrl { url } => check_download_url(url),
            RemoteAction::DownloadCancel { download_id }
            | RemoteAction::DownloadRelease { download_id }
            | RemoteAction::DownloadPull { download_id } => check_download_id(*download_id),
            RemoteAction::UploadFile { target, files, .. } => check_upload(target, files),
            RemoteAction::PrintPdf { .. }
            | RemoteAction::SaveDialogAccept {}
            | RemoteAction::SavePull { .. } => Ok(()),
            RemoteAction::DesktopClick {
                x, y, click_count, ..
            } => {
                check_point(*x, *y)?;
                check_clicks(*click_count)
            }
            RemoteAction::DesktopScroll { x, y, dy } => {
                if let (Some(x), Some(y)) = (x, y) {
                    check_point(*x, *y)?;
                }
                if x.is_some() != y.is_some() {
                    return Err(ActionValidationError(
                        "give both x and y, or neither".into(),
                    ));
                }
                if dy.abs() > 100 {
                    return Err(ActionValidationError(
                        "dy must be at most 100 wheel clicks".into(),
                    ));
                }
                Ok(())
            }
            RemoteAction::Press { key, selector, .. } => {
                if key.is_empty() || key.len() > 32 {
                    return Err(ActionValidationError("key must be 1-32 characters".into()));
                }
                selector.as_deref().map(check_selector).unwrap_or(Ok(()))
            }
            RemoteAction::Scroll { selector, .. } | RemoteAction::Text { selector, .. } => {
                selector.as_deref().map(check_selector).unwrap_or(Ok(()))
            }
            RemoteAction::WaitFor {
                selector,
                timeout_ms,
                ..
            } => {
                check_selector(selector)?;
                if timeout_ms.unwrap_or(0) > MAX_WAIT_MS {
                    return Err(ActionValidationError(format!(
                        "timeout_ms must be at most {MAX_WAIT_MS}"
                    )));
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

/// Name of the profile used when none is given.
pub const DEFAULT_PROFILE: &str = "default";

fn default_profile() -> String {
    DEFAULT_PROFILE.to_string()
}

/// Profile names: 1-32 characters, lowercase letters, digits, `-` and `_`,
/// starting with a letter or digit. They become directory names on hosts.
pub fn valid_profile_name(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-' || *c == b'_')
}

/// Lifecycle of a queued operation.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationState {
    /// Waiting for the host agent to pick it up.
    Queued,
    /// Handed to a host agent; result not yet reported.
    Dispatched,
    /// Completed successfully; `result` is set.
    Succeeded,
    /// The browser reported an error; `error` is set.
    Failed,
    /// No result arrived in time. The action may or may not have run.
    TimedOut,
    /// The session ended before the operation ran.
    Cancelled,
}

impl OperationState {
    /// True once the operation can no longer change.
    pub fn is_terminal(self) -> bool {
        !matches!(self, OperationState::Queued | OperationState::Dispatched)
    }
}

/// An operation as reported to clients.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OperationView {
    pub id: Uuid,
    pub session_id: Uuid,
    pub host_id: Uuid,
    pub action: RemoteAction,
    pub state: OperationState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<DateTime<Utc>>,
    /// Top-level navigations the browser blocked under the session's allowed
    /// sites since the previous action on this browser (#508).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub navigation_blocked: Vec<BlockedNavigation>,
    /// Downloads that began for this session since its previous action
    /// (E57.10, #1144): the agent learns that a click started a download
    /// without polling. Each is attributed to this session and no other.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub downloads_started: Vec<crate::downloads::DownloadStarted>,
}

/// The error code a `mask: true` screenshot fails with when the page cannot be
/// masked (#539): a page the extension cannot script, a cross-origin frame or
/// a plugin that fills the viewport, a PDF viewer. The operation's `error`
/// starts with it (`mask_unavailable: <reason>`); no image is returned.
pub const MASK_UNAVAILABLE: &str = "mask_unavailable";

/// Most boxes a masked screenshot draws; past it the whole viewport is
/// covered and `masked` reports this number.
pub const MAX_MASK_BOXES: u32 = 500;

/// The result of a `screenshot` action as the control plane reports it in
/// [`OperationView::result`]. The extension sends `data` (base64); the control
/// plane moves it to the artifact store and puts the handle (`artifact_id`,
/// `size`, `expires_at`) in its place unless inline bytes were asked for.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScreenshotResult {
    /// `image/jpeg`.
    pub mime: String,
    /// The image, base64 (from the extension, or inline when asked for).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Image width in CSS pixels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    /// Image height in CSS pixels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    /// With `marks`: the numbered elements, `{ n, selector, tag, role, text, x, y, w, h }`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marks: Option<Vec<Value>>,
    /// With `mask`: how many regions were covered before the capture (at most
    /// 500; at 500 the whole viewport is covered).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub masked: Option<u32>,
    /// With `deep` marks (E55.1): counts of what the marks covered (`marks`,
    /// `capped`, `shadowRoots`, `frames`, `crossFrames`). Counts only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<Value>,
}

/// A top-level navigation the browser refused because its host is not in the
/// session's allowed sites (#508). Only the host is kept, never the full URL.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockedNavigation {
    pub host: String,
    /// When the browser blocked it.
    pub at: DateTime<Utc>,
}

/// Session status.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteSessionStatus {
    Active,
    Ended,
}

/// A remote-control session bound to one host.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionView {
    pub id: Uuid,
    pub host_id: Uuid,
    /// Browser profile this session drives.
    #[serde(default = "default_profile")]
    pub profile: String,
    pub status: RemoteSessionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<DateTime<Utc>>,
    /// The session's allowed sites, normalized (#508). Empty: any site.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_domains: Vec<String>,
    /// Whose session this is (from the console: the owner's user id). The
    /// secrets provider actions use the owner's registered providers (#590).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
}

/// Who opens a remote desktop (from the console: the signed-in person).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopActor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

/// `POST /v1/hosts/{id}/desktop-sessions`
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateDesktopSessionRequest {
    #[serde(default)]
    pub actor: DesktopActor,
}

/// A desktop tunnel waiting for its viewer. `connect_token` is shown once:
/// the viewer presents it as `Authorization: Bearer` on
/// `GET /v1/desktop/{tunnel_id}/connect` (WebSocket) within 30 seconds.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopSession {
    pub tunnel_id: Uuid,
    pub host_id: Uuid,
    pub connect_token: String,
    pub expires_at: DateTime<Utc>,
}

/// Where [`HostCommand::ShowProfile`] opens by default: the Google sign-in.
pub const SHOW_PROFILE_DEFAULT_URL: &str = "https://accounts.google.com/";

/// How a host runs its browsers (#336, docs/nodes.md).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostMode {
    /// Its own persistent desktop, nobody logged in; one browser per profile.
    Unattended,
    /// The person's own logged-in desktop and Chrome.
    Attended,
    /// A container with a virtual display (the bundled VPS host).
    Container,
}

impl HostMode {
    pub fn as_str(self) -> &'static str {
        match self {
            HostMode::Unattended => "unattended",
            HostMode::Attended => "attended",
            HostMode::Container => "container",
        }
    }
}

impl std::str::FromStr for HostMode {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "unattended" => Ok(HostMode::Unattended),
            "attended" => Ok(HostMode::Attended),
            "container" => Ok(HostMode::Container),
            other => Err(format!(
                "unknown host mode '{other}' (expected unattended, attended or container)"
            )),
        }
    }
}

/// The node agent's level (#1296): a number this repository raises when the
/// console or the fabric starts to rely on something a node agent does. An
/// agent reports the level it was built with; agents older than #1296 report
/// none.
pub const NODE_LEVEL: u32 = 1;

/// The lowest node agent level the fabric and console of this build need
/// (#1296). A run on an older node that updates itself waits for the update
/// ("Updating the node…"); an older node that cannot update itself runs with a
/// note naming `hexactra agent update`. Never higher than [`NODE_LEVEL`].
pub const MIN_NODE_LEVEL: u32 = 1;

/// The response header on a host's poll that tells its agent the levels the
/// fabric needs and has, and how many sessions are open on the host now
/// (`required=1; latest=1; sessions=0`, #1296). An older agent ignores it.
pub const NODE_HINT_HEADER: &str = "x-hexactra-node";

/// Whether a node agent installs newer releases by itself (#1296).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoUpdateState {
    /// It checks the release every hour and installs between runs.
    On,
    /// The owner paused it on that node (`hexactra agent auto-update off`).
    Paused,
    /// It cannot: an agent older than #1296, a build not installed from a
    /// release bundle, or an unattended node without its update unit.
    #[default]
    Unavailable,
}

impl AutoUpdateState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::On => "on",
            Self::Paused => "paused",
            Self::Unavailable => "unavailable",
        }
    }
}

impl std::str::FromStr for AutoUpdateState {
    type Err = ();
    fn from_str(s: &str) -> Result<Self, ()> {
        match s {
            "on" => Ok(Self::On),
            "paused" => Ok(Self::Paused),
            "unavailable" => Ok(Self::Unavailable),
            _ => Err(()),
        }
    }
}

/// The outcome of a node's last automatic update check (#1296).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoUpdateResult {
    /// The node runs the newest release.
    Current,
    /// A newer release is out; the node installs it when no session is open.
    Waiting,
    /// A newer release was installed and the agent restarted into it.
    Installed,
    /// The download, the checksum or the install failed; nothing changed.
    Failed,
}

impl AutoUpdateResult {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Waiting => "waiting",
            Self::Installed => "installed",
            Self::Failed => "failed",
        }
    }
}

impl std::str::FromStr for AutoUpdateResult {
    type Err = ();
    fn from_str(s: &str) -> Result<Self, ()> {
        match s {
            "current" => Ok(Self::Current),
            "waiting" => Ok(Self::Waiting),
            "installed" => Ok(Self::Installed),
            "failed" => Ok(Self::Failed),
            _ => Err(()),
        }
    }
}

/// A node agent's version against what the fabric needs (#1296), for Fleet
/// and the Doctor. Display and placement data: it never authorises anything.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeAgentView {
    /// The agent's level; `None` for agents older than #1296.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<u32>,
    /// The commit the agent was built from (7-40 hex), when it knows it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<String>,
    /// [`MIN_NODE_LEVEL`] of this fabric.
    pub required_level: u32,
    /// [`NODE_LEVEL`] of this fabric: the newest level it knows.
    pub latest_level: u32,
    pub auto_update: AutoUpdateState,
    /// The last automatic update check's outcome, when the agent made one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_result: Option<AutoUpdateResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_at: Option<DateTime<Utc>>,
    /// The agent is installing an update now: no new session is placed here.
    #[serde(default)]
    pub updating: bool,
}

/// A host agent as seen by the control plane.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostView {
    pub id: Uuid,
    pub name: String,
    pub version: String,
    /// Polled the control plane recently.
    pub online: bool,
    /// The Chrome extension is connected to this host's native bridge.
    pub browser_connected: bool,
    /// The host launches its browser on demand, so it can take sessions
    /// while the browser is stopped.
    #[serde(default)]
    pub on_demand: bool,
    /// Web viewer where a person can see and use this host's browser.
    /// Deprecated: the console's desktop viewer replaces it (#339).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer_url: Option<String>,
    /// How the host runs its browsers; absent for agents older than #336.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<HostMode>,
    /// The host can share its desktop through the fabric (#338).
    #[serde(default)]
    pub desktop: bool,
    /// The machine has a Bluetooth adapter (#924): a phone can then answer
    /// Chrome's "use a phone" passkey QR code. Absent when the host did not say
    /// (agents older than #924, or a machine where it cannot be told).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bluetooth: Option<bool>,
    /// Browser profiles this host has.
    #[serde(default)]
    pub profiles: Vec<String>,
    /// Profiles whose browser is running now.
    #[serde(default)]
    pub running_profiles: Vec<String>,
    /// New sessions are not placed on this host (see [`HostCommand::Drain`]).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub draining: bool,
    pub last_seen: DateTime<Utc>,
    /// Each profile's identity sign-in status (E48, #927), one entry per
    /// name in `profiles`, in the same order. A profile the agent has not
    /// reported on is `unknown`. `profiles` and `running_profiles` keep
    /// their meaning.
    #[serde(default)]
    pub profile_status: Vec<ProfileStatus>,
    /// The node agent's version against what this fabric needs (#1296);
    /// absent from fabrics older than it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<NodeAgentView>,
}

/// Whether a browser profile is signed in to an identity provider (E48,
/// `docs/decisions/profile-signin-health.md`). Display data for the owner:
/// it never authorises anything and never blocks a run.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SigninState {
    /// A valid web session for the account.
    SignedIn,
    /// No account signed in.
    SignedOut,
    /// The browser knows the account, but its web session is no longer valid.
    Expired,
    /// Never checked, the check failed, or the checks disagree. A failed
    /// check is never `signed_out`.
    #[default]
    Unknown,
}

impl SigninState {
    pub fn as_str(self) -> &'static str {
        match self {
            SigninState::SignedIn => "signed_in",
            SigninState::SignedOut => "signed_out",
            SigninState::Expired => "expired",
            SigninState::Unknown => "unknown",
        }
    }

    /// The profile needs the owner to sign in (`signed_out` or `expired`).
    pub fn needs_signin(self) -> bool {
        matches!(self, SigninState::SignedOut | SigninState::Expired)
    }
}

/// An account a profile is signed in to. `Debug` never prints the email:
/// it is display data and must not reach a log line or a span (E48 rule 2).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfileAccount {
    /// Identity provider (`google`).
    pub provider: String,
    /// The account's email, in full (shown to the owner only).
    pub email: String,
    pub state: SigninState,
}

impl std::fmt::Debug for ProfileAccount {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProfileAccount")
            .field("provider", &self.provider)
            .field("email", &"[redacted]")
            .field("state", &self.state)
            .finish()
    }
}

/// One profile's sign-in status as the agent reports it.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfileSignin {
    pub name: String,
    /// The profile's overall state (for the `google` provider).
    #[serde(default)]
    pub signin: SigninState,
    #[serde(default)]
    pub accounts: Vec<ProfileAccount>,
    /// When the node last checked; absent when it never did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<DateTime<Utc>>,
}

/// `POST /v1/hosts/{host_id}/profile-status`: the agent's report on some or
/// all of its profiles. A profile not listed keeps its last status.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfileStatusReport {
    pub profiles: Vec<ProfileSignin>,
}

/// A profile as the control plane shows it.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfileStatus {
    pub name: String,
    /// Its browser is running now.
    pub running: bool,
    #[serde(default)]
    pub signin: SigninState,
    #[serde(default)]
    pub accounts: Vec<ProfileAccount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<DateTime<Utc>>,
}

/// `POST /v1/sessions`
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CreateSessionRequest {
    /// Pin the session to a host; otherwise the control plane picks an online
    /// host that has the profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Browser profile to use (default `default`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    /// Allow creating the profile on an on-demand host that does not have it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub create_profile: bool,
    /// Sites the session may load as top-level pages (#508): a listed domain
    /// covers its subdomains, an IP literal only itself. Empty: any site.
    /// The browser blocks every other top-level navigation, including ones a
    /// page starts itself, and reports it as `navigation_blocked`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_domains: Vec<String>,
    /// Whose session this is (the console's user id). Needed for the secrets
    /// provider actions: they use the owner's registered providers (#590).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
}

/// `POST /v1/sessions/{id}/actions`
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionRequest {
    pub action: RemoteAction,
    /// How long to wait for a result before the operation times out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    /// Also return screenshot bytes inline (`data`, base64) next to the
    /// artifact handle. For clients that have not moved to
    /// `GET /v1/artifacts/{id}` yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub inline_artifacts: bool,
}

/// `POST /v1/hosts/register`
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RegisterHostRequest {
    pub name: String,
    pub version: String,
    /// Re-register with a previously issued id to keep sessions bound to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<Uuid>,
    /// Web viewer for this host's browser (`http(s)` URL), shown to people
    /// answering handoffs. Deprecated (#339).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer_url: Option<String>,
    /// How the host runs its browsers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<HostMode>,
    /// The host has a local desktop it can share through the fabric.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub desktop: bool,
    /// Whether the machine has a Bluetooth adapter (#924); `None` when it
    /// cannot be told.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bluetooth: Option<bool>,
}

/// Response to host registration.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RegisterHostResponse {
    pub host_id: Uuid,
}

/// An operation handed to a host agent by `GET /v1/hosts/{id}/next`.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DispatchedOperation {
    pub id: Uuid,
    pub session_id: Uuid,
    /// Profile whose browser runs the action.
    #[serde(default = "default_profile")]
    pub profile: String,
    pub action: RemoteAction,
    /// Deadline the host should respect when executing.
    pub deadline: DateTime<Utc>,
    /// W3C trace context of the request that queued the action (#215).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub traceparent: Option<String>,
    /// The session's allowed sites (#508); the host hands them to the browser
    /// with the action. Empty: any site.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_domains: Vec<String>,
}

/// `POST /v1/operations/{id}/result`
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OperationResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Navigations the browser blocked under the session's allowed sites
    /// since the previous action (#508).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub navigation_blocked: Vec<BlockedNavigation>,
    /// Downloads that began for this session since its previous action
    /// (E57.10, #1144): the agent learns that a click started a download
    /// without polling. Each is attributed to this session and no other.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub downloads_started: Vec<crate::downloads::DownloadStarted>,
}

// ------------------------------------------------------------------------
// Host commands (#213)

/// Default and longest time a host command may take.
pub const DEFAULT_HOST_COMMAND_TIMEOUT_MS: u64 = 60_000;
pub const MAX_HOST_COMMAND_TIMEOUT_MS: u64 = 5 * 60_000;

/// A management command for a host rather than an action in a session.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostCommand {
    /// Create an empty profile (signed out).
    CreateProfile { profile: String },
    /// Close the profile's browser and delete its directory (cookies,
    /// sign-ins, storage). The `default` profile cannot be deleted.
    DeleteProfile { profile: String },
    /// Close the profile's browser and start it again.
    RestartBrowser { profile: String },
    /// Close the profile's browser (it starts again on the next action).
    CloseBrowser { profile: String },
    /// Start the profile's browser and open `url` in a new tab (default: the
    /// Google sign-in page), so a person signs in through the remote desktop
    /// (#340). Closing the browser afterwards saves the sign-in.
    ShowProfile {
        profile: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
    },
    /// Stop (or resume) placing new sessions on the host. Existing sessions
    /// keep working. Handled by the control plane; never sent to the host.
    Drain {
        #[serde(default = "default_true")]
        enabled: bool,
    },
    /// Connect this host's local desktop server to the fabric for a remote
    /// desktop tunnel (#338): the agent opens
    /// `GET /v1/hosts/{host_id}/desktop/{tunnel_id}` with its own credential.
    /// Issued only by `POST /v1/hosts/{id}/desktop-sessions`.
    OpenDesktop {
        tunnel_id: Uuid,
        expires_at: DateTime<Utc>,
        /// Who asked, for the attended desktop's on-screen notice.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        actor_display_name: Option<String>,
    },
}

fn default_true() -> bool {
    true
}

impl HostCommand {
    /// Stable name, e.g. `create_profile`.
    pub fn kind(&self) -> &'static str {
        match self {
            HostCommand::CreateProfile { .. } => "create_profile",
            HostCommand::DeleteProfile { .. } => "delete_profile",
            HostCommand::RestartBrowser { .. } => "restart_browser",
            HostCommand::CloseBrowser { .. } => "close_browser",
            HostCommand::ShowProfile { .. } => "show_profile",
            HostCommand::Drain { .. } => "drain",
            HostCommand::OpenDesktop { .. } => "open_desktop",
        }
    }

    /// Profile the command targets, if any.
    pub fn profile(&self) -> Option<&str> {
        match self {
            HostCommand::CreateProfile { profile }
            | HostCommand::DeleteProfile { profile }
            | HostCommand::RestartBrowser { profile }
            | HostCommand::CloseBrowser { profile }
            | HostCommand::ShowProfile { profile, .. } => Some(profile),
            HostCommand::Drain { .. } | HostCommand::OpenDesktop { .. } => None,
        }
    }

    pub fn validate(&self) -> Result<(), ActionValidationError> {
        if let Some(p) = self.profile() {
            if !valid_profile_name(p) {
                return Err(ActionValidationError(format!(
                    "invalid profile name {p:?}: use 1-32 of a-z, 0-9, '-' and '_'"
                )));
            }
        }
        if let HostCommand::ShowProfile { url: Some(url), .. } = self {
            check_navigable_url(url)?;
        }
        if let HostCommand::DeleteProfile { profile } = self {
            if profile == DEFAULT_PROFILE {
                return Err(ActionValidationError(
                    "the default profile cannot be deleted".into(),
                ));
            }
        }
        Ok(())
    }
}

/// `POST /v1/hosts/{id}/commands`
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostCommandRequest {
    pub command: HostCommand,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

/// A host command as reported to clients. States are those of operations.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostCommandView {
    pub id: Uuid,
    pub host_id: Uuid,
    pub command: HostCommand,
    pub state: OperationState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<DateTime<Utc>>,
}

/// A command handed to a host on its poll.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DispatchedCommand {
    pub id: Uuid,
    pub command: HostCommand,
    pub deadline: DateTime<Utc>,
    /// W3C trace context of the request that queued the command (#215).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub traceparent: Option<String>,
}

/// A session ended (E57.8, #1142): its host tells the browser, so the
/// extension forgets which tabs the session owned.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionClosed {
    pub session_id: Uuid,
    /// Profile whose browser the session used.
    #[serde(default = "default_profile")]
    pub profile: String,
}

/// What `GET /v1/hosts/{id}/next` returns: an operation, or (to agents that
/// poll with `commands=true`) a host command wrapped as `{"command": …}`, or
/// (to agents that poll with `session_events=true`) a notice that a session
/// ended, wrapped as `{"session_closed": …}`. A notice needs no report.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum HostWork {
    Command { command: DispatchedCommand },
    SessionClosed { session_closed: SessionClosed },
    Operation(DispatchedOperation),
}

// ------------------------------------------------------------------------
// Human handoff (epic #186)

/// Longest prompt a handoff may carry.
pub const MAX_HANDOFF_PROMPT: usize = 2_000;
/// Longest value a human may submit.
pub const MAX_HANDOFF_VALUE: usize = 4_096;
/// Default and bounds for how long a handoff waits for a human.
pub const DEFAULT_HANDOFF_TIMEOUT_MS: u64 = 10 * 60 * 1000;
pub const MIN_HANDOFF_TIMEOUT_MS: u64 = 10 * 1000;
pub const MAX_HANDOFF_TIMEOUT_MS: u64 = 24 * 60 * 60 * 1000;

/// Why the agent needs a human.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffKind {
    /// A CAPTCHA or "are you human" check.
    Captcha,
    /// A one-time code (SMS, email, authenticator).
    Code,
    /// A passkey, security key or phone prompt.
    Passkey,
    /// Sign-in the agent should not perform.
    Login,
    /// A purchase, payment or other irreversible step to approve.
    Confirmation,
    /// The person's own bank or card issuer wants them to verify a payment
    /// (a banking-app prompt, a 3-D Secure step): the agent does not try to
    /// pass it (E37.7).
    Verification,
    /// Anything else needing human judgement.
    Other,
}

/// What the human is asked to provide.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffInput {
    /// Nothing: the human acts in the browser and marks the handoff done.
    #[default]
    None,
    /// Free text returned to the agent (`constraints`: `max_length`,
    /// `pattern`, `multiline`).
    Text,
    /// Sensitive text (e.g. a one-time code): returned once to the API
    /// caller via `claim`, never shown in reads, logs or webhook payloads
    /// (`constraints`: `max_length`).
    Secret,
    /// One of `choices`: the answer's `value` is the option id.
    Choice,
    /// Several of `choices`: the answer's `values` are option ids
    /// (`constraints`: `min_selections`, `max_selections`).
    MultiChoice,
    /// A number, answered as a decimal string (`constraints`: `min`, `max`,
    /// `step`, `unit`).
    Number,
    /// Approve or deny: the answer's `value` is `approve` or `deny`
    /// (`confirm_label`, `deny_label`, `risk`).
    Confirm,
    /// The human takes over the browser and marks the handoff done.
    Takeover,
    /// A sign-in: a username (`value`, returned like `text`) and a password
    /// (`secret`, held and typed like a `secret` answer, never returned)
    /// in one answer (`constraints`: `max_length`, for each).
    Credentials,
}

impl HandoffInput {
    /// True for inputs answered with `choices`.
    pub fn has_choices(self) -> bool {
        matches!(self, HandoffInput::Choice | HandoffInput::MultiChoice)
    }

    /// True for inputs whose answer holds a secret the control plane keeps
    /// and types (`secret`, `credentials`), never returns.
    pub fn holds_secret(self) -> bool {
        matches!(self, HandoffInput::Secret | HandoffInput::Credentials)
    }

    /// True for inputs answered without any value (`none`, `takeover`).
    pub fn is_valueless(self) -> bool {
        matches!(self, HandoffInput::None | HandoffInput::Takeover)
    }

    fn name(self) -> &'static str {
        match self {
            HandoffInput::None => "none",
            HandoffInput::Text => "text",
            HandoffInput::Secret => "secret",
            HandoffInput::Choice => "choice",
            HandoffInput::MultiChoice => "multi_choice",
            HandoffInput::Number => "number",
            HandoffInput::Confirm => "confirm",
            HandoffInput::Takeover => "takeover",
            HandoffInput::Credentials => "credentials",
        }
    }
}

/// Lifecycle of a handoff.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffStatus {
    Pending,
    Completed,
    Cancelled,
    Expired,
}

impl HandoffStatus {
    pub fn is_terminal(self) -> bool {
        self != HandoffStatus::Pending
    }
}

/// Page the agent was on when it asked for help (informational only).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct HandoffPage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// Most options a `choice` or `multi_choice` question may offer.
pub const MAX_HANDOFF_CHOICES: usize = 10;
/// Longest regex a `text` question may carry as its `pattern`.
pub const MAX_HANDOFF_PATTERN: usize = 200;
/// Longest `answered_by` label an authenticated caller may record.
pub const MAX_HANDOFF_ANSWERED_BY: usize = 128;

/// One option of a `choice` or `multi_choice` question, as returned.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffChoice {
    /// What the answer carries (exact match).
    pub id: String,
    /// What the human sees.
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// An option as a caller may send it: a bare string (used as both id and
/// label) or `{id, label, description?}`.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum HandoffChoiceSpec {
    /// A bare label, also used as the id.
    Label(String),
    /// An option with its own id.
    Option(HandoffChoice),
}

impl From<&str> for HandoffChoiceSpec {
    fn from(s: &str) -> Self {
        HandoffChoiceSpec::Label(s.to_string())
    }
}

impl From<String> for HandoffChoiceSpec {
    fn from(s: String) -> Self {
        HandoffChoiceSpec::Label(s)
    }
}

impl From<HandoffChoice> for HandoffChoiceSpec {
    fn from(c: HandoffChoice) -> Self {
        HandoffChoiceSpec::Option(c)
    }
}

impl HandoffChoiceSpec {
    /// The option in its returned (object) form.
    pub fn to_choice(&self) -> HandoffChoice {
        match self {
            HandoffChoiceSpec::Label(s) => HandoffChoice {
                id: s.clone(),
                label: s.clone(),
                description: None,
            },
            HandoffChoiceSpec::Option(c) => c.clone(),
        }
    }
}

/// Saved handoffs (before typed questions) store choices as bare strings;
/// read either form.
fn de_choices<'de, D>(d: D) -> Result<Vec<HandoffChoice>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v: Vec<HandoffChoiceSpec> = Deserialize::deserialize(d)?;
    Ok(v.iter().map(HandoffChoiceSpec::to_choice).collect())
}

/// How risky approving a `confirm` question is (a UI hint).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffRisk {
    Low,
    #[default]
    High,
}

/// Bounds on an answer. Each field applies only to some inputs; sending one
/// that does not apply is a validation error.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HandoffConstraints {
    /// `text` (1-4096, default 4096) and `secret`: longest answer in characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u32>,
    /// `text`: regex the whole answer must match (at most 200 characters).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    /// `text`: show a multi-line box; when `false`, newlines are rejected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multiline: Option<bool>,
    /// `number`: smallest accepted value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    /// `number`: largest accepted value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    /// `number`: the answer must be `min` (or 0) plus a multiple of `step`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<f64>,
    /// `number`: unit shown next to the field (at most 20 characters).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    /// `multi_choice`: fewest options to select (default 1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_selections: Option<u32>,
    /// `multi_choice`: most options to select (default: all of them).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_selections: Option<u32>,
}

impl HandoffConstraints {
    pub fn is_empty(&self) -> bool {
        self == &HandoffConstraints::default()
    }

    /// Names of the constraints that are set.
    fn set_names(&self) -> Vec<&'static str> {
        let mut v = Vec::new();
        if self.max_length.is_some() {
            v.push("max_length");
        }
        if self.pattern.is_some() {
            v.push("pattern");
        }
        if self.multiline.is_some() {
            v.push("multiline");
        }
        if self.min.is_some() {
            v.push("min");
        }
        if self.max.is_some() {
            v.push("max");
        }
        if self.step.is_some() {
            v.push("step");
        }
        if self.unit.is_some() {
            v.push("unit");
        }
        if self.min_selections.is_some() {
            v.push("min_selections");
        }
        if self.max_selections.is_some() {
            v.push("max_selections");
        }
        v
    }

    /// Effective longest text answer.
    pub fn text_max_length(&self) -> usize {
        self.max_length
            .map(|n| n as usize)
            .unwrap_or(MAX_HANDOFF_VALUE)
    }

    /// Effective `(min, max)` selections for `n` choices.
    pub fn selection_bounds(&self, n: usize) -> (usize, usize) {
        (
            self.min_selections.map(|v| v as usize).unwrap_or(1),
            self.max_selections.map(|v| v as usize).unwrap_or(n),
        )
    }
}

fn invalid<T>(msg: impl Into<String>) -> Result<T, ActionValidationError> {
    Err(ActionValidationError(msg.into()))
}

fn valid_choice_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Compile a `text` pattern with full-match semantics.
pub fn compile_handoff_pattern(pattern: &str) -> Result<regex::Regex, ActionValidationError> {
    if pattern.is_empty() || pattern.chars().count() > MAX_HANDOFF_PATTERN {
        return invalid(format!(
            "pattern must be 1-{MAX_HANDOFF_PATTERN} characters"
        ));
    }
    regex::RegexBuilder::new(&format!("^(?:{pattern})$"))
        .size_limit(1 << 20)
        .build()
        .map_err(|e| ActionValidationError(format!("pattern is not a valid regex: {e}")))
}

/// The site's offer to remember a sign-in or a device ("Remember me",
/// "Trust this device"), shown with the question so the person decides.
/// Only on `credentials` and `secret` questions.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffRemember {
    /// The option's words as the page shows them (1-80 characters).
    pub label: String,
}

/// Longest `remember.label`.
pub const MAX_REMEMBER_LABEL: usize = 80;

/// `POST /v1/sessions/{id}/handoffs`
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateHandoffRequest {
    pub kind: HandoffKind,
    /// What the human should do, in plain words.
    pub prompt: String,
    #[serde(default)]
    pub input: HandoffInput,
    /// Options for `choice` and `multi_choice` (1-10): bare strings or
    /// `{id, label, description?}` objects.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub choices: Vec<HandoffChoiceSpec>,
    /// Bounds on the answer (see `HandoffConstraints`).
    #[serde(default, skip_serializing_if = "HandoffConstraints::is_empty")]
    pub constraints: HandoffConstraints,
    /// `confirm`: label of the approve button (at most 40 characters).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_label: Option<String>,
    /// `confirm`: label of the deny button (at most 40 characters).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deny_label: Option<String>,
    /// `confirm`: how risky approving is (default `high`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk: Option<HandoffRisk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<HandoffPage>,
    /// `credentials` and `secret`: the site's "remember me" option, for the
    /// person to tick or not; the answer's `remember` says what they chose.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remember: Option<HandoffRemember>,
    /// `credentials` only (E37.4b): keep a copy of the password in the
    /// control plane's memory after a `type_secret` action types it, so the
    /// owner can still ask the secrets provider to save the sign-in for
    /// [`SAVE_OFFER_TTL_SECS`] seconds after they gave it (`POST
    /// /v1/secrets-providers/{owner_id}/{provider}/save-login`). The copy is
    /// zeroed when used, when the time is up and on a restart; it is never
    /// returned or persisted. Off by default: without it the password is gone
    /// once typed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub offer_save: bool,
}

/// How long a saved-login offer keeps the password after the person gave it:
/// the same lifetime as an unused secret answer.
pub const SAVE_OFFER_TTL_SECS: u64 = 10 * 60;

impl CreateHandoffRequest {
    /// A request with no options or constraints.
    pub fn new(kind: HandoffKind, prompt: impl Into<String>, input: HandoffInput) -> Self {
        Self {
            kind,
            prompt: prompt.into(),
            input,
            choices: vec![],
            constraints: HandoffConstraints::default(),
            confirm_label: None,
            deny_label: None,
            risk: None,
            timeout_ms: None,
            page: None,
            remember: None,
            offer_save: false,
        }
    }

    /// Validate bounds before the handoff is created.
    pub fn validate(&self) -> Result<(), ActionValidationError> {
        let p = self.prompt.trim();
        if p.is_empty() || p.len() > MAX_HANDOFF_PROMPT {
            return invalid(format!("prompt must be 1-{MAX_HANDOFF_PROMPT} characters"));
        }
        self.validate_choices()?;
        self.validate_constraints()?;
        self.validate_confirm()?;
        if let Some(r) = &self.remember {
            if !self.input.holds_secret() {
                return invalid(format!(
                    "remember applies to input \"credentials\" or \"secret\", not \"{}\"",
                    self.input.name()
                ));
            }
            let n = r.label.trim().chars().count();
            if n == 0 || n > MAX_REMEMBER_LABEL {
                return invalid(format!(
                    "remember.label must be 1-{MAX_REMEMBER_LABEL} characters"
                ));
            }
            if r.label.chars().any(char::is_control) {
                return invalid("remember.label must be one line of text");
            }
        }
        if self.offer_save && self.input != HandoffInput::Credentials {
            return invalid("offer_save applies to input \"credentials\" only");
        }
        if let Some(t) = self.timeout_ms {
            if !(MIN_HANDOFF_TIMEOUT_MS..=MAX_HANDOFF_TIMEOUT_MS).contains(&t) {
                return invalid(format!(
                    "timeout_ms must be between {MIN_HANDOFF_TIMEOUT_MS} and {MAX_HANDOFF_TIMEOUT_MS}"
                ));
            }
        }
        if let Some(page) = &self.page {
            if page.url.as_deref().map(str::len).unwrap_or(0) > MAX_URL_LEN
                || page.title.as_deref().map(str::len).unwrap_or(0) > 500
            {
                return invalid("page url or title too long");
            }
        }
        Ok(())
    }

    fn validate_choices(&self) -> Result<(), ActionValidationError> {
        if !self.input.has_choices() {
            if !self.choices.is_empty() {
                return invalid(
                    "choices are only allowed with input \"choice\" or \"multi_choice\"",
                );
            }
            return Ok(());
        }
        if self.choices.is_empty() || self.choices.len() > MAX_HANDOFF_CHOICES {
            return invalid(format!(
                "{} input needs 1-{MAX_HANDOFF_CHOICES} choices",
                self.input.name()
            ));
        }
        let mut ids = std::collections::HashSet::new();
        for c in &self.choices {
            let id = match c {
                HandoffChoiceSpec::Label(s) => {
                    if s.trim().is_empty() || s.chars().count() > 100 {
                        return invalid("each choice must be 1-100 characters");
                    }
                    s
                }
                HandoffChoiceSpec::Option(o) => {
                    if !valid_choice_id(&o.id) {
                        return invalid(format!(
                            "choice id {:?} must match [A-Za-z0-9_-]{{1,64}}",
                            o.id
                        ));
                    }
                    if o.label.trim().is_empty() || o.label.chars().count() > 100 {
                        return invalid("each choice label must be 1-100 characters");
                    }
                    if o.description
                        .as_deref()
                        .map(|d| d.chars().count())
                        .unwrap_or(0)
                        > 200
                    {
                        return invalid("a choice description must be at most 200 characters");
                    }
                    &o.id
                }
            };
            if !ids.insert(id.as_str()) {
                return invalid(format!("duplicate choice id {id:?}"));
            }
        }
        Ok(())
    }

    fn validate_constraints(&self) -> Result<(), ActionValidationError> {
        let c = &self.constraints;
        let allowed: &[&str] = match self.input {
            HandoffInput::Text => &["max_length", "pattern", "multiline"],
            HandoffInput::Secret | HandoffInput::Credentials => &["max_length"],
            HandoffInput::Number => &["min", "max", "step", "unit"],
            HandoffInput::MultiChoice => &["min_selections", "max_selections"],
            _ => &[],
        };
        if let Some(bad) = c.set_names().into_iter().find(|n| !allowed.contains(n)) {
            return invalid(format!(
                "constraint {bad} does not apply to input \"{}\"",
                self.input.name()
            ));
        }
        if let Some(n) = c.max_length {
            if !(1..=MAX_HANDOFF_VALUE as u32).contains(&n) {
                return invalid(format!("max_length must be 1-{MAX_HANDOFF_VALUE}"));
            }
        }
        if let Some(p) = &c.pattern {
            compile_handoff_pattern(p)?;
        }
        for (name, v) in [("min", c.min), ("max", c.max), ("step", c.step)] {
            if v.is_some_and(|v| !v.is_finite()) {
                return invalid(format!("{name} must be a finite number"));
            }
        }
        if let (Some(min), Some(max)) = (c.min, c.max) {
            if min > max {
                return invalid("min must not be greater than max");
            }
        }
        if c.step.is_some_and(|s| s <= 0.0) {
            return invalid("step must be greater than 0");
        }
        if let Some(u) = &c.unit {
            if u.trim().is_empty() || u.chars().count() > 20 {
                return invalid("unit must be 1-20 characters");
            }
        }
        if self.input == HandoffInput::MultiChoice {
            let n = self.choices.len();
            let (min, max) = c.selection_bounds(n);
            if max < 1 || max > n {
                return invalid(format!("max_selections must be 1-{n}"));
            }
            if min > max {
                return invalid("min_selections must not be greater than max_selections");
            }
        }
        Ok(())
    }

    fn validate_confirm(&self) -> Result<(), ActionValidationError> {
        let set = self.confirm_label.is_some() || self.deny_label.is_some() || self.risk.is_some();
        if self.input != HandoffInput::Confirm {
            if set {
                return invalid(
                    "confirm_label, deny_label and risk are only allowed with input \"confirm\"",
                );
            }
            return Ok(());
        }
        for (name, l) in [
            ("confirm_label", &self.confirm_label),
            ("deny_label", &self.deny_label),
        ] {
            if let Some(l) = l {
                if l.trim().is_empty() || l.chars().count() > 40 {
                    return invalid(format!("{name} must be 1-40 characters"));
                }
            }
        }
        Ok(())
    }
}

/// The human's answer as visible to readers.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HandoffResponse {
    /// `completed`, or `cancelled` when the human declined. A `deny` on a
    /// `confirm` question is a completed answer.
    #[serde(default)]
    pub outcome: HandoffOutcome,
    /// The answer for `text`, `choice` (option id), `number` (canonical
    /// decimal string) and `confirm` (`approve` or `deny`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// The selected option ids for `multi_choice`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub values: Option<Vec<String>>,
    /// True for `secret` inputs (and the password of `credentials`): the
    /// value is never returned. Type it into
    /// the page with a `type_secret` action naming this handoff; the
    /// control plane consumes it once.
    #[serde(default)]
    pub value_withheld: bool,
    /// What the person chose for the question's `remember` option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remember: Option<bool>,
    /// Which channel answered (free-form label, e.g. "slack", "web-form").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    /// Who answered: `operator`, `service:<name>`, `token` (a response-token
    /// holder), or the `answered_by` an authenticated caller recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_at: Option<DateTime<Utc>>,
}

/// A handoff as reported by the API and in webhook payloads.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HandoffView {
    pub id: Uuid,
    pub session_id: Uuid,
    pub host_id: Uuid,
    /// Profile of the session's browser.
    #[serde(default = "default_profile")]
    pub profile: String,
    pub kind: HandoffKind,
    pub prompt: String,
    pub input: HandoffInput,
    /// Options for `choice` and `multi_choice`, always as objects.
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "de_choices"
    )]
    pub choices: Vec<HandoffChoice>,
    #[serde(default, skip_serializing_if = "HandoffConstraints::is_empty")]
    pub constraints: HandoffConstraints,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deny_label: Option<String>,
    /// Set for `confirm` (default `high`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk: Option<HandoffRisk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<HandoffPage>,
    pub status: HandoffStatus,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response: Option<HandoffResponse>,
    /// Web viewer of the host's browser, when the host has one: open it to
    /// solve a CAPTCHA or approve a passkey in the remote browser.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer_url: Option<String>,
    /// The site's "remember me" option offered with the question.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remember: Option<HandoffRemember>,
}

/// A validated answer to a handoff's question.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HandoffAnswer {
    pub value: Option<String>,
    pub values: Option<Vec<String>>,
}

/// Format a number answer canonically (`1.5`, `100`, `-0.25`).
fn canonical_number(v: f64) -> String {
    let v = if v == 0.0 { 0.0 } else { v };
    format!("{v}")
}

impl HandoffView {
    /// Check a completed answer against the question. Values are trimmed;
    /// a `number` comes back in canonical form.
    pub fn check_answer(
        &self,
        value: Option<String>,
        values: Option<Vec<String>>,
    ) -> Result<HandoffAnswer, ActionValidationError> {
        let value = value
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let values: Option<Vec<String>> =
            values.map(|vs| vs.into_iter().map(|v| v.trim().to_string()).collect());
        if self.input != HandoffInput::MultiChoice && values.as_ref().is_some_and(|v| !v.is_empty())
        {
            return invalid(format!(
                "values are only accepted for input \"multi_choice\"; send value for \"{}\"",
                self.input.name()
            ));
        }
        let c = &self.constraints;
        let need = |what: &str| ActionValidationError(format!("this handoff needs {what}"));
        let v = match self.input {
            HandoffInput::None | HandoffInput::Takeover => {
                if value.is_some() {
                    return invalid(format!(
                        "input \"{}\" takes no value: mark it done",
                        self.input.name()
                    ));
                }
                return Ok(HandoffAnswer::default());
            }
            HandoffInput::MultiChoice => {
                if value.is_some() {
                    return invalid("multi_choice is answered with values, not value");
                }
                let vs = values.unwrap_or_default();
                let mut seen = std::collections::HashSet::new();
                for v in &vs {
                    if !self.choices.iter().any(|c| &c.id == v) {
                        return invalid(format!("{v:?} is not one of the choices"));
                    }
                    if !seen.insert(v.as_str()) {
                        return invalid(format!("{v:?} is selected more than once"));
                    }
                }
                let (min, max) = c.selection_bounds(self.choices.len());
                if vs.len() < min || vs.len() > max {
                    return invalid(format!("select between {min} and {max} choices"));
                }
                return Ok(HandoffAnswer {
                    value: None,
                    values: Some(vs),
                });
            }
            HandoffInput::Text => {
                let v = value.ok_or_else(|| need("a value"))?;
                if v.chars().count() > c.text_max_length() {
                    return invalid(format!(
                        "value longer than {} characters",
                        c.text_max_length()
                    ));
                }
                if c.multiline == Some(false) && v.contains(['\n', '\r']) {
                    return invalid("value must be a single line");
                }
                if let Some(p) = &c.pattern {
                    if !compile_handoff_pattern(p)?.is_match(&v) {
                        return invalid("value does not match the required format");
                    }
                }
                v
            }
            HandoffInput::Credentials => {
                let v = value.ok_or_else(|| need("a username"))?;
                if v.chars().count() > c.text_max_length() {
                    return invalid(format!(
                        "username longer than {} characters",
                        c.text_max_length()
                    ));
                }
                if v.contains(['\n', '\r']) {
                    return invalid("username must be a single line");
                }
                v
            }
            HandoffInput::Secret => {
                let v = value.ok_or_else(|| need("a value"))?;
                if v.chars().count() > c.text_max_length() {
                    return invalid(format!(
                        "value longer than {} characters",
                        c.text_max_length()
                    ));
                }
                v
            }
            HandoffInput::Choice => {
                let v = value.ok_or_else(|| need("a choice"))?;
                if !self.choices.iter().any(|c| c.id == v) {
                    return invalid("value is not one of the choices");
                }
                v
            }
            HandoffInput::Number => {
                let raw = value.ok_or_else(|| need("a number"))?;
                let n: f64 = raw
                    .parse()
                    .ok()
                    .filter(|n: &f64| n.is_finite())
                    .ok_or_else(|| ActionValidationError("value must be a finite number".into()))?;
                if c.min.is_some_and(|m| n < m) || c.max.is_some_and(|m| n > m) {
                    return invalid(format!(
                        "value must be between {} and {}",
                        c.min.map(canonical_number).unwrap_or_else(|| "-inf".into()),
                        c.max.map(canonical_number).unwrap_or_else(|| "inf".into())
                    ));
                }
                if let Some(step) = c.step {
                    let k = (n - c.min.unwrap_or(0.0)) / step;
                    if (k - k.round()).abs() > 1e-9 * k.abs().max(1.0) {
                        return invalid(format!(
                            "value must be a multiple of {} (from {})",
                            canonical_number(step),
                            canonical_number(c.min.unwrap_or(0.0))
                        ));
                    }
                }
                canonical_number(n)
            }
            HandoffInput::Confirm => {
                let v = value.ok_or_else(|| need("approve or deny"))?;
                if v != "approve" && v != "deny" {
                    return invalid("value must be \"approve\" or \"deny\"");
                }
                v
            }
        };
        Ok(HandoffAnswer {
            value: Some(v),
            values: None,
        })
    }
}

/// Response to creating a handoff.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateHandoffResponse {
    pub handoff: HandoffView,
    /// Single-use token any channel can use to answer this handoff.
    pub response_token: String,
    /// Path of the respond endpoint (JSON POST, or GET for an HTML form
    /// with `?token=`).
    pub respond_path: String,
}

/// How the human resolved the handoff.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffOutcome {
    #[default]
    Completed,
    Cancelled,
}

/// `POST /v1/handoffs/{id}/respond`
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RespondHandoffRequest {
    #[serde(default)]
    pub outcome: HandoffOutcome,
    /// The answer for `text`, `secret`, `choice` (option id), `number`
    /// (decimal string) and `confirm` (`approve` or `deny`); the username
    /// for `credentials`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// The selected option ids for `multi_choice`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub values: Option<Vec<String>>,
    /// `credentials`: the password. Held and typed like a `secret` answer,
    /// never returned. Refused for any other input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    /// The person's choice for the question's `remember` option. Refused
    /// when the question offered none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remember: Option<bool>,
    /// The handoff's response token (alternatively sent as the
    /// `X-Hexactra-Response-Token` header). Not needed with the API token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_token: Option<String>,
    /// Label of the answering channel, for the record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    /// Who answered (e.g. `user:<id>`, at most 128 characters), recorded as
    /// the response's `by`. Honoured only with an operator or service
    /// token; ignored for response-token answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_by: Option<String>,
}

/// `POST /v1/handoffs/{id}/claim` (deprecated): the secret value, returned
/// once. Use a `type_secret` action instead, which never returns it.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClaimedHandoffValue {
    pub value: String,
}

// ------------------------------------------------------------------------
// Webhooks (epic #186)

/// Event types a webhook can subscribe to.
pub const WEBHOOK_EVENTS: &[&str] = &[
    "handoff.created",
    "handoff.resolved",
    "handoff.cancelled",
    "handoff.expired",
    "webhook.test",
];

/// True if `filter` (`*`, `handoff.*`, or an exact name) selects `event`.
pub fn webhook_filter_matches(filter: &str, event: &str) -> bool {
    filter == "*"
        || filter == event
        || filter
            .strip_suffix(".*")
            .map(|p| event.starts_with(p) && event[p.len()..].starts_with('.'))
            .unwrap_or(false)
}

/// `POST /v1/webhooks`
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CreateWebhookRequest {
    pub url: String,
    /// Event filters; defaults to `["handoff.*"]`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// A webhook endpoint (never includes the secret).
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookView {
    pub id: Uuid,
    pub url: String,
    pub events: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Response to creating a webhook: the signing secret is shown only here.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreatedWebhook {
    pub webhook: WebhookView,
    /// Standard Webhooks secret (`whsec_<base64>`).
    pub secret: String,
}

/// One delivery attempt.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookDelivery {
    pub event_id: String,
    pub event_type: String,
    pub attempt: u32,
    pub at: DateTime<Utc>,
    /// `succeeded`, `retrying` or `failed`.
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Error body returned by the `/v1` API.
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApiError {
    pub error: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn action_wire_format_is_tagged_snake_case() {
        let a: RemoteAction =
            serde_json::from_value(json!({"type": "type", "selector": "#q", "text": "hi"}))
                .unwrap();
        assert_eq!(
            a,
            RemoteAction::Type {
                selector: "#q".into(),
                text: "hi".into(),
                clear: false,
                submit: false,
                sensitive: false,
                expect_origin: None,
                tab_id: None
            }
        );
        let v = serde_json::to_value(RemoteAction::WaitFor {
            selector: "a".into(),
            timeout_ms: Some(5),
            tab_id: None,
        })
        .unwrap();
        assert_eq!(
            v,
            json!({"type": "wait_for", "selector": "a", "timeout_ms": 5})
        );
        assert_eq!(
            serde_json::to_value(RemoteAction::Tabs).unwrap(),
            json!({"type": "tabs"})
        );
    }

    #[test]
    fn unknown_action_is_rejected() {
        let r: Result<RemoteAction, _> =
            serde_json::from_value(json!({"type": "execute_script", "script": "1"}));
        assert!(r.is_err());
    }

    #[test]
    fn full_power_actions_round_trip() {
        // Wire shapes of the human-emulator actions (#366).
        for v in [
            json!({"type": "evaluate", "script": "document.title"}),
            json!({"type": "evaluate", "script": "await fetch('/x')", "await_promise": true, "tab_id": 3}),
            json!({"type": "click_at", "x": 10, "y": 20}),
            json!({"type": "click_at", "x": 10, "y": 20, "report": true}),
            json!({"type": "inspect", "x": 5, "y": 6}),
            json!({"type": "inspect", "x": 5, "y": 6, "tab_id": 2}),
            json!({"type": "click_at", "x": 10, "y": 20, "button": "right", "click_count": 2, "modifiers": ["ctrl", "shift"]}),
            json!({"type": "mouse", "op": "move", "x": 1, "y": 2}),
            json!({"type": "mouse", "op": "down", "x": 1, "y": 2, "button": "middle"}),
            json!({"type": "drag", "from_x": 1, "from_y": 2, "to_x": 30, "to_y": 40, "steps": 5}),
            json!({"type": "scroll_at", "x": 100, "y": 100, "dx": 0, "dy": 400}),
            json!({"type": "type_keys", "text": "hello"}),
            json!({"type": "key", "key": "a", "modifiers": ["ctrl"]}),
            json!({"type": "screenshot", "marks": true}),
            json!({"type": "screenshot", "mask": true}),
            json!({"type": "screenshot", "marks": true, "mask": true, "tab_id": 4}),
            json!({"type": "screenshot", "marks": true, "deep": true}),
            json!({"type": "desktop_screenshot"}),
            json!({"type": "desktop_click", "x": 5, "y": 6, "button": "right"}),
            json!({"type": "desktop_move", "x": 5, "y": 6}),
            json!({"type": "desktop_drag", "from_x": 1, "from_y": 2, "to_x": 3, "to_y": 4}),
            json!({"type": "desktop_type", "text": "/home/user/report.pdf"}),
            json!({"type": "desktop_key", "key": "ctrl+l"}),
            json!({"type": "desktop_scroll", "x": 5, "y": 6, "dy": -3}),
        ] {
            let a: RemoteAction =
                serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{v}: {e}"));
            assert_eq!(serde_json::to_value(&a).unwrap(), v);
            assert!(a.validate().is_ok(), "{v}");
            assert_eq!(a.kind(), v["type"].as_str().unwrap());
        }
        let plain: RemoteAction = serde_json::from_value(json!({"type": "screenshot"})).unwrap();
        assert_eq!(
            plain,
            RemoteAction::Screenshot {
                marks: false,
                deep: false,
                mask: false,
                tab_id: None
            }
        );
        assert_eq!(
            serde_json::to_value(&plain).unwrap(),
            json!({"type": "screenshot"})
        );
    }

    // #755: the run recording actions.
    #[test]
    fn record_actions_round_trip_and_validate() {
        let start: RemoteAction =
            serde_json::from_value(json!({"type": "record_start", "max_width": 1280})).unwrap();
        assert_eq!(
            start,
            RemoteAction::RecordStart {
                max_width: Some(1280),
                quality: None,
                tab_id: None
            }
        );
        assert_eq!(start.kind(), "record_start");
        assert!(start.validate().is_ok());
        assert!(!start.returns_artifact());
        for (v, kind) in [
            (
                json!({"type": "record_pull", "recording_id": "r-1"}),
                "record_pull",
            ),
            (
                json!({"type": "record_stop", "recording_id": "r-1"}),
                "record_stop",
            ),
        ] {
            let a: RemoteAction = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(a.kind(), kind);
            assert!(a.returns_artifact());
            assert!(a.is_recording_chunk());
            assert!(!a.returns_image());
            assert!(!a.is_desktop());
            assert_eq!(serde_json::to_value(&a).unwrap(), v);
        }
        let pause: RemoteAction = serde_json::from_value(
            json!({"type": "record_pause", "recording_id": "r-1", "paused": true}),
        )
        .unwrap();
        assert_eq!(pause.kind(), "record_pause");
        assert!(!pause.returns_artifact());
        assert!(RemoteAction::DesktopScreenshot.returns_artifact());
        for bad in [
            json!({"type": "record_start", "max_width": 100}),
            json!({"type": "record_start", "quality": 101}),
            json!({"type": "record_pull", "recording_id": ""}),
            json!({"type": "record_pull", "recording_id": "../etc"}),
            json!({"type": "record_stop", "recording_id": "x".repeat(65)}),
        ] {
            let a: RemoteAction = serde_json::from_value(bad.clone()).unwrap();
            assert!(a.validate().is_err(), "{bad}");
        }
    }

    // #1300: `live_frame` is a picture for the live view, behind a capability.
    #[test]
    fn live_frame_round_trips_is_a_picture_and_needs_a_capable_host() {
        let a: RemoteAction = serde_json::from_value(json!({"type": "live_frame"})).unwrap();
        assert_eq!(
            a,
            RemoteAction::LiveFrame {
                after: 0,
                wait_ms: None,
                max_width: None,
                quality: None,
                tab_id: None
            }
        );
        assert_eq!(a.kind(), "live_frame");
        assert!(a.validate().is_ok());
        assert!(a.is_live_frame());
        assert!(a.pictures_page());
        assert!(!a.returns_artifact(), "a live frame is never stored");
        assert_eq!(a.required_host_cap(), Some(HOST_CAP_LIVE_FRAME));
        let b: RemoteAction = serde_json::from_value(
            json!({"type": "live_frame", "after": 9, "wait_ms": 800, "max_width": 1920, "quality": 85}),
        )
        .unwrap();
        assert!(b.validate().is_ok());
        for bad in [
            json!({"type": "live_frame", "wait_ms": 50}),
            json!({"type": "live_frame", "wait_ms": 5000}),
            json!({"type": "live_frame", "max_width": 4000}),
            json!({"type": "live_frame", "quality": 5}),
        ] {
            let a: RemoteAction = serde_json::from_value(bad.clone()).unwrap();
            assert!(a.validate().is_err(), "{bad}");
        }
    }

    // #1145: `download_pull` is the host agent's, behind a capability.
    #[test]
    fn download_pull_round_trips_and_needs_a_capable_host() {
        let a: RemoteAction =
            serde_json::from_value(json!({"type": "download_pull", "download_id": 7})).unwrap();
        assert_eq!(a, RemoteAction::DownloadPull { download_id: 7 });
        assert_eq!(a.kind(), "download_pull");
        assert_eq!(a.download_pull_id(), Some(7));
        assert_eq!(a.required_host_cap(), Some(HOST_CAP_DOWNLOAD_PULL));
        assert_eq!(a.max_timeout_ms(), Some(MAX_DOWNLOAD_PULL_TIMEOUT_MS));
        assert!(a.validate().is_ok());
        // The extension answers the other download actions; not this one.
        assert!(!a.is_download());
        assert!(!a.is_desktop());
        assert_eq!(
            serde_json::to_value(&a).unwrap(),
            json!({"type": "download_pull", "download_id": 7})
        );
        let too_big: RemoteAction = serde_json::from_value(
            json!({"type": "download_pull", "download_id": crate::downloads::MAX_DOWNLOAD_ID + 1}),
        )
        .unwrap();
        assert!(too_big.validate().is_err());
        assert_eq!(RemoteAction::Tabs.download_pull_id(), None);
        // No path and no bytes can be named.
        assert!(serde_json::from_value::<RemoteAction>(
            json!({"type": "download_pull", "path": "/etc/passwd"})
        )
        .is_err());
    }

    // #1148: the page as a PDF, and the native Save dialog.
    #[test]
    fn print_pdf_and_the_save_dialog_actions_round_trip() {
        let a: RemoteAction = serde_json::from_value(json!({"type": "print_pdf"})).unwrap();
        assert_eq!(
            a,
            RemoteAction::PrintPdf {
                landscape: None,
                background: None,
                tab_id: None
            }
        );
        assert_eq!(a.kind(), "print_pdf");
        assert_eq!(
            serde_json::to_value(&a).unwrap(),
            json!({"type": "print_pdf"})
        );
        assert_eq!(a.required_host_cap(), Some(HOST_CAP_PRINT_PDF));
        assert!(a.validate().is_ok());
        // A picture of the page, like a screenshot; not a desktop action.
        assert!(a.pictures_page() && !a.is_desktop() && !a.returns_artifact());
        assert!(RemoteAction::DesktopScreenshot.pictures_page());
        assert!(!RemoteAction::Tabs.pictures_page());
        let a: RemoteAction = serde_json::from_value(
            json!({"type": "print_pdf", "landscape": true, "background": false, "tab_id": 4}),
        )
        .unwrap();
        assert_eq!(
            a,
            RemoteAction::PrintPdf {
                landscape: Some(true),
                background: Some(false),
                tab_id: Some(4)
            }
        );

        let a: RemoteAction =
            serde_json::from_value(json!({"type": "save_dialog_accept"})).unwrap();
        assert_eq!(a, RemoteAction::SaveDialogAccept {});
        assert_eq!(a.kind(), "save_dialog_accept");
        assert_eq!(
            serde_json::to_value(&a).unwrap(),
            json!({"type": "save_dialog_accept"})
        );
        assert_eq!(a.required_host_cap(), Some(HOST_CAP_SAVE_DIALOG));
        // The agent's own typed step: not one of the model's desktop
        // actions, which a session with allowed sites refuses.
        assert!(a.is_save_dialog() && !a.is_desktop() && !a.is_download());
        assert!(a.validate().is_ok());
        // No path and no name can be given: the action has no field, so
        // whatever a caller adds is dropped and the agent builds the path.
        for extra in [
            json!({"type": "save_dialog_accept", "path": "/etc/cron.d/x"}),
            json!({"type": "save_dialog_accept", "name": "../../x"}),
        ] {
            let a: RemoteAction = serde_json::from_value(extra).unwrap();
            assert_eq!(
                serde_json::to_value(&a).unwrap(),
                json!({"type": "save_dialog_accept"})
            );
        }

        let id = Uuid::new_v4();
        let a: RemoteAction =
            serde_json::from_value(json!({"type": "save_pull", "save_id": id})).unwrap();
        assert_eq!(a, RemoteAction::SavePull { save_id: id });
        assert_eq!(a.kind(), "save_pull");
        assert_eq!(a.required_host_cap(), Some(HOST_CAP_SAVE_DIALOG));
        assert_eq!(a.max_timeout_ms(), Some(MAX_DOWNLOAD_PULL_TIMEOUT_MS));
        assert!(a.is_save_dialog() && a.download_pull_id().is_none());
        for bad in [
            json!({"type": "save_pull", "save_id": "../x"}),
            json!({"type": "save_pull", "path": "/etc/passwd"}),
        ] {
            assert!(
                serde_json::from_value::<RemoteAction>(bad.clone()).is_err(),
                "{bad}"
            );
        }
    }

    // #1144: the four download actions.
    #[test]
    fn download_actions_round_trip_and_validate() {
        for (v, kind) in [
            (json!({"type": "downloads_poll"}), "downloads_poll"),
            (
                json!({"type": "downloads_poll", "since": 12}),
                "downloads_poll",
            ),
            (
                json!({"type": "download_url", "url": "https://example.com/a.pdf"}),
                "download_url",
            ),
            (
                json!({"type": "download_cancel", "download_id": 7}),
                "download_cancel",
            ),
            (
                json!({"type": "download_release", "download_id": 7}),
                "download_release",
            ),
        ] {
            let a: RemoteAction = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(a.kind(), kind);
            assert!(a.validate().is_ok(), "{v}");
            assert!(a.is_download());
            // Answered by the extension: not the desktop, not a provider, no artifact.
            assert!(!a.is_desktop() && !a.is_provider_action() && !a.returns_artifact());
            assert_eq!(serde_json::to_value(&a).unwrap(), v);
        }
        assert_eq!(
            serde_json::from_value::<RemoteAction>(json!({"type": "downloads_poll", "since": 3}))
                .unwrap(),
            RemoteAction::DownloadsPoll { since: Some(3) }
        );
        assert!(!RemoteAction::Tabs.is_download());
        for bad in [
            json!({"type": "download_url", "url": "file:///etc/passwd"}),
            json!({"type": "download_url", "url": "data:text/plain,hi"}),
            json!({"type": "download_url", "url": "blob:https://example.com/1"}),
            json!({"type": "download_url", "url": "javascript:alert(1)"}),
            json!({"type": "download_url", "url": "https://"}),
            json!({"type": "download_url", "url": "example.com/a.pdf"}),
            json!({"type": "download_cancel", "download_id": 2147483648u64}),
            json!({"type": "download_release", "download_id": u64::MAX}),
        ] {
            let a: RemoteAction = serde_json::from_value(bad.clone()).unwrap();
            assert!(a.validate().is_err(), "{bad}");
        }
        // A negative or missing id does not parse at all.
        for bad in [
            json!({"type": "download_cancel", "download_id": -1}),
            json!({"type": "download_cancel"}),
            json!({"type": "download_url"}),
        ] {
            assert!(serde_json::from_value::<RemoteAction>(bad).is_err());
        }
    }

    // #1144: version skew is typed.
    #[test]
    fn an_old_extensions_answer_becomes_the_typed_unsupported_error() {
        let e = unsupported_error("unsupported action download_url").unwrap();
        assert!(e.starts_with("unsupported: "), "{e}");
        assert!(e.contains("unsupported action download_url"), "{e}");
        // Only the action's own name is kept from the extension's words.
        let e = unsupported_error("unsupported action x<script> and more").unwrap();
        assert!(!e.contains("<script>") && !e.contains("and more"), "{e}");
        assert_eq!(unsupported_error("no tab with id 4"), None);
        assert_eq!(
            unsupported_error("DOWNLOAD_NOT_FOUND: no such download"),
            None
        );
    }

    // #1144: `downloads_started` on an operation.
    #[test]
    fn downloads_started_is_optional_on_a_result_and_a_view() {
        let plain: OperationResult = serde_json::from_value(json!({"ok": true})).unwrap();
        assert!(plain.downloads_started.is_empty());
        assert_eq!(serde_json::to_value(&plain).unwrap(), json!({"ok": true}));
        let with: OperationResult = serde_json::from_value(json!({
            "ok": true,
            "downloads_started": [{"download_id": 3, "name": "report.csv", "total_bytes": 19}, {"download_id": 4, "name": "x.bin"}],
        }))
        .unwrap();
        assert_eq!(with.downloads_started.len(), 2);
        assert_eq!(with.downloads_started[0].total_bytes, Some(19));
        assert_eq!(with.downloads_started[1].total_bytes, None);
    }

    // #539: a masked screenshot, its result, and the absence of both.
    #[test]
    fn masked_screenshot_round_trips() {
        let masked: RemoteAction =
            serde_json::from_value(json!({"type": "screenshot", "mask": true})).unwrap();
        assert_eq!(
            masked,
            RemoteAction::Screenshot {
                marks: false,
                deep: false,
                mask: true,
                tab_id: None
            }
        );
        assert!(masked.returns_image());
        let both = RemoteAction::Screenshot {
            marks: true,
            deep: false,
            mask: true,
            tab_id: Some(7),
        };
        let v = serde_json::to_value(&both).unwrap();
        assert_eq!(
            v,
            json!({"type": "screenshot", "marks": true, "mask": true, "tab_id": 7})
        );
        assert_eq!(serde_json::from_value::<RemoteAction>(v).unwrap(), both);
        // `mask: false` is the default and is not written.
        let off: RemoteAction =
            serde_json::from_value(json!({"type": "screenshot", "mask": false})).unwrap();
        assert_eq!(
            serde_json::to_value(&off).unwrap(),
            json!({"type": "screenshot"})
        );

        let with = json!({
            "mime": "image/jpeg",
            "artifact_id": "7f0c2a34-5f7e-4a7e-9a55-7f8d7f3e8b10",
            "size": 1234,
            "expires_at": "2026-11-18T10:00:00Z",
            "tab_id": 3,
            "url": "https://example.test/pay",
            "title": "Pay",
            "width": 1280,
            "height": 720,
            "masked": 4
        });
        let r: ScreenshotResult = serde_json::from_value(with.clone()).unwrap();
        assert_eq!(r.masked, Some(4));
        assert_eq!(serde_json::to_value(&r).unwrap(), with);

        let without = json!({"mime": "image/jpeg", "data": "AAAA", "width": 10, "height": 10});
        let r: ScreenshotResult = serde_json::from_value(without.clone()).unwrap();
        assert_eq!(r.masked, None);
        assert_eq!(serde_json::to_value(&r).unwrap(), without);

        let with_marks =
            json!({"mime": "image/jpeg", "data": "AAAA", "marks": [{"n": 1}], "masked": 0});
        let r: ScreenshotResult = serde_json::from_value(with_marks.clone()).unwrap();
        assert_eq!(r.masked, Some(0));
        assert_eq!(serde_json::to_value(&r).unwrap(), with_marks);

        // E55.1: the inspector marks' coverage counts are kept, and absent otherwise.
        let deep = json!({"mime": "image/jpeg", "data": "AAAA", "marks": [{"n": 1, "selector": "x-a >>> button", "shadow": true}], "coverage": {"marks": 1, "capped": false, "shadowRoots": 1, "frames": 0, "crossFrames": 0}});
        let r: ScreenshotResult = serde_json::from_value(deep.clone()).unwrap();
        assert_eq!(serde_json::to_value(&r).unwrap(), deep);
    }

    #[test]
    fn a_screenshot_without_deep_marks_serialises_as_before() {
        let plain = RemoteAction::Screenshot {
            marks: true,
            deep: false,
            mask: true,
            tab_id: None,
        };
        assert_eq!(
            serde_json::to_value(&plain).unwrap(),
            json!({"type": "screenshot", "marks": true, "mask": true})
        );
        let deep: RemoteAction =
            serde_json::from_value(json!({"type": "screenshot", "marks": true, "deep": true}))
                .unwrap();
        assert!(matches!(deep, RemoteAction::Screenshot { deep: true, .. }));
    }

    #[test]
    fn desktop_actions_are_flagged_for_the_host_agent() {
        assert!(RemoteAction::DesktopScreenshot.is_desktop());
        assert!(RemoteAction::DesktopKey {
            key: "Return".into()
        }
        .is_desktop());
        assert!(!RemoteAction::Tabs.is_desktop());
        assert!(RemoteAction::DesktopScreenshot.returns_image());
        assert!(RemoteAction::Screenshot {
            marks: true,
            deep: false,
            mask: false,
            tab_id: None
        }
        .returns_image());
        assert!(!RemoteAction::Tabs.returns_image());
    }

    #[test]
    fn full_power_validation_bounds() {
        let bad = [
            json!({"type": "evaluate", "script": "  "}),
            json!({"type": "evaluate", "script": "x".repeat(MAX_SCRIPT_LEN + 1)}),
            json!({"type": "click_at", "x": -1, "y": 0}),
            json!({"type": "inspect", "x": -1, "y": 0}),
            json!({"type": "click_at", "x": 0, "y": MAX_COORD + 1}),
            json!({"type": "click_at", "x": 0, "y": 0, "click_count": 0}),
            json!({"type": "click_at", "x": 0, "y": 0, "modifiers": ["hyper"]}),
            json!({"type": "drag", "from_x": 0, "from_y": 0, "to_x": 1, "to_y": 1, "steps": 0}),
            json!({"type": "scroll_at", "x": 0, "y": 0, "dy": MAX_COORD + 1}),
            json!({"type": "type_keys", "text": ""}),
            json!({"type": "key", "key": ""}),
            json!({"type": "key", "key": "a\nb"}),
            json!({"type": "desktop_key", "key": "x".repeat(MAX_KEY_LEN + 1)}),
            json!({"type": "desktop_scroll", "x": 1, "dy": 1}),
            json!({"type": "desktop_scroll", "dy": 1000}),
        ];
        for v in bad {
            let a: RemoteAction =
                serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{v}: {e}"));
            assert!(a.validate().is_err(), "{v} should be refused");
        }
    }

    #[test]
    fn navigation_policy() {
        // A human emulator opens whatever a person could type (#366).
        for ok in [
            "https://example.test/a",
            "http://localhost:8080",
            "about:blank",
            "file:///tmp/report.pdf",
            "chrome://settings",
            "data:text/html,hi",
            "chrome-extension://abc/x.html",
            "ftp://example.test",
        ] {
            assert!(check_navigable_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "javascript:alert(1)",
            "  JavaScript:alert(1)",
            "https://",
            "no-scheme",
            "1abc:x",
        ] {
            assert!(check_navigable_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn validation_bounds() {
        assert!(RemoteAction::Click {
            selector: " ".into(),
            tab_id: None
        }
        .validate()
        .is_err());
        assert!(RemoteAction::WaitFor {
            selector: "a".into(),
            timeout_ms: Some(MAX_WAIT_MS + 1),
            tab_id: None
        }
        .validate()
        .is_err());
        assert!(RemoteAction::Press {
            key: "Enter".into(),
            selector: None,
            tab_id: None
        }
        .validate()
        .is_ok());
    }

    #[test]
    fn type_secret_wire_format() {
        let id = Uuid::new_v4();
        let a: RemoteAction = serde_json::from_value(
            json!({"type": "type_secret", "handoff_id": id, "selector": "#otp", "submit": true}),
        )
        .unwrap();
        assert_eq!(
            a,
            RemoteAction::TypeSecret {
                handoff_id: id,
                selector: "#otp".into(),
                clear: false,
                submit: true,
                tab_id: None
            }
        );
        assert!(a.validate().is_ok());
        let empty = RemoteAction::TypeSecret {
            handoff_id: id,
            selector: " ".into(),
            clear: false,
            submit: false,
            tab_id: None,
        };
        assert!(empty.validate().is_err());
        // `sensitive` is omitted unless set.
        let t: RemoteAction =
            serde_json::from_value(json!({"type": "type", "selector": "#p", "text": "x"})).unwrap();
        assert!(serde_json::to_value(&t).unwrap().get("sensitive").is_none());
    }

    #[test]
    fn provider_actions_round_trip() {
        let cases = [
            (
                json!({"type": "secrets_lookup"}),
                RemoteAction::SecretsLookup {
                    kind: ItemKind::Login,
                    provider: None,
                    run_id: None,
                    client_label: None,
                    tab_id: None,
                },
                "secrets_lookup",
            ),
            (
                json!({"type": "secrets_lookup", "kind": "card", "provider": "vault", "run_id": "r1", "client_label": "Console", "tab_id": 4}),
                RemoteAction::SecretsLookup {
                    kind: ItemKind::Card,
                    provider: Some("vault".into()),
                    run_id: Some("r1".into()),
                    client_label: Some("Console".into()),
                    tab_id: Some(4),
                },
                "secrets_lookup",
            ),
            (
                json!({"type": "type_from_provider", "item_id": "i1", "field": "password", "selector": "#pw", "purpose": "password_change", "clear": true, "submit": true}),
                RemoteAction::TypeFromProvider {
                    item_id: "i1".into(),
                    field: SecretField::Password,
                    selector: Some("#pw".into()),
                    point: None,
                    purpose: SecretPurpose::PasswordChange,
                    clear: true,
                    submit: true,
                    provider: None,
                    run_id: None,
                    client_label: None,
                    tab_id: None,
                },
                "type_from_provider",
            ),
            (
                json!({"type": "type_from_provider", "item_id": "i1", "field": "username", "point": {"x": 3, "y": 4}}),
                RemoteAction::TypeFromProvider {
                    item_id: "i1".into(),
                    field: SecretField::Username,
                    selector: None,
                    point: Some(ViewportPoint { x: 3, y: 4 }),
                    purpose: SecretPurpose::Login,
                    clear: false,
                    submit: false,
                    provider: None,
                    run_id: None,
                    client_label: None,
                    tab_id: None,
                },
                "type_from_provider",
            ),
            (
                json!({"type": "type_code_from_provider", "item_id": "i1", "selector": "#otp", "submit": true}),
                RemoteAction::TypeCodeFromProvider {
                    item_id: "i1".into(),
                    selector: Some("#otp".into()),
                    point: None,
                    clear: false,
                    submit: true,
                    provider: None,
                    run_id: None,
                    client_label: None,
                    tab_id: None,
                },
                "type_code_from_provider",
            ),
            (
                json!({"type": "select_from_provider", "item_id": "i1", "field": "date_of_birth", "selector": "#dob-month", "part": "month"}),
                RemoteAction::SelectFromProvider {
                    item_id: "i1".into(),
                    field: SecretField::DateOfBirth,
                    selector: "#dob-month".into(),
                    part: Some(SelectPart::Month),
                    provider: None,
                    run_id: None,
                    client_label: None,
                    tab_id: None,
                },
                "select_from_provider",
            ),
            (
                json!({"type": "type_card_field", "item_id": "c1", "field": "expiry", "point": {"x": 10, "y": 20}, "amount": "42.50", "currency": "USD"}),
                RemoteAction::TypeCardField {
                    item_id: "c1".into(),
                    field: CardField::Expiry,
                    selector: None,
                    point: Some(ViewportPoint { x: 10, y: 20 }),
                    amount: "42.50".into(),
                    currency: "USD".into(),
                    clear: false,
                    provider: None,
                    run_id: None,
                    client_label: None,
                    tab_id: None,
                },
                "type_card_field",
            ),
        ];
        for (wire, action, kind) in cases {
            let parsed: RemoteAction = serde_json::from_value(wire.clone()).unwrap();
            assert_eq!(parsed, action);
            assert_eq!(parsed.kind(), kind);
            assert!(parsed.is_provider_action());
            assert!(parsed.validate().is_ok(), "{wire}");
            // Serialising and reading it back is lossless, and defaults stay off the wire.
            let back: RemoteAction =
                serde_json::from_value(serde_json::to_value(&parsed).unwrap()).unwrap();
            assert_eq!(back, parsed);
        }
        assert!(!RemoteAction::Tabs.is_provider_action());
    }

    #[test]
    fn provider_actions_are_validated() {
        let bad = [
            // No target, and two targets.
            json!({"type": "type_from_provider", "item_id": "i", "field": "password"}),
            json!({"type": "type_from_provider", "item_id": "i", "field": "password", "selector": "#a", "point": {"x": 1, "y": 1}}),
            json!({"type": "type_code_from_provider", "item_id": "i"}),
            // Bad item id, provider id and run id.
            json!({"type": "type_from_provider", "item_id": " ", "field": "password", "selector": "#a"}),
            json!({"type": "type_from_provider", "item_id": "i", "field": "password", "selector": "#a", "provider": "Vault!"}),
            json!({"type": "secrets_lookup", "run_id": "a\nb"}),
            // A point outside the viewport bounds.
            json!({"type": "type_from_provider", "item_id": "i", "field": "password", "point": {"x": -1, "y": 1}}),
            // A part only makes sense for a date of birth; a select needs a selector.
            json!({"type": "select_from_provider", "item_id": "i", "field": "country", "selector": "#c", "part": "day"}),
            json!({"type": "select_from_provider", "item_id": "i", "field": "country", "selector": ""}),
            // A card field needs a valid amount, a currency and exactly one target.
            json!({"type": "type_card_field", "item_id": "c", "field": "number", "selector": "#n", "amount": "0", "currency": "USD"}),
            json!({"type": "type_card_field", "item_id": "c", "field": "number", "selector": "#n", "amount": "12.345", "currency": "USD"}),
            json!({"type": "type_card_field", "item_id": "c", "field": "number", "selector": "#n", "amount": "-5", "currency": "USD"}),
            json!({"type": "type_card_field", "item_id": "c", "field": "number", "selector": "#n", "amount": "1e3", "currency": "USD"}),
            json!({"type": "type_card_field", "item_id": "c", "field": "number", "selector": "#n", "amount": "10000000.01", "currency": "USD"}),
            json!({"type": "type_card_field", "item_id": "c", "field": "number", "selector": "#n", "amount": "5", "currency": "usd"}),
            json!({"type": "type_card_field", "item_id": "c", "field": "number", "amount": "5", "currency": "USD"}),
            json!({"type": "type_card_field", "item_id": "c", "field": "number", "selector": "#n", "point": {"x": 1, "y": 1}, "amount": "5", "currency": "USD"}),
        ];
        for wire in bad {
            let a: RemoteAction = serde_json::from_value(wire.clone()).unwrap();
            assert!(a.validate().is_err(), "{wire}");
        }
        // An unknown field or purpose is not an action at all.
        assert!(serde_json::from_value::<RemoteAction>(
            json!({"type": "type_from_provider", "item_id": "i", "field": "nope", "selector": "#a"})
        )
        .is_err());
        assert!(serde_json::from_value::<RemoteAction>(
            json!({"type": "type_from_provider", "item_id": "i", "field": "password", "selector": "#a", "purpose": "nope"})
        )
        .is_err());
    }

    #[test]
    fn provider_results_and_registrations_round_trip() {
        let item = ItemSummary {
            id: "i1".into(),
            name: "Shop login".into(),
            username: Some("person-a@example.test".into()),
            origins: vec!["https://app.example.test".into()],
            match_kind: MatchKind::Exact,
            has_code: true,
            updated_at: Some(Utc::now()),
            fields: Vec::new(),
            card: None,
        };
        // A login has no `fields` on the wire; an identity item lists labels and flags only.
        assert!(serde_json::to_value(&item).unwrap().get("fields").is_none());
        let identity = ItemSummary {
            fields: vec![FieldSummary {
                key: SecretField::DateOfBirth,
                label: "Date of birth".into(),
                sensitive: true,
                usable_here: false,
            }],
            ..item.clone()
        };
        let wire = serde_json::to_value(&identity).unwrap();
        assert_eq!(
            wire["fields"][0],
            json!({"key": "date_of_birth", "label": "Date of birth", "sensitive": true, "usable_here": false})
        );
        assert_eq!(
            serde_json::from_value::<ItemSummary>(wire).unwrap(),
            identity
        );
        // A card item lists its brand, last four, expiry and grant; nothing else.
        let card = ItemSummary {
            card: Some(CardSummary {
                brand: Some("visa".into()),
                last4: Some("4242".into()),
                exp_month: Some("09".into()),
                exp_year: Some("2031".into()),
                grant: Some(CardGrantSummary {
                    max_amount: "500.00".into(),
                    currency: "USD".into(),
                    includes_security_code: false,
                    expires_at: None,
                }),
            }),
            ..item.clone()
        };
        let wire = serde_json::to_value(&card).unwrap();
        assert_eq!(wire["card"]["last4"], "4242");
        assert_eq!(wire["card"]["grant"]["max_amount"], "500.00");
        assert!(wire["card"]["grant"].get("expires_at").is_none());
        assert_eq!(serde_json::from_value::<ItemSummary>(wire).unwrap(), card);
        assert!(serde_json::to_value(&item).unwrap().get("card").is_none());
        assert!(
            SecretField::CardNumber.requires_https() && SecretField::SecurityCode.requires_https()
        );
        assert!(SecretField::IdNumber.requires_https());
        assert!(!SecretField::City.requires_https());
        let r = SecretsLookupResult {
            origin: "https://app.example.test".into(),
            provider: "test".into(),
            items: vec![item],
        };
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["items"][0]["match_kind"], "exact");
        assert_eq!(serde_json::from_value::<SecretsLookupResult>(v).unwrap(), r);
        let t = ProviderTypedResult {
            typed: true,
            expires_at: None,
            method: None,
            os_fallback: None,
        };
        assert_eq!(serde_json::to_value(&t).unwrap(), json!({"typed": true}));
        assert_eq!(
            serde_json::from_value::<ProviderTypedResult>(json!({"typed": true})).unwrap(),
            t
        );

        let reg: RegisterSecretsProviderRequest = serde_json::from_value(json!({
            "kind": "vault", "base_url": "https://vault.example.test", "access_token": "tok-canary", "expires_at": "2030-01-01T00:00:00Z"
        }))
        .unwrap();
        assert_eq!(reg.kind, SecretsProviderKind::Vault);
        // A registration never prints its token.
        assert!(!format!("{reg:?}").contains("tok-canary"));
        let again: RegisterSecretsProviderRequest =
            serde_json::from_value(serde_json::to_value(&reg).unwrap()).unwrap();
        assert_eq!(again, reg);
        let view = SecretsProviderView {
            owner_id: "user-a".into(),
            provider: "vault".into(),
            kind: SecretsProviderKind::Vault,
            base_url: Some("https://vault.example.test".into()),
            registered_at: Utc::now(),
            expires_at: None,
        };
        assert!(!serde_json::to_string(&view).unwrap().contains("token"));
        assert_eq!(
            serde_json::from_value::<SecretsProviderView>(serde_json::to_value(&view).unwrap())
                .unwrap(),
            view
        );
    }

    #[test]
    fn session_owner_and_sensitive_keys_are_optional_on_the_wire() {
        let req: CreateSessionRequest = serde_json::from_value(json!({})).unwrap();
        assert_eq!(req.owner_id, None);
        assert!(serde_json::to_value(&req)
            .unwrap()
            .get("owner_id")
            .is_none());
        let req: CreateSessionRequest =
            serde_json::from_value(json!({"owner_id": "user-a"})).unwrap();
        assert_eq!(req.owner_id.as_deref(), Some("user-a"));
        let k: RemoteAction =
            serde_json::from_value(json!({"type": "type_keys", "text": "x"})).unwrap();
        assert!(serde_json::to_value(&k).unwrap().get("sensitive").is_none());
        let k: RemoteAction =
            serde_json::from_value(json!({"type": "type_keys", "text": "x", "sensitive": true}))
                .unwrap();
        assert!(matches!(
            k,
            RemoteAction::TypeKeys {
                sensitive: true,
                ..
            }
        ));
    }

    #[test]
    fn expect_origin_is_optional_on_the_wire_and_is_an_origin() {
        // Absent in, absent out: an action from an older client is unchanged.
        let t: RemoteAction =
            serde_json::from_value(json!({"type": "type", "selector": "#p", "text": "x"})).unwrap();
        assert!(serde_json::to_value(&t)
            .unwrap()
            .get("expect_origin")
            .is_none());
        let k: RemoteAction = serde_json::from_value(
            json!({"type": "type_keys", "text": "x", "expect_origin": "https://app.example.test"}),
        )
        .unwrap();
        assert!(matches!(
            &k,
            RemoteAction::TypeKeys { expect_origin: Some(o), .. } if o == "https://app.example.test"
        ));
        assert!(k.validate().is_ok());
        assert_eq!(
            serde_json::to_value(&k).unwrap()["expect_origin"],
            "https://app.example.test"
        );
        // An origin, not a URL: no path, query, userinfo or other scheme.
        for bad in [
            "https://app.example.test/signin",
            "https://app.example.test?x=1",
            "https://user@app.example.test",
            "ftp://app.example.test",
            "https://",
            "app.example.test",
        ] {
            let a = RemoteAction::Type {
                selector: "#p".into(),
                text: "x".into(),
                clear: false,
                submit: false,
                sensitive: true,
                expect_origin: Some(bad.into()),
                tab_id: None,
            };
            assert!(a.validate().is_err(), "{bad}");
        }
        for ok in ["https://app.example.test", "http://localhost:8080"] {
            let a = RemoteAction::Type {
                selector: "#p".into(),
                text: "x".into(),
                clear: false,
                submit: false,
                sensitive: true,
                expect_origin: Some(ok.into()),
                tab_id: None,
            };
            assert!(a.validate().is_ok(), "{ok}");
        }
    }

    #[test]
    fn kind_never_contains_content() {
        let a = RemoteAction::Type {
            selector: "#password".into(),
            text: "secret".into(),
            clear: true,
            submit: false,
            sensitive: true,
            expect_origin: None,
            tab_id: None,
        };
        assert_eq!(a.kind(), "type");
        let a = RemoteAction::TypeSecret {
            handoff_id: Uuid::nil(),
            selector: "#otp".into(),
            clear: false,
            submit: true,
            tab_id: None,
        };
        assert_eq!(a.kind(), "type_secret");
    }

    #[test]
    fn profile_names() {
        for ok in ["default", "travel", "work-2", "a_b", "9lives"] {
            assert!(valid_profile_name(ok), "{ok}");
        }
        for bad in [
            "",
            "Travel",
            "-x",
            "_x",
            "a/b",
            "..",
            "a b",
            &"x".repeat(33),
        ] {
            assert!(!valid_profile_name(bad), "{bad}");
        }
        let s: SessionView = serde_json::from_value(json!({
            "id": Uuid::nil(), "host_id": Uuid::nil(), "status": "active",
            "created_at": "2026-01-01T00:00:00Z"
        }))
        .unwrap();
        assert_eq!(s.profile, "default");
    }

    #[test]
    fn webhook_filters() {
        assert!(webhook_filter_matches("*", "handoff.created"));
        assert!(webhook_filter_matches("handoff.*", "handoff.expired"));
        assert!(webhook_filter_matches("handoff.created", "handoff.created"));
        assert!(!webhook_filter_matches(
            "handoff.created",
            "handoff.resolved"
        ));
        assert!(!webhook_filter_matches("hand.*", "handoff.created"));
        assert!(!webhook_filter_matches("handoff.*", "webhook.test"));
    }

    #[test]
    fn handoff_request_validation() {
        let base = CreateHandoffRequest::new(
            HandoffKind::Code,
            "Enter the code sent to your phone",
            HandoffInput::Secret,
        );
        assert!(base.validate().is_ok());
        let mut r = base.clone();
        r.prompt = " ".into();
        assert!(r.validate().is_err());
        let mut r = base.clone();
        r.input = HandoffInput::Choice;
        assert!(r.validate().is_err());
        r.choices = vec!["Approve".into(), "Reject".into()];
        assert!(r.validate().is_ok());
        let mut r = base.clone();
        r.choices = vec!["x".into()];
        assert!(r.validate().is_err());
        let mut r = base;
        r.timeout_ms = Some(1);
        assert!(r.validate().is_err());
        let v: CreateHandoffRequest =
            serde_json::from_value(json!({"kind": "captcha", "prompt": "Solve it"})).unwrap();
        assert_eq!(v.input, HandoffInput::None);
    }

    // E37.4b: `offer_save` keeps a sign-in's password for the provider, only for a sign-in.
    #[test]
    fn offer_save_is_for_a_sign_in_only_and_is_off_on_the_wire_by_default() {
        let mut r = q(HandoffInput::Credentials);
        assert!(!r.offer_save);
        assert!(serde_json::to_value(&r)
            .unwrap()
            .get("offer_save")
            .is_none());
        r.offer_save = true;
        assert!(r.validate().is_ok());
        assert_eq!(serde_json::to_value(&r).unwrap()["offer_save"], json!(true));
        let again = parse(
            json!({"kind": "login", "prompt": "Sign in", "input": "credentials", "offer_save": true}),
        );
        assert!(again.offer_save && again.validate().is_ok());
        for input in [HandoffInput::Secret, HandoffInput::Text, HandoffInput::None] {
            let mut r = q(input);
            r.offer_save = true;
            assert!(err(&r).contains("offer_save"), "{input:?}");
        }
        // Older clients never send it.
        assert!(
            !parse(json!({"kind": "login", "prompt": "Sign in", "input": "credentials"}))
                .offer_save
        );
    }

    #[test]
    fn a_save_login_request_is_bounded() {
        let ok = SaveLoginRequest {
            handoff_id: Uuid::new_v4(),
            name: "Example sign-in".into(),
            origin: "https://signin.example.test".into(),
            run_id: None,
            client_label: None,
        };
        assert!(ok.validate().is_ok());
        let bad = |f: &dyn Fn(&mut SaveLoginRequest)| {
            let mut r = ok.clone();
            f(&mut r);
            r.validate().is_err()
        };
        assert!(bad(&|r| r.name = "   ".into()));
        assert!(bad(&|r| r.name = "x".repeat(MAX_SAVE_LOGIN_NAME + 1)));
        assert!(bad(&|r| r.name = "two\nlines".into()));
        assert!(bad(&|r| r.origin = "".into()));
        assert_eq!(SecretPurpose::SaveLogin.as_str(), "save_login");
        assert_eq!(
            serde_json::to_value(SecretPurpose::SaveLogin).unwrap(),
            json!("save_login")
        );
    }

    fn q(input: HandoffInput) -> CreateHandoffRequest {
        CreateHandoffRequest::new(HandoffKind::Other, "Question?", input)
    }

    fn parse(v: Value) -> CreateHandoffRequest {
        serde_json::from_value(v).unwrap()
    }

    fn err(r: &CreateHandoffRequest) -> String {
        r.validate().unwrap_err().0
    }

    #[test]
    fn handoff_choices_accept_strings_and_objects() {
        let r = parse(json!({
            "kind": "other", "prompt": "Pick", "input": "choice",
            "choices": ["Yes, continue", {"id": "no", "label": "No", "description": "Stop here"}]
        }));
        assert!(r.validate().is_ok());
        let c: Vec<HandoffChoice> = r.choices.iter().map(|c| c.to_choice()).collect();
        assert_eq!(c[0].id, "Yes, continue");
        assert_eq!(c[0].label, "Yes, continue");
        assert_eq!(c[1].id, "no");
        assert_eq!(c[1].description.as_deref(), Some("Stop here"));
        // Returned as objects.
        let out = serde_json::to_value(&c[0]).unwrap();
        assert_eq!(
            out,
            json!({"id": "Yes, continue", "label": "Yes, continue"})
        );

        let mut r = q(HandoffInput::Choice);
        let opt = |id: &str, label: &str| HandoffChoice {
            id: id.into(),
            label: label.into(),
            description: None,
        };
        for bad in ["", "has space", "a,b", &"x".repeat(65)] {
            r.choices = vec![opt(bad, "Label").into()];
            assert!(err(&r).contains("must match"), "{bad:?}");
        }
        r.choices = vec![opt("a", "").into()];
        assert!(r.validate().is_err());
        r.choices = vec![opt("a", &"l".repeat(101)).into()];
        assert!(r.validate().is_err());
        r.choices = vec![HandoffChoice {
            description: Some("d".repeat(201)),
            ..opt("a", "A")
        }
        .into()];
        assert!(r.validate().is_err());
        // Duplicate ids, across both forms.
        r.choices = vec![opt("a", "A").into(), "a".into()];
        assert!(err(&r).contains("duplicate"));
        r.choices = vec!["".into()];
        assert!(r.validate().is_err());
        r.choices = (0..11).map(|i| format!("c{i}").into()).collect();
        assert!(r.validate().is_err());
        // Choices on other inputs.
        let mut r = q(HandoffInput::Text);
        r.choices = vec!["a".into()];
        assert!(err(&r).contains("only allowed"));
    }

    #[test]
    fn handoff_constraints_apply_only_to_their_inputs() {
        let with = |input, c: Value| {
            let mut v = json!({"kind": "other", "prompt": "Q", "input": input, "constraints": c});
            if input == "multi_choice" || input == "choice" {
                v["choices"] = json!(["a", "b", "c"]);
            }
            serde_json::from_value::<CreateHandoffRequest>(v).unwrap()
        };
        for (input, c) in [
            (
                "text",
                json!({"max_length": 10, "pattern": "[0-9]+", "multiline": false}),
            ),
            ("secret", json!({"max_length": 8})),
            (
                "number",
                json!({"min": 0, "max": 10, "step": 0.5, "unit": "kg"}),
            ),
            (
                "multi_choice",
                json!({"min_selections": 0, "max_selections": 2}),
            ),
        ] {
            assert!(with(input, c.clone()).validate().is_ok(), "{input} {c}");
        }
        for (input, c) in [
            ("text", json!({"min": 1})),
            ("secret", json!({"pattern": "x"})),
            ("number", json!({"max_length": 3})),
            ("choice", json!({"min_selections": 1})),
            ("none", json!({"multiline": true})),
            ("confirm", json!({"unit": "x"})),
            ("takeover", json!({"max_length": 1})),
        ] {
            let e = err(&with(input, c.clone()));
            assert!(e.contains("does not apply"), "{input} {c}: {e}");
        }
        // Unknown constraint names are rejected at parse time.
        assert!(serde_json::from_value::<CreateHandoffRequest>(json!({
            "kind": "other", "prompt": "Q", "input": "text", "constraints": {"maxLength": 3}
        }))
        .is_err());
        // Bounds of the constraints themselves.
        for c in [
            json!({"max_length": 0}),
            json!({"max_length": 4097}),
            json!({"pattern": "("}),
            json!({"pattern": ""}),
            json!({"pattern": "a".repeat(201)}),
        ] {
            assert!(with("text", c.clone()).validate().is_err(), "{c}");
        }
        for c in [
            json!({"min": 5, "max": 1}),
            json!({"step": 0}),
            json!({"step": -1}),
            json!({"unit": ""}),
            json!({"unit": "u".repeat(21)}),
        ] {
            assert!(with("number", c.clone()).validate().is_err(), "{c}");
        }
        for c in [
            json!({"max_selections": 4}),
            json!({"max_selections": 0}),
            json!({"min_selections": 3, "max_selections": 2}),
            json!({"min_selections": 4}),
        ] {
            assert!(with("multi_choice", c.clone()).validate().is_err(), "{c}");
        }
    }

    #[test]
    fn handoff_confirm_fields() {
        let mut r = q(HandoffInput::Confirm);
        assert!(r.validate().is_ok());
        r.confirm_label = Some("Pay now".into());
        r.deny_label = Some("Don't pay".into());
        r.risk = Some(HandoffRisk::Low);
        assert!(r.validate().is_ok());
        r.confirm_label = Some("x".repeat(41));
        assert!(r.validate().is_err());
        r.confirm_label = Some(" ".into());
        assert!(r.validate().is_err());
        let mut r = q(HandoffInput::Text);
        r.risk = Some(HandoffRisk::High);
        assert!(err(&r).contains("only allowed"));
        let mut r = q(HandoffInput::Choice);
        r.choices = vec!["a".into()];
        r.deny_label = Some("No".into());
        assert!(r.validate().is_err());
    }

    /// A view of a validated request, as the control plane builds it.
    fn view(r: CreateHandoffRequest) -> HandoffView {
        r.validate().unwrap();
        serde_json::from_value(json!({
            "id": Uuid::nil(), "session_id": Uuid::nil(), "host_id": Uuid::nil(),
            "kind": r.kind, "prompt": r.prompt, "input": r.input,
            "choices": r.choices, "constraints": r.constraints,
            "status": "pending",
            "created_at": "2026-01-01T00:00:00Z", "expires_at": "2026-01-01T00:10:00Z"
        }))
        .unwrap()
    }

    fn ans(v: &HandoffView, value: &str) -> Result<HandoffAnswer, ActionValidationError> {
        v.check_answer(Some(value.into()), None)
    }

    fn pick(v: &HandoffView, values: &[&str]) -> Result<HandoffAnswer, ActionValidationError> {
        v.check_answer(None, Some(values.iter().map(|s| s.to_string()).collect()))
    }

    #[test]
    fn handoff_answers_text() {
        let mut r = q(HandoffInput::Text);
        r.constraints.max_length = Some(7);
        r.constraints.pattern = Some("[0-9]{3}-?[0-9]{3}".into());
        r.constraints.multiline = Some(false);
        let v = view(r);
        assert_eq!(
            ans(&v, " 123-456 ").unwrap().value.as_deref(),
            Some("123-456")
        );
        assert!(ans(&v, "123456").is_ok());
        // Full match: a matching substring is not enough.
        assert!(ans(&v, "x123456").is_err());
        assert!(ans(&v, "1234567").is_err());
        assert!(v.check_answer(None, None).is_err());
        assert!(v.check_answer(Some("  ".into()), None).is_err());
        assert!(pick(&v, &["123456"]).is_err());

        let mut r = q(HandoffInput::Text);
        r.constraints.multiline = Some(false);
        assert!(ans(&view(r), "a\nb").is_err());
        let mut r = q(HandoffInput::Text);
        r.constraints.multiline = Some(true);
        assert!(ans(&view(r), "a\nb").is_ok());
        // Default: newlines allowed, 4096 characters.
        let v = view(q(HandoffInput::Text));
        assert!(ans(&v, "a\nb").is_ok());
        assert!(ans(&v, &"é".repeat(4096)).is_ok());
        assert!(ans(&v, &"é".repeat(4097)).is_err());
    }

    #[test]
    fn handoff_answers_secret_choice_confirm_and_valueless() {
        let mut r = q(HandoffInput::Secret);
        r.constraints.max_length = Some(6);
        let v = view(r);
        assert_eq!(ans(&v, "123456").unwrap().value.as_deref(), Some("123456"));
        assert!(ans(&v, "1234567").is_err());

        let mut r = q(HandoffInput::Choice);
        r.choices = vec![
            "Yes, continue".into(),
            HandoffChoice {
                id: "no".into(),
                label: "No".into(),
                description: None,
            }
            .into(),
        ];
        let v = view(r);
        assert!(ans(&v, "Yes, continue").is_ok());
        assert!(ans(&v, "no").is_ok());
        assert!(ans(&v, "No").is_err(), "labels are not ids");
        assert!(ans(&v, "maybe").is_err());

        let v = view(q(HandoffInput::Confirm));
        assert_eq!(
            ans(&v, "approve").unwrap().value.as_deref(),
            Some("approve")
        );
        assert_eq!(ans(&v, "deny").unwrap().value.as_deref(), Some("deny"));
        assert!(ans(&v, "yes").is_err());
        assert!(v.check_answer(None, None).is_err());

        for input in [HandoffInput::None, HandoffInput::Takeover] {
            let v = view(q(input));
            assert_eq!(
                v.check_answer(None, None).unwrap(),
                HandoffAnswer::default()
            );
            assert_eq!(
                v.check_answer(Some(" ".into()), Some(vec![])).unwrap(),
                HandoffAnswer::default()
            );
            assert!(ans(&v, "x").unwrap_err().0.contains("takes no value"));
            assert!(pick(&v, &["x"]).is_err());
        }
    }

    #[test]
    fn handoff_answers_number() {
        let mut r = q(HandoffInput::Number);
        r.constraints.min = Some(1.0);
        r.constraints.max = Some(10.0);
        r.constraints.step = Some(0.1);
        let v = view(r);
        assert_eq!(ans(&v, "1.3").unwrap().value.as_deref(), Some("1.3"));
        assert_eq!(ans(&v, "02.50").unwrap().value.as_deref(), Some("2.5"));
        assert_eq!(ans(&v, "1e1").unwrap().value.as_deref(), Some("10"));
        assert!(ans(&v, "1.25").unwrap_err().0.contains("multiple"));
        assert!(ans(&v, "0.9").unwrap_err().0.contains("between"));
        assert!(ans(&v, "10.1").is_err());
        for bad in ["abc", "NaN", "inf", "-inf", "1e999", "1,5"] {
            assert!(ans(&v, bad).is_err(), "{bad}");
        }
        // Step counted from 0 without min.
        let mut r = q(HandoffInput::Number);
        r.constraints.step = Some(5.0);
        let v = view(r);
        assert_eq!(ans(&v, "-15").unwrap().value.as_deref(), Some("-15"));
        assert_eq!(ans(&v, "-0").unwrap().value.as_deref(), Some("0"));
        assert!(ans(&v, "7").is_err());
    }

    #[test]
    fn handoff_answers_multi_choice() {
        let mut r = q(HandoffInput::MultiChoice);
        r.choices = vec!["a".into(), "b".into(), "c".into()];
        r.constraints.max_selections = Some(2);
        let v = view(r);
        assert_eq!(
            pick(&v, &["c", "a"]).unwrap().values,
            Some(vec!["c".to_string(), "a".to_string()])
        );
        assert!(pick(&v, &[]).unwrap_err().0.contains("between 1 and 2"));
        assert!(pick(&v, &["a", "b", "c"]).is_err());
        assert!(pick(&v, &["a", "a"])
            .unwrap_err()
            .0
            .contains("more than once"));
        assert!(pick(&v, &["z"]).is_err());
        assert!(ans(&v, "a").is_err(), "multi_choice takes values");

        let mut r = q(HandoffInput::MultiChoice);
        r.choices = vec!["a".into(), "b".into()];
        r.constraints.min_selections = Some(0);
        let v = view(r);
        assert_eq!(pick(&v, &[]).unwrap().values, Some(vec![]));
        assert_eq!(v.check_answer(None, None).unwrap().values, Some(vec![]));
        assert!(pick(&v, &["a", "b"]).is_ok());
    }

    #[test]
    fn old_saved_handoff_view_still_loads() {
        let v: HandoffView = serde_json::from_value(json!({
            "id": Uuid::nil(), "session_id": Uuid::nil(), "host_id": Uuid::nil(),
            "kind": "confirmation", "prompt": "Go?", "input": "choice",
            "choices": ["Approve", "Reject"], "status": "completed",
            "created_at": "2026-01-01T00:00:00Z", "expires_at": "2026-01-01T00:10:00Z",
            "resolved_at": "2026-01-01T00:01:00Z",
            "response": {"value": "Approve", "value_withheld": false, "channel": "web-form"}
        }))
        .unwrap();
        assert_eq!(v.choices[1].id, "Reject");
        assert!(v.constraints.is_empty());
        let r = v.response.as_ref().unwrap();
        assert_eq!(r.outcome, HandoffOutcome::Completed);
        assert_eq!(r.by, None);
        // Round-trips in the new form.
        let again: HandoffView = serde_json::from_value(serde_json::to_value(&v).unwrap()).unwrap();
        assert_eq!(again, v);
        let out = serde_json::to_value(&v).unwrap();
        assert_eq!(
            out["choices"][0],
            json!({"id": "Approve", "label": "Approve"})
        );
        assert!(out.get("constraints").is_none());
    }

    #[test]
    fn terminal_states() {
        assert!(!OperationState::Queued.is_terminal());
        assert!(!OperationState::Dispatched.is_terminal());
        assert!(OperationState::TimedOut.is_terminal());
    }

    #[test]
    fn host_view_profile_status_round_trips() {
        let v = HostView {
            id: Uuid::nil(),
            name: "node".into(),
            version: "1".into(),
            online: true,
            browser_connected: true,
            on_demand: true,
            viewer_url: None,
            mode: Some(HostMode::Unattended),
            desktop: true,
            bluetooth: None,
            profiles: vec!["default".into(), "work".into()],
            running_profiles: vec!["work".into()],
            draining: false,
            last_seen: Utc::now(),
            node: None,
            profile_status: vec![
                ProfileStatus {
                    name: "default".into(),
                    running: false,
                    signin: SigninState::Unknown,
                    accounts: vec![],
                    checked_at: None,
                },
                ProfileStatus {
                    name: "work".into(),
                    running: true,
                    signin: SigninState::SignedIn,
                    accounts: vec![ProfileAccount {
                        provider: "google".into(),
                        email: "owner@example.com".into(),
                        state: SigninState::SignedIn,
                    }],
                    checked_at: Some(Utc::now()),
                },
            ],
        };
        let j = serde_json::to_value(&v).unwrap();
        assert_eq!(j["profile_status"][1]["signin"], "signed_in");
        assert_eq!(
            j["profile_status"][1]["accounts"][0]["email"],
            "owner@example.com"
        );
        let back: HostView = serde_json::from_value(j).unwrap();
        assert_eq!(back, v);
    }

    #[test]
    fn host_view_without_profile_status_still_parses() {
        let v: HostView = serde_json::from_value(json!({
            "id": Uuid::nil(), "name": "n", "version": "1", "online": true,
            "browser_connected": false, "last_seen": "2026-01-01T00:00:00Z"
        }))
        .unwrap();
        assert!(v.profile_status.is_empty());
        let p: ProfileSignin = serde_json::from_value(json!({"name": "default"})).unwrap();
        assert_eq!(p.signin, SigninState::Unknown);
    }

    #[test]
    fn profile_account_debug_never_prints_the_email() {
        let a = ProfileAccount {
            provider: "google".into(),
            email: "owner@example.com".into(),
            state: SigninState::Expired,
        };
        let d = format!(
            "{:?}",
            ProfileSignin {
                name: "default".into(),
                signin: SigninState::Expired,
                accounts: vec![a],
                checked_at: None,
            }
        );
        assert!(!d.contains("owner@example.com"), "{d}");
        assert!(d.contains("[redacted]"));
        assert!(SigninState::Expired.needs_signin());
        assert!(!SigninState::Unknown.needs_signin());
    }
    // ------------------------------------------------ upload_file (E57.15)

    fn upload(files: Vec<UploadFileRef>) -> RemoteAction {
        RemoteAction::UploadFile {
            target: UploadTarget::Selector {
                selector: "#cv".into(),
            },
            files,
            tab_id: None,
        }
    }

    fn upload_ref(name: &str) -> UploadFileRef {
        UploadFileRef {
            transfer_id: Uuid::new_v4(),
            name: name.into(),
            size: 12,
            sha256: "ab".repeat(32),
        }
    }

    #[test]
    fn upload_file_serialises_handles_and_metadata_only() {
        let id = Uuid::new_v4();
        let wire = json!({
            "type": "upload_file",
            "target": { "selector": "#cv" },
            "files": [{ "transfer_id": id, "name": "cv.pdf", "size": 12, "sha256": "ab".repeat(32) }],
        });
        let a: RemoteAction = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(a.kind(), "upload_file");
        assert_eq!(serde_json::to_value(&a).unwrap(), wire);
        a.validate().unwrap();
        // A point target (what a mark resolves to), with a tab.
        let by_point: RemoteAction = serde_json::from_value(json!({
            "type": "upload_file",
            "target": { "x": 120, "y": 80 },
            "files": [{ "transfer_id": id, "name": "cv.pdf", "size": 0, "sha256": "ab".repeat(32) }],
            "tab_id": 9,
        }))
        .unwrap();
        by_point.validate().unwrap();
        assert!(matches!(
            by_point,
            RemoteAction::UploadFile {
                target: UploadTarget::Point { x: 120, y: 80 },
                tab_id: Some(9),
                ..
            }
        ));
        // A target is one shape or the other, and a file is a handle: no
        // path and no bytes can be sent in.
        for bad in [
            json!({"type": "upload_file", "target": {"selector": "#a", "x": 1, "y": 2}, "files": []}),
            json!({"type": "upload_file", "target": {"x": 1}, "files": []}),
            json!({"type": "upload_file", "target": {"path": "/etc/passwd"}, "files": []}),
            json!({"type": "upload_file", "target": {"selector": "#a"}, "files": [{"path": "/etc/passwd", "name": "p", "size": 1, "sha256": "ab".repeat(32)}]}),
        ] {
            assert!(
                serde_json::from_value::<RemoteAction>(bad.clone()).is_err(),
                "{bad}"
            );
        }
        // It is the host agent's action: not desktop, not the control plane's.
        assert!(!a.is_desktop() && !a.is_provider_action() && !a.returns_artifact());
        assert_eq!(a.required_host_cap(), Some(HOST_CAP_UPLOAD_FILE));
        assert_eq!(a.max_timeout_ms(), Some(MAX_UPLOAD_TIMEOUT_MS));
        assert_eq!(RemoteAction::Tabs.required_host_cap(), None);
        assert_eq!(RemoteAction::Tabs.max_timeout_ms(), None);
    }

    #[test]
    fn upload_file_validates_its_files() {
        upload(vec![upload_ref("a.txt")]).validate().unwrap();
        upload((0..10).map(|i| upload_ref(&format!("f{i}.txt"))).collect())
            .validate()
            .unwrap();
        let err = |a: RemoteAction| a.validate().unwrap_err().0;
        assert!(err(upload(vec![])).contains("1 to 10"));
        assert!(err(upload(
            (0..11).map(|i| upload_ref(&format!("f{i}"))).collect()
        ))
        .contains("1 to 10"));
        // Size, hash and name.
        let mut big = upload_ref("a");
        big.size = crate::transfer::TRANSFER_FILE_MAX_BYTES + 1;
        assert!(err(upload(vec![big])).contains("at most"));
        for sha in [
            "",
            "AB",
            &"AB".repeat(32),
            &"zz".repeat(32),
            &"ab".repeat(33),
        ] {
            let mut f = upload_ref("a");
            f.sha256 = sha.to_string();
            assert!(err(upload(vec![f])).contains("sha256"), "{sha}");
        }
        for name in ["", "  ", "..", "/", "dir/", "\u{0}\u{7}", "~"] {
            assert!(
                err(upload(vec![upload_ref(name)])).contains("usable character"),
                "{name:?}"
            );
        }
        // Two files that would be one staged file, and one transfer twice.
        assert!(
            err(upload(vec![upload_ref("a.txt"), upload_ref("dir/a.txt")])).contains("same name")
        );
        let one = upload_ref("a.txt");
        let mut again = one.clone();
        again.name = "b.txt".into();
        assert!(err(upload(vec![one, again])).contains("named once"));
        // The target is checked like a click's.
        let bad_target = |target| RemoteAction::UploadFile {
            target,
            files: vec![upload_ref("a")],
            tab_id: None,
        };
        assert!(bad_target(UploadTarget::Selector {
            selector: " ".into()
        })
        .validate()
        .is_err());
        assert!(bad_target(UploadTarget::Point { x: -1, y: 0 })
            .validate()
            .is_err());
    }

    #[test]
    fn upload_names_are_one_safe_path_component() {
        for (given, safe) in [
            ("report.pdf", "report.pdf"),
            ("año 報告 📄.csv", "año 報告 📄.csv"),
            ("report (1).csv", "report (1).csv"),
            ("../../etc/passwd", "passwd"),
            ("C:\\Users\\me\\cv.docx", "cv.docx"),
            ("/abs/path/x.txt", "x.txt"),
            (".bashrc", "bashrc"),
            ("..hidden", "hidden"),
            ("~root", "root"),
            ("  spaced.txt  ", "spaced.txt"),
            ("tab\tand\nnewline.txt", "tabandnewline.txt"),
            ("quo\"te.txt", "quote.txt"),
            ("-rf", "-rf"),
            ("", ""),
            ("...", ""),
            ("dir/", ""),
        ] {
            assert_eq!(sanitize_upload_name(given), safe, "{given:?}");
        }
        // Too long: cut on a character boundary, keeping the extension.
        let long = format!("{}.pdf", "é".repeat(400));
        let cut = sanitize_upload_name(&long);
        assert!(cut.len() <= MAX_UPLOAD_NAME_BYTES);
        assert!(cut.ends_with(".pdf") && cut.starts_with("é"));
        let no_ext = sanitize_upload_name(&"x".repeat(1000));
        assert_eq!(no_ext.len(), MAX_UPLOAD_NAME_BYTES);
        // Sanitising twice changes nothing: the node gets the same name.
        for n in ["../a b.txt", &long, ".x", "ok.txt"] {
            let once = sanitize_upload_name(n);
            assert_eq!(sanitize_upload_name(&once), once);
        }
    }

    #[test]
    fn upload_codes_and_mechanisms_are_the_decided_lists() {
        assert_eq!(
            upload_mechanisms::ALL,
            ["input", "chooser", "drop", "native_chooser"]
        );
        assert_eq!(
            upload_error_codes::ALL,
            [
                "NO_FILE_FIELD",
                "FIELD_SINGLE",
                "FIELD_DISABLED",
                "FILES_NOT_SET",
                "FILE_ACCESS_OFF",
                "CHOOSER_NOT_FOUND",
                "TRANSFER_FAILED",
                "FILE_CORRUPT",
                "NODE_DISK_FULL",
                "unsupported",
            ]
        );
        let r = UploadFileResult {
            set: 2,
            mechanism: upload_mechanisms::INPUT.into(),
            field_accepts: None,
            verified: true,
        };
        assert_eq!(
            serde_json::to_value(&r).unwrap(),
            json!({ "set": 2, "mechanism": "input", "verified": true })
        );
    }
}
