//! SweetDeck Pro licensing through Polar license keys.
//!
//! Pro gates two actions: posting to more than one column at once, and
//! scheduling a post. Everything else is free — columns, ad blocking,
//! posting to a single column right now, retries and target checks. The
//! check sits in the `create_post` command. A key is bought on Polar (the merchant
//! of record) and entered in the shell's Pro dialog. The app talks to Polar's
//! *customer-portal* license-key endpoints, which take no credentials by
//! design (they exist for desktop clients) — only the organization id and
//! the key itself:
//!
//! * `activate` registers this computer as an activation of the key and
//!   returns an `activation_id`. Keys without an activation limit refuse
//!   this (403) and are validated bare instead.
//! * `validate` re-checks the key (+ activation) and refreshes its details.
//! * `deactivate` releases the activation so the key can move elsewhere.
//!
//! The outcome is cached in `license.json` next to `deck.json`. A background
//! thread re-validates once a day. While Polar is unreachable the last
//! successful check keeps Pro on for [`GRACE`]; after that the tier drops to
//! free until a check succeeds. A rejection from Polar (key revoked or
//! expired, activation removed) drops the tier at once. Posts already queued
//! are not touched.
//!
//! Configuration is compiled in from the environment at build time (see
//! docs/LICENSING.md): `SWEETDECK_POLAR_ORG_ID`, `SWEETDECK_CHECKOUT_URL`
//! and, for Polar's sandbox, `SWEETDECK_POLAR_API`. Debug builds without a
//! stored key run as Pro so development is not gated; `SWEETDECK_LICENSE=free`
//! exercises the free tier.

use std::{
    fs,
    path::PathBuf,
    sync::Mutex,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget, Manager, Runtime};

use crate::columns::{DeckError, SHELL_WEBVIEW};
use crate::posts::now_ms;

const fn env_or(value: Option<&'static str>, default: &'static str) -> &'static str {
    match value {
        Some(v) => v,
        None => default,
    }
}

/// Polar organization whose keys this build accepts. Public, not a secret.
pub const ORGANIZATION_ID: &str = env_or(option_env!("SWEETDECK_POLAR_ORG_ID"), "");
/// Where "Buy SweetDeck Pro" sends the browser (a Polar checkout link).
pub const CHECKOUT_URL: &str = env_or(option_env!("SWEETDECK_CHECKOUT_URL"), "");
/// `https://sandbox-api.polar.sh` while testing against Polar's sandbox.
const API_BASE: &str = env_or(option_env!("SWEETDECK_POLAR_API"), "https://api.polar.sh");

const LICENSE_FILE: &str = "license.json";
pub const LICENSE_EVENT: &str = "deck://license";

/// How long a key stays Pro on the strength of its last successful check.
const GRACE: Duration = Duration::from_secs(14 * 24 * 60 * 60);
/// Age of the last successful check after which the background thread re-validates.
const RECHECK: Duration = Duration::from_secs(24 * 60 * 60);
/// Background loop period; a failed check is retried every tick.
const TICK: Duration = Duration::from_secs(60 * 60);
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(3);
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);

// -------------------------------------------------------------------- types

/// What `license.json` holds.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    key: String,
    /// None for keys without activation limits (validated bare).
    #[serde(default)]
    activation_id: Option<String>,
    #[serde(default)]
    display_key: String,
    #[serde(default)]
    email: Option<String>,
    /// RFC 3339, as Polar reports it; None = perpetual.
    #[serde(default)]
    expires_at: Option<String>,
    /// epoch ms
    activated_at: i64,
    /// epoch ms of the last successful validation
    validated_at: i64,
}

#[derive(Debug, Clone)]
enum Failure {
    /// Polar answered and said no: revoked, expired, activation gone.
    Rejected(String),
    /// No usable answer: offline, timeout, 5xx.
    Unreachable(String),
}

#[derive(Default)]
struct Inner {
    stored: Option<Stored>,
    /// Outcome of the latest check this session; None until one has run.
    failure: Option<Failure>,
}

/// Managed Tauri state.
#[derive(Default)]
pub struct LicenseState {
    inner: Mutex<Inner>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LicenseKind {
    /// No key on this computer.
    Unlicensed,
    /// Key checked and good.
    Active,
    /// Key good at the last check; Polar unreachable since, inside the grace period.
    Offline,
    /// Polar unreachable for longer than the grace period.
    Lapsed,
    /// Polar rejected the key.
    Invalid,
    /// Debug build without a key.
    Dev,
}

/// What the shell renders (`get_license`, `deck://license`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LicenseStatus {
    pub pro: bool,
    pub state: LicenseKind,
    pub display_key: Option<String>,
    pub email: Option<String>,
    pub activated_at: Option<i64>,
    pub validated_at: Option<i64>,
    pub expires_at: Option<String>,
    /// Days of grace left while `Offline`.
    pub grace_days_left: Option<u32>,
    /// Why the state is what it is: the last error, or empty.
    pub message: String,
    pub checkout_url: Option<String>,
    /// false → this build has no organization id and cannot check keys.
    pub configured: bool,
}

// ------------------------------------------------------------------ status

pub fn checkout_url() -> Option<&'static str> {
    (!CHECKOUT_URL.is_empty()).then_some(CHECKOUT_URL)
}

fn configured() -> bool {
    !ORGANIZATION_ID.is_empty()
}

fn dev_override(inner: &Inner) -> bool {
    cfg!(debug_assertions)
        && inner.stored.is_none()
        && std::env::var("SWEETDECK_LICENSE").map(|v| v != "free").unwrap_or(true)
}

fn compute(inner: &Inner) -> LicenseStatus {
    let base = |pro: bool, state: LicenseKind, message: String| LicenseStatus {
        pro,
        state,
        display_key: None,
        email: None,
        activated_at: None,
        validated_at: None,
        expires_at: None,
        grace_days_left: None,
        message,
        checkout_url: checkout_url().map(str::to_string),
        configured: configured(),
    };

    let Some(s) = &inner.stored else {
        return if dev_override(inner) {
            base(true, LicenseKind::Dev, String::new())
        } else {
            base(false, LicenseKind::Unlicensed, String::new())
        };
    };

    let age = (now_ms() - s.validated_at).max(0) as u128;
    let grace = GRACE.as_millis();
    let (pro, state, message, grace_days_left) = match &inner.failure {
        Some(Failure::Rejected(m)) => (false, LicenseKind::Invalid, m.clone(), None),
        Some(Failure::Unreachable(m)) if age <= grace => {
            let left = ((grace - age) as f64 / Duration::from_secs(86_400).as_millis() as f64).ceil() as u32;
            (true, LicenseKind::Offline, m.clone(), Some(left.max(1)))
        }
        Some(Failure::Unreachable(m)) => (false, LicenseKind::Lapsed, m.clone(), None),
        // No check yet this session: trust the cache; the background thread
        // runs within seconds of launch and corrects this if needed.
        None => (true, LicenseKind::Active, String::new(), None),
    };

    let mut status = base(pro, state, message);
    status.display_key = Some(s.display_key.clone());
    status.email = s.email.clone();
    status.activated_at = Some(s.activated_at);
    status.validated_at = Some(s.validated_at);
    status.expires_at = s.expires_at.clone();
    status.grace_days_left = grace_days_left;
    status
}

pub fn status<R: Runtime>(app: &AppHandle<R>) -> LicenseStatus {
    let state = app.state::<LicenseState>();
    let inner = state.inner.lock().unwrap();
    compute(&inner)
}

pub fn is_pro<R: Runtime>(app: &AppHandle<R>) -> bool {
    status(app).pro
}

/// Gate for Pro-only commands.
pub fn require_pro<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    if is_pro(app) {
        Ok(())
    } else {
        Err("Posting to several columns at once and scheduling are part of SweetDeck Pro. Open ★ Upgrade in the top bar to enter a license key.".into())
    }
}

fn emit<R: Runtime>(app: &AppHandle<R>, status: &LicenseStatus) {
    let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), LICENSE_EVENT, status);
}

// ------------------------------------------------------------- persistence

fn path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, DeckError> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir)?;
    Ok(dir.join(LICENSE_FILE))
}

/// Reads `license.json` into the managed state. Called once at startup.
pub fn load<R: Runtime>(app: &AppHandle<R>) {
    let stored = match path(app) {
        Ok(p) if p.exists() => match fs::read_to_string(&p).map_err(DeckError::from).and_then(|raw| Ok(serde_json::from_str::<Stored>(&raw)?)) {
            Ok(s) => Some(s),
            Err(e) => {
                log::error!("license.json is unreadable ({e}); moving it aside");
                let _ = fs::rename(&p, p.with_extension("json.broken"));
                None
            }
        },
        Ok(_) => None,
        Err(e) => {
            log::error!("cannot resolve the license file: {e}");
            None
        }
    };
    let state = app.state::<LicenseState>();
    state.inner.lock().unwrap().stored = stored;
}

fn save<R: Runtime>(app: &AppHandle<R>, stored: Option<&Stored>) {
    let result: Result<(), DeckError> = (|| {
        let p = path(app)?;
        match stored {
            Some(s) => {
                let tmp = p.with_extension("json.tmp");
                fs::write(&tmp, serde_json::to_vec_pretty(s)?)?;
                fs::rename(tmp, p)?;
            }
            None => {
                if p.exists() {
                    fs::remove_file(p)?;
                }
            }
        }
        Ok(())
    })();
    if let Err(e) = result {
        log::error!("could not write license.json: {e}");
    }
}

// ----------------------------------------------------------------- Polar

/// POSTs JSON to a customer-portal endpoint. `Err` = no usable answer
/// (network, timeout, unparsable body); HTTP errors come back as `Ok`.
fn post(endpoint: &str, body: &Value) -> Result<(u16, Value), String> {
    let agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(HTTP_TIMEOUT))
        .user_agent(concat!("SweetDeck/", env!("CARGO_PKG_VERSION")))
        .build()
        .new_agent();
    let url = format!("{API_BASE}/v1/customer-portal/license-keys/{endpoint}");
    let mut response = agent
        .post(&url)
        .send_json(body)
        .map_err(|e| format!("Polar could not be reached: {e}"))?;
    let code = response.status().as_u16();
    let text = response
        .body_mut()
        .read_to_string()
        .map_err(|e| format!("Polar's answer could not be read: {e}"))?;
    let value = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    Ok((code, value))
}

/// Polar's error text: `detail` is a string for business errors and, for a
/// 422, a list of `{loc, msg}` objects (e.g. an organization id that is not
/// a v4 UUID — a build misconfiguration worth reading verbatim).
fn detail(v: &Value) -> String {
    match v.get("detail") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                let msg = str_at(item, &["msg"]).unwrap_or("invalid request");
                match item.get("loc").and_then(Value::as_array) {
                    Some(loc) => format!(
                        "{msg} ({})",
                        loc.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(".")
                    ),
                    None => msg.to_string(),
                }
            })
            .collect::<Vec<_>>()
            .join("; "),
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

fn str_at<'a>(v: &'a Value, path: &[&str]) -> Option<&'a str> {
    let mut cur = v;
    for key in path {
        cur = cur.get(*key)?;
    }
    cur.as_str()
}

fn rejection(code: u16, detail: &str) -> String {
    let why = if detail.is_empty() { format!("HTTP {code}") } else { detail.to_string() };
    format!("Polar no longer accepts this key: {why}.")
}

fn label() -> String {
    let host = gethostname::gethostname().to_string_lossy().trim().to_string();
    let os = match std::env::consts::OS {
        "macos" => "macOS",
        "linux" => "Linux",
        other => other,
    };
    if host.is_empty() {
        format!("SweetDeck on {os}")
    } else {
        format!("{host} ({os})")
    }
}

/// Enters a key: activates it for this computer (or validates it bare when
/// the key has no activation limit), stores it and returns the new status.
pub fn activate<R: Runtime>(app: &AppHandle<R>, key: &str) -> Result<LicenseStatus, String> {
    let key = key.trim();
    if key.is_empty() {
        return Err("Enter a license key.".into());
    }
    if !configured() {
        return Err("This build of SweetDeck has no Polar organization configured, so keys cannot be checked (see docs/LICENSING.md).".into());
    }

    let meta = json!({
        "app": "sweetdeck",
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
    });
    let (code, v) = post(
        "activate",
        &json!({ "key": key, "organization_id": ORGANIZATION_ID, "label": label(), "meta": meta }),
    )?;
    let now = now_ms();
    let stored = match code {
        200 => Stored {
            key: key.to_string(),
            activation_id: str_at(&v, &["id"]).map(str::to_string),
            display_key: str_at(&v, &["license_key", "display_key"]).unwrap_or_default().to_string(),
            email: str_at(&v, &["license_key", "customer", "email"]).map(str::to_string),
            expires_at: str_at(&v, &["license_key", "expires_at"]).map(str::to_string),
            activated_at: now,
            validated_at: now,
        },
        403 => {
            // Either the key has no activation limit (then a bare validate
            // succeeds) or it is used up / revoked (then it fails too).
            let why = detail(&v);
            let (c2, v2) = post("validate", &json!({ "key": key, "organization_id": ORGANIZATION_ID }))?;
            if c2 != 200 {
                return Err(if why.to_lowercase().contains("limit") {
                    "This key is already active on its maximum number of computers. Deactivate it on one of them (or from your Polar customer portal) and try again.".to_string()
                } else {
                    rejection(403, &why)
                });
            }
            Stored {
                key: key.to_string(),
                activation_id: None,
                display_key: str_at(&v2, &["display_key"]).unwrap_or_default().to_string(),
                email: str_at(&v2, &["customer", "email"]).map(str::to_string),
                expires_at: str_at(&v2, &["expires_at"]).map(str::to_string),
                activated_at: now,
                validated_at: now,
            }
        }
        404 => return Err("Polar does not know this key. Compare it with the one in your receipt email or customer portal.".into()),
        other => return Err(format!("Polar answered {other}: {}", detail(&v))),
    };

    let state = app.state::<LicenseState>();
    let status = {
        let mut inner = state.inner.lock().unwrap();
        inner.stored = Some(stored);
        inner.failure = None;
        save(app, inner.stored.as_ref());
        compute(&inner)
    };
    log::info!("license activated ({})", status.display_key.as_deref().unwrap_or("?"));
    emit(app, &status);
    Ok(status)
}

/// Re-validates the stored key with Polar and returns the resulting status.
/// Never fails: an unreachable Polar is a status, not an error.
pub fn refresh<R: Runtime>(app: &AppHandle<R>) -> LicenseStatus {
    let state = app.state::<LicenseState>();
    let Some(stored) = state.inner.lock().unwrap().stored.clone() else {
        return status(app);
    };

    let outcome: Result<Value, Failure> = if !configured() {
        Err(Failure::Unreachable("This build has no Polar organization configured.".into()))
    } else {
        let mut body = json!({ "key": stored.key, "organization_id": ORGANIZATION_ID });
        if let Some(id) = &stored.activation_id {
            body["activation_id"] = Value::String(id.clone());
        }
        match post("validate", &body) {
            Ok((200, v)) => Ok(v),
            Ok((code @ (403 | 404), v)) => Err(Failure::Rejected(rejection(code, &detail(&v)))),
            Ok((code, v)) => Err(Failure::Unreachable(format!("Polar answered {code}: {}", detail(&v)))),
            Err(e) => Err(Failure::Unreachable(e)),
        }
    };

    let status = {
        let mut inner = state.inner.lock().unwrap();
        match outcome {
            Ok(v) => {
                if let Some(s) = inner.stored.as_mut() {
                    if let Some(dk) = str_at(&v, &["display_key"]) {
                        s.display_key = dk.to_string();
                    }
                    if let Some(email) = str_at(&v, &["customer", "email"]) {
                        s.email = Some(email.to_string());
                    }
                    s.expires_at = str_at(&v, &["expires_at"]).map(str::to_string);
                    s.validated_at = now_ms();
                }
                inner.failure = None;
                save(app, inner.stored.as_ref());
            }
            Err(f) => {
                match &f {
                    Failure::Rejected(m) => log::warn!("license rejected: {m}"),
                    Failure::Unreachable(m) => log::info!("license check skipped: {m}"),
                }
                inner.failure = Some(f);
            }
        }
        compute(&inner)
    };
    emit(app, &status);
    status
}

/// Removes the key from this computer and releases its activation on Polar.
/// The local copy goes even when Polar cannot be reached; the status message
/// then says the activation still counts against the key.
pub fn deactivate<R: Runtime>(app: &AppHandle<R>) -> Result<LicenseStatus, String> {
    let state = app.state::<LicenseState>();
    let Some(stored) = state.inner.lock().unwrap().stored.clone() else {
        return Ok(status(app));
    };

    let mut note = String::new();
    if let (Some(id), true) = (&stored.activation_id, configured()) {
        let body = json!({ "key": stored.key, "organization_id": ORGANIZATION_ID, "activation_id": id });
        match post("deactivate", &body) {
            Ok((200 | 204 | 404, _)) => {}
            Ok((code, v)) => {
                note = format!("Polar did not release this computer's activation ({code}: {}); it still counts against the key.", detail(&v));
            }
            Err(e) => {
                note = format!("{e} This computer's activation still counts against the key; remove it from your Polar customer portal if you do not come back online here.");
            }
        }
    }

    let mut status = {
        let mut inner = state.inner.lock().unwrap();
        inner.stored = None;
        inner.failure = None;
        save(app, None);
        compute(&inner)
    };
    if !note.is_empty() {
        status.message = note;
    }
    log::info!("license removed from this computer");
    emit(app, &status);
    Ok(status)
}

// -------------------------------------------------------------- background

/// Re-validates the stored key shortly after launch and then once a day
/// (hourly while the last attempt failed), pushing the status to the shell.
pub fn start_revalidation<R: Runtime>(app: AppHandle<R>) {
    std::thread::Builder::new()
        .name("sweetdeck-license".into())
        .spawn(move || {
            std::thread::sleep(FIRST_CHECK_DELAY);
            loop {
                let due = {
                    let state = app.state::<LicenseState>();
                    let inner = state.inner.lock().unwrap();
                    match &inner.stored {
                        None => false,
                        Some(s) => {
                            inner.failure.is_some()
                                || (now_ms() - s.validated_at).max(0) as u128 >= RECHECK.as_millis()
                        }
                    }
                };
                if due {
                    refresh(&app);
                }
                std::thread::sleep(TICK);
            }
        })
        .expect("failed to start the license thread");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(validated_ago: Duration) -> Stored {
        Stored {
            key: "SWEETDECK-TEST".into(),
            activation_id: Some("act".into()),
            display_key: "****-TEST".into(),
            email: Some("buyer@example.com".into()),
            expires_at: None,
            activated_at: now_ms() - 1_000,
            validated_at: now_ms() - validated_ago.as_millis() as i64,
        }
    }

    fn inner(stored: Option<Stored>, failure: Option<Failure>) -> Inner {
        Inner { stored, failure }
    }

    #[test]
    fn no_key_is_free_unless_dev_override() {
        let s = compute(&inner(None, None));
        if cfg!(debug_assertions) && std::env::var("SWEETDECK_LICENSE").map(|v| v != "free").unwrap_or(true) {
            assert_eq!(s.state, LicenseKind::Dev);
            assert!(s.pro);
        } else {
            assert_eq!(s.state, LicenseKind::Unlicensed);
            assert!(!s.pro);
        }
        assert!(s.display_key.is_none());
    }

    #[test]
    fn cached_key_is_pro_before_the_first_check() {
        // Even a stale cache counts until a check says otherwise.
        let s = compute(&inner(Some(stored(Duration::from_secs(40 * 86_400))), None));
        assert_eq!(s.state, LicenseKind::Active);
        assert!(s.pro);
        assert_eq!(s.display_key.as_deref(), Some("****-TEST"));
        assert_eq!(s.email.as_deref(), Some("buyer@example.com"));
    }

    #[test]
    fn unreachable_inside_grace_is_offline_pro() {
        let s = compute(&inner(
            Some(stored(Duration::from_secs(10 * 86_400))),
            Some(Failure::Unreachable("no network".into())),
        ));
        assert_eq!(s.state, LicenseKind::Offline);
        assert!(s.pro);
        assert_eq!(s.grace_days_left, Some(4));
        assert_eq!(s.message, "no network");
    }

    #[test]
    fn unreachable_past_grace_lapses() {
        let s = compute(&inner(
            Some(stored(Duration::from_secs(15 * 86_400))),
            Some(Failure::Unreachable("no network".into())),
        ));
        assert_eq!(s.state, LicenseKind::Lapsed);
        assert!(!s.pro);
        assert_eq!(s.grace_days_left, None);
    }

    #[test]
    fn rejection_drops_pro_immediately() {
        let s = compute(&inner(
            Some(stored(Duration::from_secs(60))),
            Some(Failure::Rejected("revoked".into())),
        ));
        assert_eq!(s.state, LicenseKind::Invalid);
        assert!(!s.pro);
        assert_eq!(s.message, "revoked");
    }

    #[test]
    fn polar_error_detail_is_extracted() {
        let v: Value = serde_json::from_str(r#"{"error":"ResourceNotFound","detail":"License key not found"}"#).unwrap();
        assert_eq!(detail(&v), "License key not found");
        assert_eq!(detail(&Value::Null), "");
        let v422: Value = serde_json::from_str(
            r#"{"error":"RequestValidationError","detail":[{"type":"uuid_version","loc":["body","organization_id"],"msg":"UUID version 4 expected"}]}"#,
        )
        .unwrap();
        assert_eq!(detail(&v422), "UUID version 4 expected (body.organization_id)");
        assert_eq!(rejection(404, &detail(&v)), "Polar no longer accepts this key: License key not found.");
        assert_eq!(rejection(403, ""), "Polar no longer accepts this key: HTTP 403.");
    }

    #[test]
    fn nested_fields_are_read_from_activation_payload() {
        let v: Value = serde_json::from_str(
            r#"{"id":"act-1","license_key":{"display_key":"****-ABCD","expires_at":null,"customer":{"email":"a@b.c"}}}"#,
        )
        .unwrap();
        assert_eq!(str_at(&v, &["id"]), Some("act-1"));
        assert_eq!(str_at(&v, &["license_key", "display_key"]), Some("****-ABCD"));
        assert_eq!(str_at(&v, &["license_key", "customer", "email"]), Some("a@b.c"));
        assert_eq!(str_at(&v, &["license_key", "expires_at"]), None);
        assert_eq!(str_at(&v, &["missing", "path"]), None);
    }
}
