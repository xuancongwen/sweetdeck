/**
 * SweetDeck shell entry point.
 *
 * Boot sequence:
 *   1. ask Rust for the persisted deck + platform catalogue,
 *   2. render column chrome,
 *   3. start the layout engine so native webviews snap onto their slots,
 *   4. subscribe to page-load events for progress + URL display.
 */
import { api } from "./api";
import { AddColumnDialog } from "./dialog";
import { ColumnManager } from "./columns";
import { ComposeDialog, PostsDialog } from "./compose";
import { LayoutEngine } from "./layout";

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

  await api.onPageLoad((ev) => columns.updatePageState(ev.id, ev.url, ev.state));

  // ---- crossposting --------------------------------------------------------
  const posts = new PostsDialog();
  const compose = new ComposeDialog(platforms, () => columns.list);
  await posts.load();
  await api.onPostUpdate((update) => posts.apply(update));
  document.getElementById("open-compose")!.addEventListener("click", () => void compose.open());
  document.getElementById("open-scheduled")!.addEventListener("click", () => void posts.open());

  // ---- top bar -------------------------------------------------------------
  document.getElementById("add-column")!.addEventListener("click", () => void dialog.open());

  const widthInput = document.getElementById("column-width") as HTMLInputElement;
  widthInput.value = String(deck.columnWidth);
  widthInput.addEventListener("input", () => applyColumnWidth(Number(widthInput.value), layout, false));
  widthInput.addEventListener("change", () => applyColumnWidth(Number(widthInput.value), layout, true));

  const scrollBy = (dir: -1 | 1) =>
    deckEl.scrollBy({ left: dir * (Number(widthInput.value) + 8), behavior: "smooth" });
  document.getElementById("scroll-left")!.addEventListener("click", () => scrollBy(-1));
  document.getElementById("scroll-right")!.addEventListener("click", () => scrollBy(1));

  // Wheel events over native webviews never reach the shell, but a vertical
  // wheel over the column headers / top bar translates to horizontal scrolling.
  document.getElementById("topbar")!.addEventListener(
    "wheel",
    (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) deckEl.scrollBy({ left: e.deltaY });
    },
    { passive: true },
  );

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
