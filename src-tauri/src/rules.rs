//! Site rules: the per-platform stripping injections and the ad-filter
//! lists, with signed out-of-band updates.
//!
//! The rules are data the sites invalidate. A markup change on x.com breaks
//! `injections/x.js` until it is adjusted, and the filter lists age by the
//! day. A notarized release for every such fix does not scale across six
//! sites, so the app also fetches a *rule bundle* from the URL in
//! `tauri.conf.json` (`plugins.rules.url`):
//!
//! ```text
//! <url>/manifest.json       version, app requirement, sha256 of every file
//! <url>/manifest.json.sig   minisign signature of manifest.json (`tauri signer`)
//! <url>/blobs/<sha256>      the files, content-addressed
//! ```
//!
//! Trust model. The manifest must verify against the public key compiled into
//! the binary (`plugins.rules.pubkey`); every file must hash to the sha256 the
//! manifest names; the manifest must target this app version (`app`, a semver
//! requirement) and carry a `version` above the one in use. Anything else is
//! logged and ignored, and the current rules stay. The copy compiled into the
//! binary (`src-tauri/injections/`, `src-tauri/adblock/`) is the floor: a
//! fresh install works offline, and if the server disappears the app keeps
//! the last verified bundle from disk and the compiled-in rules after that.
//! A release that bundles newer rules than the cache supersedes the cache.
//!
//! A rule set is an immutable `Arc`. A webview takes the set current at its
//! creation, because its document-start script is fixed for its lifetime, so
//! a newer set reaches a column on its next reload (the column's webview is
//! recreated when its rules are stale, see `columns::respawn_column`) and
//! reaches new columns at once. The filter lists are recompiled in the
//! background (`adblock::refresh`). `scripts/rules-pack.sh` builds and signs
//! a bundle from the repository.

use std::{
    collections::{BTreeMap, HashMap},
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, EventTarget, Manager, Runtime};

use crate::{adblock, columns::SHELL_WEBVIEW, platforms::Platform};

pub const RULES_EVENT: &str = "deck://rules";

/// Manifest format this build understands.
const FORMAT: u32 = 1;
const MANIFEST: &str = "manifest.json";
const MANIFEST_SIG: &str = "manifest.json.sig";
const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// Launch is busy enough (columns, first-run list compilation); the first
/// check waits this long.
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);
const MANIFEST_LIMIT: u64 = 1 << 20;
const SIG_LIMIT: u64 = 8 << 10;
const BLOB_LIMIT: u64 = 32 << 20;

pub const COMMON_JS: &str = "injections/common.js";
pub const POSTER_JS: &str = "injections/poster.js";
pub const REMOVER_JS: &str = "injections/remover.js";
pub const EASYLIST: &str = "adblock/easylist.txt";
pub const EASYPRIVACY: &str = "adblock/easyprivacy.txt";

/// Every file a rule set provides, with the copy compiled into the binary.
/// A bundle must contain all of these paths except [`OPTIONAL`] ones; extra
/// entries are ignored.
const BUNDLED: &[(&str, &str)] = &[
    (COMMON_JS, include_str!("../injections/common.js")),
    (POSTER_JS, include_str!("../injections/poster.js")),
    (REMOVER_JS, include_str!("../injections/remover.js")),
    ("injections/x.css", include_str!("../injections/x.css")),
    ("injections/x.js", include_str!("../injections/x.js")),
    ("injections/threads.css", include_str!("../injections/threads.css")),
    ("injections/threads.js", include_str!("../injections/threads.js")),
    ("injections/facebook.css", include_str!("../injections/facebook.css")),
    ("injections/facebook.js", include_str!("../injections/facebook.js")),
    ("injections/linkedin.css", include_str!("../injections/linkedin.css")),
    ("injections/linkedin.js", include_str!("../injections/linkedin.js")),
    ("injections/instagram.css", include_str!("../injections/instagram.css")),
    ("injections/instagram.js", include_str!("../injections/instagram.js")),
    ("injections/tiktok.css", include_str!("../injections/tiktok.css")),
    ("injections/tiktok.js", include_str!("../injections/tiktok.js")),
    (EASYLIST, include_str!("../adblock/easylist.txt")),
    (EASYPRIVACY, include_str!("../adblock/easyprivacy.txt")),
];

/// Version of the compiled-in copy. `scripts/rules-pack.sh` writes the
/// number it publishes here, so a release built afterwards carries the same
/// version as the bundle and neither supersedes the other by accident.
const BUNDLED_VERSION: &str = include_str!("../rules.version");

pub fn css_path(platform: Platform) -> String {
    format!("injections/{}.css", platform.id())
}

pub fn js_path(platform: Platform) -> String {
    format!("injections/{}.js", platform.id())
}

fn bundled_version() -> u64 {
    BUNDLED_VERSION.trim().parse().unwrap_or(0)
}

fn bundled_text(path: &str) -> &'static str {
    BUNDLED.iter().find(|(p, _)| *p == path).map(|(_, t)| *t).unwrap_or("")
}

// ------------------------------------------------------------------ rule set

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// Compiled into this build.
    Bundled,
    /// A verified bundle, fetched now or by an earlier launch.
    Remote,
}

#[derive(Debug)]
pub struct RuleSet {
    pub version: u64,
    pub source: Source,
    /// The manifest's `generated` stamp; "built in" for the bundled copy.
    pub generated: String,
    files: BTreeMap<String, Arc<str>>,
}

impl RuleSet {
    pub(crate) fn bundled() -> RuleSet {
        RuleSet {
            version: bundled_version(),
            source: Source::Bundled,
            generated: "built in".into(),
            files: BUNDLED.iter().map(|(p, t)| (p.to_string(), Arc::from(*t))).collect(),
        }
    }

    /// Text of a rule file. Falls back to the compiled-in copy, so callers
    /// never see a missing file.
    pub fn text(&self, path: &str) -> &str {
        match self.files.get(path) {
            Some(t) => t,
            None => bundled_text(path),
        }
    }
}

// ------------------------------------------------------------------ manifest

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub format: u32,
    pub version: u64,
    #[serde(default)]
    pub generated: String,
    /// Semver requirement on the app version, e.g. `^0.1.0`.
    pub app: String,
    pub files: BTreeMap<String, FileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileEntry {
    pub sha256: String,
    pub size: u64,
}

/// Checks the signature, parses the manifest and checks its format.
fn verify_manifest(bytes: &[u8], sig: &[u8], pubkey_b64: &str) -> Result<Manifest, String> {
    let pubkey = decode_base64_text(pubkey_b64).map_err(|e| format!("rules public key: {e}"))?;
    let pubkey = minisign_verify::PublicKey::decode(&pubkey).map_err(|e| format!("rules public key: {e}"))?;
    let sig = decode_base64_text(&String::from_utf8_lossy(sig)).map_err(|e| format!("manifest signature: {e}"))?;
    let sig = minisign_verify::Signature::decode(&sig).map_err(|e| format!("manifest signature: {e}"))?;
    pubkey
        .verify(bytes, &sig, true)
        .map_err(|e| format!("manifest signature: {e}"))?;
    let manifest: Manifest = serde_json::from_slice(bytes).map_err(|e| format!("manifest: {e}"))?;
    if manifest.format != FORMAT {
        return Err(format!("manifest format {} (this build reads {FORMAT})", manifest.format));
    }
    Ok(manifest)
}

/// `tauri signer` stores keys and signatures as base64 of minisign's text
/// form; both decode to that text.
fn decode_base64_text(b64: &str) -> Result<String, String> {
    let bytes = BASE64_STANDARD.decode(b64.trim()).map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

/// Whether a verified manifest is meant for this app version.
fn accept(manifest: &Manifest, app_version: &semver::Version) -> Result<(), String> {
    let req = semver::VersionReq::parse(&manifest.app)
        .map_err(|e| format!("manifest app requirement `{}`: {e}", manifest.app))?;
    if !req.matches(app_version) {
        return Err(format!(
            "bundle {} targets app {}, this is {app_version}",
            manifest.version, manifest.app
        ));
    }
    Ok(())
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Builds a rule set from a manifest, pulling each required file through
/// `load` and checking it against the manifest's hash and size.
/// Files added after bundles were first published. A bundle made before a
/// file existed lacks it and is still complete; the compiled-in copy stands
/// in (`RuleSet::text` falls back to it).
const OPTIONAL: &[&str] = &[REMOVER_JS];

fn assemble(
    manifest: &Manifest,
    source: Source,
    mut load: impl FnMut(&str, &FileEntry) -> Result<Vec<u8>, String>,
) -> Result<RuleSet, String> {
    let mut files = BTreeMap::new();
    for (path, _) in BUNDLED {
        let Some(entry) = manifest.files.get(*path) else {
            if OPTIONAL.contains(path) {
                continue;
            }
            return Err(format!("bundle {} lacks {path}", manifest.version));
        };
        let bytes = load(path, entry)?;
        if bytes.len() as u64 != entry.size || sha256_hex(&bytes) != entry.sha256 {
            return Err(format!("{path}: content does not match the manifest"));
        }
        let text = String::from_utf8(bytes).map_err(|_| format!("{path}: not UTF-8"))?;
        files.insert(path.to_string(), Arc::from(text));
    }
    Ok(RuleSet {
        version: manifest.version,
        source,
        generated: manifest.generated.clone(),
        files,
    })
}

// --------------------------------------------------------------------- state

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesStatus {
    pub version: u64,
    pub bundled_version: u64,
    pub source: Source,
    pub generated: String,
    /// Where updates come from; empty when updates are off.
    pub url: String,
    /// Unix seconds of the last completed check, whatever its outcome.
    pub checked_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Live columns whose webview was created with an older rule set; they
    /// pick the current one up on reload.
    pub stale_columns: usize,
}

#[derive(Default)]
struct Checks {
    checked_at: Option<u64>,
    error: Option<String>,
}

/// Managed Tauri state.
pub struct RulesState {
    current: RwLock<Arc<RuleSet>>,
    checks: Mutex<Checks>,
    /// Rule-set version each column webview (by label) was created with.
    webviews: Mutex<HashMap<String, u64>>,
}

impl Default for RulesState {
    fn default() -> Self {
        RulesState {
            current: RwLock::new(Arc::new(RuleSet::bundled())),
            checks: Mutex::new(Checks::default()),
            webviews: Mutex::new(HashMap::new()),
        }
    }
}

/// The rule set in force for webviews created from now on.
pub fn current<R: Runtime>(app: &AppHandle<R>) -> Arc<RuleSet> {
    app.state::<RulesState>().current.read().unwrap().clone()
}

/// Remembers which rule set a column webview was built with.
pub fn record_webview<R: Runtime>(app: &AppHandle<R>, label: &str, version: u64) {
    app.state::<RulesState>()
        .webviews
        .lock()
        .unwrap()
        .insert(label.to_string(), version);
}

/// Whether the webview was created with rules older than the current set.
pub fn webview_stale<R: Runtime>(app: &AppHandle<R>, label: &str) -> bool {
    let state = app.state::<RulesState>();
    let current = state.current.read().unwrap().version;
    let webviews = state.webviews.lock().unwrap();
    webviews.get(label).is_some_and(|&v| v != current)
}

pub fn status<R: Runtime>(app: &AppHandle<R>) -> RulesStatus {
    let state = app.state::<RulesState>();
    let current = state.current.read().unwrap().clone();
    let checks = state.checks.lock().unwrap();
    let stale_columns = state
        .webviews
        .lock()
        .unwrap()
        .iter()
        .filter(|(label, &v)| v != current.version && app.get_webview(label).is_some())
        .count();
    RulesStatus {
        version: current.version,
        bundled_version: bundled_version(),
        source: current.source,
        generated: current.generated.clone(),
        url: config(app).url,
        checked_at: checks.checked_at,
        error: checks.error.clone(),
        stale_columns,
    }
}

fn emit_status<R: Runtime>(app: &AppHandle<R>) {
    let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), RULES_EVENT, status(app));
}

// -------------------------------------------------------------------- config

struct Config {
    /// Base URL of the bundle, with a trailing slash; empty disables updates.
    url: String,
    /// `tauri signer` public key (base64).
    pubkey: String,
}

/// `plugins.rules` in tauri.conf.json. `SWEETDECK_RULES_URL` and
/// `SWEETDECK_RULES_PUBKEY` override it for testing a bundle before it is
/// published.
fn config<R: Runtime>(app: &AppHandle<R>) -> Config {
    let conf = app.config().plugins.0.get("rules").cloned().unwrap_or_default();
    let field = |name: &str| conf.get(name).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let mut url = std::env::var("SWEETDECK_RULES_URL").unwrap_or_else(|_| field("url"));
    if !url.is_empty() && !url.ends_with('/') {
        url.push('/');
    }
    let pubkey = std::env::var("SWEETDECK_RULES_PUBKEY").unwrap_or_else(|_| field("pubkey"));
    Config { url, pubkey }
}

fn app_version<R: Runtime>(app: &AppHandle<R>) -> Result<semver::Version, String> {
    semver::Version::parse(&app.package_info().version.to_string()).map_err(|e| format!("app version: {e}"))
}

fn cache_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("rules"))
}

// --------------------------------------------------------------------- cache

/// Writes `bytes` under `path` via a sibling temp file, so a crash never
/// leaves a half-written file behind.
fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("part");
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)
}

/// The cached blob for an entry, if it is present and still hashes right.
fn read_blob(blobs: &Path, entry: &FileEntry) -> Option<Vec<u8>> {
    let bytes = fs::read(blobs.join(&entry.sha256)).ok()?;
    (bytes.len() as u64 == entry.size && sha256_hex(&bytes) == entry.sha256).then_some(bytes)
}

/// Loads the bundle cached by an earlier launch, if it verifies and is
/// newer than the compiled-in copy.
fn load_cached(dir: &Path, cfg: &Config, app_version: &semver::Version) -> Result<Option<RuleSet>, String> {
    let manifest_bytes = match fs::read(dir.join(MANIFEST)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let sig = fs::read(dir.join(MANIFEST_SIG)).map_err(|e| format!("{MANIFEST_SIG}: {e}"))?;
    let manifest = verify_manifest(&manifest_bytes, &sig, &cfg.pubkey)?;
    accept(&manifest, app_version)?;
    if manifest.version <= bundled_version() {
        return Ok(None);
    }
    let blobs = dir.join("blobs");
    let set = assemble(&manifest, Source::Remote, |path, entry| {
        read_blob(&blobs, entry).ok_or_else(|| format!("{path}: missing from the cache"))
    })?;
    Ok(Some(set))
}

/// Deletes blobs the manifest no longer references.
fn prune_blobs(blobs: &Path, manifest: &Manifest) {
    let Ok(entries) = fs::read_dir(blobs) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !manifest.files.values().any(|f| f.sha256 == name) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

// ----------------------------------------------------------------- lifecycle

/// Adopts the cached bundle, if any. Runs before the columns are restored so
/// they start on the newest verified rules. A cache that fails verification
/// is deleted; the next check fetches afresh.
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    let cfg = config(app);
    let (Ok(dir), Ok(version)) = (cache_dir(app), app_version(app)) else {
        return;
    };
    match load_cached(&dir, &cfg, &version) {
        Ok(Some(set)) => {
            log::info!("rules: using cached bundle {} (built-in {})", set.version, bundled_version());
            *app.state::<RulesState>().current.write().unwrap() = Arc::new(set);
        }
        Ok(None) => log::info!("rules: using built-in bundle {}", bundled_version()),
        Err(e) => {
            log::warn!("rules: discarding the cached bundle: {e}");
            let _ = fs::remove_file(dir.join(MANIFEST));
            let _ = fs::remove_file(dir.join(MANIFEST_SIG));
        }
    }
}

/// Checks for a newer bundle shortly after launch and once a day after that.
pub fn start<R: Runtime>(app: AppHandle<R>) {
    if config(&app).url.is_empty() {
        log::info!("rules: no update URL configured");
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("sweetdeck-rules".into())
        .spawn(move || {
            std::thread::sleep(FIRST_CHECK_DELAY);
            loop {
                run_check(&app);
                std::thread::sleep(CHECK_INTERVAL);
            }
        });
    if let Err(e) = spawned {
        log::error!("rules: could not start the update thread: {e}");
    }
}

/// One check, recorded in the status and announced to the shell. Blocks on
/// the network; call it from a worker thread.
pub fn run_check<R: Runtime>(app: &AppHandle<R>) -> RulesStatus {
    let result = check(app);
    {
        let state = app.state::<RulesState>();
        let mut checks = state.checks.lock().unwrap();
        checks.checked_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .map(|d| d.as_secs());
        checks.error = match &result {
            Ok(_) => None,
            Err(e) => {
                log::warn!("rules: {e}");
                Some(e.clone())
            }
        };
    }
    emit_status(app);
    status(app)
}

fn agent<R: Runtime>(app: &AppHandle<R>) -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(90)))
        .user_agent(format!("SweetDeck/{}", app.package_info().version))
        .build();
    ureq::Agent::new_with_config(config)
}

fn fetch(agent: &ureq::Agent, url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let mut response = agent.get(url).call().map_err(|e| format!("GET {url}: {e}"))?;
    response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| format!("GET {url}: {e}"))
}

/// Fetches the manifest and, when it announces a newer bundle for this app,
/// the files it names; verifies everything, caches it and switches over.
/// `Ok(true)` when the rules changed.
fn check<R: Runtime>(app: &AppHandle<R>) -> Result<bool, String> {
    let cfg = config(app);
    if cfg.url.is_empty() {
        return Err("no update URL configured".into());
    }
    let fetched = fetch_bundle(
        &agent(app),
        &cfg.url,
        &cache_dir(app)?,
        &app_version(app)?,
        current(app).version,
        |bytes, sig| verify_manifest(bytes, sig, &cfg.pubkey),
    )?;
    match fetched {
        Some(set) => {
            swap_in(app, set);
            Ok(true)
        }
        None => Ok(false),
    }
}

/// The network half of `check`, independent of the app: downloads a bundle
/// newer than `in_use` for `app_version` from `url` into `dir`, verifying the
/// manifest with `verify` and every file against the manifest.
fn fetch_bundle(
    agent: &ureq::Agent,
    url: &str,
    dir: &Path,
    app_version: &semver::Version,
    in_use: u64,
    verify: impl Fn(&[u8], &[u8]) -> Result<Manifest, String>,
) -> Result<Option<RuleSet>, String> {
    let manifest_bytes = fetch(agent, &format!("{url}{MANIFEST}"), MANIFEST_LIMIT)?;
    let sig = fetch(agent, &format!("{url}{MANIFEST_SIG}"), SIG_LIMIT)?;
    let manifest = verify(&manifest_bytes, &sig)?;
    accept(&manifest, app_version)?;

    if manifest.version <= in_use {
        log::info!("rules: {in_use} is current (server has {})", manifest.version);
        return Ok(None);
    }

    let blobs = dir.join("blobs");
    let set = assemble(&manifest, Source::Remote, |path, entry| match read_blob(&blobs, entry) {
        Some(bytes) => Ok(bytes),
        None => {
            log::debug!("rules: fetching {path}");
            fetch(agent, &format!("{url}blobs/{}", entry.sha256), BLOB_LIMIT)
        }
    })?;

    // Blobs first, the manifest last: whatever a crash leaves behind is
    // either the old bundle or the new one, never a manifest without files.
    for (path, text) in &set.files {
        let sha = &manifest.files[path].sha256;
        let target = blobs.join(sha);
        if !target.exists() {
            write_atomic(&target, text.as_bytes()).map_err(|e| format!("caching {path}: {e}"))?;
        }
    }
    write_atomic(&dir.join(MANIFEST), &manifest_bytes).map_err(|e| format!("caching {MANIFEST}: {e}"))?;
    write_atomic(&dir.join(MANIFEST_SIG), &sig).map_err(|e| format!("caching {MANIFEST_SIG}: {e}"))?;
    prune_blobs(&blobs, &manifest);
    Ok(Some(set))
}

/// Makes `set` current. Columns created from now on use it; the filter
/// lists recompile in the background when they changed.
fn swap_in<R: Runtime>(app: &AppHandle<R>, set: RuleSet) {
    let state = app.state::<RulesState>();
    let previous = {
        let mut current = state.current.write().unwrap();
        std::mem::replace(&mut *current, Arc::new(set))
    };
    let now = current(app);
    log::info!("rules: switched to bundle {} ({})", now.version, now.generated);
    let lists_changed = [EASYLIST, EASYPRIVACY]
        .iter()
        .any(|path| previous.text(path) != now.text(path));
    if lists_changed {
        adblock::refresh(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE_PUBKEY: &str = include_str!("../tests/fixtures/rules/test.key.pub");
    const FIXTURE_MANIFEST: &str = include_str!("../tests/fixtures/rules/manifest.json");
    const FIXTURE_SIG: &str = include_str!("../tests/fixtures/rules/manifest.json.sig");

    #[test]
    fn bundled_set_has_every_file() {
        let set = RuleSet::bundled();
        for platform in Platform::ALL {
            assert!(!set.text(&css_path(platform)).is_empty(), "{platform:?} css");
            assert!(!set.text(&js_path(platform)).is_empty(), "{platform:?} js");
        }
        assert!(set.text(COMMON_JS).contains("__sweetdeck"));
        assert!(set.text(EASYLIST).starts_with("[Adblock"));
        assert_eq!(set.text("injections/nope.js"), "");
    }

    #[test]
    fn sha256_hex_matches_known_vector() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn signed_fixture_verifies_and_tampering_fails() {
        let manifest = verify_manifest(FIXTURE_MANIFEST.as_bytes(), FIXTURE_SIG.as_bytes(), FIXTURE_PUBKEY)
            .expect("fixture verifies");
        assert_eq!(manifest.version, 202601010000);
        assert_eq!(manifest.app, "^0.1.0");

        let tampered = FIXTURE_MANIFEST.replace("202601010000", "202601010001");
        let err = verify_manifest(tampered.as_bytes(), FIXTURE_SIG.as_bytes(), FIXTURE_PUBKEY).unwrap_err();
        assert!(err.contains("signature"), "{err}");

        // The key compiled into this build is not the test key.
        let other = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDA0MkYwNjk0QkVFQ0NBQ0YKUldUUHl1eStsQVl2QkV3S0tXeEE5Rk1peUlQb1pzc1pKNUl4Rk10U3NkaHI0QStOSWlUWk9OdzIK";
        assert!(verify_manifest(FIXTURE_MANIFEST.as_bytes(), FIXTURE_SIG.as_bytes(), other).is_err());
    }

    #[test]
    fn app_requirement_gates_bundles() {
        let mut manifest = Manifest {
            format: FORMAT,
            version: 1,
            generated: String::new(),
            app: "^0.1.0".into(),
            files: BTreeMap::new(),
        };
        let v = |s: &str| semver::Version::parse(s).unwrap();
        assert!(accept(&manifest, &v("0.1.0")).is_ok());
        assert!(accept(&manifest, &v("0.1.9")).is_ok());
        assert!(accept(&manifest, &v("0.2.0")).is_err());
        manifest.app = ">=1.0.0, <2.0.0".into();
        assert!(accept(&manifest, &v("1.4.2")).is_ok());
        assert!(accept(&manifest, &v("2.0.0")).is_err());
        manifest.app = "garbage".into();
        assert!(accept(&manifest, &v("1.0.0")).is_err());
    }

    fn manifest_of_bundled() -> Manifest {
        Manifest {
            format: FORMAT,
            version: 7,
            generated: "test".into(),
            app: "*".into(),
            files: BUNDLED
                .iter()
                .map(|(p, t)| {
                    (
                        p.to_string(),
                        FileEntry {
                            sha256: sha256_hex(t.as_bytes()),
                            size: t.len() as u64,
                        },
                    )
                })
                .collect(),
        }
    }

    /// Serves a directory over HTTP on a random local port, one request per
    /// connection, until the listener is dropped with the test.
    fn serve(dir: PathBuf) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]);
                let path = request.split_whitespace().nth(1).unwrap_or("/").trim_start_matches('/');
                let response = match fs::read(dir.join(path)) {
                    Ok(body) => {
                        let mut r = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        )
                        .into_bytes();
                        r.extend_from_slice(&body);
                        r
                    }
                    Err(_) => b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
                };
                let _ = stream.write_all(&response);
            }
        });
        url
    }

    /// A bundle directory in the published layout, built from the bundled
    /// rules with `version`, unsigned (the test verifier parses only).
    fn publish(dir: &Path, version: u64) -> Manifest {
        let mut manifest = manifest_of_bundled();
        manifest.version = version;
        manifest.app = "^0.1.0".into();
        fs::create_dir_all(dir.join("blobs")).unwrap();
        for (path, text) in BUNDLED {
            fs::write(dir.join("blobs").join(&manifest.files[*path].sha256), text).unwrap();
        }
        fs::write(dir.join(MANIFEST), serde_json::to_vec(&manifest).unwrap()).unwrap();
        fs::write(dir.join(MANIFEST_SIG), b"unsigned").unwrap();
        manifest
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sweetdeck-rules-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn fetch_bundle_downloads_verifies_caches_and_skips_older() {
        let served = temp_dir("served");
        let cache = temp_dir("cache");
        let manifest = publish(&served, 42);
        let url = serve(served.clone());
        let agent = ureq::Agent::new_with_defaults();
        let app = semver::Version::parse("0.1.0").unwrap();
        let parse = |bytes: &[u8], _sig: &[u8]| serde_json::from_slice::<Manifest>(bytes).map_err(|e| e.to_string());

        // Newer than what is in use: fetched, verified, cached.
        let set = fetch_bundle(&agent, &url, &cache, &app, 7, parse)
            .expect("fetch")
            .expect("newer bundle adopted");
        assert_eq!(set.version, 42);
        assert_eq!(set.source, Source::Remote);
        assert_eq!(set.text(EASYLIST), bundled_text(EASYLIST));
        assert!(cache.join(MANIFEST).exists() && cache.join(MANIFEST_SIG).exists());
        for entry in manifest.files.values() {
            assert!(cache.join("blobs").join(&entry.sha256).exists());
        }
        // The cache round-trips through the launch path (signature aside).
        let cached_manifest = parse(&fs::read(cache.join(MANIFEST)).unwrap(), b"").unwrap();
        let from_cache = assemble(&cached_manifest, Source::Remote, |path, entry| {
            read_blob(&cache.join("blobs"), entry).ok_or_else(|| path.to_string())
        })
        .expect("cache assembles");
        assert_eq!(from_cache.version, 42);

        // Same or older than what is in use: nothing happens.
        assert!(fetch_bundle(&agent, &url, &cache, &app, 42, parse).unwrap().is_none());
        assert!(fetch_bundle(&agent, &url, &cache, &app, 99, parse).unwrap().is_none());

        // Wrong app version: refused before any file is fetched.
        let err = fetch_bundle(&agent, &url, &cache, &semver::Version::parse("0.2.0").unwrap(), 7, parse)
            .unwrap_err();
        assert!(err.contains("targets app"), "{err}");

        // A tampered blob on the server is caught by the hash check.
        let x_js = &manifest.files["injections/x.js"].sha256;
        fs::write(served.join("blobs").join(x_js), "alert(1)").unwrap();
        let _ = fs::remove_file(cache.join("blobs").join(x_js));
        let err = fetch_bundle(&agent, &url, &cache, &app, 7, parse).unwrap_err();
        assert!(err.contains("injections/x.js"), "{err}");

        let _ = fs::remove_dir_all(served);
        let _ = fs::remove_dir_all(cache);
    }

    #[test]
    fn assemble_checks_hashes_and_completeness() {
        let manifest = manifest_of_bundled();
        let set = assemble(&manifest, Source::Remote, |path, _| Ok(bundled_text(path).as_bytes().to_vec()))
            .expect("assembles");
        assert_eq!(set.version, 7);
        assert_eq!(set.source, Source::Remote);
        assert_eq!(set.text(COMMON_JS), bundled_text(COMMON_JS));

        let err = assemble(&manifest, Source::Remote, |path, _| {
            let mut bytes = bundled_text(path).as_bytes().to_vec();
            if path == "injections/x.js" {
                bytes[0] ^= 1;
            }
            Ok(bytes)
        })
        .unwrap_err();
        assert!(err.contains("injections/x.js"), "{err}");

        let mut incomplete = manifest.clone();
        incomplete.files.remove(EASYPRIVACY);
        let err = assemble(&incomplete, Source::Remote, |path, _| Ok(bundled_text(path).as_bytes().to_vec()))
            .unwrap_err();
        assert!(err.contains(EASYPRIVACY), "{err}");

        // A bundle published before remover.js existed still loads, and the
        // compiled-in remover stands in.
        let mut older = manifest.clone();
        older.files.remove(REMOVER_JS);
        let set = assemble(&older, Source::Remote, |path, _| Ok(bundled_text(path).as_bytes().to_vec()))
            .expect("a bundle without optional files assembles");
        assert_eq!(set.text(REMOVER_JS), bundled_text(REMOVER_JS));
    }
}
