/**
 * SweetDeck shell entry point.
 *
 * Boot sequence:
 *   1. ask Rust for the persisted deck + platform catalogue,
 *   2. render column chrome,
 *   3. start the layout engine so native webviews snap onto their slots,
 *      and the tab strip + scrollbar that navigate the deck,
 *   4. subscribe to page-load events for progress + URL display.
 */
import { api, type AdblockStatus, type MediaAttachment, type RulesStatus } from "./api";
import { AddColumnDialog } from "./dialog";
import { ColumnManager } from "./columns";
import { ComposeDialog, PostsDialog } from "./compose";
import { LayoutEngine } from "./layout";
import { DeckNav } from "./decknav";
import { LicenseDialog } from "./license";
import { UpdateBanner } from "./update";

async function boot(): Promise<void> {
  const deckEl = document.getElementById("deck") as HTMLElement;
  const layout = new LayoutEngine(deckEl);
  const columns = new ColumnManager(deckEl, layout);
  const dialog = new AddColumnDialog(async (req) => {
    const col = await api.addColumn(req);
    await columns.add(col);
  });

  const [deck, platforms] = await Promise.all([api.getDeck(), api.listPlatforms()]);

  columns.setPlatforms(platforms);
  dialog.setPlatforms(platforms);
  applyColumnWidth(deck.columnWidth, layout, false);
  columns.setColumns(deck.columns);

  await api.onPageLoad((ev) => {
    columns.updatePageState(ev.id, ev.url, ev.state);
    // Columns restored after the shell booted (first launch with the ad
    // blocker compiling) have no bounds yet; the first load is the cue.
    // The slot geometry has not changed since the shell's first measure, so
    // the layout engine's dedupe would swallow the re-send without this.
    if (ev.state === "started") {
      layout.invalidate();
      layout.schedule();
    }
  });

  // ---- ad / tracker blocking ----------------------------------------------
  const adblockBtn = document.getElementById("toggle-adblock") as HTMLButtonElement;
  let [adblock, rules]: [AdblockStatus, RulesStatus] = await Promise.all([api.getAdblock(), api.getRules()]);
  const renderAdblock = (status: AdblockStatus) => {
    adblock = status;
    const on = status.enabled;
    adblockBtn.setAttribute("aria-pressed", String(on));
    adblockBtn.classList.toggle("is-active", on && status.state === "ready");
    adblockBtn.classList.toggle("is-busy", on && status.state === "compiling");
    adblockBtn.classList.toggle("is-failed", status.supported && on && status.state === "failed");
    adblockBtn.disabled = !status.supported || (on && status.state === "compiling");
    adblockBtn.title = `${adblockTitle(status)}\n${rulesLine(rules)}`;
  };
  renderAdblock(adblock);
  await api.onAdblock(renderAdblock);
  // The site rules (injections + filter lists) share the tooltip: the
  // version a user runs is what a bug report needs.
  await api.onRules((status) => {
    rules = status;
    renderAdblock(adblock);
  });
  adblockBtn.addEventListener("click", async () => {
    adblockBtn.disabled = true;
    try {
      renderAdblock(await api.setAdblock(!adblock.enabled));
    } catch (err) {
      console.error("toggling adblock failed", err);
      adblockBtn.disabled = false;
    }
  });

  // ---- Pro license ---------------------------------------------------------
  // Rust owns the state (cached key, daily re-validation); the dialog renders
  // it and Compose is routed through it below.
  const license = new LicenseDialog();
  await license.load();

  // ---- updates -------------------------------------------------------------
  // Rust checks on launch and every few hours; the banner under the top bar
  // and the version button render whatever it reports.
  const updates = new UpdateBanner();
  await updates.load();

  // ---- crossposting --------------------------------------------------------
  const compose = new ComposeDialog(platforms, () => columns.list, {
    pro: () => license.pro,
    upsell: (reason) => license.open(reason),
  });
  await api.onLicense((s) => {
    license.render(s);
    compose.refreshGate();
  });
  const posts = new PostsDialog(platforms, () => columns.list, {
    // "Post again" / "Edit": Compose starts from the earlier post. Its
    // attachments are copied (each post owns its files); an edit replaces
    // the original once the new one is queued.
    repost: async (p, mode) => {
      let media: MediaAttachment[] = [];
      if (p.media.length && !p.mediaPruned) {
        try {
          media = await api.copyMedia(p.media);
        } catch (err) {
          alert(`The attachments could not be carried over:\n${String(err)}`);
        }
      }
      const variants: Record<string, string> = {};
      for (const r of p.results) if (r.text) variants[`${r.target.platform}|${r.target.profile}`] = r.text;
      await compose.open({
        text: p.text,
        targets: p.results.map((r) => r.target),
        variants,
        media,
        scheduledAt: mode === "edit" ? p.scheduledAt : null,
        replaces: mode === "edit" ? p.id : null,
      });
    },
    // A target row's "open column": scroll the deck to the column the post went through.
    openColumn: (target) => {
      const col = columns.list.find((c) => c.platform === target.platform && c.profile === target.profile);
      const section = col && deckEl.querySelector<HTMLElement>(`.column[data-id="${CSS.escape(col.id)}"]`);
      section?.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
    },
  });
  await posts.load();
  await api.onPostUpdate((update) => posts.apply(update));
  document.getElementById("open-compose")!.addEventListener("click", () => void compose.open());
  document.getElementById("open-scheduled")!.addEventListener("click", () => void posts.open());

  // ---- top bar -------------------------------------------------------------
  document.getElementById("add-column")!.addEventListener("click", () => void dialog.open());

  const widthInput = document.getElementById("column-width") as HTMLInputElement;
  widthInput.value = String(deck.columnWidth);
  let committedWidth = deck.columnWidth;
  widthInput.addEventListener("input", () => applyColumnWidth(Number(widthInput.value), layout, false));
  // `change` fires once the drag ends: persist the width and reload every
  // column so the sites re-run their responsive layout at the final size.
  widthInput.addEventListener("change", () => {
    const width = Number(widthInput.value);
    applyColumnWidth(width, layout, true);
    if (width === committedWidth) return;
    committedWidth = width;
    void columns.reloadAll();
  });

  const columnStep = () => Number(widthInput.value) + 8;
  const scrollBy = (dir: -1 | 1) => deckEl.scrollBy({ left: dir * columnStep(), behavior: "smooth" });
  const nav = new DeckNav(deckEl, document.getElementById("decknav")!, columnStep, (order) => columns.reorder(order));

  // Wheel events over native webviews never reach the shell, but a vertical
  // wheel over the top bar translates to horizontal scrolling (through the
  // nav, which keeps CSS snapping out of the gesture's way).
  document.getElementById("topbar")!.addEventListener(
    "wheel",
    (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) nav.scrollByWheel(e.deltaY);
    },
    { passive: true },
  );

  // The shell is a WKWebView too, so right-clicking its chrome would pop
  // WebKit's page menu (Reload, Back, Open in New Window…). Keep the menu
  // only where its editing items earn their place: fields and selected text.
  document.addEventListener("contextmenu", (e) => {
    const target = e.target as HTMLElement | null;
    const editable = Boolean(
      target?.closest("textarea, input:not([type=range]):not([type=checkbox]):not([type=radio]):not([type=file]), [contenteditable]"),
    );
    const selected = !(window.getSelection()?.isCollapsed ?? true);
    if (!editable && !selected) e.preventDefault();
  });

  window.addEventListener("keydown", (e) => {
    if (e.shiftKey && e.key === "ArrowLeft") scrollBy(-1);
    if (e.shiftKey && e.key === "ArrowRight") scrollBy(1);
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "n") void compose.open();
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") void dialog.open();
  });

  // Keep native views glued to their slots while the deck scrolls smoothly.
  let scrollTicking = false;
  deckEl.addEventListener(
    "scroll",
    () => {
      if (scrollTicking) return;
      scrollTicking = true;
      requestAnimationFrame(() => {
        scrollTicking = false;
        layout.flush();
      });
    },
    { passive: true },
  );

  layout.invalidate();
  layout.flush();
}

function adblockTitle(s: AdblockStatus): string {
  const lists = s.lists.join(" + ");
  if (!s.supported) {
    return "Ad & tracker blocking is not available on this platform (WebView2 has no content-blocker API). Columns load unfiltered.";
  }
  if (!s.enabled) return `Ad & tracker blocking is off (${lists}). Click to turn on; columns reload.`;
  switch (s.state) {
    case "compiling":
      return `Compiling ${lists}… columns load once the rules are ready.`;
    case "ready":
      return `Ad & tracker blocking is on: ${s.rules.toLocaleString()} rules from ${lists}. Click to turn off; columns reload.`;
    case "failed":
      return `Ad blocking failed: ${s.message ?? "unknown error"}. Columns load unfiltered; click to retry.`;
    default:
      return `Ad & tracker blocking (${lists}).`;
  }
}

/** One line on the rule set in force, for the adblock tooltip. */
function rulesLine(r: RulesStatus): string {
  const origin = r.source === "remote" ? `update ${r.generated}` : "built in";
  let line = `Site rules v${r.version} (${origin})`;
  if (!r.url) return `${line}; updates off.`;
  if (r.error) line += `; last check failed: ${r.error}`;
  else if (r.checkedAt) line += `; checked ${relativeTime(r.checkedAt)}`;
  if (r.staleColumns > 0) {
    line += `. ${r.staleColumns} column${r.staleColumns === 1 ? "" : "s"} on older rules: reload to update.`;
  } else {
    line += ".";
  }
  return line;
}

function relativeTime(unixSeconds: number): string {
  const minutes = Math.max(0, Math.round((Date.now() / 1000 - unixSeconds) / 60));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function applyColumnWidth(width: number, layout: LayoutEngine, persist: boolean): void {
  document.documentElement.style.setProperty("--column-width", `${width}px`);
  (document.getElementById("column-width-value") as HTMLOutputElement).value = String(width);
  layout.schedule();
  if (persist) void api.setColumnWidth(width);
}

boot().catch((err) => {
  console.error("SweetDeck failed to start", err);
  document.body.insertAdjacentHTML(
    "beforeend",
    `<pre class="fatal">SweetDeck failed to start:\n${String(err)}</pre>`,
  );
});
