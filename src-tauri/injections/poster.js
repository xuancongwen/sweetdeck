/* ==========================================================================
 * SweetDeck poster — drives a platform's own composer to publish one post.
 *
 * Loaded (instead of the column cleaners) into a hidden "poster" webview
 * that was navigated to the platform's share-intent URL with the text
 * pre-filled. `SD_CONFIG = { mode: "poster", platform, text }`.
 *
 * State machine, polled by Rust through `window.__sdPoster.status`:
 *   waiting  → composer not found yet (or still loading)
 *   ready    → composer found with the text in it; Post button clicked
 *   posting  → waiting for the composer to go away / an error toast
 *   posted   → success
 *   error    → `message` says why (not logged in, text missing, timeout…)
 *
 * The script never types: the intent URL already placed the text. It only
 * verifies the text is present and clicks the site's own button, which
 * keeps it robust against editor implementations (Draft.js, Lexical, TipTap).
 * ========================================================================== */
(() => {
  const CFG = SD_CONFIG;
  const status = { state: "waiting", message: "", since: Date.now() };
  window.__sdPoster = { status, config: { platform: CFG.platform } };

  const set = (state, message) => {
    status.state = state;
    status.message = message || "";
    status.since = Date.now();
  };

  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const expected = norm(CFG.text).slice(0, 40);
  const hasText = (el) => {
    if (!el) return false;
    const v = "value" in el && typeof el.value === "string" ? el.value : el.textContent;
    return norm(v).includes(expected);
  };
  const byText = (selector, re) =>
    Array.from(document.querySelectorAll(selector)).find((el) => re.test(norm(el.textContent)));
  const enabled = (el) =>
    el && !el.disabled && el.getAttribute("aria-disabled") !== "true" && el.offsetParent !== null;

  /* ---- per-site recipes -------------------------------------------------- */
  const SITES = {
    x: {
      loggedOut: () =>
        location.pathname.startsWith("/i/flow/") ||
        !!document.querySelector('input[autocomplete="username"], a[href="/login"][data-testid="loginButton"]'),
      composer: () => document.querySelector('[data-testid="tweetTextarea_0"]'),
      submit: () => document.querySelector('[data-testid="tweetButton"], [data-testid="tweetButtonInline"]'),
      done: () => !document.querySelector('[data-testid="tweetTextarea_0"]'),
      error: () => {
        const t = document.querySelector('[data-testid="toast"]');
        const txt = t && norm(t.textContent);
        return txt && /wrong|error|try again|limit|unable|failed/i.test(txt) ? txt : null;
      },
    },
    threads: {
      loggedOut: () =>
        location.pathname.startsWith("/login") ||
        (!!byText('a[href*="/login"], div[role="button"], button', /^log in$/i) && !document.querySelector('[role="dialog"] [contenteditable="true"]')),
      composer: () => document.querySelector('[role="dialog"] [contenteditable="true"], form [contenteditable="true"]'),
      submit: () => byText('[role="dialog"] div[role="button"], [role="dialog"] button', /^post$/i),
      done: () => !document.querySelector('[role="dialog"] [contenteditable="true"]'),
      error: () => {
        const t = byText('[role="alert"], [role="dialog"] span', /(something went wrong|try again|couldn.t)/i);
        return t ? norm(t.textContent) : null;
      },
    },
    bluesky: {
      loggedOut: () =>
        !document.querySelector('[data-testid="composerPublishBtn"]') &&
        (!!document.querySelector('[data-testid="signInButton"], [data-testid="loginForm"], [data-testid="createAccountButton"], a[href="/login"]') ||
          !!byText("button, a, div[role=\"button\"]", /^(sign in|create account|log in)$/i)),
      composer: () => document.querySelector('[data-testid="composerTextInput"]'),
      submit: () => document.querySelector('[data-testid="composerPublishBtn"]'),
      done: () => !document.querySelector('[data-testid="composerPublishBtn"]'),
      error: () => {
        const t = byText('[data-testid="composerErrorBanner"], [role="alert"]', /./);
        return t ? norm(t.textContent) : null;
      },
    },
    linkedin: {
      loggedOut: () =>
        /^\/(login|uas\/login|checkpoint|authwall|signup)/.test(location.pathname) ||
        !!document.querySelector('form.login__form, #username[name="session_key"], a[data-tracking-control-name="guest_homepage-basic_nav-header-signin"]'),
      // `?shareActive=true` opens the share box (a Quill editor) over the feed.
      composer: () =>
        document.querySelector(
          '.share-creation-state__text-editor [contenteditable="true"], .share-box [contenteditable="true"], [role="dialog"] .ql-editor[contenteditable="true"], [role="dialog"] [contenteditable="true"]'
        ),
      submit: () =>
        document.querySelector(".share-actions__primary-action, .share-box_actions button[type=submit]") ||
        byText('[role="dialog"] button, .share-box button', /^post$/i),
      done: () => !document.querySelector('.share-creation-state__text-editor, .share-box [contenteditable="true"], [role="dialog"] .ql-editor'),
      error: () => {
        const t = byText('[role="alert"], .artdeco-toast-item__message, .artdeco-inline-feedback--error', /./);
        return t ? norm(t.textContent) : null;
      },
    },
    mastodon: {
      loggedOut: () => location.pathname.startsWith("/auth/"),
      composer: () => document.querySelector(".compose-form textarea"),
      submit: () =>
        byText(".compose-form button", /^(post|publish|toot)!?$/i) ||
        document.querySelector(".compose-form button[type=submit], .compose-form__submit button, .compose-form__publish-button-wrapper button"),
      done: () => {
        const t = document.querySelector(".compose-form textarea");
        return !t || norm(t.value) === "";
      },
      error: () => {
        const t = document.querySelector(".notification-bar-message, .notification-list__item--error, .notification-bar");
        return t && norm(t.textContent) ? norm(t.textContent) : null;
      },
    },
  };

  const site = SITES[CFG.platform];
  if (!site) {
    set("error", "no poster recipe for " + CFG.platform);
    return;
  }

  /* ---- loop -------------------------------------------------------------- */
  const COMPOSER_TIMEOUT = 45_000; // composer must appear with the text
  const POST_TIMEOUT = 20_000; // composer must go away after clicking
  let clickedAt = 0;

  const tick = () => {
    try {
      if (status.state === "posted" || status.state === "error") return;

      if (site.loggedOut()) return set("error", "not logged in on this profile — log in from the column first");

      if (status.state === "waiting") {
        const c = site.composer();
        if (c && hasText(c)) {
          const btn = site.submit();
          if (enabled(btn)) {
            btn.click();
            clickedAt = Date.now();
            set("posting", "clicked post");
            return;
          }
        } else if (c && Date.now() - status.since > 8_000 && norm(c.value ?? c.textContent) === "") {
          return set("error", "composer opened but the text did not pre-fill");
        }
        if (Date.now() - status.since > COMPOSER_TIMEOUT) {
          return set("error", c ? "post button never became enabled" : "composer not found — not logged in on this profile, or selectors changed");
        }
        return;
      }

      if (status.state === "posting") {
        const err = site.error();
        if (err) return set("error", err);
        if (site.done()) return set("posted", "posted at " + new Date().toLocaleTimeString());
        if (Date.now() - clickedAt > POST_TIMEOUT) return set("error", "site did not confirm the post");
      }
    } catch (e) {
      set("error", "poster exception: " + (e && e.message ? e.message : String(e)));
    }
  };

  const start = () => {
    const timer = setInterval(() => {
      tick();
      if (status.state === "posted" || status.state === "error") clearInterval(timer);
    }, 300);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
