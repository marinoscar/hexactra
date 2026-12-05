//! Secrets providers (epic #579, issue #590): the registry of an owner's
//! providers and the three actions that use them.
//!
//! * `secrets_lookup`: which items the owner's provider offers for the page.
//! * `type_from_provider`: one field of one item, typed into the page.
//! * `type_code_from_provider`: a one-time code, typed into the page.
//! * `select_from_provider` (E37.6): the `<select>` option that matches a
//!   field of an identity item (a country, or the day, month or year of a date
//!   of birth); the fabric lists the options, picks one itself and answers only
//!   `{ selected: true }`.
//!
//! * `type_card_field` (E37.7): one field of a saved card, typed under the
//!   owner's merchant grant; the page must be `https`, the fabric reads the
//!   merchant's top-level origin and, for a field inside an embedded payment
//!   frame, that frame's origin, and refuses when it cannot tell.
//!
//! * save a login (E37.4b): the sign-in the owner typed by hand into a
//!   `credentials` handoff is forwarded to the provider's create route, from
//!   the copy of the password this process still holds ([`save_login`]); the
//!   console never has it.
//!
//! The control plane answers these itself. It reads the tab's top-level
//! origin from the extension (a `tabs` operation) at that moment, so the model
//! never names an origin, pins every later step to that tab, asks the provider
//! with that origin, re-reads the origin once more right before typing, and
//! only then queues a `type` (or `type_keys`) action with `sensitive: true`:
//! the existing redaction path hands the real text to the host and reports
//! `[secret]` everywhere else.
//!
//! A value lives in a [`SecretValue`] and then in the store's zeroizing
//! operation entry, nowhere else: never in a log line, span, event, operation
//! result or error message, never in the state database (the registry, like
//! the operations, is not persisted). Every path ends by dropping them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use hexactra_core::remote::{
    provider_error_codes as code, CardField, CardTypedResult, ItemKind, OperationState,
    OperationView, ProviderSelectedResult, ProviderTypedResult, RegisterSecretsProviderRequest,
    RemoteAction, SaveLoginRequest, SaveLoginResult, SecretField, SecretPurpose,
    SecretsLookupResult, SecretsProviderKind, SecretsProviderView, SelectPart, ViewportPoint,
};
use hexactra_credential_resolver::{
    CodeRequest, NewLogin, Origin, OwnerId, ProviderError, PurchaseContext, ReleaseRequest,
    SecretValue, SecretsProvider,
};
use serde_json::{json, Value};
use tokio::time::Instant;
use uuid::Uuid;
use zeroize::Zeroize;

use super::api::ApiState;
use super::events::EventLog;
use super::store::{RuntimeStore, StoreError};

mod passkeys;
pub use passkeys::codes as passkey_codes;

/// The failure code of a provider action whose time ran out.
const TIMED_OUT: &str = "timed_out";
/// Longest host error text copied into a failure (it never holds the value).
const MAX_HOST_ERROR: usize = 200;

// ---------------------------------------------------------------- registry

struct Registered {
    provider: Arc<dyn SecretsProvider>,
    kind: SecretsProviderKind,
    base_url: Option<String>,
    registered_at: DateTime<Utc>,
    expires_at: Option<DateTime<Utc>>,
}

/// Why a registration was refused.
#[derive(Debug, PartialEq, Eq)]
pub enum RegisterError {
    /// The request is not valid (HTTP 400).
    Invalid(String),
    /// The provider kind is not implemented here (HTTP 501).
    Unsupported(String),
}

/// What an action fails with: a code from
/// [`hexactra_core::remote::provider_error_codes`] and a message with no
/// value in it.
#[derive(Debug)]
struct Fail {
    code: &'static str,
    message: String,
}

impl Fail {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// The operation's `error`: `<code>: <message>`.
    fn text(&self) -> String {
        format!("{}: {}", self.code, self.message)
    }
}

fn provider_fail(e: ProviderError) -> Fail {
    Fail::new(e.code(), e.to_string())
}

fn store_fail(e: StoreError) -> Fail {
    let code = match &e {
        StoreError::TakeoverActive(_) => "takeover_active",
        StoreError::HandoffPending(_) => "handoff_pending",
        StoreError::NotFound(_) => "not_found",
        _ => "conflict",
    };
    Fail::new(code, e.to_string())
}

/// An owner's registered secrets providers, by owner and provider id. Memory
/// only: tokens are Secret Material and never reach the state database.
#[derive(Clone, Default)]
pub struct SecretsProviders {
    inner: Arc<Mutex<HashMap<(String, String), Registered>>>,
}

impl SecretsProviders {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<(String, String), Registered>> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Register (or replace) the provider `provider_id` of `owner_id` from a
    /// client's request.
    pub fn register(
        &self,
        owner_id: &str,
        provider_id: &str,
        mut req: RegisterSecretsProviderRequest,
    ) -> Result<SecretsProviderView, RegisterError> {
        OwnerId::new(owner_id).map_err(RegisterError::Invalid)?;
        if !hexactra_core::remote::valid_provider_id(provider_id) {
            return Err(RegisterError::Invalid(
                "provider must be 1-64 characters: lowercase letters, digits, '-' and '_'".into(),
            ));
        }
        if req.access_token.as_deref().map(str::len).unwrap_or(0) > 8_192 {
            return Err(RegisterError::Invalid(
                "access_token longer than 8192 characters".into(),
            ));
        }
        if req.expires_at.is_some_and(|t| t <= Utc::now()) {
            return Err(RegisterError::Invalid("expires_at is in the past".into()));
        }
        if let Some(u) = &req.base_url {
            // A Vault's address must be https (http only on loopback); the
            // console's callback address is on the deployment's own network
            // and may be plain http on a private path (`http://api:3000`).
            let checked = if req.kind == SecretsProviderKind::Console {
                hexactra_credential_resolver::console::check_console_url(u)
            } else {
                hexactra_credential_resolver::http::check_base_url(u)
            };
            checked.map(|_| ()).map_err(RegisterError::Invalid)?;
        }
        let provider = build_provider(&req);
        // The provider now holds the token (zeroized on drop); wipe the
        // request's copy whatever the outcome.
        if let Some(t) = req.access_token.as_mut() {
            t.zeroize();
        }
        Ok(self.insert(owner_id, provider_id, provider?, &req))
    }

    /// Register a ready provider object (tests and embedders).
    pub fn register_provider(
        &self,
        owner_id: &str,
        provider_id: &str,
        provider: Arc<dyn SecretsProvider>,
        kind: SecretsProviderKind,
        expires_at: Option<DateTime<Utc>>,
    ) -> SecretsProviderView {
        self.insert(
            owner_id,
            provider_id,
            provider,
            &RegisterSecretsProviderRequest {
                kind,
                base_url: None,
                access_token: None,
                expires_at,
                settings: None,
            },
        )
    }

    fn insert(
        &self,
        owner_id: &str,
        provider_id: &str,
        provider: Arc<dyn SecretsProvider>,
        req: &RegisterSecretsProviderRequest,
    ) -> SecretsProviderView {
        let now = Utc::now();
        let reg = Registered {
            provider,
            kind: req.kind,
            base_url: req.base_url.clone(),
            registered_at: now,
            expires_at: req.expires_at,
        };
        let view = view_of(owner_id, provider_id, &reg);
        self.lock()
            .insert((owner_id.to_string(), provider_id.to_string()), reg);
        view
    }

    /// Drop a registration (and with it the provider's token). Whether there
    /// was one.
    pub fn remove(&self, owner_id: &str, provider_id: &str) -> bool {
        self.lock()
            .remove(&(owner_id.to_string(), provider_id.to_string()))
            .is_some()
    }

    /// An owner's live registrations, oldest first; expired ones are dropped.
    pub fn list(&self, owner_id: &str) -> Vec<SecretsProviderView> {
        let mut g = self.lock();
        let now = Utc::now();
        g.retain(|_, r| r.expires_at.is_none_or(|t| t > now));
        let mut v: Vec<_> = g
            .iter()
            .filter(|((o, _), _)| o == owner_id)
            .map(|((o, p), r)| view_of(o, p, r))
            .collect();
        v.sort_by_key(|x| (x.registered_at, x.provider.clone()));
        v
    }

    fn resolve(
        &self,
        owner: Option<&str>,
        wanted: Option<&str>,
    ) -> Result<(String, Arc<dyn SecretsProvider>), Fail> {
        let Some(owner) = owner else {
            return Err(Fail::new(
                code::NO_PROVIDER,
                "the session has no owner, so no secrets provider applies",
            ));
        };
        let mut g = self.lock();
        let now = Utc::now();
        g.retain(|_, r| r.expires_at.is_none_or(|t| t > now));
        let mut mine: Vec<(&String, &Registered)> = g
            .iter()
            .filter(|((o, _), _)| o == owner)
            .map(|((_, p), r)| (p, r))
            .collect();
        let chosen = match wanted {
            Some(w) => mine.iter().find(|(p, _)| p.as_str() == w).copied(),
            None if mine.len() > 1 => {
                return Err(Fail::new(
                    code::PROVIDER_REQUIRED,
                    "the owner has several secrets providers: name one",
                ))
            }
            None => mine.pop(),
        };
        chosen
            .map(|(p, r)| (p.clone(), r.provider.clone()))
            .ok_or_else(|| {
                Fail::new(
                    code::NO_PROVIDER,
                    "the owner has no such secrets provider registered (or its registration expired)",
                )
            })
    }
}

fn view_of(owner_id: &str, provider_id: &str, r: &Registered) -> SecretsProviderView {
    SecretsProviderView {
        owner_id: owner_id.to_string(),
        provider: provider_id.to_string(),
        kind: r.kind,
        base_url: r.base_url.clone(),
        registered_at: r.registered_at,
        expires_at: r.expires_at,
    }
}

/// Build the provider a registration names. `vault` is the remote Vault
/// (E37.2, #591): it needs the Vault's `APP_URL`, the short-lived `oat_`
/// access token the console minted and when that token stops working (the
/// registration is dropped then, and the token with it). `console` arrives
/// with E37.5.
fn build_provider(
    req: &RegisterSecretsProviderRequest,
) -> Result<Arc<dyn SecretsProvider>, RegisterError> {
    match req.kind {
        SecretsProviderKind::Test => {
            #[cfg(any(test, feature = "test-provider"))]
            {
                let p = hexactra_credential_resolver::test_provider::TestProvider::from_settings(
                    req.settings.as_ref(),
                )
                .map_err(RegisterError::Invalid)?;
                Ok(Arc::new(p))
            }
            #[cfg(not(any(test, feature = "test-provider")))]
            {
                Err(RegisterError::Unsupported(
                    "the test provider is not compiled into this build".into(),
                ))
            }
        }
        SecretsProviderKind::Vault => {
            let missing =
                |what: &str| RegisterError::Invalid(format!("a vault provider needs {what}"));
            let base_url = req.base_url.as_deref().ok_or_else(|| missing("base_url"))?;
            let token = req
                .access_token
                .clone()
                .ok_or_else(|| missing("access_token"))?;
            let expires_at = req.expires_at.ok_or_else(|| missing("expires_at"))?;
            let p =
                hexactra_credential_resolver::VaultProvider::new(base_url, token, Some(expires_at))
                    .map_err(RegisterError::Invalid)?;
            Ok(Arc::new(p))
        }
        SecretsProviderKind::Console => {
            let missing =
                |what: &str| RegisterError::Invalid(format!("a console provider needs {what}"));
            let base_url = req.base_url.as_deref().ok_or_else(|| missing("base_url"))?;
            let token = req
                .access_token
                .clone()
                .ok_or_else(|| missing("access_token"))?;
            let expires_at = req.expires_at.ok_or_else(|| missing("expires_at"))?;
            let p = hexactra_credential_resolver::ConsoleProvider::new(
                base_url,
                token,
                Some(expires_at),
            )
            .map_err(RegisterError::Invalid)?;
            Ok(Arc::new(p))
        }
    }
}

// ------------------------------------------------------------------ audit

/// What the audit event of one action says: who, which run, which provider,
/// item, field, origin and purpose, and how it ended. Never the value.
struct Audit {
    event: &'static str,
    owner_id: Option<String>,
    session_id: Uuid,
    op_id: Uuid,
    run_id: Option<String>,
    client_label: Option<String>,
    provider: Option<String>,
    item_id: Option<String>,
    field: Option<&'static str>,
    origin: Option<String>,
    purpose: Option<&'static str>,
    kind: Option<ItemKind>,
    count: Option<usize>,
    /// For a card field (E37.7): the purchase's amount and currency and the
    /// payment frame's origin as the fabric found it. Never a value.
    amount: Option<String>,
    currency: Option<String>,
    frame_origin: Option<String>,
    /// The provider handed a value over (it may still not have been typed).
    released: bool,
}

impl Audit {
    fn emit(&self, log: &EventLog, outcome: &str) {
        log.emit(
            self.event,
            json!({
                "owner_id": self.owner_id,
                "session_id": self.session_id,
                "op_id": self.op_id,
                "run_id": self.run_id,
                "client_label": self.client_label,
                "provider": self.provider,
                "item_id": self.item_id,
                "field": self.field,
                "origin": self.origin,
                "purpose": self.purpose,
                "kind": self.kind,
                "count": self.count,
                "amount": self.amount,
                "currency": self.currency,
                "frame_origin": self.frame_origin,
                "released": self.released,
                "outcome": outcome,
            }),
        );
    }
}

// -------------------------------------------------------------- the actions

/// Where the value comes from.
enum Source {
    Field {
        field: SecretField,
        purpose: SecretPurpose,
    },
    Code,
}

/// Where it goes.
struct Target {
    selector: Option<String>,
    point: Option<ViewportPoint>,
    clear: bool,
    submit: bool,
}

struct Run {
    store: RuntimeStore,
    providers: SecretsProviders,
    session_id: Uuid,
    owner: Option<String>,
    deadline: Instant,
    audit: Audit,
}

fn clip(s: &str) -> String {
    s.chars().take(MAX_HOST_ERROR).collect()
}

/// A secret's bytes as the text a `type` action carries. The bytes are copied
/// once, straight into the string the store takes over and zeroizes; a value
/// that is not UTF-8 is wiped and refused.
fn secret_text(v: &SecretValue) -> Option<String> {
    v.expose(|b| match String::from_utf8(b.to_vec()) {
        Ok(s) => Some(s),
        Err(e) => {
            let mut bytes = e.into_bytes();
            bytes.zeroize();
            None
        }
    })
}

/// A sensitive field (an ID number, a date of birth, a card number, a
/// security code) is typed only into an `https` page, even when the provider
/// would release it (E37.6).
fn require_secure(field: SecretField, origin: &Origin) -> Result<(), Fail> {
    if field.requires_https() && origin.scheme() != "https" {
        return Err(Fail::new(
            code::INSECURE_ORIGIN,
            "this detail is only typed into a page that uses https; nothing was typed",
        ));
    }
    Ok(())
}

/// One `<option>` of a select: its `value` attribute and its visible text.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SelectOption {
    value: String,
    text: String,
}

/// What an extension's error starts with when its origin guard refused to type
/// (`origin_mismatch: ...`, E37.10).
const EXTENSION_ORIGIN_MISMATCH: &str = "origin_mismatch";

/// The most options read from one select.
const MAX_OPTIONS: usize = 1_000;

/// The script that lists a select's options. The selector is a JSON string
/// literal; nothing else page-controlled is spliced in.
fn list_options_script(selector: &str) -> String {
    format!(
        "(()=>{{const e=document.querySelector({sel});if(!e)return {{found:false}};\
         if(e.tagName!=='SELECT')return {{found:true,select:false}};\
         const o=Array.from(e.options).slice(0,{max}).map(x=>({{v:x.value,t:(x.textContent||'').trim().slice(0,100)}}));\
         return {{found:true,select:true,options:o}}}})()",
        sel = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".into()),
        max = MAX_OPTIONS
    )
}

/// The script that chooses one option by index and tells the page's own
/// handlers. It checks the select still has as many options as were listed.
fn choose_option_script(selector: &str, index: usize, count: usize) -> String {
    format!(
        "(()=>{{const e=document.querySelector({sel});if(!e||e.tagName!=='SELECT'||e.options.length!=={count}||{index}>=e.options.length)return {{ok:false}};\
         e.selectedIndex={index};e.dispatchEvent(new Event('input',{{bubbles:true}}));\
         e.dispatchEvent(new Event('change',{{bubbles:true}}));return {{ok:e.selectedIndex==={index}}}}})()",
        sel = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".into()),
    )
}

fn parse_options(listing: &Value) -> Result<Vec<SelectOption>, Fail> {
    if listing.get("found").and_then(Value::as_bool) != Some(true) {
        return Err(Fail::new(code::TYPING_FAILED, "there is no such element"));
    }
    if listing.get("select").and_then(Value::as_bool) != Some(true) {
        return Err(Fail::new(
            code::NO_OPTION,
            "the element is not a select; type into it instead",
        ));
    }
    let options = listing
        .get("options")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|o| SelectOption {
                    value: o.get("v").and_then(Value::as_str).unwrap_or("").to_string(),
                    text: o.get("t").and_then(Value::as_str).unwrap_or("").to_string(),
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(options)
}

fn norm(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

const MONTHS: [(&str, &str); 12] = [
    ("january", "jan"),
    ("february", "feb"),
    ("march", "mar"),
    ("april", "apr"),
    ("may", "may"),
    ("june", "jun"),
    ("july", "jul"),
    ("august", "aug"),
    ("september", "sep"),
    ("october", "oct"),
    ("november", "nov"),
    ("december", "dec"),
];

/// `(year, month, day)` of a stored date: `YYYY-MM-DD`, `YYYY/MM/DD`, an ISO
/// date-time, or `YYYYMMDD`.
fn parse_date(v: &str) -> Option<(u32, u32, u32)> {
    let d = v.trim().get(..10).unwrap_or(v.trim());
    let digits: Vec<&str> = d.split(['-', '/']).collect();
    let (y, m, day) = match digits.as_slice() {
        [y, m, d] => (y.parse().ok()?, m.parse().ok()?, d.parse().ok()?),
        [one] if one.len() == 8 => (
            one[..4].parse().ok()?,
            one[4..6].parse().ok()?,
            one[6..].parse().ok()?,
        ),
        _ => return None,
    };
    ((1900..=2100).contains(&y) && (1..=12).contains(&m) && (1..=31).contains(&day))
        .then_some((y, m, day))
}

/// The index of the option that is the stored value, or `None`. With a
/// `part`, the value is a date and the option is its day, month (a number, a
/// name or an abbreviation) or year. The value never leaves this function.
fn choose_option(options: &[SelectOption], value: &str, part: Option<SelectPart>) -> Option<usize> {
    let candidates: Vec<String> = match part {
        None => vec![norm(value)],
        Some(p) => {
            let (y, m, d) = parse_date(value)?;
            match p {
                SelectPart::Day => vec![d.to_string(), format!("{d:02}")],
                SelectPart::Year => vec![y.to_string(), format!("{:02}", y % 100)],
                SelectPart::Month => {
                    let (full, abbr) = MONTHS[(m - 1) as usize];
                    vec![m.to_string(), format!("{m:02}"), full.into(), abbr.into()]
                }
            }
        }
    };
    if candidates.iter().all(|c| c.is_empty()) {
        return None;
    }
    let exact = |o: &SelectOption| {
        let (v, t) = (norm(&o.value), norm(&o.text));
        !v.is_empty() && candidates.contains(&v) || !t.is_empty() && candidates.contains(&t)
    };
    if let Some(i) = options.iter().position(exact) {
        return Some(i);
    }
    // A date part may sit in a longer label ("03 - March", "March (3)").
    if part.is_some() {
        let tokens = |s: &str| -> Vec<String> {
            norm(s)
                .split(|c: char| !c.is_alphanumeric())
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect()
        };
        return options
            .iter()
            .position(|o| tokens(&o.text).iter().any(|t| candidates.contains(t)));
    }
    None
}

/// `MM/YY` from a released month (`9`, `09`) and year (`2031`, `31`). The two
/// parts and the intermediate text are wiped; `None` when either is not a
/// plausible number.
fn compose_expiry(month: &SecretValue, year: &SecretValue) -> Option<SecretValue> {
    let text = |v: &SecretValue| secret_text(v);
    let (mut m, mut y) = (text(month)?, text(year)?);
    let digits = |t: &str| !t.is_empty() && t.len() <= 4 && t.bytes().all(|b| b.is_ascii_digit());
    let ok = digits(m.trim()) && digits(y.trim());
    let out = ok.then(|| {
        let mm: u32 = m.trim().parse().unwrap_or(0);
        let yy: u32 = y.trim().parse().unwrap_or(0);
        ((1..=12).contains(&mm)).then(|| format!("{mm:02}/{:02}", yy % 100))
    });
    m.zeroize();
    y.zeroize();
    out.flatten().map(SecretValue::from_string)
}

/// The script that says whether the element a login's password is about to be
/// typed into is a password field (E37.10): an `input` of type `password`, or
/// a text input the page presents as one: one that was a password input when
/// the login was looked up ([`MARK_PASSWORD_INPUTS`]) or whose `autocomplete`
/// is `current-password` or `new-password` (the "show password" toggle that
/// flips the type). For a
/// point it descends into same-origin frames. It answers only `{ found,
/// password }`: nothing of the page is read back. The selector is a JSON string
/// literal and the point two integers; nothing else page-controlled is spliced
/// in.
fn password_target_script(selector: Option<&str>, point: Option<ViewportPoint>) -> String {
    let find = match (selector, point) {
        (Some(sel), _) => format!(
            "document.querySelector({})",
            serde_json::to_string(sel).unwrap_or_else(|_| "\"\"".into())
        ),
        (None, Some(p)) => format!("document.elementFromPoint({},{})", p.x, p.y),
        (None, None) => "null".to_string(),
    };
    let (x, y) = point.map_or((0, 0), |p| (p.x, p.y));
    let descend = point.is_some();
    format!(
        "/* hexactra:password-target */(()=>{{let e=null;try{{e={find}}}catch(_){{e=null}}if(!e)return {{found:false}};\
         if({descend}){{let ox=0,oy=0;for(let i=0;i<3&&e&&(e.tagName==='IFRAME'||e.tagName==='FRAME');i++){{\
         let d=null;try{{d=e.contentDocument}}catch(_){{d=null}}if(!d)break;\
         const r=e.getBoundingClientRect();ox+=r.left+e.clientLeft;oy+=r.top+e.clientTop;\
         const n=d.elementFromPoint({x}-ox,{y}-oy);if(!n)break;e=n}}}}\
         if(e.tagName!=='INPUT')return {{found:true,password:false}};\
         const t=String(e.type||'').toLowerCase();\
         const ac=String(e.getAttribute('autocomplete')||'').toLowerCase().split(/\\s+/);\
         const was=!!window.__hexactraPw&&window.__hexactraPw.has(e);\
         const pw=t==='password'||((t==='text'||t==='')&&(was||ac.includes('current-password')||ac.includes('new-password')));\
         return {{found:true,password:pw}}}})()"
    )
}

/// The script run when a login is looked up (E37.10): it notes, in the page,
/// which inputs are of type `password` now, so that one a "show password"
/// toggle later flips to `text` is still known as the password field (see
/// [`password_target_script`]). The set is a non-enumerable `WeakSet` on the
/// window of this document; it holds elements, never a value, and a new
/// document starts without it.
const MARK_PASSWORD_INPUTS: &str = "/* hexactra:password-mark */(()=>{try{\
    if(!window.__hexactraPw)Object.defineProperty(window,'__hexactraPw',{value:new WeakSet()});\
    for(const e of document.querySelectorAll('input[type=password]'))window.__hexactraPw.add(e);\
    }catch(_){}return {marked:true}})()";

/// What a probe of a card's target found.
#[derive(Debug, PartialEq, Eq)]
enum CardTarget {
    /// In the top-level document (or a same-origin frame): the merchant.
    TopLevel,
    /// In an embedded frame of this origin.
    Frame(Origin),
}

/// The script that says what is at a card's target: for a selector, whether it
/// is a frame element; for a point, whether the element there is a frame, its
/// declared source and whether it is the page's own origin. A frame's real
/// document is not readable from the page, so the source is what the page
/// declares (documented limit).
fn card_target_script(selector: Option<&str>, point: Option<ViewportPoint>) -> String {
    let find = match (selector, point) {
        (Some(sel), _) => format!(
            "document.querySelector({})",
            serde_json::to_string(sel).unwrap_or_else(|_| "\"\"".into())
        ),
        // x and y are integers (validated): nothing page-controlled is spliced in.
        (None, Some(p)) => format!("document.elementFromPoint({},{})", p.x, p.y),
        (None, None) => "null".to_string(),
    };
    format!(
        "/* hexactra:card-target */(()=>{{const e={find};if(!e)return {{found:false}};\
         const t=e.tagName;const f=t==='IFRAME'||t==='FRAME'||t==='OBJECT'||t==='EMBED';\
         let same=true,src='';if(f){{src=String(e.src||e.data||'');\
         try{{same=!!e.contentDocument&&e.contentDocument.location.origin===location.origin}}catch(_){{same=false}}}}\
         return {{found:true,frame:f,same_origin:same,src:src.slice(0,2000)}}}})()"
    )
}

/// Read a card target probe's answer: top level, or a frame whose origin is
/// known and `https`. Anything else is refused.
fn card_target_of(v: &Value, selector: bool, top: &Origin) -> Result<CardTarget, Fail> {
    if v.get("found").and_then(Value::as_bool) != Some(true) {
        return Err(Fail::new(code::TYPING_FAILED, "there is no such element"));
    }
    if v.get("frame").and_then(Value::as_bool) != Some(true) {
        return Ok(CardTarget::TopLevel);
    }
    if selector {
        return Err(Fail::new(
            code::TYPING_FAILED,
            "the selector names a frame; point at the field inside it instead",
        ));
    }
    if v.get("same_origin").and_then(Value::as_bool) == Some(true) {
        return Ok(CardTarget::TopLevel);
    }
    let src = v.get("src").and_then(Value::as_str).unwrap_or_default();
    let unknown = || {
        Fail::new(
            code::FRAME_UNKNOWN,
            "the frame's origin cannot be determined; nothing was typed",
        )
    };
    let frame = Origin::from_browser_url(src).map_err(|_| unknown())?;
    if frame.scheme() != "https" {
        return Err(unknown());
    }
    // A frame of the merchant's own exact origin is the merchant.
    if frame == *top {
        return Ok(CardTarget::TopLevel);
    }
    Ok(CardTarget::Frame(frame))
}

impl Run {
    fn remaining(&self) -> Result<Duration, Fail> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left < Duration::from_millis(50) {
            return Err(Fail::new(TIMED_OUT, "the action ran out of time"));
        }
        Ok(left)
    }

    /// Queue an action on the session's host and wait for it.
    async fn op(
        &self,
        action: RemoteAction,
        fail_code: &'static str,
    ) -> Result<OperationView, Fail> {
        let left = self.remaining()?;
        let (view, rx) = self
            .store
            .enqueue_with(self.session_id, action, left, false)
            .map_err(store_fail)?;
        let done = self
            .store
            .wait_for(view.id, rx, left, true)
            .await
            .map_err(store_fail)?;
        match done.state {
            OperationState::Succeeded => Ok(done),
            OperationState::TimedOut => Err(Fail::new(
                TIMED_OUT,
                clip(
                    done.error
                        .as_deref()
                        .unwrap_or("the browser did not answer in time"),
                ),
            )),
            _ => {
                let error = done
                    .error
                    .as_deref()
                    .unwrap_or("the browser could not do it");
                // The extension's origin guard (E37.10): the tab is not on the
                // origin the value was released for, so nothing was typed.
                if let Some(rest) = error.strip_prefix(EXTENSION_ORIGIN_MISMATCH) {
                    return Err(Fail::new(
                        code::ORIGIN_MISMATCH,
                        clip(rest.trim_start_matches(':').trim_start()),
                    ));
                }
                Err(Fail::new(fail_code, clip(error)))
            }
        }
    }

    /// The top-level origin of the tab the session acts on, as the browser
    /// reports it right now, and that tab's id. A `tab_id` pins the tab;
    /// otherwise it is the active tab of the focused window.
    async fn read_origin(&self, tab_id: Option<i64>) -> Result<(Origin, i64), Fail> {
        let done = self
            .op(RemoteAction::Tabs, code::ORIGIN_UNAVAILABLE)
            .await?;
        let tabs = done
            .result
            .as_ref()
            .and_then(|r| r.get("tabs"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        // The listing holds every tab's URL and title: it was read for one
        // origin, so it does not stay readable.
        self.store.discard_result(done.id);
        let id_of = |t: &Value| t.get("id").and_then(Value::as_i64);
        let tab = match tab_id {
            Some(want) => tabs.iter().find(|t| id_of(t) == Some(want)),
            None => {
                let active: Vec<&Value> = tabs
                    .iter()
                    .filter(|t| t.get("active").and_then(Value::as_bool) == Some(true))
                    .collect();
                let focused: Vec<&&Value> = active
                    .iter()
                    .filter(|t| t.get("last_focused").and_then(Value::as_bool) == Some(true))
                    .collect();
                match (focused.len(), active.len()) {
                    (1, _) => Some(*focused[0]),
                    (_, 1) => Some(active[0]),
                    (_, 0) => None,
                    _ => {
                        return Err(Fail::new(
                            code::ORIGIN_UNAVAILABLE,
                            "several windows have an active tab and none is known to be focused: name a tab_id",
                        ))
                    }
                }
            }
        }
        .ok_or_else(|| Fail::new(code::ORIGIN_UNAVAILABLE, "no such tab"))?;
        let id =
            id_of(tab).ok_or_else(|| Fail::new(code::ORIGIN_UNAVAILABLE, "the tab has no id"))?;
        let url = tab.get("url").and_then(Value::as_str).unwrap_or_default();
        // The URL is not echoed: it can carry tokens.
        let origin = Origin::from_browser_url(url).map_err(|e| {
            Fail::new(
                code::ORIGIN_UNAVAILABLE,
                format!("the page's origin cannot be used: {e}"),
            )
        })?;
        Ok((origin, id))
    }

    /// Whether the element a password is about to be typed into is a password
    /// field now (see [`password_target_script`]); anything else is refused
    /// with `target_not_password` and nothing is fetched or typed.
    async fn check_password_target(&self, tab: i64, target: &Target) -> Result<(), Fail> {
        let done = self
            .op(
                RemoteAction::Evaluate {
                    script: password_target_script(target.selector.as_deref(), target.point),
                    await_promise: false,
                    tab_id: Some(tab),
                },
                code::TYPING_FAILED,
            )
            .await?;
        let v = done
            .result
            .as_ref()
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null);
        self.store.discard_result(done.id);
        if v.get("found").and_then(Value::as_bool) != Some(true) {
            return Err(Fail::new(code::TYPING_FAILED, "there is no such element"));
        }
        if v.get("password").and_then(Value::as_bool) != Some(true) {
            return Err(Fail::new(
                code::TARGET_NOT_PASSWORD,
                "that field is not a password field; a saved password is only typed into one. Nothing was typed",
            ));
        }
        Ok(())
    }

    /// A target point must not land in a frame of another origin.
    async fn check_point(&self, tab: i64, p: ViewportPoint) -> Result<(), Fail> {
        // x and y are integers (validated), so nothing page-controlled is
        // spliced into the script.
        let script = format!(
            "(()=>{{const e=document.elementFromPoint({x},{y});if(!e)return {{found:false}};\
             const t=e.tagName;const f=t==='IFRAME'||t==='FRAME'||t==='OBJECT'||t==='EMBED';\
             let same=true;if(f){{try{{same=!!e.contentDocument&&e.contentDocument.location.origin===location.origin}}catch(_){{same=false}}}}\
             return {{found:true,frame:f,same_origin:same}}}})()",
            x = p.x,
            y = p.y
        );
        let done = self
            .op(
                RemoteAction::Evaluate {
                    script,
                    await_promise: false,
                    tab_id: Some(tab),
                },
                code::TYPING_FAILED,
            )
            .await?;
        let v = done
            .result
            .as_ref()
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null);
        self.store.discard_result(done.id);
        if v.get("found").and_then(Value::as_bool) != Some(true) {
            return Err(Fail::new(
                code::TYPING_FAILED,
                "there is no element at that point",
            ));
        }
        if v.get("frame").and_then(Value::as_bool) == Some(true)
            && v.get("same_origin").and_then(Value::as_bool) != Some(true)
        {
            return Err(Fail::new(
                code::CROSS_ORIGIN_FRAME,
                "the point is in a frame of another origin; values are not typed into it",
            ));
        }
        Ok(())
    }

    async fn lookup(
        &mut self,
        kind: ItemKind,
        provider: Option<String>,
        tab_id: Option<i64>,
    ) -> Result<Value, Fail> {
        let owner = self.owner.clone();
        let (pid, provider) = self
            .providers
            .resolve(owner.as_deref(), provider.as_deref())?;
        self.audit.provider = Some(pid.clone());
        let (origin, tab) = self.read_origin(tab_id).await?;
        self.audit.origin = Some(origin.to_string());
        if kind == ItemKind::Login {
            // Best effort: note the password inputs now on the page, so a
            // "show password" toggle later does not hide them.
            if let Ok(done) = self
                .op(
                    RemoteAction::Evaluate {
                        script: MARK_PASSWORD_INPUTS.to_string(),
                        await_promise: false,
                        tab_id: Some(tab),
                    },
                    code::TYPING_FAILED,
                )
                .await
            {
                self.store.discard_result(done.id);
            }
        }
        let owner_id =
            OwnerId::new(owner.unwrap_or_default()).map_err(|m| Fail::new(code::NO_PROVIDER, m))?;
        let left = self.remaining()?;
        let items = tokio::time::timeout(left, provider.lookup(&owner_id, &origin, kind))
            .await
            .map_err(|_| provider_fail(ProviderError::Unavailable))?
            .map_err(provider_fail)?;
        self.audit.count = Some(items.len());
        Ok(json!(SecretsLookupResult {
            origin: origin.to_string(),
            provider: pid,
            items,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn type_value(
        &mut self,
        item_id: String,
        source: Source,
        target: Target,
        provider: Option<String>,
        tab_id: Option<i64>,
    ) -> Result<Value, Fail> {
        // A card is never typed this way: it needs a declared purchase (E37.7).
        if matches!(
            &source,
            Source::Field {
                purpose: SecretPurpose::Purchase,
                ..
            }
        ) {
            return Err(Fail::new(
                code::REFUSED,
                "a card is typed with type_card_field, with the purchase's amount and currency",
            ));
        }
        let owner = self.owner.clone();
        let (pid, provider) = self
            .providers
            .resolve(owner.as_deref(), provider.as_deref())?;
        self.audit.provider = Some(pid);
        let owner_id =
            OwnerId::new(owner.unwrap_or_default()).map_err(|m| Fail::new(code::NO_PROVIDER, m))?;

        // 1. Where are we? Read the origin now, and pin the tab.
        let (origin, tab) = self.read_origin(tab_id).await?;
        self.audit.origin = Some(origin.to_string());
        if let Source::Field { field, .. } = &source {
            require_secure(*field, &origin)?;
        }
        if let Some(p) = target.point {
            self.check_point(tab, p).await?;
        }
        // A login's password goes only into a password field (E37.10): asked
        // before the provider is, so a refusal fetches nothing.
        let is_password = matches!(
            &source,
            Source::Field {
                field: SecretField::Password,
                ..
            }
        );
        if is_password {
            self.check_password_target(tab, &target).await?;
        }

        // 2. From here until typing ends no picture may be taken.
        let _no_pictures = self.store.secret_guard(self.session_id);

        // 3. Ask the provider, bound to that origin.
        let left = self.remaining()?;
        let (value, expires_at) = match &source {
            Source::Field { field, purpose } => {
                let req = ReleaseRequest {
                    owner: owner_id,
                    item_id,
                    field: *field,
                    origin: origin.clone(),
                    purpose: *purpose,
                    run_id: self.audit.run_id.clone(),
                    client_label: self.audit.client_label.clone(),
                    purchase: None,
                };
                let v = tokio::time::timeout(left, provider.release(req))
                    .await
                    .map_err(|_| provider_fail(ProviderError::Unavailable))?
                    .map_err(provider_fail)?;
                (v, None)
            }
            Source::Code => {
                let req = CodeRequest {
                    owner: owner_id,
                    item_id,
                    origin: origin.clone(),
                    purpose: SecretPurpose::Mfa,
                    run_id: self.audit.run_id.clone(),
                    client_label: self.audit.client_label.clone(),
                };
                let (v, exp) = tokio::time::timeout(left, provider.one_time_code(req))
                    .await
                    .map_err(|_| provider_fail(ProviderError::Unavailable))?
                    .map_err(provider_fail)?;
                (v, Some(exp))
            }
        };
        self.audit.released = true;

        // 4. The page may have moved while the provider answered: read the
        //    origin again and type only if it is the one the value is for.
        let (again, _) = self.read_origin(Some(tab)).await?;
        if again != origin {
            return Err(Fail::new(
                code::ORIGIN_MISMATCH,
                "the page navigated while the value was fetched; nothing was typed",
            ));
        }
        // The page may also have swapped the field for another while the
        // provider answered: it must still be a password field.
        if is_password {
            self.check_password_target(tab, &target).await?;
        }

        // 5. Type it with trusted input, which the extension runs only while
        //    the tab is still on `origin`; the store holds the text apart from
        //    the operation (which shows `[secret]`) and zeroizes it.
        let (method, os_fallback) = self.type_into(&value, &target, tab, &origin).await?;
        drop(value);
        Ok(json!(ProviderTypedResult {
            typed: true,
            expires_at,
            method,
            os_fallback,
        }))
    }

    /// What is at a card's target now: the merchant's own document, or an
    /// embedded frame of a known `https` origin (see [`card_target_script`]).
    async fn probe_card_target(
        &self,
        tab: i64,
        target: &Target,
        top: &Origin,
    ) -> Result<CardTarget, Fail> {
        let done = self
            .op(
                RemoteAction::Evaluate {
                    script: card_target_script(target.selector.as_deref(), target.point),
                    await_promise: false,
                    tab_id: Some(tab),
                },
                code::TYPING_FAILED,
            )
            .await?;
        let v = done
            .result
            .as_ref()
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null);
        self.store.discard_result(done.id);
        card_target_of(&v, target.selector.is_some(), top)
    }

    /// `type_card_field` (E37.7). Stricter than `type_value`: the page must be
    /// `https`; what is at the target (the merchant's document, or an embedded
    /// payment frame and its origin) is read before and again after the
    /// provider answers, and a change in between refuses; the provider is
    /// asked with the merchant's top-level origin, the frame's origin when
    /// there is one, the amount and the currency; the value (or, for
    /// `expiry`, the two parts) is dropped after typing.
    #[allow(clippy::too_many_arguments)]
    async fn type_card(
        &mut self,
        item_id: String,
        field: CardField,
        amount: String,
        currency: String,
        target: Target,
        provider: Option<String>,
        tab_id: Option<i64>,
    ) -> Result<Value, Fail> {
        let owner = self.owner.clone();
        let (pid, provider) = self
            .providers
            .resolve(owner.as_deref(), provider.as_deref())?;
        self.audit.provider = Some(pid);
        let owner_id =
            OwnerId::new(owner.unwrap_or_default()).map_err(|m| Fail::new(code::NO_PROVIDER, m))?;

        // 1. Where are we, and what is at the target? A card goes only into an
        //    `https` page, whatever the provider says.
        let (origin, tab) = self.read_origin(tab_id).await?;
        self.audit.origin = Some(origin.to_string());
        if origin.scheme() != "https" {
            return Err(Fail::new(
                code::INSECURE_ORIGIN,
                "a card is only typed into a page that uses https; nothing was typed",
            ));
        }
        let found = self.probe_card_target(tab, &target, &origin).await?;
        let frame_origin = match &found {
            CardTarget::Frame(f) => Some(f.clone()),
            CardTarget::TopLevel => None,
        };
        self.audit.frame_origin = frame_origin.as_ref().map(ToString::to_string);

        // 2. From here until typing ends no picture may be taken.
        let _no_pictures = self.store.secret_guard(self.session_id);

        // 3. Ask the provider, bound to the merchant (and the frame), the
        //    amount and the currency.
        let parts: &[SecretField] = match field {
            CardField::Number => &[SecretField::CardNumber],
            CardField::Expiry => &[SecretField::ExpMonth, SecretField::ExpYear],
            CardField::ExpMonth => &[SecretField::ExpMonth],
            CardField::ExpYear => &[SecretField::ExpYear],
            CardField::HolderName => &[SecretField::HolderName],
            CardField::PostalCode => &[SecretField::PostalCode],
            CardField::SecurityCode => &[SecretField::SecurityCode],
        };
        let mut values: Vec<SecretValue> = Vec::with_capacity(2);
        for part in parts {
            let left = self.remaining()?;
            let req = ReleaseRequest {
                owner: owner_id.clone(),
                item_id: item_id.clone(),
                field: *part,
                origin: origin.clone(),
                purpose: SecretPurpose::Purchase,
                run_id: self.audit.run_id.clone(),
                client_label: self.audit.client_label.clone(),
                purchase: Some(PurchaseContext {
                    amount: amount.clone(),
                    currency: currency.clone(),
                    frame_origin: frame_origin.clone(),
                }),
            };
            let v = tokio::time::timeout(left, provider.release(req))
                .await
                .map_err(|_| provider_fail(ProviderError::Unavailable))?
                .map_err(provider_fail)?;
            self.audit.released = true;
            values.push(v);
        }
        let value = match (field, values.as_slice()) {
            (CardField::Expiry, [m, y]) => compose_expiry(m, y).ok_or_else(|| {
                Fail::new(
                    code::TYPING_FAILED,
                    "the saved expiry is not a month and a year; nothing was typed",
                )
            })?,
            (_, [one]) => SecretValue::new(one.expose(|b| b.to_vec())),
            _ => return Err(Fail::new("internal", "no value")),
        };
        drop(values);

        // 4. The page, or the thing at the target, may have changed while the
        //    provider answered: read both again and type only into the same.
        let (again, _) = self.read_origin(Some(tab)).await?;
        if again != origin || self.probe_card_target(tab, &target, &again).await? != found {
            return Err(Fail::new(
                code::ORIGIN_MISMATCH,
                "the page or the field's frame changed while the value was fetched; nothing was typed",
            ));
        }

        // 5. Type it with trusted input; at a point inside a frame this is a
        //    click and keystrokes at screen coordinates: no script runs there.
        self.type_into(&value, &target, tab, &origin).await?;
        drop(value);
        Ok(json!(CardTypedResult {
            typed: true,
            frame_origin: self.audit.frame_origin.clone(),
        }))
    }

    /// `select_from_provider`: choose the option of a `<select>` that matches a
    /// field of an identity item. The options are listed first (page data, no
    /// secret), then the provider is asked with the origin, the match is made
    /// here and the value is dropped; only the option's index goes back to the
    /// page, after the origin is read once more.
    async fn select_value(
        &mut self,
        item_id: String,
        field: SecretField,
        selector: String,
        part: Option<SelectPart>,
        provider: Option<String>,
        tab_id: Option<i64>,
    ) -> Result<Value, Fail> {
        let owner = self.owner.clone();
        let (pid, provider) = self
            .providers
            .resolve(owner.as_deref(), provider.as_deref())?;
        self.audit.provider = Some(pid);
        let owner_id =
            OwnerId::new(owner.unwrap_or_default()).map_err(|m| Fail::new(code::NO_PROVIDER, m))?;

        let (origin, tab) = self.read_origin(tab_id).await?;
        self.audit.origin = Some(origin.to_string());
        require_secure(field, &origin)?;
        let _no_pictures = self.store.secret_guard(self.session_id);

        // The select's options: what the page shows anyone, not a secret.
        let listed = self
            .op(
                RemoteAction::Evaluate {
                    script: list_options_script(&selector),
                    await_promise: false,
                    tab_id: Some(tab),
                },
                code::TYPING_FAILED,
            )
            .await?;
        let listing = listed
            .result
            .as_ref()
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null);
        self.store.discard_result(listed.id);
        let options = parse_options(&listing)?;

        let left = self.remaining()?;
        let req = ReleaseRequest {
            owner: owner_id,
            item_id,
            field,
            origin: origin.clone(),
            purpose: SecretPurpose::Form,
            run_id: self.audit.run_id.clone(),
            client_label: self.audit.client_label.clone(),
            purchase: None,
        };
        let value = tokio::time::timeout(left, provider.release(req))
            .await
            .map_err(|_| provider_fail(ProviderError::Unavailable))?
            .map_err(provider_fail)?;
        self.audit.released = true;

        let index = value.expose(|b| {
            std::str::from_utf8(b)
                .ok()
                .and_then(|v| choose_option(&options, v, part))
        });
        drop(value);
        let Some(index) = index else {
            return Err(Fail::new(
                code::NO_OPTION,
                "none of the select's options is that saved detail; nothing was chosen",
            ));
        };

        let (again, _) = self.read_origin(Some(tab)).await?;
        if again != origin {
            return Err(Fail::new(
                code::ORIGIN_MISMATCH,
                "the page navigated while the value was fetched; nothing was chosen",
            ));
        }
        let done = self
            .op(
                RemoteAction::Evaluate {
                    script: choose_option_script(&selector, index, options.len()),
                    await_promise: false,
                    tab_id: Some(tab),
                },
                code::TYPING_FAILED,
            )
            .await?;
        let ok = done
            .result
            .as_ref()
            .and_then(|r| r.get("value"))
            .and_then(|v| v.get("ok"))
            .and_then(Value::as_bool)
            == Some(true);
        self.store.discard_result(done.id);
        if !ok {
            return Err(Fail::new(
                code::TYPING_FAILED,
                "the select changed while it was filled; nothing was chosen",
            ));
        }
        Ok(json!(ProviderSelectedResult { selected: true }))
    }

    /// Type `value` into the target with trusted input. The `type` and
    /// `type_keys` actions carry `expect_origin`, which the extension checks
    /// against the tab's top-level origin at the moment of typing (E37.10),
    /// so a navigation after the fabric's last origin read types nothing.
    ///
    /// Returns how it was typed, as the node reports it (E59.13, #1321):
    /// `os` (the node's own keyboard), `keys` (trusted keys through the
    /// browser) or `synthetic` (a script, the last resort); `None` from an
    /// older node.
    async fn type_into(
        &self,
        value: &SecretValue,
        target: &Target,
        tab: i64,
        expect: &Origin,
    ) -> Result<(Option<String>, Option<String>), Fail> {
        let expect_origin = Some(expect.to_string());
        let text = || {
            secret_text(value)
                .ok_or_else(|| Fail::new(code::TYPING_FAILED, "the value is not text"))
        };
        if let Some(selector) = &target.selector {
            let done = self
                .op(
                    RemoteAction::Type {
                        selector: selector.clone(),
                        text: text()?,
                        clear: target.clear,
                        submit: target.submit,
                        sensitive: true,
                        expect_origin: expect_origin.clone(),
                        tab_id: Some(tab),
                    },
                    code::TYPING_FAILED,
                )
                .await?;
            return Ok((
                input_method(done.result.as_ref()),
                fallback_code(done.result.as_ref()),
            ));
        }
        let Some(p) = target.point else {
            return Err(Fail::new(code::TYPING_FAILED, "no target"));
        };
        let tab_id = Some(tab);
        self.op(
            RemoteAction::ClickAt {
                x: p.x,
                y: p.y,
                button: Default::default(),
                click_count: None,
                modifiers: Vec::new(),
                report: false,
                tab_id,
            },
            code::TYPING_FAILED,
        )
        .await?;
        if target.clear {
            for (key, modifiers) in [("a", vec!["ctrl".to_string()]), ("Backspace", Vec::new())] {
                self.op(
                    RemoteAction::Key {
                        key: key.into(),
                        modifiers,
                        tab_id,
                    },
                    code::TYPING_FAILED,
                )
                .await?;
            }
        }
        self.op(
            RemoteAction::TypeKeys {
                text: text()?,
                sensitive: true,
                expect_origin: expect_origin.clone(),
                tab_id,
            },
            code::TYPING_FAILED,
        )
        .await?;
        if target.submit {
            self.op(
                RemoteAction::Key {
                    key: "Enter".into(),
                    modifiers: Vec::new(),
                    tab_id,
                },
                code::TYPING_FAILED,
            )
            .await?;
        }
        // `type_keys` is trusted keys through the browser, always.
        Ok((Some("keys".into()), None))
    }
}

/// The input method a node reported for a typing (E59.13): one of the known
/// words, never anything else from the node's answer.
fn input_method(result: Option<&Value>) -> Option<String> {
    let m = result?.get("method")?.as_str()?;
    matches!(m, "os" | "keys" | "synthetic").then(|| m.to_string())
}

/// Why the node did not type with its own keyboard (#1377): the leading
/// `[a-z_]` code of the node's `os_fallback`, at most 40 characters. What
/// follows the code may quote the browser and is never passed on.
fn fallback_code(result: Option<&Value>) -> Option<String> {
    let s = result?.get("os_fallback")?.as_str()?;
    let code: String = s
        .chars()
        .take_while(|c| c.is_ascii_lowercase() || *c == '_')
        .take(40)
        .collect();
    (!code.is_empty()).then_some(code)
}

/// How long a save may take (the provider's own deadline is shorter).
const SAVE_TIMEOUT: Duration = Duration::from_secs(20);

/// What a failed save reports: the failure's code and message, and whether
/// the offer was given back (the owner may try again).
pub(super) struct SaveFailure {
    pub(super) code: &'static str,
    pub(super) message: String,
}

/// Save the sign-in of an answered `credentials` handoff (created with
/// `offer_save`) in the owner's provider: the password goes from this
/// process's memory to the provider's create route with purpose
/// `save_login`, and is zeroed. The offer is consumed only on success: a
/// taken name, an unreachable provider or a refused token puts it back, so
/// the owner can pick another name or try again until it expires. The audit
/// event carries the provider, the origin's host, the purpose and the outcome,
/// never the password or the username.
pub(super) async fn save_login(
    state: &ApiState,
    owner_id: &str,
    provider: &str,
    req: SaveLoginRequest,
) -> Result<SaveLoginResult, SaveFailure> {
    let failure = |f: Fail| SaveFailure {
        code: f.code,
        message: f.message,
    };
    req.validate().map_err(|e| SaveFailure {
        code: "invalid_request",
        message: e.0,
    })?;
    let origin = Origin::from_stored(&req.origin).map_err(|_| SaveFailure {
        code: "invalid_request",
        message: "origin is not a usable page origin (https, or http on loopback)".into(),
    })?;
    let (pid, prov) = state
        .secrets
        .resolve(Some(owner_id), Some(provider))
        .map_err(failure)?;
    let mut audit = Audit {
        event: "secrets.release",
        owner_id: Some(owner_id.to_string()),
        session_id: Uuid::nil(),
        op_id: Uuid::new_v4(),
        run_id: req.run_id.clone(),
        client_label: req.client_label.clone(),
        provider: Some(pid),
        item_id: None,
        field: Some(SecretField::Password.as_str()),
        origin: Some(origin.to_string()),
        purpose: Some(SecretPurpose::SaveLogin.as_str()),
        kind: None,
        count: None,
        amount: None,
        currency: None,
        frame_origin: None,
        released: false,
    };
    let (offer, username, session_id) =
        match state
            .store
            .take_save_offer(req.handoff_id, owner_id, Utc::now())
        {
            Ok(v) => v,
            Err(e) => {
                // A handoff that is not this owner's or has no offer is "not found";
                // a password that is gone is `secret_unavailable`: too late to save.
                let code = match &e {
                    StoreError::SecretUnavailable(_) => "secret_unavailable",
                    StoreError::NotFound(_) => code::NOT_FOUND,
                    _ => "conflict",
                };
                audit.emit(&state.store.log, code);
                return Err(SaveFailure {
                    code,
                    message: e.to_string(),
                });
            }
        };
    audit.session_id = session_id;
    let owner = match OwnerId::new(owner_id) {
        Ok(o) => o,
        Err(m) => {
            state.store.return_save_offer(req.handoff_id, offer);
            return Err(SaveFailure {
                code: code::NO_PROVIDER,
                message: m,
            });
        }
    };
    let new_login = NewLogin {
        owner,
        name: req.name.trim().to_string(),
        username,
        origin,
        // Moved in: wiped when the call is over.
        password: SecretValue::from_string(offer.password.as_str().to_string()),
        run_id: req.run_id.clone(),
        client_label: req.client_label.clone(),
    };
    let result = tokio::time::timeout(SAVE_TIMEOUT, prov.save_login(new_login)).await;
    match result {
        Ok(Ok(saved)) => {
            // Used: the offer is not given back, so its copy is wiped here.
            drop(offer);
            audit.released = true;
            audit.item_id = Some(saved.id.clone());
            audit.emit(&state.store.log, "saved");
            Ok(SaveLoginResult {
                saved: true,
                item_id: Some(saved.id),
            })
        }
        other => {
            let f = match other {
                Ok(Err(e)) => provider_fail(e),
                _ => Fail::new(TIMED_OUT, "the provider did not answer in time"),
            };
            state.store.return_save_offer(req.handoff_id, offer);
            audit.emit(&state.store.log, f.code);
            Err(failure(f))
        }
    }
}

/// Run one provider action to its end and report how it went.
async fn execute(mut run: Run, action: RemoteAction) -> (Run, Result<Value, Fail>) {
    let result = match action {
        RemoteAction::PasskeySignIn {
            selector,
            provider,
            tab_id,
            ..
        } => run.passkey_sign_in(selector, provider, tab_id).await,
        RemoteAction::PasskeyCreate {
            selector,
            provider,
            tab_id,
            ..
        } => run.passkey_create(selector, provider, tab_id).await,
        RemoteAction::SecretsLookup {
            kind,
            provider,
            tab_id,
            ..
        } => run.lookup(kind, provider, tab_id).await,
        RemoteAction::TypeFromProvider {
            item_id,
            field,
            selector,
            point,
            purpose,
            clear,
            submit,
            provider,
            tab_id,
            ..
        } => {
            run.audit.item_id = Some(item_id.clone());
            run.audit.field = Some(field.as_str());
            run.audit.purpose = Some(purpose.as_str());
            run.type_value(
                item_id,
                Source::Field { field, purpose },
                Target {
                    selector,
                    point,
                    clear,
                    submit,
                },
                provider,
                tab_id,
            )
            .await
        }
        RemoteAction::TypeCodeFromProvider {
            item_id,
            selector,
            point,
            clear,
            submit,
            provider,
            tab_id,
            ..
        } => {
            run.audit.item_id = Some(item_id.clone());
            run.audit.field = Some("one_time_code");
            run.audit.purpose = Some(SecretPurpose::Mfa.as_str());
            run.type_value(
                item_id,
                Source::Code,
                Target {
                    selector,
                    point,
                    clear,
                    submit,
                },
                provider,
                tab_id,
            )
            .await
        }
        RemoteAction::TypeCardField {
            item_id,
            field,
            selector,
            point,
            amount,
            currency,
            clear,
            provider,
            tab_id,
            ..
        } => {
            run.audit.item_id = Some(item_id.clone());
            run.audit.field = Some(field.as_str());
            run.audit.purpose = Some(SecretPurpose::Purchase.as_str());
            run.audit.amount = Some(amount.clone());
            run.audit.currency = Some(currency.clone());
            run.type_card(
                item_id,
                field,
                amount,
                currency,
                Target {
                    selector,
                    point,
                    clear,
                    submit: false,
                },
                provider,
                tab_id,
            )
            .await
        }
        RemoteAction::SelectFromProvider {
            item_id,
            field,
            selector,
            part,
            provider,
            tab_id,
            ..
        } => {
            run.audit.item_id = Some(item_id.clone());
            run.audit.field = Some(field.as_str());
            run.audit.purpose = Some(SecretPurpose::Form.as_str());
            run.select_value(item_id, field, selector, part, provider, tab_id)
                .await
        }
        _ => Err(Fail::new("internal", "not a provider action")),
    };
    (run, result)
}

/// Start a provider action: check the session like any action (a `404`,
/// `409 takeover_active` or `409 handoff_pending` is returned to the caller),
/// then run it in the background. Returns the operation as it starts and a
/// handle that yields it once finished.
pub(super) fn start(
    state: &ApiState,
    session_id: Uuid,
    action: RemoteAction,
    timeout: Duration,
) -> Result<(OperationView, tokio::task::JoinHandle<OperationView>), StoreError> {
    let owner = state.store.session_owner(session_id)?;
    let op = state
        .store
        .begin_internal(session_id, action.clone(), timeout)?;
    let (run_id, client_label, kind_event) = match &action {
        RemoteAction::SecretsLookup {
            run_id,
            client_label,
            ..
        } => (run_id.clone(), client_label.clone(), "secrets.lookup"),
        RemoteAction::TypeFromProvider {
            run_id,
            client_label,
            ..
        }
        | RemoteAction::TypeCodeFromProvider {
            run_id,
            client_label,
            ..
        }
        | RemoteAction::SelectFromProvider {
            run_id,
            client_label,
            ..
        }
        | RemoteAction::TypeCardField {
            run_id,
            client_label,
            ..
        } => (run_id.clone(), client_label.clone(), "secrets.release"),
        RemoteAction::PasskeySignIn {
            run_id,
            client_label,
            ..
        } => (run_id.clone(), client_label.clone(), "passkey.sign_in"),
        RemoteAction::PasskeyCreate {
            run_id,
            client_label,
            ..
        } => (run_id.clone(), client_label.clone(), "passkey.create"),
        _ => (None, None, "secrets.release"),
    };
    let kind = match &action {
        RemoteAction::SecretsLookup { kind, .. } => Some(*kind),
        _ => None,
    };
    let run = Run {
        store: state.store.clone(),
        providers: state.secrets.clone(),
        session_id,
        owner: owner.clone(),
        deadline: Instant::now() + timeout,
        audit: Audit {
            event: kind_event,
            owner_id: owner,
            session_id,
            op_id: op.id,
            run_id,
            client_label,
            provider: None,
            item_id: None,
            field: None,
            origin: None,
            purpose: None,
            kind,
            count: None,
            amount: None,
            currency: None,
            frame_origin: None,
            released: false,
        },
    };
    let store = state.store.clone();
    let op_id = op.id;
    let started = op.clone();
    let is_select = matches!(action, RemoteAction::SelectFromProvider { .. });
    // Two tasks: a panic in the inner one still ends the operation, and a
    // caller that goes away does not cancel it half way through a typing.
    let handle = tokio::spawn(async move {
        let worker = tokio::spawn(execute(run, action));
        let outcome = match worker.await {
            Ok((run, result)) => {
                run.audit.emit(
                    &run.store.log,
                    match &result {
                        Ok(_) if is_select => "selected",
                        Ok(_) if run.audit.event == "secrets.release" => "typed",
                        Ok(_) => "ok",
                        Err(f) => f.code,
                    },
                );
                result.map_err(|f| f.text())
            }
            Err(_) => Err(Fail::new("internal", "the provider action failed unexpectedly").text()),
        };
        store.finish_internal(op_id, outcome).unwrap_or(started)
    });
    Ok((op, handle))
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_node_fallback_reason_passes_as_its_code_only() {
        // #1377: the reason reaches the run's step; nothing after the code (it may quote the browser).
        use serde_json::json;
        let r = |v: serde_json::Value| super::fallback_code(Some(&v));
        assert_eq!(
            r(json!({"method": "keys", "os_fallback": "field_not_focused"})).as_deref(),
            Some("field_not_focused")
        );
        assert_eq!(
            r(json!({"os_fallback": "begin:Sign in to AT&T"})).as_deref(),
            Some("begin")
        );
        assert_eq!(r(json!({"os_fallback": "Sign in"})), None);
        assert_eq!(r(json!({"method": "os"})), None);
        assert_eq!(super::fallback_code(None), None);
    }

    use super::*;
    use hexactra_credential_resolver::test_provider::TestProvider;

    fn test_req() -> RegisterSecretsProviderRequest {
        RegisterSecretsProviderRequest {
            kind: SecretsProviderKind::Test,
            base_url: None,
            access_token: Some("token-canary-not-logged".into()),
            expires_at: None,
            settings: None,
        }
    }

    #[test]
    fn registrations_are_per_owner_and_never_show_a_token() {
        let r = SecretsProviders::default();
        let v = r.register("user-a", "test", test_req()).unwrap();
        assert_eq!(
            (v.owner_id.as_str(), v.provider.as_str()),
            ("user-a", "test")
        );
        assert!(!serde_json::to_string(&v).unwrap().contains("token-canary"));
        assert!(!format!("{:?}", test_req()).contains("token-canary"));
        assert_eq!(r.list("user-a").len(), 1);
        assert!(r.list("user-b").is_empty());
        assert!(r.resolve(Some("user-a"), None).is_ok());
        assert_eq!(
            r.resolve(Some("user-b"), None).err().unwrap().code,
            code::NO_PROVIDER
        );
        assert_eq!(r.resolve(None, None).err().unwrap().code, code::NO_PROVIDER);
        assert!(r.remove("user-a", "test"));
        assert!(!r.remove("user-a", "test"));
        assert_eq!(
            r.resolve(Some("user-a"), None).err().unwrap().code,
            code::NO_PROVIDER
        );
    }

    #[test]
    fn several_providers_need_a_name() {
        let r = SecretsProviders::default();
        for id in ["test", "other"] {
            r.register_provider(
                "user-a",
                id,
                Arc::new(TestProvider::with_fixture()),
                SecretsProviderKind::Test,
                None,
            );
        }
        assert_eq!(
            r.resolve(Some("user-a"), None).err().unwrap().code,
            code::PROVIDER_REQUIRED
        );
        assert_eq!(r.resolve(Some("user-a"), Some("other")).unwrap().0, "other");
        assert_eq!(
            r.resolve(Some("user-a"), Some("nope")).err().unwrap().code,
            code::NO_PROVIDER
        );
    }

    #[test]
    fn invalid_and_unsupported_registrations() {
        let r = SecretsProviders::default();
        assert!(matches!(
            r.register("", "test", test_req()),
            Err(RegisterError::Invalid(_))
        ));
        assert!(matches!(
            r.register("user-a", "Bad Id", test_req()),
            Err(RegisterError::Invalid(_))
        ));
        let mut past = test_req();
        past.expires_at = Some(Utc::now() - chrono::Duration::seconds(1));
        assert!(matches!(
            r.register("user-a", "test", past),
            Err(RegisterError::Invalid(_))
        ));
        let mut bad_url = test_req();
        bad_url.base_url = Some("http://vault.example.test".into());
        assert!(matches!(
            r.register("user-a", "test", bad_url),
            Err(RegisterError::Invalid(_))
        ));
        // A console provider needs its callback address, credential and expiry (E37.5).
        let mut console = test_req();
        console.kind = SecretsProviderKind::Console;
        assert!(matches!(
            r.register("user-a", "builtin", console),
            Err(RegisterError::Invalid(_))
        ));
        let console_ok = || RegisterSecretsProviderRequest {
            kind: SecretsProviderKind::Console,
            base_url: Some("http://api:3000/api/internal/secrets-store/v1".into()),
            access_token: Some("sct_canary-token-not-logged".into()),
            expires_at: Some(Utc::now() + chrono::Duration::minutes(5)),
            settings: None,
        };
        let v = r.register("user-a", "builtin", console_ok()).unwrap();
        assert_eq!(v.kind, SecretsProviderKind::Console);
        assert!(!serde_json::to_string(&v).unwrap().contains("canary-token"));
        let mut public_http = console_ok();
        public_http.base_url = Some("http://console.example.test/x".into());
        assert!(matches!(
            r.register("user-b", "builtin", public_http),
            Err(RegisterError::Invalid(_))
        ));
    }

    #[test]
    fn a_vault_registration_needs_url_token_and_expiry_and_keeps_no_copy() {
        let r = SecretsProviders::default();
        let good = || RegisterSecretsProviderRequest {
            kind: SecretsProviderKind::Vault,
            base_url: Some("https://vault.example.test".into()),
            access_token: Some("oat_canary-token-not-logged".into()),
            expires_at: Some(Utc::now() + chrono::Duration::minutes(5)),
            settings: None,
        };
        let v = r.register("user-a", "vault", good()).unwrap();
        assert_eq!(v.kind, SecretsProviderKind::Vault);
        assert_eq!(v.base_url.as_deref(), Some("https://vault.example.test"));
        assert!(!serde_json::to_string(&v).unwrap().contains("canary-token"));
        assert_eq!(r.resolve(Some("user-a"), None).unwrap().0, "vault");
        // Registering again replaces the provider (and so its token).
        r.register("user-a", "vault", good()).unwrap();
        assert_eq!(r.list("user-a").len(), 1);
        for broken in [
            |q: &mut RegisterSecretsProviderRequest| q.base_url = None,
            |q: &mut RegisterSecretsProviderRequest| q.access_token = None,
            |q: &mut RegisterSecretsProviderRequest| q.expires_at = None,
            |q: &mut RegisterSecretsProviderRequest| {
                q.base_url = Some("http://vault.example.test".into())
            },
            |q: &mut RegisterSecretsProviderRequest| {
                q.base_url = Some("https://10.0.0.1@evil.test".into())
            },
            |q: &mut RegisterSecretsProviderRequest| q.access_token = Some("has space".into()),
        ] {
            let mut q = good();
            broken(&mut q);
            assert!(matches!(
                r.register("user-b", "vault", q),
                Err(RegisterError::Invalid(_))
            ));
        }
        assert!(r.list("user-b").is_empty());
    }

    #[test]
    fn an_expired_registration_is_gone() {
        let r = SecretsProviders::default();
        r.register_provider(
            "user-a",
            "test",
            Arc::new(TestProvider::with_fixture()),
            SecretsProviderKind::Test,
            Some(Utc::now() - chrono::Duration::seconds(1)),
        );
        assert!(r.list("user-a").is_empty());
        assert_eq!(
            r.resolve(Some("user-a"), None).err().unwrap().code,
            code::NO_PROVIDER
        );
    }

    #[test]
    fn secret_text_wipes_what_is_not_text() {
        assert_eq!(
            secret_text(&SecretValue::new(b"plain".to_vec())).as_deref(),
            Some("plain")
        );
        assert!(secret_text(&SecretValue::new(vec![0xff, 0xfe, 0x00])).is_none());
    }

    fn opts(list: &[(&str, &str)]) -> Vec<SelectOption> {
        list.iter()
            .map(|(v, t)| SelectOption {
                value: v.to_string(),
                text: t.to_string(),
            })
            .collect()
    }

    #[test]
    fn options_are_matched_by_value_or_text_and_a_date_by_its_part() {
        let countries = opts(&[("", "Choose"), ("us", "United  States"), ("ca", "Canada")]);
        assert_eq!(choose_option(&countries, "canada", None), Some(2));
        assert_eq!(choose_option(&countries, " CA ", None), Some(2));
        assert_eq!(choose_option(&countries, "united states", None), Some(1));
        assert_eq!(choose_option(&countries, "France", None), None);
        assert_eq!(choose_option(&countries, "", None), None);

        let months = opts(&[
            ("", "Month"),
            ("1", "Jan"),
            ("3", "03 - March"),
            ("12", "December"),
        ]);
        for date in [
            "1990-03-27",
            "1990/03/27",
            "19900327",
            "1990-03-27T00:00:00Z",
        ] {
            assert_eq!(
                choose_option(&months, date, Some(SelectPart::Month)),
                Some(2),
                "{date}"
            );
        }
        assert_eq!(
            choose_option(&months, "2001-12-01", Some(SelectPart::Month)),
            Some(3)
        );
        assert_eq!(
            choose_option(&months, "2001-02-01", Some(SelectPart::Month)),
            None
        );
        let days = opts(&[("", "Day"), ("07", "7"), ("27", "27")]);
        assert_eq!(
            choose_option(&days, "1990-03-27", Some(SelectPart::Day)),
            Some(2)
        );
        assert_eq!(
            choose_option(&days, "1990-03-07", Some(SelectPart::Day)),
            Some(1)
        );
        let years = opts(&[("1989", "1989"), ("1990", "1990")]);
        assert_eq!(
            choose_option(&years, "1990-03-27", Some(SelectPart::Year)),
            Some(1)
        );
        // A value that is not a date has no date part.
        assert_eq!(
            choose_option(&years, "March 27th", Some(SelectPart::Year)),
            None
        );
        assert_eq!(parse_date("1990-13-01"), None);
        assert_eq!(parse_date("90-03-27"), None);
    }

    #[test]
    fn the_scripts_splice_only_a_quoted_selector_and_numbers() {
        let evil = "a\"]);alert(1);//";
        for script in [list_options_script(evil), choose_option_script(evil, 3, 12)] {
            // The selector is one JSON string literal.
            assert!(
                script.contains(&serde_json::to_string(evil).unwrap()),
                "{script}"
            );
        }
        assert!(choose_option_script("#m", 3, 12).contains("selectedIndex=3"));
    }

    #[test]
    fn a_sensitive_field_needs_https() {
        let https = Origin::from_browser_url("https://app.example.test/").unwrap();
        let http = Origin::from_browser_url("http://127.0.0.1:8080/").unwrap();
        assert!(require_secure(SecretField::IdNumber, &https).is_ok());
        assert_eq!(
            require_secure(SecretField::IdNumber, &http)
                .err()
                .unwrap()
                .code,
            code::INSECURE_ORIGIN
        );
        assert!(require_secure(SecretField::City, &http).is_ok());
        assert!(require_secure(SecretField::Password, &http).is_ok());
    }
}
