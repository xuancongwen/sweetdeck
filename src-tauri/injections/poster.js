/* ==========================================================================
 * SweetDeck poster — drives a platform's own composer to publish one post.
 *
 * Loaded (instead of the column cleaners) into a hidden "poster" webview
 * that was navigated to the platform's share-intent URL with the text
 * pre-filled. `SD_CONFIG = { mode: "poster", platform, text, media }`.
 *
 * State machine, polled by Rust through `window.__sdPoster.status`:
 *   waiting  → composer not found yet, or media still on its way in
 *   posting  → Post clicked; waiting for the composer to go away / an error
 *   posted   → success
 *   error    → `message` says why (not logged in, text missing, timeout…)
 *
 * Extra status fields Rust reads:
 *   composer → true once the composer is open with the text in it; Rust
 *              then streams the attachments in (see below)
 *   boot     → id of this page load; media pushed into an earlier load is
 *              gone, so Rust pushes again when it changes
 *
 * Media: the intent URL carries no files, so Rust streams each attachment as
 * base64 chunks via `__sdPoster.receive(i, chunk)` and `__sdPoster.finish(i)`
 * (plain `Webview::eval`; the page has no IPC and the sites' CSP would block a
 * custom scheme). The chunks become a `File`, the files go into the composer's
 * own hidden <input type="file"> through a DataTransfer (a synthetic drop on
 * the editor is the fallback), and Post is pressed only once the composer
 * shows every preview. Nothing is posted with attachments missing.
 *
 * The script never types: the intent URL already placed the text. It only
 * verifies the text is present and clicks the site's own button, which
 * keeps it robust against editor implementations (Draft.js, Lexical, TipTap).
 * ========================================================================== */
(() => {
  const CFG = SD_CONFIG;
  const MEDIA = Array.isArray(CFG.media) ? CFG.media : [];
  const status = {
    state: "waiting",
    message: "",
    since: Date.now(),
    composer: false,
    boot: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    mediaReceived: 0,
    mediaAttached: false,
  };

  /* ---- media intake ------------------------------------------------------ */
  const parts = MEDIA.map(() => []);
  const files = [];
  const receive = (index, b64) => {
    if (!parts[index]) return;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    parts[index].push(bytes);
  };
  const finish = (index) => {
    const m = MEDIA[index];
    if (!m || !parts[index]) return;
    files[index] = new File(parts[index], m.name, { type: m.type });
    parts[index] = [];
    status.mediaReceived = files.filter(Boolean).length;
  };
  window.__sdPoster = { status, receive, finish, config: { platform: CFG.platform, media: MEDIA.length } };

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

  /* ---- media helpers ----------------------------------------------------- */
  // The part of the page the composer lives in; previews and the file input
  // are looked for there first so an avatar or a feed image is not mistaken
  // for an attachment.
  const scopeOf = (composer) =>
    (composer && composer.closest('[role="dialog"], form, .share-box, .share-creation-state')) || document;
  const fileInputIn = (composer) =>
    scopeOf(composer).querySelector('input[type="file"]') ||
    document.querySelector('input[type="file"][accept*="image"], input[type="file"][accept*="video"]');
  // Composers preview picked files client-side, from blob:/data: URLs — the
  // one signal that is the same on every site.
  const previewsIn = (root) =>
    root.querySelectorAll('img[src^="blob:"], img[src^="data:"], video[src^="blob:"], video source[src^="blob:"]').length;

  const attach = (site, composer) => {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    const input = site.fileInput(composer);
    if (input) {
      try {
        input.files = dt.files;
      } catch (e) {
        return "could not hand the files to the composer: " + (e && e.message ? e.message : String(e));
      }
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return null;
    }
    // No file input in reach: drop the files on the editor instead.
    if (!composer) return "composer has no file input and no drop target";
    for (const type of ["dragenter", "dragover", "drop"]) {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "dataTransfer", { value: dt });
      composer.dispatchEvent(ev);
    }
    return null;
  };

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
      fileInput: (c) => document.querySelector('input[data-testid="fileInput"]') || fileInputIn(c),
      attached: (c) => {
        const box = document.querySelector('[data-testid="attachments"]');
        return box ? Math.max(previewsIn(box), box.querySelectorAll("img, video").length) : previewsIn(scopeOf(c));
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
      fileInput: fileInputIn,
      attached: (c) => previewsIn(scopeOf(c)),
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
      fileInput: fileInputIn,
      // Picking images opens LinkedIn's editor step over the share box; its
      // Next / Done button returns to the composer with the previews in place.
      afterAttach: () => {
        const next = byText('[role="dialog"] button, .artdeco-modal button', /^(next|done)$/i);
        if (enabled(next)) next.click();
      },
      attached: (c) =>
        Math.max(previewsIn(document), document.querySelectorAll(".share-creation-state img, .share-box img, .share-creation-state video").length ? previewsIn(scopeOf(c)) : 0),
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
  const mediaBytes = MEDIA.reduce((n, m) => n + (m.size || 0), 0);
  const perMb = Math.ceil(mediaBytes / (1024 * 1024));
  const RECEIVE_TIMEOUT = 60_000 + perMb * 1_000; // Rust must have streamed everything in
  const UPLOAD_TIMEOUT = 60_000 + perMb * 2_000; // the site must show the previews / finish uploading
  let clickedAt = 0;
  let composerAt = 0;
  let attachedAt = 0;

  const tick = () => {
    try {
      if (status.state === "posted" || status.state === "error") return;

      if (site.loggedOut()) return set("error", "not logged in on this profile — log in from the column first");

      if (status.state === "waiting") {
        const c = site.composer();
        if (!(c && hasText(c))) {
          if (c && Date.now() - status.since > 8_000 && norm(c.value ?? c.textContent) === "" && expected) {
            return set("error", "composer opened but the text did not pre-fill");
          }
          if (Date.now() - status.since > COMPOSER_TIMEOUT) {
            return set("error", c ? "the text never appeared in the composer" : "composer not found — not logged in on this profile, or selectors changed");
          }
          return;
        }
        if (!status.composer) {
          status.composer = true;
          composerAt = Date.now();
        }

        if (MEDIA.length) {
          if (!status.mediaAttached) {
            if (status.mediaReceived < MEDIA.length) {
              if (Date.now() - composerAt > RECEIVE_TIMEOUT) return set("error", "the attachments never reached the composer");
              return;
            }
            const err = attach(site, c);
            if (err) return set("error", err);
            status.mediaAttached = true;
            attachedAt = Date.now();
            return;
          }
          if (site.afterAttach) site.afterAttach(c);
          const n = site.attached(c);
          if (n < MEDIA.length) {
            if (Date.now() - attachedAt > UPLOAD_TIMEOUT) {
              return set("error", "the composer shows " + n + " of " + MEDIA.length + " attachments — not posted");
            }
            return;
          }
        }

        const btn = site.submit();
        if (enabled(btn)) {
          btn.click();
          clickedAt = Date.now();
          set("posting", "clicked post");
          return;
        }
        // With media the button stays disabled while the site uploads.
        const patience = MEDIA.length ? UPLOAD_TIMEOUT : COMPOSER_TIMEOUT;
        if (Date.now() - (attachedAt || composerAt) > patience) {
          return set("error", "post button never became enabled");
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
