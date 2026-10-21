/* ==========================================================================
 * SweetDeck runtime — shared by every column webview.
 *
 * Runs at document-start (before the site's own JS) in the main frame only.
 * `SD_CONFIG` is defined by Rust (src/injection.rs) right before this file:
 *   { platform: "x" | "threads" | "bluesky" | "mastodon",
 *     css: "<platform stylesheet>",
 *     navVisible: boolean }
 *
 * Responsibilities:
 *   1. Inject the platform stylesheet into <head> and keep it there.
 *   2. Tag <html> with `sweetdeck sd-<platform>` (+ `sd-nav-visible`) so the
 *      CSS can be scoped and the site's own nav can be toggled at runtime.
 *   3. Run registered "cleaner" functions whenever the DOM mutates or the SPA
 *      router changes route — debounced to one pass per idle frame.
 *   4. Expose `window.__sweetdeck` for Rust (`Webview::eval`) and for the
 *      platform scripts that follow.
 * ========================================================================== */
(() => {
  if (window.__sweetdeck) return; // document-start can fire twice on bfcache restores

  const CFG = SD_CONFIG;
  const STYLE_ID = "sweetdeck-style";
  const NAV_CLASS = "sd-nav-visible";
  const cleaners = [];
  let scheduled = false;

  const html = () => document.documentElement;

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
    root.classList.toggle(NAV_CLASS, !!CFG.navVisible);
    return true;
  }

  function runCleaners() {
    scheduled = false;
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

  /** Hide one element permanently (inline + marker so re-renders are cheap to skip). */
  function hide(el, reason) {
    if (!el || el.dataset.sdHidden) return false;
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
    hideAppStoreBanners,
    inspect,
    /** Register a cleaner: `fn(document)` runs after every DOM mutation burst. */
    register(fn) {
      cleaners.push(fn);
      schedule();
    },
    rerun: schedule,
    setNavVisible(visible) {
      CFG.navVisible = !!visible;
      html() && html().classList.toggle(NAV_CLASS, CFG.navVisible);
    },
    toggleNav() {
      this.setNavVisible(!CFG.navVisible);
    },
  });

  // Always-on cleaner: app-store overlays are universal across the platforms.
  cleaners.push(hideAppStoreBanners);
  start();
})();
