/* ==========================================================================
 * SweetDeck poster — drives a platform's own composer to publish one post.
 *
 * Loaded (instead of the column cleaners) into a hidden "poster" webview
 * that was navigated to the platform's poster URL — the share-intent URL
 * with the text pre-filled where the site has one, its home feed otherwise.
 * `SD_CONFIG = { mode: "poster", platform, text, media, id, check }`.
 *
 * `check: true` is a dry run ("Check targets" in the Posts dialog): the flow
 * runs up to the moment Post would be pressed and reports `ready` instead,
 * so a stale selector or a logged-out profile shows up without a post.
 *
 * This script runs again in every document the webview loads. Sites that
 * navigate after Post (Facebook returns to the feed) would otherwise start
 * the flow over and post twice, so the moment Post is clicked a marker keyed
 * on `id` goes into sessionStorage; a later document that finds it resumes
 * in the "posting" state and only waits for confirmation.
 *
 * State machine, polled by Rust through `window.__sdPoster.status`:
 *   waiting  → composer not found yet (or still loading / being filled),
 *              or media still on its way in
 *   posting  → composer had the text; Post clicked; waiting for it to go
 *              away or for an error toast
 *   posted   → success
 *   ready    → dry run only: the composer (or uploader) was reached
 *   error    → `message` says why (not logged in, text missing, timeout…)
 *
 * Extra status fields Rust reads:
 *   composer → true once the composer is open with the text in it; Rust
 *              then streams the attachments in (see below)
 *   boot     → id of this page load; media pushed into an earlier load is
 *              gone, so Rust pushes again when it changes
 *   clicked  → Post was pressed. An error after that ("site did not
 *              confirm") may still have gone out; Rust marks the result
 *              uncertain so a retry is a deliberate choice.
 *   url      → the published post's address, read from the site's own
 *              answer to its "create post" request (see `permalink`), or ""
 *              when it could not be identified. Bulk delete needs it.
 *
 * Media: the poster URL carries no files, so Rust streams each attachment as
 * base64 chunks via `__sdPoster.receive(i, chunk)` and `__sdPoster.finish(i)`
 * (plain `Webview::eval`; the page has no IPC and the sites' CSP would block a
 * custom scheme). The chunks become a `File`, the files go into the composer's
 * own hidden <input type="file"> through a DataTransfer (a synthetic drop on
 * the editor is the fallback), and Post is pressed only once the composer
 * shows every preview. Nothing is posted with attachments missing.
 *
 * One adapter per site, in SITES. Required hooks:
 *   loggedOut()  the page is a login wall
 *   composer()   the editor element (textarea or contenteditable) or null
 *   submit()     the site's Post button or null
 *   done()       the post went through (composer gone, feed back…)
 *   error()      an error message shown by the site, or null
 * Optional hooks, for sites whose URL cannot pre-fill the text:
 *   open()       bring the composer up (click "What's on your mind?"…);
 *                called every few seconds while composer() is null
 *   fill(el, t, attempt)  put the text into the editor; called again with
 *                attempt 2, 3 if composer() does not hold exactly the text
 *   permalink(url, body)  given a POST response seen after Post was pressed,
 *                the new post's address or null (see "the published post's
 *                link" below)
 * Optional hooks for media (generic defaults are used when absent):
 *   fileInput(c) the composer's <input type="file">, or null to drop instead
 *   attached(c)  how many attachment previews the composer shows
 *   afterAttach(c) dismiss an editor step the site opens after picking files
 *   uploader(c)  bring the site's file input into existence (LinkedIn builds
 *                it when "Upload from computer" is pressed); called every few
 *                seconds while fileInput(c) is null, before attaching
 * Media-first sites (`mediaFirst: true` — Instagram, TikTok) have no text
 * composer until a file is picked: the loop runs the other way round. It
 * brings the uploader up (`open()` until `fileInput()` exists), reports
 * `composer: true` so Rust streams the files, hands them to the input, then
 * calls `afterAttach()` every tick to step through the site's wizard until
 * `composer()` (the caption editor) appears, types the text and presses
 * `submit()`. Rust never queues a post without media for these sites.
 * Prefer the intent URL whenever a site offers one: the site then places
 * the text through its own state management, which is far more robust than
 * driving a Draft.js / Lexical / TipTap editor. Only adapters without that
 * option type, and the loop verifies the text really landed before posting.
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
    clicked: false,
    url: "",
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
  const fullText = norm(CFG.text).toLowerCase();
  const expected = fullText.slice(0, 40);
  // A plain-ASCII stretch of the post's text, as it appears verbatim inside
  // a JSON response (Meta escapes everything else to \uXXXX). Empty when the
  // text has none (emoji only, other scripts, a media-only post).
  const TEXT_PROBE = ((CFG.text || "").match(/[A-Za-z0-9][A-Za-z0-9 ,.'!?-]{11,}/) || [""])[0].slice(0, 24);
  const mentionsText = (body) => !!TEXT_PROBE && body.includes(TEXT_PROBE);
  // `"code":"…"` of the media object in an Instagram / Threads response.
  const mediaCode = (body) => {
    const m = body.match(/"code"\s*:\s*"([A-Za-z0-9_-]{5,})"/);
    return m ? m[1] : null;
  };
  /* Lexical (Facebook, Instagram, Threads) keeps the text in its own editor
   * state and renders the DOM from it; the site posts that state, not the
   * DOM. Text that only reaches the DOM (an insert the editor did not see,
   * e.g. in the hidden poster window where the page has no focus) looks
   * right on screen and goes out as an empty caption. So for Lexical the
   * editor state is what is checked and what is written. */
  const lexicalOf = (el) => {
    const root = el && (el.__lexicalEditor ? el : el.closest && el.closest('[data-lexical-editor="true"]'));
    const ed = root && root.__lexicalEditor;
    return ed && typeof ed.getEditorState === "function" ? ed : null;
  };
  const lexicalText = (ed) => {
    const walk = (n) => (typeof n.text === "string" ? n.text : "") + (n.children || []).map(walk).join("");
    try {
      return ed.getEditorState().toJSON().root.children.map(walk).join("\n");
    } catch (_) {
      return null;
    }
  };
  // One paragraph per line, blank lines as empty paragraphs: the shape the
  // sites' own editors produce, so line breaks survive (insertText drops them).
  const setLexical = (ed, text) => {
    const para = (line) => ({
      children: line ? [{ detail: 0, format: 0, mode: "normal", style: "", text: line, type: "text", version: 1 }] : [],
      direction: null,
      format: "",
      indent: 0,
      textFormat: 0,
      textStyle: "",
      type: "paragraph",
      version: 1,
    });
    try {
      const root = { children: text.replace(/\r\n?/g, "\n").split("\n").map(para), direction: null, format: "", indent: 0, type: "root", version: 1 };
      ed.setEditorState(ed.parseEditorState({ root }));
      return true;
    } catch (_) {
      return false;
    }
  };
  const editorText = (el) => {
    const ed = lexicalOf(el);
    const model = ed ? lexicalText(ed) : null;
    const raw = model !== null ? model : "value" in el && typeof el.value === "string" ? el.value : el.textContent;
    return norm(raw).toLowerCase();
  };
  // Intent-filled composers only need to contain the start of the text (the
  // site may add to it). A composer the adapter typed into must hold exactly
  // the text, so a retry that appended instead of replacing is caught and
  // redone rather than posted twice over. Case-insensitive: phone editors
  // auto-capitalise the first word.
  const hasText = (el) => {
    if (!el) return false;
    // A media-only post: whatever the site put in the caption box (TikTok
    // pre-fills the file name) is left alone.
    if (!fullText && site.fill) return true;
    const v = editorText(el);
    if (!site.fill) return v.includes(expected);
    return v.startsWith(fullText) && v.length <= fullText.length + 2;
  };
  const findIn = (root, selector, re) =>
    Array.from(root.querySelectorAll(selector)).find((el) => re.test(norm(el.textContent)));
  const byText = (selector, re) => findIn(document, selector, re);
  const enabled = (el) =>
    el && !el.disabled && el.getAttribute("aria-disabled") !== "true" && el.offsetParent !== null;
  const visible = (el) => !!el && el.offsetParent !== null;
  const labelOf = (el) => norm(el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.textContent);
  const click = (el) => {
    const target = el.closest('[role="button"], button, a') || el;
    target.click();
  };

  /* Type `text` into an editor the way a keyboard would. Exactly ONE
   * insertion per call: editors like Lexical apply input asynchronously, so
   * checking the DOM right after an insert and "falling back" to a second
   * strategy inserts the text twice. The loop re-checks on later ticks and
   * calls again with a higher `attempt` if nothing landed; the whole content
   * is selected first so a retry replaces rather than appends.
   * A Lexical editor gets its state set directly on attempt 1 (no focus or
   * selection needed, line breaks kept); the ladder below is the fallback,
   * minus attempt 3, which would only ever change Lexical's DOM.
   *   attempt 1  execCommand("insertText"): WebKit fires the same
   *              beforeinput/input events as typing (Lexical, Draft.js, TipTap)
   *   attempt 2  a synthetic beforeinput, for editors that ignore execCommand
   *   attempt 3  raw textContent + input event, last resort
   * Textareas get the native value setter plus an `input` event so React
   * notices; setting the value replaces, so every attempt is the same. */
  const typeInto = (el, text, attempt) => {
    el.focus();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const proto = Object.getPrototypeOf(el);
      const setter = Object.getOwnPropertyDescriptor(proto, "value");
      if (setter && setter.set) setter.set.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    const ed = lexicalOf(el);
    if (ed && attempt <= 1 && setLexical(ed, text)) return;
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    if (attempt <= 1 || (ed && attempt >= 3)) {
      try {
        document.execCommand("insertText", false, text);
      } catch (_) {
        /* retried with the next strategy */
      }
      return;
    }
    if (attempt === 2) {
      el.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: text, bubbles: true, cancelable: true }));
      return;
    }
    el.textContent = text;
    el.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: text, bubbles: true }));
  };

  /* ---- media helpers ----------------------------------------------------- */
  // The part of the page the composer lives in; previews and the file input
  // are looked for there first so an avatar or a feed image is not mistaken
  // for an attachment.
  const scopeOf = (composer) =>
    (composer && composer.closest('dialog, [data-testid="dialog"], [role="dialog"], form, .share-box, .share-creation-state')) || document;
  const fileInputIn = (composer) =>
    scopeOf(composer).querySelector('input[type="file"]') ||
    document.querySelector('input[type="file"][accept*="image"], input[type="file"][accept*="video"]');
  // Composers preview picked files client-side, from blob:/data: URLs — the
  // one signal that is the same on every site.
  const previewsIn = (root) =>
    root.querySelectorAll('img[src^="blob:"], img[src^="data:"]:not([src^="data:image/svg"]), video[src^="blob:"], video source[src^="blob:"]').length;

  // Some sites build their file input on demand and open the native picker
  // on it in the same breath (LinkedIn's "Upload from computer"). No picker
  // can open in the hidden poster, so the call is swallowed and the input it
  // was about to open is remembered: that is the one the files go into.
  let trapped = null;
  let trapInstalled = false;
  const trapFilePicker = () => {
    if (trapInstalled) return;
    trapInstalled = true;
    const proto = HTMLInputElement.prototype;
    for (const name of ["click", "showPicker"]) {
      const original = proto[name];
      if (typeof original !== "function") continue;
      proto[name] = function (...args) {
        if (this.type === "file") {
          trapped = this;
          return undefined;
        }
        return original.apply(this, args);
      };
    }
  };
  const trappedInput = () => (trapped && trapped.isConnected ? trapped : null);
  // The last dialog that is actually showing. Pages keep closed dialogs in
  // the DOM (LinkedIn's feed ads each carry "Ad options" <dialog>s after the
  // compose dialog), so the last one in document order is often hidden.
  const topDialog = () => {
    const dialogs = Array.from(document.querySelectorAll('dialog, [data-testid="dialog"], [role="dialog"], .artdeco-modal'))
      .filter((d) => (d.tagName === "DIALOG" ? d.open : visible(d)));
    return dialogs[dialogs.length - 1] || null;
  };

  const attach = (site, composer) => {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    const input = (site.fileInput || fileInputIn)(composer);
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
  const LINKEDIN_EDITOR =
    '[componentkey="ShareBox_textEditor"], [data-testid="ui-core-tiptap-text-editor-wrapper"] [contenteditable="true"], ' +
    '[data-testid="dialog"] [contenteditable="true"], .share-creation-state__text-editor [contenteditable="true"], ' +
    '.share-box [contenteditable="true"], [role="dialog"] .ql-editor[contenteditable="true"]';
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
      // Verified on x.com/intent/post: assigning the DataTransfer to this
      // input and firing `change` makes the attachments box appear with a
      // blob preview and enables Post.
      // GraphQL CreateTweet / CreateNoteTweet answer with the new post's id
      // at data.create_tweet.tweet_results.result.rest_id.
      permalink: (url, body) => {
        if (!/\/(CreateTweet|CreateNoteTweet)\b/.test(url)) return null;
        const data = (JSON.parse(body) || {}).data || {};
        const made = (data.create_tweet || data.notetweet_create || {}).tweet_results;
        const r = made && made.result;
        const id = r && (r.rest_id || (r.tweet && r.tweet.rest_id));
        return /^\d+$/.test(id || "") ? "https://x.com/i/status/" + id : null;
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
      // The intent pre-fills the text; if it is missing from the editor
      // state (or an attachment cleared it) it is set again before Post.
      fill: typeInto,
      submit: () => byText('[role="dialog"] div[role="button"], [role="dialog"] button', /^post$/i),
      // configure_text_only_post / media/configure answer with the media
      // object: its `code` plus the author's username make the post URL.
      permalink: (url, body) => {
        if (!/configure/i.test(url) && !mentionsText(body)) return null;
        const code = mediaCode(body);
        const user = body.match(/"username"\s*:\s*"([A-Za-z0-9._]{1,30})"/);
        return code && user ? "https://www.threads.com/@" + user[1] + "/post/" + code : null;
      },
      done: () => !document.querySelector('[role="dialog"] [contenteditable="true"]'),
      error: () => {
        const t = byText('[role="alert"], [role="dialog"] span', /(something went wrong|try again|couldn.t)/i);
        return t ? norm(t.textContent) : null;
      },
    },
    facebook: {
      // No text share intent exists, so the poster starts on the home feed,
      // taps the composer entry and types. The poster runs as desktop Safari
      // (`Platform::poster_user_agent`): the composer is the "Create post"
      // dialog over the feed (/post/create), with its own file input and
      // blob: previews. The iPhone site's composer never showed attachments. The
      // editor is a Lexical contenteditable labelled "What's on your mind…";
      // comment boxes on the feed are labelled differently.
      loggedOut: () =>
        /^\/(login|checkpoint|recover|r\.php)/.test(location.pathname) ||
        !!document.querySelector('#login_form, form[action*="/login"] input[name="pass"], input[name="pass"][type="password"]'),
      open: () => {
        const trigger = Array.from(document.querySelectorAll('[role="button"], a, span, textarea')).find(
          (el) => !el.isContentEditable && visible(el) && /what'?s on your mind|create (a )?post|write something/i.test(labelOf(el)),
        );
        if (trigger) click(trigger);
      },
      composer: () => {
        const boxes = Array.from(document.querySelectorAll('[role="textbox"][contenteditable="true"], textarea')).filter(visible);
        return (
          boxes.find((el) => /what'?s on your mind|write something|create (a )?post/i.test(labelOf(el))) ||
          boxes.find((el) => el.closest('[role="dialog"], form') || /composer/.test(location.pathname)) ||
          null
        );
      },
      fill: typeInto,
      submit: () =>
        document.querySelector('[role="dialog"] [role="button"][aria-label="Post"], [role="dialog"] button[aria-label="Post"]') ||
        byText('[role="dialog"] [role="button"], [role="dialog"] button', /^post$/i) ||
        document.querySelector('[role="button"][aria-label="Post"], button[aria-label="Post"]') ||
        byText('[role="button"], button', /^post$/i),
      // The ComposerStoryCreateMutation answer carries story_create.story.url.
      permalink: (url, body) => {
        if (!/\/api\/graphql/.test(url) || !/"story_create"/.test(body)) return null;
        const m = body.match(/"story_create"\s*:\s*\{[\s\S]*?"url"\s*:\s*"(https:[^"]+)"/);
        if (m) return JSON.parse('"' + m[1] + '"');
        const id = body.match(/"post_id"\s*:\s*"(\d+)"/);
        return id ? "https://www.facebook.com/" + id[1] : null;
      },
      done: () => !SITES.facebook.composer(),
      error: () => {
        const t = byText('[role="alert"], [role="dialog"] span, [role="dialog"] div', /(something went wrong|try again|couldn.t (post|publish)|unable to post|blocked)/i);
        return t && norm(t.textContent).length < 300 ? norm(t.textContent) : null;
      },
    },
    linkedin: {
      // Verified on www.linkedin.com's desktop site, which the poster uses
      // whatever the column runs as (`Platform::poster_user_agent`): the
      // phone site has no share box the share URL can open.
      // `/feed/?shareActive=true&text=…` redirects to `/sharing/compose`, a
      // <dialog data-testid="dialog"> over the feed holding a TipTap editor
      // with the text in it. Class names are generated per build; only
      // `data-testid`, `componentkey` and button labels are stable. The
      // older Quill share box selectors stay as fallbacks.
      loggedOut: () =>
        /^\/(login|uas\/login|checkpoint|authwall|signup)/.test(location.pathname) ||
        !!document.querySelector('form.login__form, #username[name="session_key"], a[data-tracking-control-name="guest_homepage-basic_nav-header-signin"]'),
      composer: () => document.querySelector(LINKEDIN_EDITOR),
      submit: () =>
        byText('[data-testid="dialog"] button, [role="dialog"] button, .share-box button', /^post$/i) ||
        document.querySelector(".share-actions__primary-action, .share-box_actions button[type=submit]"),
      // The share's activity URN, from the create call (or any POST answer
      // that carries this post's text).
      permalink: (url, body) => {
        if (!/contentcreation|normshares|ugcposts|\/shares|createpost|sharebox/i.test(url) && !mentionsText(body)) return null;
        const m = body.match(/urn:li:(activity|share|ugcPost):(\d+)/);
        return m ? "https://www.linkedin.com/feed/update/urn:li:" + m[1] + ":" + m[2] + "/" : null;
      },
      done: () => !document.querySelector(LINKEDIN_EDITOR),
      error: () => {
        const t = byText(
          '[role="alert"], [role="status"], .artdeco-toast-item__message, .artdeco-inline-feedback--error',
          /wrong|error|try again|unable|fail|couldn.t|not (be )?posted/i,
        );
        return t ? norm(t.textContent) : null;
      },
      // Media goes through the composer's own Media → "Upload from computer"
      // step. The site creates the <input type="file"> only when that button
      // is pressed and opens the picker on it at once, so the picker call is
      // trapped (see `trapFilePicker`) and the files go into that input. The
      // editor step that follows (crop, alt text) returns to the composer
      // through its Next button with the previews in place.
      uploader: () => {
        trapFilePicker();
        const top = topDialog();
        if (!top) return;
        const upload = findIn(top, "button", /upload from computer/i);
        if (enabled(upload)) return upload.click();
        const media = Array.from(top.querySelectorAll("button")).find((b) => /^media$/i.test(labelOf(b)));
        if (enabled(media)) media.click();
      },
      fileInput: (c) => trappedInput() || fileInputIn(c),
      afterAttach: () => {
        const top = topDialog();
        const next = top && findIn(top, "button", /^(next|done)$/i);
        if (enabled(next)) next.click();
      },
    },
    instagram: {
      // Media-first, on the desktop site (the poster runs as desktop Safari):
      // "Create" in the left rail opens the "Create new post" dialog with a
      // hidden file input; picking files leads through crop → edit → caption
      // steps, each left with "Next"; "Share" posts. Class names rotate, so
      // everything is found by role, aria-label and button text.
      mediaFirst: true,
      loggedOut: () =>
        /^\/accounts\/(login|emailsignup)/.test(location.pathname) || !!document.querySelector('input[name="password"]'),
      open: () => {
        // The Create entry may first show a small menu (Post / Live video).
        const menuPost = document.querySelector('svg[aria-label="Post"]');
        if (menuPost && visible(menuPost)) return click(menuPost);
        const create = document.querySelector('svg[aria-label="New post"], svg[aria-label="Create"]');
        if (create && visible(create)) click(create);
      },
      fileInput: () =>
        document.querySelector(
          '[role="dialog"] input[type="file"], form[method="POST"] input[type="file"], form[method="post"] input[type="file"]',
        ),
      afterAttach: () => {
        if (Date.now() - igStepAt < 1_500) return;
        // Notices ("Video posts are now shared as reels") have an OK button.
        const ok = byText('[role="dialog"] button, [role="dialog"] [role="button"]', /^ok$/i);
        if (enabled(ok)) {
          igStepAt = Date.now();
          return ok.click();
        }
        if (SITES.instagram.composer()) return;
        const next = byText('[role="dialog"] button, [role="dialog"] [role="button"]', /^next$/i);
        if (enabled(next)) {
          igStepAt = Date.now();
          next.click();
        }
      },
      composer: () =>
        document.querySelector(
          '[role="dialog"] [contenteditable="true"][aria-label^="Write a caption"], [role="dialog"] textarea[aria-label^="Write a caption"]',
        ) || document.querySelector('[role="dialog"] [role="textbox"][contenteditable="true"]'),
      fill: typeInto,
      submit: () => byText('[role="dialog"] button, [role="dialog"] [role="button"]', /^share$/i),
      // media/configure (photo), configure_sidecar (carousel), configure_to_clips (reel).
      permalink: (url, body) => {
        if (!/configure/i.test(url)) return null;
        const code = mediaCode(body);
        return code ? "https://www.instagram.com/p/" + code + "/" : null;
      },
      // The caption step is only reachable once the wizard accepted every
      // file; the carousel previews one at a time, so counting blobs would
      // under-report a multi-image post.
      attached: (c) => (c ? MEDIA.length : previewsIn(document)),
      done: () =>
        !!byText('[role="dialog"] h2, [role="dialog"] h3, [role="dialog"] span, [role="dialog"] div', /^(your )?(post|reel) (has been |was )?shared\.?$/i) ||
        !document.querySelector('[role="dialog"]'),
      error: () => {
        const t = byText('[role="dialog"] span, [role="dialog"] div, [role="alert"]', /(something went wrong|try again|couldn.t|could not|not supported|unsupported)/i);
        return t && norm(t.textContent).length < 300 ? norm(t.textContent) : null;
      },
    },
    tiktok: {
      // Media-first, on the desktop site: tiktok.com/upload redirects to
      // TikTok Studio's uploader, whose file input is on the page from the
      // start (older builds host it in a same-origin iframe — `root()` looks
      // there too). The caption (Draft.js) is pre-filled with the file name
      // and the Post button stays disabled until the upload has finished.
      mediaFirst: true,
      loggedOut: () => /^\/login/.test(location.pathname) || !!document.querySelector('input[type="password"]'),
      fileInput: () => ttRoot().querySelector('input[type="file"]'),
      afterAttach: () => {
        const ok = findIn(ttRoot(), '[role="dialog"] button', /^(ok|got it)$/i);
        if (enabled(ok)) ok.click();
      },
      composer: () =>
        ttRoot().querySelector(
          '.public-DraftEditor-content[contenteditable="true"], [data-e2e="caption-input"] [contenteditable="true"], [contenteditable="true"][data-text="true"]',
        ) || ttRoot().querySelector('[contenteditable="true"]'),
      fill: typeInto,
      submit: () =>
        ttRoot().querySelector('[data-e2e="post_video_button"], button[data-e2e="post-button"]') ||
        findIn(ttRoot(), "button", /^post$/i),
      // Post only enables once the video is uploaded and processed.
      attached: () => (enabled(SITES.tiktok.submit()) ? MEDIA.length : previewsIn(ttRoot())),
      done: () =>
        !!findIn(ttRoot(), "h1, h2, h3, h4, p, span, div", /^(your )?(video|post)s? (has been|is being|was|are being|were) (uploaded|posted|published)/i) ||
        /^\/tiktokstudio\/(content|manage)/.test(location.pathname),
      error: () => {
        const t = findIn(ttRoot(), '[role="alert"], [class*="error"], [class*="toast"]', /(something went wrong|try again|failed|unsupported|too large|not allowed|violat)/i);
        return t && norm(t.textContent).length < 300 ? norm(t.textContent) : null;
      },
    },
  };
  let igStepAt = 0;
  const ttRoot = () => {
    const frame = document.querySelector('iframe[src*="upload"], iframe[data-tt*="Upload"]');
    try {
      return frame && frame.contentDocument && frame.contentDocument.body ? frame.contentDocument : document;
    } catch (_) {
      return document; // cross-origin frame: nothing to drive there
    }
  };

  const site = SITES[CFG.platform];
  if (!site) {
    set("error", "no poster recipe for " + CFG.platform);
    return;
  }

  /* ---- the published post's link ----------------------------------------- */
  // Once Post is pressed, the site's own answer to its "create post" request
  // names the new post. Every POST response after the click is shown to the
  // adapter's `permalink(url, body)`. Only POSTs: feed refreshes (GETs) are
  // full of other people's posts. Meta and LinkedIn also POST their feed
  // queries, so their adapters only accept a dedicated create endpoint, or a
  // response that carries this post's own text (`mentionsText`). A wrong
  // link would point bulk delete at the wrong post; no link is the safe
  // failure. The link survives a navigation through sessionStorage.
  const LINK_KEY = "__sdPosterLink:" + CFG.id;
  try {
    status.url = sessionStorage.getItem(LINK_KEY) || "";
  } catch (_) {
    /* no storage */
  }
  const inspectResponse = (url, method, body) => {
    if (!status.clicked || status.url || String(method || "GET").toUpperCase() !== "POST" || !body) return;
    try {
      const link = site.permalink(String(url), String(body));
      if (!link || !/^https:\/\//.test(link)) return;
      status.url = link;
      try {
        sessionStorage.setItem(LINK_KEY, link);
      } catch (_) {
        /* no storage */
      }
    } catch (_) {
      /* not the response we are after */
    }
  };
  if (site.permalink && !CFG.check) {
    const nativeFetch = window.fetch;
    if (typeof nativeFetch === "function") {
      window.fetch = function (input, init) {
        const pending = nativeFetch.apply(this, arguments);
        if (status.clicked && !status.url) {
          const url = typeof input === "string" ? input : (input && input.url) || String(input);
          const method = (init && init.method) || (input && input.method) || "GET";
          pending
            .then((r) => r.clone().text())
            .then((body) => inspectResponse(url, method, body))
            .catch(() => {});
        }
        return pending;
      };
    }
    const xhr = XMLHttpRequest.prototype;
    const nativeOpen = xhr.open;
    const nativeSend = xhr.send;
    xhr.open = function (method, url) {
      this.__sdRequest = [method, url];
      return nativeOpen.apply(this, arguments);
    };
    xhr.send = function () {
      if (status.clicked && !status.url && this.__sdRequest) {
        this.addEventListener("load", () => {
          const [method, url] = this.__sdRequest;
          const type = this.responseType;
          const body = type === "" || type === "text" ? this.responseText : type === "json" ? JSON.stringify(this.response) : "";
          inspectResponse(url, method, body);
        });
      }
      return nativeSend.apply(this, arguments);
    };
  }

  /* ---- loop -------------------------------------------------------------- */
  const COMPOSER_TIMEOUT = 45_000; // composer must appear with the text
  const POST_TIMEOUT = 20_000; // composer must go away after clicking
  const OPEN_EVERY = 3_000; // between attempts to bring the composer up
  const FILL_EVERY = 2_500; // between attempts to type the text
  const MAX_FILLS = 3;
  const mediaBytes = MEDIA.reduce((n, m) => n + (m.size || 0), 0);
  const perMb = Math.ceil(mediaBytes / (1024 * 1024));
  const RECEIVE_TIMEOUT = 60_000 + perMb * 1_000; // Rust must have streamed everything in
  const UPLOAD_TIMEOUT = 60_000 + perMb * 2_000; // the site must show the previews / finish uploading
  let clickedAt = 0;
  let openedAt = 0;
  const CLICKED_KEY = "__sdPoster:" + CFG.id;
  const clickedBefore = () => {
    try {
      return sessionStorage.getItem(CLICKED_KEY) === "1";
    } catch (_) {
      return false;
    }
  };
  const rememberClick = () => {
    status.clicked = true;
    try {
      sessionStorage.setItem(CLICKED_KEY, "1");
    } catch (_) {
      /* no storage: a navigation could restart the flow, nothing better to do */
    }
  };
  if (clickedBefore()) {
    clickedAt = Date.now();
    status.clicked = true;
    set("posting", "resumed after navigation");
  }
  let filledAt = 0;
  let fills = 0;
  let composerAt = 0;
  let uploaderAt = 0;
  let attachedAt = 0;
  let doneAt = 0;
  const LINK_GRACE = 5_000; // after the site confirms, how long to wait for the link

  const tick = () => {
    try {
      if (status.state === "posted" || status.state === "error") return;

      if (site.loggedOut()) return set("error", "not logged in on this profile — log in from the column first");

      if (status.state === "waiting") {
        const now = Date.now();
        if (site.mediaFirst && !status.mediaAttached) {
          // Files first: the caption editor only exists after the upload.
          if (!MEDIA.length && !CFG.check) return set("error", "this site needs a photo or video — nothing is attached");
          const input = site.fileInput();
          if (!input) {
            if (site.open && now - openedAt > OPEN_EVERY && document.readyState !== "loading") {
              openedAt = now;
              site.open();
            }
            if (now - status.since > COMPOSER_TIMEOUT) {
              return set("error", "uploader not found — not logged in on this profile, or selectors changed");
            }
            return;
          }
          if (CFG.check) return set("ready", "uploader reached — nothing was uploaded");
          if (!status.composer) {
            status.composer = true; // Rust streams the files now
            composerAt = now;
          }
          if (status.mediaReceived < MEDIA.length) {
            if (now - composerAt > RECEIVE_TIMEOUT) return set("error", "the attachments never reached the uploader");
            return;
          }
          const err = attach(site, null);
          if (err) return set("error", err);
          status.mediaAttached = true;
          attachedAt = now;
          return;
        }
        const c = site.composer();
        if (site.mediaFirst && !c) {
          // Step through the site's wizard until the caption editor shows.
          if (site.afterAttach) site.afterAttach(null);
          if (now - attachedAt > UPLOAD_TIMEOUT) {
            return set("error", "the caption step never appeared — the site rejected the files, or selectors changed");
          }
          return;
        }
        if (c && hasText(c)) {
          if (!status.composer) {
            status.composer = true;
            composerAt = now;
          }
          if (MEDIA.length) {
            if (!status.mediaAttached) {
              if (status.mediaReceived < MEDIA.length) {
                if (now - composerAt > RECEIVE_TIMEOUT) return set("error", "the attachments never reached the composer");
                return;
              }
              if (site.uploader && !site.fileInput(c)) {
                // The site builds its file input on demand: bring it up first.
                if (!uploaderAt) uploaderAt = now;
                if (now - openedAt > OPEN_EVERY) {
                  openedAt = now;
                  site.uploader(c);
                }
                if (now - uploaderAt > UPLOAD_TIMEOUT) return set("error", "the site's uploader never appeared — selectors changed?");
                return;
              }
              const err = attach(site, c);
              if (err) return set("error", err);
              status.mediaAttached = true;
              attachedAt = now;
              return;
            }
            if (site.afterAttach) site.afterAttach(c);
            const n = (site.attached || ((el) => previewsIn(scopeOf(el))))(c);
            if (n < MEDIA.length) {
              if (now - attachedAt > UPLOAD_TIMEOUT) {
                return set("error", "the composer shows " + n + " of " + MEDIA.length + " attachments — not posted");
              }
              return;
            }
          }
          const btn = site.submit();
          if (CFG.check) {
            if (enabled(btn)) return set("ready", "composer reached with the text — Post not pressed");
          } else if (enabled(btn)) {
            // Mark before clicking: the click may navigate away at once.
            rememberClick();
            clickedAt = now;
            set("posting", "clicked post");
            btn.click();
            return;
          }
        } else if (c && site.fill) {
          // The URL could not pre-fill the text; the adapter types it.
          if (fills >= MAX_FILLS && now - filledAt > FILL_EVERY) {
            return set("error", "could not type the text into the composer — editor changed?");
          }
          if (now - filledAt > FILL_EVERY && fills < MAX_FILLS) {
            fills++;
            filledAt = now;
            site.fill(c, CFG.text, fills);
          }
        } else if (c && expected && now - status.since > 8_000 && norm(c.value ?? c.textContent) === "") {
          return set("error", "composer opened but the text did not pre-fill");
        } else if (!c && site.open && now - openedAt > OPEN_EVERY && document.readyState !== "loading") {
          openedAt = now;
          site.open();
        }
        // With media the button stays disabled while the site uploads.
        const deadline = attachedAt ? attachedAt + UPLOAD_TIMEOUT : status.since + COMPOSER_TIMEOUT;
        if (now > deadline) {
          return set("error", c ? "post button never became enabled" : "composer not found — not logged in on this profile, or selectors changed");
        }
        return;
      }

      if (status.state === "posting") {
        const err = site.error();
        if (err) return set("error", err);
        if (site.done()) {
          // The create response can land a moment after the composer closes.
          if (!doneAt) doneAt = Date.now();
          if (status.url || !site.permalink || Date.now() - doneAt > LINK_GRACE) {
            return set("posted", "posted at " + new Date().toLocaleTimeString());
          }
          return;
        }
        if (Date.now() - clickedAt > POST_TIMEOUT) return set("error", "site did not confirm the post");
      }
    } catch (e) {
      set("error", "poster exception: " + (e && e.message ? e.message : String(e)));
    }
  };

  const start = () => {
    const timer = setInterval(() => {
      tick();
      if (status.state === "posted" || status.state === "ready" || status.state === "error") clearInterval(timer);
    }, 300);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
