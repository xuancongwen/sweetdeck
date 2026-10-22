/* ==========================================================================
 * SweetDeck runtime — shared by every column webview.
 *
 * Runs at document-start (before the site's own JS) in the main frame only.
 * `SD_CONFIG` is defined by Rust (src/injection.rs) right before this file:
 *   { platform: "x" | "threads" | "facebook" | "linkedin" | "instagram" | "tiktok",
 *     css: "<platform stylesheet>" }
 *
 * Responsibilities:
 *   1. Inject the platform stylesheet into <head> and keep it there.
 *   2. Tag <html> with `sweetdeck sd-<platform>` so the CSS can be scoped.
 *   3. Run registered "cleaner" functions whenever the DOM mutates or the SPA
 *      router changes route — debounced to one pass per idle frame.
 *   4. Expose `window.__sweetdeck` for Rust (`Webview::eval`) and for the
 *      platform scripts that follow.
 *   5. Stay out of the way of password managers: a column cannot run browser
 *      extensions, so logins are filled by a desktop manager (1Password
 *      Universal Autofill, KeePassXC Auto-Type, system AutoFill) or pasted.
 *      Cleaners therefore never hide a box that holds a credential field, and
 *      the site is not allowed to cancel paste into one.
 * ========================================================================== */
(() => {
  if (window.__sweetdeck) return; // document-start can fire twice on bfcache restores

  const CFG = SD_CONFIG;
  const STYLE_ID = "sweetdeck-style";
  const cleaners = [];
  let scheduled = false;
  let hiddenDirty = false;

  const html = () => document.documentElement;

  /* ---- Password-manager friendliness -------------------------------------
   * Fields a password manager fills: the site's own password / username /
   * one-time-code inputs (standard `autocomplete` tokens; LinkedIn names its
   * fields instead). Anything that contains one of these is login UI, however
   * promotional the rest of the box looks ("Get the app", "Sign up", …).
   */
  const CREDENTIAL_FIELDS = [
    'input[type="password"]',
    'input[autocomplete="username"]',
    'input[autocomplete="current-password"]',
    'input[autocomplete="new-password"]',
    'input[autocomplete="one-time-code"]',
    'input[name="session_key"]',
    'input[name="session_password"]',
  ].join(", ");

  /** `true` when `el` is, or contains, a field a password manager would fill. */
  function holdsCredentials(el) {
    if (!el || el.nodeType !== 1) return false;
    return el.matches(CREDENTIAL_FIELDS) || !!el.querySelector(CREDENTIAL_FIELDS);
  }

  /**
   * Sites sometimes cancel `paste` on login fields ("type your password").
   * Bitwarden's desktop app has no autofill into other apps, so copy & paste
   * is its only route into a column. A capturing listener on the document runs
   * before the site's handlers (React listens on its root container) and stops
   * them from seeing the event; the browser's default action — inserting the
   * text — still happens because nothing calls preventDefault.
   */
  function protectPaste() {
    document.addEventListener(
      "paste",
      (e) => {
        const t = e.target;
        if (t instanceof HTMLInputElement && t.matches(CREDENTIAL_FIELDS)) e.stopImmediatePropagation();
      },
      true
    );
  }

  function ensureStyle() {
    const root = html();
    if (!root) return false;
    if (!document.getElementById(STYLE_ID)) {
      const el = document.createElement("style");
      el.id = STYLE_ID;
      el.textContent = CFG.css;
      (document.head || root).appendChild(el);
    }
    root.classList.add("sweetdeck", "sd-" + CFG.platform);
    return true;
  }

  function runCleaners() {
    scheduled = false;
    // A column that is scrolled out of the deck (or parked) is unmapped and
    // its document hidden; its feed keeps mutating. Clean it when it is back.
    if (document.hidden) {
      hiddenDirty = true;
      return;
    }
    ensureStyle(); // re-assert in case the site replaced <head>
    for (const fn of cleaners) {
      try {
        fn(document);
      } catch (e) {
        console.warn("[sweetdeck] cleaner failed:", e);
      }
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    const idle = window.requestIdleCallback || ((cb) => requestAnimationFrame(cb));
    idle(runCleaners, { timeout: 250 });
  }

  /**
   * Hide one element permanently (inline + marker so re-renders are cheap to
   * skip). Refuses boxes that hold a credential field: a sign-in form is never
   * clutter, even when a heuristic (app-store link, promo text) matches it.
   */
  function hide(el, reason) {
    if (!el || el.dataset.sdHidden) return false;
    if (holdsCredentials(el)) return false;
    el.dataset.sdHidden = reason || "1";
    el.style.setProperty("display", "none", "important");
    return true;
  }

  function hideAll(selector, reason) {
    let n = 0;
    document.querySelectorAll(selector).forEach((el) => {
      if (hide(el, reason)) n++;
    });
    return n;
  }

  /**
   * Fixed/sticky elements that are not inside something already hidden.
   * Walking every element with getComputedStyle is the expensive part of a
   * cleaner run, and runs are mutation-driven, so a live feed would repeat
   * it several times a second. The walk happens at most once per
   * FIXED_SCAN_MS; between walks callers get the previous result (a box
   * that appeared meanwhile is caught by the next walk).
   */
  const FIXED_SCAN_MS = 1000;
  let fixedCache = { at: -Infinity, list: [] };
  function fixedBoxes(doc) {
    const now = performance.now();
    if (now - fixedCache.at < FIXED_SCAN_MS) return fixedCache.list;
    const list = [];
    for (const el of (doc || document).querySelectorAll(
      "body *:not([data-sd-hidden]):not([data-sd-hidden] *)"
    )) {
      const pos = getComputedStyle(el).position;
      if (pos === "fixed" || pos === "sticky") list.push(el);
    }
    fixedCache = { at: now, list };
    return list;
  }

  /** Walk up from `el` to the nearest ancestor that is position: fixed|sticky. */
  function fixedAncestor(el) {
    for (let node = el; node && node !== document.body; node = node.parentElement) {
      const pos = getComputedStyle(node).position;
      if (pos === "fixed" || pos === "sticky") return node;
    }
    return null;
  }

  /** Hide "Get the app" style overlays: any fixed box that contains an app-store link. */
  function hideAppStoreBanners(scope) {
    const links = (scope || document).querySelectorAll(
      'a[href*="apps.apple.com"], a[href*="itunes.apple.com"], a[href*="play.google.com"], a[href*="onelink.me"], a[href*="app.link"]'
    );
    links.forEach((a) => {
      const box = fixedAncestor(a);
      if (box && box !== html() && box !== document.body) hide(box, "appstore-banner");
    });
  }

  /** Debug helper: list fixed/sticky elements with hints for writing selectors. */
  function inspect() {
    const rows = [];
    document.querySelectorAll("body *").forEach((el) => {
      const pos = getComputedStyle(el).position;
      if (pos !== "fixed" && pos !== "sticky") return;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      rows.push({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role"),
        label: el.getAttribute("aria-label"),
        testid: el.getAttribute("data-testid"),
        cls: (el.className && String(el.className).slice(0, 60)) || "",
        box: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`,
        hidden: el.dataset.sdHidden || "",
      });
    });
    console.table(rows);
    return rows;
  }

  function start() {
    if (!ensureStyle()) {
      // <html> does not exist yet at document-start; wait for it.
      new MutationObserver((_m, obs) => {
        if (ensureStyle()) {
          obs.disconnect();
          start();
        }
      }).observe(document, { childList: true });
      return;
    }

    new MutationObserver(schedule).observe(html(), { childList: true, subtree: true });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && hiddenDirty) {
        hiddenDirty = false;
        schedule();
      }
    });
    document.addEventListener("DOMContentLoaded", schedule, { once: true });
    window.addEventListener("load", schedule, { once: true });

    // SPA route changes don't reload the document; hook the History API.
    for (const key of ["pushState", "replaceState"]) {
      const orig = history[key];
      history[key] = function () {
        const r = orig.apply(this, arguments);
        schedule();
        return r;
      };
    }
    window.addEventListener("popstate", schedule);
    schedule();
  }

  window.__sweetdeck = Object.freeze({
    platform: CFG.platform,
    hide,
    hideAll,
    fixedAncestor,
    fixedBoxes,
    hideAppStoreBanners,
    holdsCredentials,
    inspect,
    /** Register a cleaner: `fn(document)` runs after every DOM mutation burst. */
    register(fn) {
      cleaners.push(fn);
      schedule();
    },
    rerun: schedule,
  });

  // Always-on cleaner: app-store overlays are universal across the platforms.
  cleaners.push(hideAppStoreBanners);
  protectPaste();
  start();
})();
