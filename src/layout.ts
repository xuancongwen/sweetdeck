/**
 * Layout engine: measures every `.column__viewport` box in the shell and tells
 * Rust where to put the matching native webview.
 *
 * Coordinates from `getBoundingClientRect()` are CSS (logical) pixels relative
 * to the window's client area, which is exactly what Tauri's
 * `Webview::set_position` / `set_size` take as `LogicalPosition`/`LogicalSize`.
 * Updates are coalesced to one IPC call per animation frame.
 */
import { api, type ColumnBounds } from "./api";

export class LayoutEngine {
  private pending = false;
  private lastKey = "";

  constructor(private readonly deckEl: HTMLElement) {
    const ro = new ResizeObserver(() => this.schedule());
    ro.observe(deckEl);
    ro.observe(document.documentElement);
    deckEl.addEventListener("scroll", () => this.schedule(), { passive: true });
    window.addEventListener("resize", () => this.schedule());
  }

  /** Queue a re-measure for the next frame. Safe to call from anywhere, any time. */
  schedule(): void {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.flush();
    });
  }

  /** Force a measure + IPC call now (used right after a column is added). */
  flush(): void {
    const deckRect = this.deckEl.getBoundingClientRect();
    const bounds: ColumnBounds[] = [];

    for (const section of this.deckEl.querySelectorAll<HTMLElement>(".column")) {
      const id = section.dataset.id;
      const viewport = section.querySelector<HTMLElement>('[data-role="viewport"]');
      if (!id || !viewport) continue;

      const r = viewport.getBoundingClientRect();
      // A column scrolled fully out of the deck is hidden rather than placed
      // at a negative offset, so it cannot bleed over the top bar/scrollbar.
      const visible =
        r.width > 0 && r.height > 0 && r.right > deckRect.left && r.left < deckRect.right;

      bounds.push({
        id,
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
        visible,
      });
    }

    // Skip the IPC round-trip when nothing moved (common during idle frames).
    const key = JSON.stringify(bounds);
    if (key === this.lastKey) return;
    this.lastKey = key;

    void api.setColumnBounds(bounds).catch((err) => console.error("[layout]", err));
  }

  /** Invalidate the cache so the next flush always reaches Rust (e.g. after show/hide). */
  invalidate(): void {
    this.lastKey = "";
  }
}
