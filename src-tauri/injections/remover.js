/* ==========================================================================
 * SweetDeck remover — deletes one published post from its site.
 *
 * Loaded into a hidden "remover" webview opened on the post's own address
 * (captured by the poster when it was published, see poster.js
 * `permalink`), in the profile that posted it, as desktop Safari.
 * `SD_CONFIG = { mode: "remover", platform, url, text, id, check }`.
 *
 * Two guards stand between a wrong link and a wrong deletion:
 *   1. The post on the page must contain the text SweetDeck posted (when
 *      the post had text). A post that does not is left alone.
 *   2. The site must offer Delete in the post's menu, which it only does
 *      on the logged-in account's own posts.
 *
 * `check: true` is a dry run: the menu is opened, Delete is found, the menu
 * is closed again, and the state is `ready`.
 *
 * State machine, polled by Rust through `window.__sdRemover.status`:
 *   waiting    → page loading, post not found yet, or opening its menu
 *   confirming → Delete chosen; waiting for the site's "are you sure"
 *   removing   → confirmed; waiting for the post to go away
 *   removed    → gone (or was already gone: `message` says which)
 *   ready      → dry run only: Delete is there
 *   error      → `message` says why
 * `clicked` → the final confirmation was pressed: a later error may still
 * mean the post is gone, so Rust reports it as unconfirmed.
 *
 * Sites that navigate after deleting (Instagram leaves the post page) would
 * start over in the new document; a sessionStorage marker keyed on `id`
 * makes that document resume in `removing` instead.
 *
 * One adapter per site, in SITES:
 *   loggedOut()     the page is a login wall
 *   missing()       the site says this post does not exist (any more)
 *   post()          the post's root element on this page, or null
 *   menu(post)      the post's "more" (⋯) button
 *   deleteItem()    the Delete entry of the open menu
 *   confirm()       the confirming button of the "delete this?" dialog
 *   deleted()       optional: the site's own "deleted" notice is showing
 * Class names are generated per build on every site; only data-testid,
 * aria-label, roles and visible text are used.
 * ========================================================================== */
(() => {
  const CFG = SD_CONFIG;
  const status = { state: "waiting", message: "", since: Date.now(), clicked: false };
  window.__sdRemover = { status };
  const set = (state, message) => {
    status.state = state;
    status.message = message || "";
    status.since = Date.now();
  };

  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const visible = (el) => !!el && el.offsetParent !== null;
  const enabled = (el) => visible(el) && !el.disabled && el.getAttribute("aria-disabled") !== "true";
  const labelOf = (el) => norm(el.getAttribute("aria-label") || el.textContent);
  const findIn = (root, selector, re) =>
    Array.from(root.querySelectorAll(selector)).find((el) => visible(el) && re.test(norm(el.textContent)));
  const byText = (selector, re) => findIn(document, selector, re);
  const clickable = (el) => (el && el.closest('[role="button"], button, a, [role="menuitem"]')) || el;
  const click = (el) => clickable(el).click();
  const openDialogs = () =>
    Array.from(document.querySelectorAll('dialog, [role="dialog"], [role="alertdialog"], [data-testid="dialog"], .artdeco-modal')).filter(
      (d) => (d.tagName === "DIALOG" ? d.open : visible(d)),
    );
  // The button that confirms a deletion: inside an open dialog that asks
  // about deleting, labelled Delete / Move / Remove.
  const confirmIn = (label) => {
    for (const d of openDialogs().reverse()) {
      if (!/delete|trash|remove|bin/i.test(norm(d.textContent))) continue;
      const btn = findIn(d, 'button, [role="button"]', label);
      if (btn) return btn;
    }
    return null;
  };
  const menuItem = (re) => byText('[role="menuitem"], [role="menu"] [role="button"], [role="dialog"] button, [role="dialog"] [role="button"]', re);

  // A stretch of the posted text to look for on the page, case- and
  // space-insensitive. Pages render line breaks and links differently, so
  // only the first words are compared.
  const probe = norm(CFG.text).toLowerCase().slice(0, 30);
  const hasText = (el) => !probe || norm(el.innerText || el.textContent).toLowerCase().includes(probe);

  const xStatusId = () => ((CFG.url.match(/\/status\/(\d+)/) || [])[1] || "");
  const SITES = {
    x: {
      loggedOut: () =>
        location.pathname.startsWith("/i/flow/") ||
        !!document.querySelector('input[autocomplete="username"], a[href="/login"][data-testid="loginButton"]'),
      missing: () =>
        !!document.querySelector('[data-testid="error-detail"]') ||
        !!byText('[data-testid="primaryColumn"] span', /^(this (post|page) (doesn.t|does not) exist|hmm\.\.\.this page doesn.t exist)/i),
      // The status page shows the post, plus whatever it replies to above
      // it: the one whose links name this status id.
      post: () => {
        const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
        const id = xStatusId();
        return articles.find((a) => id && a.querySelector('a[href*="/status/' + id + '"]')) || null;
      },
      menu: (post) => post.querySelector('[data-testid="caret"]'),
      deleteItem: () => menuItem(/^delete$/i),
      confirm: () => document.querySelector('[data-testid="confirmationSheetConfirm"]'),
      deleted: () => !!byText('[data-testid="toast"]', /deleted/i),
    },
    threads: {
      loggedOut: () => location.pathname.startsWith("/login"),
      missing: () => !!byText("span, h1, h2", /^(sorry, this page isn.t available|this post (isn.t|is not) available|post unavailable)/i),
      post: () => {
        const code = (CFG.url.match(/\/post\/([A-Za-z0-9_-]+)/) || [])[1];
        const link = code && document.querySelector('a[href*="/post/' + code + '"]');
        return (link && link.closest('[data-pressable-container="true"]')) || document.querySelector('[data-pressable-container="true"]');
      },
      menu: (post) => {
        const more = Array.from(post.querySelectorAll('svg[aria-label="More"]')).find(visible);
        return more ? clickable(more) : null;
      },
      deleteItem: () => menuItem(/^delete$/i),
      confirm: () => confirmIn(/^delete$/i),
      deleted: () => !!byText('[role="alert"], span', /^(post |thread )?deleted\.?$/i),
    },
    facebook: {
      loggedOut: () =>
        /^\/(login|checkpoint|recover)/.test(location.pathname) ||
        !!document.querySelector('#login_form, input[name="pass"][type="password"]'),
      missing: () => !!byText("span, h2", /^(this content isn.t available|content not found)/i),
      post: () => {
        const actions = Array.from(document.querySelectorAll('[aria-label="Actions for this post"]')).find(visible);
        return actions ? actions.closest('[role="article"], [role="main"], [role="dialog"]') || document.body : null;
      },
      menu: (post) => Array.from(post.querySelectorAll('[aria-label="Actions for this post"]')).find(visible) || null,
      // Facebook moves a post to the trash, where it is deleted for good
      // after 30 days; older layouts still say Delete.
      deleteItem: () => menuItem(/^(move to (trash|recycle bin)|delete( post)?)$/i),
      confirm: () => confirmIn(/^(move|delete)$/i),
      deleted: () => !!byText('[role="alert"], span', /(moved to (your )?(trash|recycle bin)|post deleted)/i),
    },
    linkedin: {
      loggedOut: () =>
        /^\/(login|uas\/login|checkpoint|authwall|signup)/.test(location.pathname) ||
        !!document.querySelector('#username[name="session_key"]'),
      missing: () => !!byText("h1, h2, p, span", /^(this post (cannot|can.t) be displayed|this (post|content) (isn.t|is not) available|post not found)/i),
      post: () =>
        Array.from(document.querySelectorAll('[data-urn^="urn:li:activity"], [data-id^="urn:li:activity"], .feed-shared-update-v2, [role="article"]')).find(visible) ||
        null,
      menu: (post) =>
        Array.from(post.querySelectorAll("button")).find((b) => visible(b) && /^open control menu|^more actions|control menu for post/i.test(labelOf(b))) || null,
      deleteItem: () =>
        byText('[role="menuitem"], [role="menu"] [role="button"], .artdeco-dropdown__item, .feed-shared-control-menu__item', /^delete( post)?\b/i),
      confirm: () => confirmIn(/^delete$/i),
      deleted: () => !!byText('[role="alert"], .artdeco-toast-item__message', /deleted/i),
    },
    instagram: {
      loggedOut: () => /^\/accounts\/login/.test(location.pathname) || !!document.querySelector('input[name="password"]'),
      missing: () => !!byText("span, h2", /^(sorry, this page isn.t available|post isn.t available)/i),
      post: () => document.querySelector("article") || document.querySelector('main [role="presentation"]') || null,
      menu: (post) => {
        const more = Array.from((post.closest("main") || document).querySelectorAll('svg[aria-label="More options"]')).find(visible);
        return more ? clickable(more) : null;
      },
      // The ⋯ menu is a dialog of buttons; the first Delete opens the
      // "Delete post?" confirmation, which has its own Delete.
      deleteItem: () => {
        const dialogs = openDialogs();
        const menu = dialogs.find((d) => !/delete post\?/i.test(norm(d.textContent)));
        return menu ? findIn(menu, 'button, [role="button"]', /^delete$/i) : null;
      },
      confirm: () => {
        const ask = openDialogs().find((d) => /delete post\?|are you sure/i.test(norm(d.textContent)));
        return ask ? findIn(ask, 'button, [role="button"]', /^delete$/i) : null;
      },
      deleted: () => !!byText('[role="alert"], span', /^post deleted\.?$/i) || !location.pathname.startsWith(new URL(CFG.url).pathname),
    },
  };

  const site = SITES[CFG.platform];
  if (!site) {
    set("error", "SweetDeck cannot delete posts on this site yet");
    return;
  }

  /* ---- loop -------------------------------------------------------------- */
  const FIND_TIMEOUT = 30_000; // the post must show up on its page
  const MENU_TIMEOUT = 15_000; // Delete must show up in its menu
  const CONFIRM_TIMEOUT = 10_000; // the confirmation dialog must show up
  const GONE_TIMEOUT = 20_000; // the post must go away once confirmed
  const SETTLE = 2_500; // let the page render before judging "missing"
  const MENU_EVERY = 2_500;
  const CLICKED_KEY = "__sdRemover:" + CFG.id;
  const loadedAt = Date.now();
  let target = null;
  let menuAt = 0;
  let menuSince = 0;

  try {
    if (sessionStorage.getItem(CLICKED_KEY) === "1") {
      status.clicked = true;
      set("removing", "resumed after navigation");
    }
  } catch (_) {
    /* no storage */
  }

  const tick = () => {
    try {
      if (["removed", "ready", "error"].includes(status.state)) return;
      if (site.loggedOut()) return set("error", "not logged in on this profile — log in from the column first");
      const now = Date.now();
      const settled = document.readyState !== "loading" && now - loadedAt > SETTLE;

      if (status.state === "removing") {
        if ((site.deleted && site.deleted()) || site.missing() || (target && !target.isConnected) || (settled && !site.post())) {
          return set("removed", "deleted at " + new Date().toLocaleTimeString());
        }
        if (now - status.since > GONE_TIMEOUT) return set("error", "Delete was confirmed but the post did not go away");
        return;
      }

      if (status.state === "confirming") {
        const btn = site.confirm();
        if (enabled(btn)) {
          // Mark before clicking: the site may navigate away at once.
          status.clicked = true;
          try {
            sessionStorage.setItem(CLICKED_KEY, "1");
          } catch (_) {
            /* no storage */
          }
          set("removing", "confirmed");
          click(btn);
          return;
        }
        if (now - status.since > CONFIRM_TIMEOUT) return set("error", "the site never asked to confirm the delete — selectors changed?");
        return;
      }

      // waiting
      if (settled && site.missing()) return set("removed", "already gone from the site");
      const post = site.post();
      if (!post) {
        if (now - status.since > FIND_TIMEOUT) return set("error", "the post was not found on its page — selectors changed?");
        return;
      }
      if (!hasText(post)) {
        return set("error", "the post at this address does not show the text SweetDeck posted — left alone");
      }
      target = post;
      const item = site.deleteItem();
      if (enabled(item)) {
        if (CFG.check) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          return set("ready", "Delete is available — nothing was deleted");
        }
        set("confirming", "chose Delete");
        click(item);
        return;
      }
      if (!menuSince) menuSince = now;
      if (now - menuAt > MENU_EVERY) {
        const more = site.menu(post);
        if (more) {
          menuAt = now;
          click(more);
        }
      }
      if (now - menuSince > MENU_TIMEOUT) {
        return set("error", "no Delete in the post's menu — is this column logged in as the post's author?");
      }
    } catch (e) {
      set("error", "remover exception: " + (e && e.message ? e.message : String(e)));
    }
  };

  const start = () => {
    const timer = setInterval(() => {
      tick();
      if (["removed", "ready", "error"].includes(status.state)) clearInterval(timer);
    }, 400);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
