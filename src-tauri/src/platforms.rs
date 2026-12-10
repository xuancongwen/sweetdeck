//! Static catalogue of supported platforms: start URLs, host allow-lists and
//! user agents. The CSS/JS injected into a column lives in
//! `src-tauri/injections/<platform>.{css,js}` and reaches the webview through
//! `rules.rs` (the compiled-in copy or a signed update). The shell webview
//! never sends script text over IPC; it only names a platform, so what runs
//! inside a logged-in session is determined by this crate and by bundles
//! signed with its key.

use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    X,
    Threads,
    Facebook,
    Linkedin,
    Instagram,
    Tiktok,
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

/// Google reCAPTCHA frames. Meta's security checkpoints embed them; the
/// navigation policy sees every frame, so without these the challenge frame
/// is cancelled (and bounced to the browser) and the page waits forever.
const RECAPTCHA_FRAMES: &[&str] = &[
    "https://www.google.com/recaptcha/",
    "https://www.recaptcha.net/recaptcha/",
    "https://recaptcha.net/recaptcha/",
    "https://www.gstatic.com/recaptcha/",
];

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
    /// Hosts the column may navigate to (subdomains included).
    pub hosts: &'static [&'static str],
    /// Hosts that are allowed to load but are never the "home" of a column:
    /// link shorteners, SSO, and third-party embeds the site puts in iframes.
    /// The navigation policy runs for every frame, and a blocked `http(s)`
    /// URL is opened in the system browser, so an iframe from a host missing
    /// here pops the user's browser on every page load.
    pub passthrough_hosts: &'static [&'static str],
    /// Exact URL prefixes of third-party frames the site embeds (captchas).
    /// Narrower than a host: `google.com/recaptcha/` may load in a frame while
    /// a `google.com` link in a post still opens in the browser.
    pub passthrough_prefixes: &'static [&'static str],
    pub accent: &'static str,
    /// User agent new columns of this platform start with. Desktop wherever
    /// the site's own responsive layout already fits a column (X, Threads,
    /// Instagram, TikTok); mobile where the desktop site is fixed-width and
    /// only the phone site re-flows (Facebook, LinkedIn). Either can be
    /// switched per column from its header.
    pub user_agent: UserAgentKind,
}

impl Platform {
    pub const ALL: [Platform; 6] = [
        Platform::X,
        Platform::Threads,
        Platform::Facebook,
        Platform::Linkedin,
        Platform::Instagram,
        Platform::Tiktok,
    ];

    /// The serialized name (`linkedin`), as the shell and `posts.json` spell it.
    pub fn id(self) -> &'static str {
        match self {
            Platform::X => "x",
            Platform::Threads => "threads",
            Platform::Facebook => "facebook",
            Platform::Linkedin => "linkedin",
            Platform::Instagram => "instagram",
            Platform::Tiktok => "tiktok",
        }
    }

    /// Characters the platform's composer accepts (default tiers; X Premium
    /// allows more — tune here if your account does).
    pub fn char_limit(self) -> usize {
        match self {
            Platform::X => 280,
            Platform::Threads => 500,
            Platform::Facebook => 63_206,
            Platform::Linkedin => 3_000,
            // Caption lengths.
            Platform::Instagram => 2_200,
            Platform::Tiktok => 4_000,
        }
    }

    /// What the platform's composer accepts as attachments (free-tier
    /// figures from each site's help pages; tune for a paid account).
    pub fn media_limits(self) -> MediaLimits {
        const MB: u64 = 1024 * 1024;
        match self {
            // 4 photos, or a single GIF / video.
            Platform::X => MediaLimits {
                max_items: 4,
                image_bytes: 5 * MB,
                gif_bytes: 15 * MB,
                video_bytes: 512 * MB,
                mixed: false,
                required: false,
            },
            // Up to 20 photos and videos in one carousel.
            Platform::Threads => MediaLimits {
                max_items: 20,
                image_bytes: 8 * MB,
                gif_bytes: 8 * MB,
                video_bytes: 1024 * MB,
                mixed: true,
                required: false,
            },
            // Multi-image posts take up to 20 photos; a video is posted alone.
            // Animated GIF uploads are not offered by LinkedIn's composer.
            Platform::Linkedin => MediaLimits {
                max_items: 20,
                image_bytes: 8 * MB,
                gif_bytes: 0,
                video_bytes: 5 * 1024 * MB,
                mixed: false,
                required: false,
            },
            // Photos and videos may share a post. Animated GIFs are only
            // offered through the GIF picker, not as uploads.
            Platform::Facebook => MediaLimits {
                max_items: 10,
                image_bytes: 30 * MB,
                gif_bytes: 0,
                video_bytes: 1024 * MB,
                mixed: true,
                required: false,
            },
            // A feed post is a carousel of up to 20 photos and videos; there
            // is no GIF upload and no text-only post.
            Platform::Instagram => MediaLimits {
                max_items: 20,
                image_bytes: 8 * MB,
                gif_bytes: 0,
                video_bytes: 1024 * MB,
                mixed: true,
                required: true,
            },
            // The web uploader (TikTok Studio) takes one video per post.
            // Photo carousels exist in the app; raise `image_bytes` here once
            // the web uploader's photo mode is verified with the poster.
            Platform::Tiktok => MediaLimits {
                max_items: 1,
                image_bytes: 0,
                gif_bytes: 0,
                video_bytes: 4 * 1024 * MB,
                mixed: false,
                required: true,
            },
        }
    }

    /// Whether `injections/poster.js` has a recipe for the platform's own
    /// composer. Every platform has one today; the flag stays so a new
    /// column platform can ship before its recipe (see `poster_url`).
    /// Media-first sites (Instagram, TikTok) are targets too, but only for a
    /// post that carries media (`MediaLimits::required`).
    pub fn supports_crosspost(self) -> bool {
        match self {
            Platform::X
            | Platform::Threads
            | Platform::Facebook
            | Platform::Linkedin
            | Platform::Instagram
            | Platform::Tiktok => true,
        }
    }

    /// User agent the *poster* webview uses for the platform, when it must
    /// differ from the column's. Instagram's and TikTok's upload wizards only
    /// exist on their desktop sites (the mobile web pages hand off to the
    /// app), LinkedIn's share URL only opens a composer on its desktop site,
    /// and Facebook's mobile composer never shows attached photos (the
    /// desktop "Create post" dialog does), so those posters run as desktop
    /// Safari whatever the column is.
    /// The cookie jar is per profile, not per UA, so the login carries over.
    pub fn poster_user_agent(self) -> Option<UserAgentKind> {
        match self {
            Platform::Instagram | Platform::Tiktok | Platform::Linkedin | Platform::Facebook => {
                Some(UserAgentKind::Desktop)
            }
            _ => None,
        }
    }

    /// Whether "Delete from sites" has a recipe for this platform
    /// (`injections/remover.js`). TikTok posts are not linked back yet: its
    /// uploader answers before the video exists, so there is no address.
    pub fn supports_removal(self) -> bool {
        !matches!(self, Platform::Tiktok)
    }

    /// The user agent a webview of this platform sends for `kind`; `None`
    /// keeps the engine's own.
    ///
    /// X's login risk check compares the user agent with what its scripts
    /// read off the page (`navigator.platform`, touch points, screen size).
    /// WebKitGTK says `Linux x86_64` whatever the header claims, so a Mac or
    /// iPhone Safari UA on Linux is an obvious contradiction and X refuses
    /// the sign-in as automated. On Linux, X gets WebKitGTK's own, truthful
    /// UA (GNOME Web's); its responsive site still fits a column.
    pub fn user_agent(self, kind: UserAgentKind) -> Option<&'static str> {
        if cfg!(target_os = "linux") && self == Platform::X {
            return None;
        }
        Some(kind.as_str())
    }

    pub fn spec(self) -> PlatformSpec {
        match self {
            Platform::X => PlatformSpec {
                id: self,
                name: "X",
                // x.com serves one responsive app to every browser; below
                // ~500 px it is a single column with a bottom tab bar. The
                // desktop UA gets it without the "Get the X app" bar.
                default_url: "https://x.com/home",
                hosts: &["x.com", "twitter.com"],
                // accounts.google.com: the "Continue with Google" button on the
                // login page is a Google-hosted iframe (`/gsi/button`).
                // arkoselabs.com: X's login challenge (Arkose "FunCaptcha")
                // is an iframe; blocked, the attempt fails and repeated
                // failures trip X's "limited your login attempts" throttle.
                // appleid.apple.com: "Continue with Apple" frame.
                passthrough_hosts: &[
                    "t.co",
                    "twimg.com",
                    "accounts.google.com",
                    "arkoselabs.com",
                    "appleid.apple.com",
                ],
                passthrough_prefixes: &[],
                accent: "#e7e9ea",
                user_agent: UserAgentKind::Desktop,
            },
            Platform::Threads => PlatformSpec {
                id: self,
                name: "Threads",
                // threads.net now redirects to threads.com; both are allowed.
                // The phone site is an app wall ("Open in app", App Store
                // link, a returning login prompt); the desktop site is a
                // responsive web app that collapses its sidebar to a rail at
                // column width, so columns use the desktop UA.
                default_url: "https://www.threads.com/",
                hosts: &["threads.com", "threads.net"],
                // Threads sign-in goes through Instagram / Meta accounts.
                passthrough_hosts: &["instagram.com", "facebook.com", "accountscenter.instagram.com"],
                passthrough_prefixes: RECAPTCHA_FRAMES,
                accent: "#f3f5f7",
                user_agent: UserAgentKind::Desktop,
            },
            Platform::Facebook => PlatformSpec {
                id: self,
                name: "Facebook",
                // The desktop site is not responsive (fixed three-pane
                // layout), so columns keep the iPhone UA: www.facebook.com
                // then serves the mobile web app; m.facebook.com redirects
                // there and is covered by the facebook.com host entry.
                default_url: "https://www.facebook.com/",
                hosts: &["facebook.com", "fb.com"],
                // fbsbx.com: Facebook's sandboxed content domain. The mobile
                // site embeds iframes from it (ad pixels, attachments); if it
                // were blocked, every page load would bounce one of them to
                // the user's browser.
                passthrough_hosts: &["fbcdn.net", "fbsbx.com", "fb.me", "meta.com"],
                passthrough_prefixes: RECAPTCHA_FRAMES,
                accent: "#0866ff",
                user_agent: UserAgentKind::Mobile,
            },
            Platform::Linkedin => PlatformSpec {
                id: self,
                name: "LinkedIn",
                // The desktop feed is a fixed-width layout (~1130 px) that
                // scrolls sideways in a column; the phone site re-flows, so
                // columns keep the iPhone UA. Posters use desktop (see
                // `poster_user_agent`).
                default_url: "https://www.linkedin.com/feed/",
                hosts: &["linkedin.com"],
                // accounts.google.com: "Continue with Google" iframe on the login page.
                // protechts.net: HUMAN Security's bot-detection frame; profile
                // pages embed it. cedexis.com: a CDN-performance beacon frame
                // loaded alongside it. Blocking either bounces it to the browser.
                passthrough_hosts: &[
                    "licdn.com",
                    "lnkd.in",
                    "accounts.google.com",
                    "protechts.net",
                    "cedexis.com",
                ],
                passthrough_prefixes: &[],
                accent: "#0a66c2",
                user_agent: UserAgentKind::Mobile,
            },
            Platform::Instagram => PlatformSpec {
                id: self,
                name: "Instagram",
                // www.instagram.com is one responsive app: at column width
                // it drops the sidebar for a top bar and bottom tabs, the
                // same layout the phone site has, minus the "Use the app"
                // interstitials the iPhone UA invites. Desktop UA by default.
                default_url: "https://www.instagram.com/",
                hosts: &["instagram.com"],
                // facebook.com / meta.com: "Log in with Facebook", Accounts
                // Center and Meta's security checkpoints. cdninstagram.com /
                // fbcdn.net: media CDNs. fbsbx.com: Meta's sandboxed-content
                // domain, embedded in iframes like on Facebook — if it were
                // blocked, page loads would bounce a frame to the browser.
                passthrough_hosts: &[
                    "facebook.com",
                    "meta.com",
                    "cdninstagram.com",
                    "fbcdn.net",
                    "fbsbx.com",
                    "instagr.am",
                ],
                passthrough_prefixes: RECAPTCHA_FRAMES,
                accent: "#e1306c",
                user_agent: UserAgentKind::Desktop,
            },
            Platform::Tiktok => PlatformSpec {
                id: self,
                name: "TikTok",
                // The mobile web site is an app wall (limited feed, "Open
                // app" on every scroll); the desktop site collapses to a
                // single vertical video at column width, so columns default
                // to the desktop UA and the For You feed.
                default_url: "https://www.tiktok.com/foryou",
                hosts: &["tiktok.com"],
                // Media and static CDNs plus login iframes. TikTok's captcha
                // and the Studio uploader live on tiktok.com itself.
                passthrough_hosts: &[
                    "tiktokcdn.com",
                    "tiktokcdn-us.com",
                    "tiktokcdn-eu.com",
                    "tiktokv.com",
                    "tiktokw.us",
                    "ttwstatic.com",
                    "byteoversea.com",
                    "ibyteimg.com",
                    "musical.ly",
                    "accounts.google.com",
                ],
                passthrough_prefixes: RECAPTCHA_FRAMES,
                accent: "#fe2c55",
                user_agent: UserAgentKind::Desktop,
            },
        }
    }
}

/// What a composer accepts as attachments. Enforced in `media::check` before
/// a post is queued and mirrored by the Compose dialog for its live hints.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaLimits {
    /// Attachments per post; 0 → no media at all.
    pub max_items: usize,
    /// Largest JPEG / PNG / WebP, in bytes.
    pub image_bytes: u64,
    /// Largest animated GIF, in bytes; 0 → the site takes no GIF uploads.
    pub gif_bytes: u64,
    /// Largest video, in bytes; 0 → no video.
    pub video_bytes: u64,
    /// `false` → a GIF or video must be the post's only attachment.
    pub mixed: bool,
    /// `true` → a post must carry media; the site has no text-only posts
    /// (Instagram, TikTok). The Compose dialog offers such targets only once
    /// something is attached, and `media::check` refuses them otherwise.
    pub required: bool,
}

/// Serializable view of a platform for the shell's "Add column" dialog.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub id: Platform,
    pub name: &'static str,
    pub default_url: &'static str,
    pub hosts: Vec<&'static str>,
    pub accent: &'static str,
    pub char_limit: usize,
    /// `false` → the Compose dialog never offers this platform as a target.
    pub crosspost: bool,
    pub media: MediaLimits,
    /// What the "Add column" dialog preselects.
    pub default_user_agent: UserAgentKind,
}

impl From<PlatformSpec> for PlatformInfo {
    fn from(s: PlatformSpec) -> Self {
        PlatformInfo {
            id: s.id,
            name: s.name,
            default_url: s.default_url,
            hosts: s.hosts.to_vec(),
            accent: s.accent,
            char_limit: s.id.char_limit(),
            crosspost: s.id.supports_crosspost(),
            media: s.id.media_limits(),
            default_user_agent: s.user_agent,
        }
    }
}

/// `host` equals `allowed` or is a subdomain of it.
pub fn host_matches(host: &str, allowed: &str) -> bool {
    host == allowed || host.ends_with(&format!(".{allowed}"))
}

/// Per-column navigation policy. wry runs it for every navigation in the
/// webview, subframes included, so embedded third-party frames need an
/// entry here as well.
#[derive(Debug, Clone)]
pub struct NavPolicy {
    allowed: Vec<String>,
    prefixes: &'static [&'static str],
}

impl NavPolicy {
    pub fn for_platform(platform: Platform) -> Self {
        let spec = platform.spec();
        let allowed = spec
            .hosts
            .iter()
            .chain(spec.passthrough_hosts.iter())
            .map(|h| h.to_string())
            .collect();
        NavPolicy { allowed, prefixes: spec.passthrough_prefixes }
    }

    /// `true` → let the webview navigate. `false` → block (caller opens the URL
    /// in the system browser instead).
    pub fn allows(&self, url: &Url) -> bool {
        match url.scheme() {
            "about" | "blob" | "data" | "javascript" => return true,
            "http" | "https" => {}
            _ => return false,
        }
        if self.prefixes.iter().any(|p| url.as_str().starts_with(p)) {
            return true;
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
    if !spec.hosts.iter().any(|h| host_matches(host, h)) {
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
/// Where a poster webview starts for `platform`. Sites with a share intent
/// get the text pre-filled through the URL; Facebook has none for text
/// posts (`sharer.php` only takes a link), so its poster opens the home
/// feed and `poster.js` opens the composer and types the text itself.
/// Instagram and TikTok are media-first: their posters open the desktop
/// site's upload entry point, hand the files to it, step through the wizard
/// and type the caption last.
pub fn poster_url(platform: Platform, text: &str) -> Result<Url, String> {
    let (base, prefill) = match platform {
        Platform::X => ("https://x.com/intent/post", true),
        Platform::Threads => ("https://www.threads.com/intent/post", true),
        // On the desktop site this redirects to `/sharing/compose`, the
        // share dialog over the feed, with `text` pre-filled. The phone site
        // ignores it, hence `poster_user_agent`.
        Platform::Linkedin => ("https://www.linkedin.com/feed/?shareActive=true", true),
        Platform::Facebook => ("https://www.facebook.com/", false),
        // The home page's "Create" entry opens the "Create new post" dialog.
        Platform::Instagram => ("https://www.instagram.com/", false),
        // Redirects to TikTok Studio's uploader on the same host.
        Platform::Tiktok => ("https://www.tiktok.com/upload", false),
    };
    let mut url = Url::parse(base).map_err(|e| e.to_string())?;
    if prefill {
        url.query_pairs_mut().append_pair("text", text);
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allows(platform: Platform, url: &str) -> bool {
        NavPolicy::for_platform(platform).allows(&Url::parse(url).unwrap())
    }

    #[test]
    fn poster_urls_prefill_through_intents_except_facebook() {
        let x = poster_url(Platform::X, "hi there").unwrap();
        assert_eq!(x.as_str(), "https://x.com/intent/post?text=hi+there");
        let fb = poster_url(Platform::Facebook, "hi there").unwrap();
        assert_eq!(fb.as_str(), "https://www.facebook.com/");
        assert!(Platform::Facebook.supports_crosspost());
    }

    #[test]
    fn captcha_frames_load_but_other_google_urls_leave_the_column() {
        assert!(allows(Platform::Facebook, "https://www.google.com/recaptcha/api2/anchor?ar=1&k=abc"));
        assert!(allows(Platform::Facebook, "https://www.google.com/recaptcha/enterprise/anchor?k=abc"));
        assert!(allows(Platform::Threads, "https://www.gstatic.com/recaptcha/releases/x/recaptcha__en.js"));
        assert!(!allows(Platform::Facebook, "https://www.google.com/search?q=sweetdeck"));
        assert!(!allows(Platform::X, "https://www.google.com/recaptcha/api2/anchor"));
        assert!(allows(Platform::Facebook, "https://m.facebook.com/checkpoint/"));
    }

    #[test]
    fn media_first_sites_post_from_the_desktop_site() {
        for p in [Platform::Instagram, Platform::Tiktok] {
            assert!(p.supports_crosspost());
            assert!(p.media_limits().required);
            assert_eq!(p.poster_user_agent(), Some(UserAgentKind::Desktop));
        }
        assert_eq!(poster_url(Platform::Instagram, "hi").unwrap().as_str(), "https://www.instagram.com/");
        assert_eq!(poster_url(Platform::Tiktok, "hi").unwrap().as_str(), "https://www.tiktok.com/upload");
        assert!(Platform::X.poster_user_agent().is_none());
        assert_eq!(Platform::Linkedin.poster_user_agent(), Some(UserAgentKind::Desktop));
        assert_eq!(Platform::Facebook.poster_user_agent(), Some(UserAgentKind::Desktop));
        assert!(!Platform::X.media_limits().required);
        assert_eq!(Platform::Tiktok.spec().user_agent, UserAgentKind::Desktop);
        assert!(allows(Platform::Tiktok, "https://www.tiktok.com/tiktokstudio/upload"));
        assert!(allows(Platform::Tiktok, "https://v16-webapp.tiktokcdn-us.com/x.mp4"));
        assert!(!allows(Platform::Tiktok, "https://www.instagram.com/"));
    }

    #[test]
    fn instagram_keeps_meta_logins_inside() {
        assert!(allows(Platform::Instagram, "https://www.instagram.com/explore/"));
        assert!(allows(Platform::Instagram, "https://accountscenter.instagram.com/"));
        assert!(allows(Platform::Instagram, "https://www.facebook.com/login.php?next=instagram"));
        assert!(allows(Platform::Instagram, "https://www.google.com/recaptcha/api2/anchor?k=abc"));
        assert!(!allows(Platform::Instagram, "https://www.threads.com/"));
        assert!(!allows(Platform::Instagram, "https://example.com/"));
        assert!(validate_home_url(Platform::Instagram, Some("https://www.threads.com/")).is_err());
    }

    #[test]
    fn linkedin_profile_frames_load_in_the_column() {
        assert!(allows(Platform::Linkedin, "https://li.protechts.net/index.html?ts=1&app_id=x"));
        assert!(allows(Platform::Linkedin, "https://radar.cedexis.com/1/11326/radar.html"));
        assert!(!allows(Platform::X, "https://li.protechts.net/index.html"));
        assert!(!allows(Platform::Linkedin, "https://example.com/"));
    }

    #[test]
    fn x_on_linux_keeps_the_engine_user_agent() {
        for kind in [UserAgentKind::Desktop, UserAgentKind::Mobile] {
            let x = Platform::X.user_agent(kind);
            if cfg!(target_os = "linux") {
                assert_eq!(x, None);
            } else {
                assert_eq!(x, Some(kind.as_str()));
            }
            assert_eq!(Platform::Facebook.user_agent(kind), Some(kind.as_str()));
        }
    }
}
