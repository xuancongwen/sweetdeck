/**
 * Layout engine: measures every `.column__viewport` box in the shell and tells
 * Rust where to put the matching native webview.
 *
 * Coordinates from `getBoundingClientRect()` are CSS (logical) pixels relative
 * to the shell document's origin. Tauri's `Webview::set_position` takes the
 * same units but relative to the window's content view, and on macOS the
 * shell document sits below the title bar inside a full-size content view, so
 * the viewport size goes along and Rust adds the inset. Updates are coalesced
 * to one IPC call per animation frame.
 */
import { api, type ColumnBounds, type ShellViewport } from "./api";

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
      // While a drag is in progress the shell shows snapshots instead of the
      // live views (`is-frozen`), and the dragged column is a ghost.
      const frozen = section.classList.contains("is-frozen") || section.classList.contains("is-dragging");
      const visible =
        !frozen && r.width > 0 && r.height > 0 && r.right > deckRect.left && r.left < deckRect.right;

      bounds.push({
        id,
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
        visible,
      });
    }

    const viewport: ShellViewport = { height: window.innerHeight };

    // Skip the IPC round-trip when nothing moved (common during idle frames).
    const key = JSON.stringify([viewport, bounds]);
    if (key === this.lastKey) return;
    this.lastKey = key;

    void api.setColumnBounds(bounds, viewport).catch((err) => console.error("[layout]", err));
  }

  /** Invalidate the cache so the next flush always reaches Rust (e.g. after show/hide). */
  invalidate(): void {
    this.lastKey = "";
  }
}
