# DOM stripping injections

## How a script reaches a column

1. `src-tauri/injections/<platform>.css` and `.js` are embedded at compile time
   (`include_str!` in `platforms.rs`).
2. `injection.rs::build_init_script` wraps them:

   ```js
   (() => {
     "use strict";
     const SD_CONFIG = {"platform":"x","css":"…","navVisible":false}; // JSON from Rust
     /* injections/common.js   — runtime */
     /* injections/x.js        — site cleaners */
   })();
   ```

3. `WebviewBuilder::initialization_script(...)` registers it as a WebKit
   **user script at document-start, main frame only**. It runs before the
   site's own JavaScript on every navigation inside that webview, including
   SPA route changes (the runtime hooks `history.pushState`), and the page
   cannot remove it.
4. At runtime Rust can poke the script with `Webview::eval`, e.g.
   `window.__sweetdeck.setNavVisible(true)` for the ☰ button.

The CSS is inserted as `<style id="sweetdeck-style">` as soon as `<html>`
exists and re-asserted after every mutation burst. `<html>` is tagged with
`sweetdeck sd-<platform>` and, when the site's navigation is shown,
`sd-nav-visible`; every "chrome" rule is scoped with
`html:not(.sd-nav-visible)` so the toggle is instant and needs no reload.

## The runtime (`common.js`)

`window.__sweetdeck` (frozen):

| Member | Use |
| --- | --- |
| `register(fn)` | add a cleaner; runs after each DOM mutation burst (idle-callback debounced) and on route change |
| `hide(el, reason)` / `hideAll(selector, reason)` | `display:none !important` + `data-sd-hidden="<reason>"` marker so re-renders are cheap to skip. **Refuses** elements that hold a credential field (see `holdsCredentials`) — a login form is never clutter |
| `holdsCredentials(el)` | `true` when `el` is or contains a password / `autocomplete=username|current-password|new-password|one-time-code` input (or LinkedIn's `session_key` / `session_password`). Use it in a cleaner before hiding a box found by heuristics |
| `fixedAncestor(el)` | nearest `position: fixed|sticky` ancestor (overlays, rails, banners) |
| `hideAppStoreBanners()` | always-on cleaner: any fixed box containing an App Store / Play Store / OneLink link |
| `setNavVisible(bool)` / `toggleNav()` | flips `sd-nav-visible` on `<html>` |
| `inspect()` | **debugging**: `console.table` of every visible fixed/sticky element with tag/role/aria-label/testid/box — open the column's devtools (`column_action { type: "devtools" }`) and call this to find what to hide after a site redesign |
| `rerun()` | force a cleaner pass |

## X (x.com) — `x.css`, `x.js`

X's web client is React with stable `data-testid`s; generated class names are
never used.

| Target | Selector | Note |
| --- | --- | --- |
| Desktop left rail | `header[role="banner"]` | toggleable |
| Mobile top bar / bottom tab bar | `div[data-testid="TopNavBar"]`, `div[data-testid="BottomBar"]` | toggleable |
| Floating compose FAB | `a[data-testid="SideNav_NewTweet_Button"]`, `a[aria-label="Post"][href="/compose/post"]` | toggleable |
| Right rail (trends, who to follow, premium) | `div[data-testid="sidebarColumn"]` | |
| Timeline full width | `div[data-testid="primaryColumn"]`, `main[role="main"] > div…` | `max-width:none` |
| Promoted posts | `div[data-testid="cellInnerDiv"]:has(div[data-testid="placementTracking"])` | plus JS: article containing a header `span` reading `Ad`/`Promoted` |
| In-feed modules | `cellInnerDiv:has(a[href="/i/connect_people"])`, `…:has([aria-label="Timeline: Trending now"])`, premium sign-up links | plus JS: `h2` matching *Who to follow / Trending now / What's happening / You might like / Discover more* and the following cells up to the next post |
| Messages drawer | `div[data-testid="DMDrawer"]` | |
| Logged-out bar / app sheets | `#layers div[data-testid="BottomBar"]`, `div[data-testid="sheetDialog"]:has(a[href*="apps.apple.com"])` | |

## Threads (threads.com) — `threads.css`, `threads.js`

Threads ships obfuscated, rotating class names. Only ARIA roles, labels and
link targets are stable, so the JS leans on geometry:

* **Left rail** (desktop): a `position:fixed|sticky` box with `x ≤ 4px`,
  width ≤ 110px, height ≥ 60% of the viewport → hidden (toggleable).
* **Promos**: fixed boxes whose text is *Get app / Download / Open in app /
  Install*, any `a[href*="/download"]`, `[aria-label="Get app"]`, QR-code
  card, App Store links (`common.js`).
* **Modules**: headings matching *Suggested for you / Trending / Threads for
  you / You might like*, hidden with their feed-row ancestor.
* **Nav** (`[role="navigation"]`, `[aria-label="Primary navigation"]`) is
  toggleable.

> These are the rules most likely to need tuning; verify them with
> `inspect()` in a logged-in column and adjust `threads.css` accordingly.

## Bluesky (bsky.app) — `bluesky.css`, `bluesky.js`

React Native Web with generous test ids. At column widths it renders the
mobile layout, so only mobile chrome needs hiding: `[data-testid="bottomBar"]`,
`leftNav`, `rightNav`, `viewHeaderDrawerBtn` (toggleable); sign-in/up buttons;
the *New post* FAB; *Suggested follows / Discover feeds* modules. No ads.

## Mastodon — `mastodon.css`, `mastodon.js`

Stable BEM classes. Toggleable chrome: `.ui__header`, `.tabs-bar__wrapper`,
`.navigation-panel`, `.compose-panel`, `.columns-area__panels__pane--*`.
Always hidden: desktop side panes, `.sign-in-banner`, `.getting-started__trends`,
`.explore__links`, `.dismissable-banner`, `.announcements`; the main column is
widened to 100%. The JS only hides "download the app" banners. Keep the
account's *advanced web interface* **off** — SweetDeck is the multi-column UI.

## Facebook (facebook.com) — `facebook.css`, `facebook.js`

Columns use the iPhone UA, so `www.facebook.com` serves the mobile web app
(`m.facebook.com` redirects there). Class names are generated; the rules use
ARIA landmarks, `aria-label`s, `data-pagelet` (desktop) and link targets.

| Target | Selector | Note |
| --- | --- | --- |
| Mobile top bar / bottom tab bar, desktop header | `[role="banner"]`, `[role="navigation"]` | toggleable |
| Desktop rails | `[data-pagelet="LeftRail"]`, `[data-pagelet="RightRail"]`, `[role="complementary"]` | |
| Stories / Reels trays | `[data-pagelet="Stories"]`, `[aria-label="Stories"]`, `[aria-label="Reels"]` | |
| Sponsored posts | JS: feed unit (`[role="article"]`, `[data-pagelet^="FeedUnit"]`) containing `a[href*="/ads/about"]`, `[aria-label="Sponsored"]`, `[data-ad-preview]`, or a header link whose *visible* text is `Sponsored` | Facebook scrambles the label across spans, so `innerText` is compared, not `textContent` |
| Modules | JS: headings matching *People you may know / Suggested for you / Reels and short videos / Groups you might like …* | hidden with their feed unit |
| App prompts | app-store links (`common.js`), `[aria-label="Get the app"]`, fixed boxes whose text is *Get app / Open in app / Install* | |
| Chat dock | `[data-pagelet="ChatTab"]` | desktop only |

> Written against the current mobile web app without a logged-in session to
> verify every module; expect to tune the heading list with `inspect()`.

## LinkedIn (linkedin.com) — `linkedin.css`, `linkedin.js`

LinkedIn ships semantic BEM classes (`global-nav`, `scaffold-layout__aside`,
`feed-shared-update-v2`) that are stable across releases, plus ARIA
landmarks. With the iPhone UA it serves a lighter mobile layout (top bar,
bottom tabs, feed); both layouts are covered.

| Target | Selector | Note |
| --- | --- | --- |
| Global nav / mobile bars | `#global-nav`, `.global-nav`, `[role="banner"]`, `nav[aria-label*="Primary"]` | toggleable |
| Desktop rails | `.scaffold-layout__aside`, `.scaffold-layout__sidebar`, `[role="complementary"]`, `.news-module`, `.ad-banner-container` | |
| Messaging dock | `#msg-overlay`, `.msg-overlay-list-bubble`; JS: fixed boxes with `aria-label` starting *Messaging* | |
| App download bars | `.app-download`, `.top-app-banner`, `a[href*="/mobile/download"]`, `[data-tracking-control-name*="app_download"]` | |
| Promoted posts | JS: feed unit (`[data-id^="urn:li:"]`, `.feed-shared-update-v2`, `article`) whose actor sub-description or any span reads *Promoted* | |
| Modules | JS: headings matching *Add to your feed / People you may know / Try Premium / LinkedIn News / Recommended for you …* | hidden with their unit/section |
| Feed full width | `.scaffold-layout*`, `main` | grid collapsed to one column |

## Poster script (`poster.js`)

Crossposting uses a separate document-start script loaded *instead of* the
cleaners into a hidden poster webview. It contains one recipe per platform
(`loggedOut`, `composer`, `submit`, `done`, `error`) and publishes its state
in `window.__sdPoster.status` for Rust to poll. See
[CROSSPOST.md](CROSSPOST.md).

## Writing / fixing a rule

1. Add a column, click its ☰ to confirm what counts as "nav", open devtools
   via `column_action { type: "devtools" }` (wire it to a button or run it from
   the shell console) and call `__sweetdeck.inspect()`.
2. Prefer, in order: `data-testid` → `role`/`aria-label` → `href` patterns →
   geometry heuristics → visible text. Never generated class names.
3. Put static rules in `<platform>.css` scoped with `html:not(.sd-nav-visible)`
   when they should be toggleable; put anything that needs text or geometry in
   `<platform>.js` via `SD.register(...)`.
4. `cargo build` — the sources are compiled in; no bundler step.
5. Keep logins fillable. Password managers fill the site's own form (see
   ARCHITECTURE §8), so a rule must never hide it: `hide()` already refuses
   boxes with credential fields, but static CSS does not go through `hide()`
   — scope promo/sign-up selectors tightly (`[data-testid="signUpBtn"]`, not
   `[role="dialog"]`) and check the logged-out page as well as the timeline.
