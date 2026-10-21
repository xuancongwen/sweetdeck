//! Static catalogue of supported platforms: start URLs, host allow-lists,
//! user agents and the CSS/JS that gets injected into each column webview.
//!
//! The injection sources live in `src-tauri/injections/` and are compiled into
//! the binary with `include_str!`. The shell webview never sends script text
//! over IPC; it only names a platform. That keeps "what runs inside a
//! logged-in session" fully determined at build time.

use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    X,
    Threads,
    Bluesky,
    Mastodon,
    Facebook,
    Linkedin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum UserAgentKind {
    Desktop,
    /// The default: every column asks for the site's mobile web version.
    #[default]
    Mobile,
}

/// Safari on macOS. Opt-in per column for sites whose phone version lacks a
/// feature you need.
pub const DESKTOP_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15";

/// iPhone Safari — the default. A deck column is phone-sized, and the phone
/// versions of these sites are lighter and already single-column. The extra
/// "open in app" prompts are removed by the injections.
pub const MOBILE_UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";

impl UserAgentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            UserAgentKind::Desktop => DESKTOP_UA,
            UserAgentKind::Mobile => MOBILE_UA,
        }
    }
}

pub struct PlatformSpec {
    pub id: Platform,
    pub name: &'static str,
    pub default_url: &'static str,
    /// Hosts the column may navigate to (subdomains included). Mastodon has an
    /// empty list here; the instance host is added per column at runtime.
    pub hosts: &'static [&'static str],
    /// Redirect-only hosts (link shorteners, SSO) that are allowed to load but
    /// are never the "home" of a column.
    pub passthrough_hosts: &'static [&'static str],
    pub needs_instance: bool,
    pub accent: &'static str,
    pub css: &'static str,
    pub js: &'static str,
}

impl Platform {
    pub const ALL: [Platform; 6] = [
        Platform::X,
        Platform::Threads,
        Platform::Bluesky,
        Platform::Mastodon,
        Platform::Facebook,
        Platform::Linkedin,
    ];

    /// Characters the platform's composer accepts (default tiers; X Premium and
    /// some Mastodon instances allow more — tune here if your accounts do).
    pub fn char_limit(self) -> usize {
        match self {
            Platform::X => 280,
            Platform::Threads => 500,
            Platform::Bluesky => 300,
            Platform::Mastodon => 500,
            Platform::Facebook => 63_206,
            Platform::Linkedin => 3_000,
        }
    }

    /// Whether the platform exposes a share-intent URL that pre-fills a text
    /// post, which is what the crossposter relies on (see `intent_url`).
    /// Facebook only offers link sharing (`sharer.php?u=…`), so it is a
    /// column-only platform.
    pub fn supports_crosspost(self) -> bool {
        !matches!(self, Platform::Facebook)
    }

    pub fn spec(self) -> PlatformSpec {
        match self {
            Platform::X => PlatformSpec {
                id: self,
                name: "X",
                default_url: "https://x.com/home",
                hosts: &["x.com", "twitter.com"],
                passthrough_hosts: &["t.co", "twimg.com"],
                needs_instance: false,
                accent: "#e7e9ea",
                css: include_str!("../injections/x.css"),
                js: include_str!("../injections/x.js"),
            },
            Platform::Threads => PlatformSpec {
                id: self,
                name: "Threads",
                // threads.net now redirects to threads.com; both are allowed.
                default_url: "https://www.threads.com/",
                hosts: &["threads.com", "threads.net"],
                // Threads sign-in goes through Instagram / Meta accounts.
                passthrough_hosts: &["instagram.com", "facebook.com", "accountscenter.instagram.com"],
                needs_instance: false,
                accent: "#f3f5f7",
                css: include_str!("../injections/threads.css"),
                js: include_str!("../injections/threads.js"),
            },
            Platform::Bluesky => PlatformSpec {
                id: self,
                name: "Bluesky",
                default_url: "https://bsky.app/",
                hosts: &["bsky.app"],
                passthrough_hosts: &["bsky.social"],
                needs_instance: false,
                accent: "#1185fe",
                css: include_str!("../injections/bluesky.css"),
                js: include_str!("../injections/bluesky.js"),
            },
            Platform::Mastodon => PlatformSpec {
                id: self,
                name: "Mastodon",
                default_url: "https://mastodon.social/home",
                hosts: &[],
                passthrough_hosts: &[],
                needs_instance: true,
                accent: "#6364ff",
                css: include_str!("../injections/mastodon.css"),
                js: include_str!("../injections/mastodon.js"),
            },
            Platform::Facebook => PlatformSpec {
                id: self,
                name: "Facebook",
                // With the (default) iPhone UA, www.facebook.com serves the
                // mobile web app; m.facebook.com redirects there and is covered
                // by the facebook.com host entry.
                default_url: "https://www.facebook.com/",
                hosts: &["facebook.com", "fb.com"],
                // fbsbx.com: Facebook's sandboxed content domain. The mobile
                // site embeds iframes from it (ad pixels, attachments); if it
                // were blocked, every page load would bounce one of them to
                // the user's browser.
                passthrough_hosts: &["fbcdn.net", "fbsbx.com", "fb.me", "meta.com"],
                needs_instance: false,
                accent: "#0866ff",
                css: include_str!("../injections/facebook.css"),
                js: include_str!("../injections/facebook.js"),
            },
            Platform::Linkedin => PlatformSpec {
                id: self,
                name: "LinkedIn",
                default_url: "https://www.linkedin.com/feed/",
                hosts: &["linkedin.com"],
                passthrough_hosts: &["licdn.com", "lnkd.in"],
                needs_instance: false,
                accent: "#0a66c2",
                css: include_str!("../injections/linkedin.css"),
                js: include_str!("../injections/linkedin.js"),
            },
        }
    }
}

/// Serializable view of a platform for the shell's "Add column" dialog.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub id: Platform,
    pub name: &'static str,
    pub default_url: &'static str,
    pub hosts: Vec<&'static str>,
    pub needs_instance: bool,
    pub accent: &'static str,
    pub char_limit: usize,
    /// `false` → the Compose dialog never offers this platform as a target.
    pub crosspost: bool,
}

impl From<PlatformSpec> for PlatformInfo {
    fn from(s: PlatformSpec) -> Self {
        PlatformInfo {
            id: s.id,
            name: s.name,
            default_url: s.default_url,
            hosts: s.hosts.to_vec(),
            needs_instance: s.needs_instance,
            accent: s.accent,
            char_limit: s.id.char_limit(),
            crosspost: s.id.supports_crosspost(),
        }
    }
}

/// `host` equals `allowed` or is a subdomain of it.
pub fn host_matches(host: &str, allowed: &str) -> bool {
    host == allowed || host.ends_with(&format!(".{allowed}"))
}

/// Per-column navigation policy, evaluated for every top-level navigation.
#[derive(Debug, Clone)]
pub struct NavPolicy {
    allowed: Vec<String>,
}

impl NavPolicy {
    pub fn for_column(platform: Platform, home: &Url) -> Self {
        let spec = platform.spec();
        let mut allowed: Vec<String> = spec
            .hosts
            .iter()
            .chain(spec.passthrough_hosts.iter())
            .map(|h| h.to_string())
            .collect();
        if let Some(h) = home.host_str() {
            // Mastodon: the instance host; other platforms: harmless duplicate.
            allowed.push(h.to_string());
        }
        NavPolicy { allowed }
    }

    /// `true` → let the webview navigate. `false` → block (caller opens the URL
    /// in the system browser instead).
    pub fn allows(&self, url: &Url) -> bool {
        match url.scheme() {
            "about" | "blob" | "data" | "javascript" => return true,
            "http" | "https" => {}
            _ => return false,
        }
        let Some(host) = url.host_str() else { return false };
        self.allowed.iter().any(|a| host_matches(host, a))
    }
}

/// Validates a user-supplied start URL for a platform.
pub fn validate_home_url(platform: Platform, raw: Option<&str>) -> Result<Url, String> {
    let spec = platform.spec();
    let raw = raw.filter(|s| !s.trim().is_empty()).unwrap_or(spec.default_url);
    let url = Url::parse(raw.trim()).map_err(|e| format!("invalid URL `{raw}`: {e}"))?;
    if url.scheme() != "https" {
        return Err("column URLs must use https://".into());
    }
    let host = url.host_str().ok_or("URL has no host")?;
    if !spec.needs_instance && !spec.hosts.iter().any(|h| host_matches(host, h)) {
        return Err(format!(
            "{} columns must point at {}",
            spec.name,
            spec.hosts.join(" or ")
        ));
    }
    Ok(url)
}

/// The platform's "share intent" URL: opens its composer pre-filled with `text`.
/// This is the only way SweetDeck puts text into a composer — no typing is
/// simulated, so it survives editor rewrites on the sites.
pub fn intent_url(platform: Platform, host: Option<&str>, text: &str) -> Result<Url, String> {
    let base = match platform {
        Platform::X => "https://x.com/intent/post".to_string(),
        Platform::Threads => "https://www.threads.com/intent/post".to_string(),
        Platform::Bluesky => "https://bsky.app/intent/compose".to_string(),
        Platform::Mastodon => {
            let host = host.filter(|h| !h.is_empty()).ok_or("Mastodon target needs an instance host")?;
            format!("https://{host}/share")
        }
        // `shareActive=true` opens the feed's share box; `text` pre-fills it.
        Platform::Linkedin => "https://www.linkedin.com/feed/?shareActive=true".to_string(),
        Platform::Facebook => {
            return Err("Facebook has no share intent for text posts; post from the column instead".into())
        }
    };
    let mut url = Url::parse(&base).map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("text", text);
    Ok(url)
}
