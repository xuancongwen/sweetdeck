/**
 * Layout engine: measures every `.column__viewport` box in the shell and tells
 * Rust where to put the matching native webview.
 *
 * Coordinates from `getBoundingClientRect()` are CSS (logical) pixels relative
 * to the shell document's origin. Tauri's `Webview::set_position` takes the
 * same units but relative to the window's content view, and on macOS the
 * shell document sits below the title bar inside a full-size content view, so
 * the viewport size goes along and Rust adds the inset. Updates are coalesced
 * to one IPC call per animation frame, and only columns whose bounds changed
 * since the last call are sent: while the deck scrolls, the columns parked
 * off screen stay hidden without a round-trip each frame.
 *
 * Only one call is ever in flight. The command is async on the Rust side, so
 * two calls can run concurrently and the older frame's positions can be
 * applied after the newer ones; the cache would then think the latest bounds
 * were in place and send nothing more, leaving every webview a frame behind
 * its column until the next scroll. A flush requested while a call is out
 * marks the layout dirty and re-measures when the call returns.
 */
import { api, type ColumnBounds, type ShellViewport } from "./api";

export class LayoutEngine {
  private pending = false;
  /** Last bounds sent per column id, serialised; emptied by `invalidate()`. */
  private sent = new Map<string, string>();
  private lastViewport = "";
  /** A `set_column_bounds` call has been sent and has not returned yet. */
  private inFlight = false;
  /** A flush was requested while a call was in flight. */
  private dirty = false;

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

  /**
   * Measure now and send what changed (used right after a column is added).
   * While a previous call is still out the measure is deferred until it
   * returns, so Rust always applies bounds in the order they were taken.
   */
  flush(): void {
    if (this.inFlight) {
      this.dirty = true;
      return;
    }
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
    const viewportKey = JSON.stringify(viewport);
    const viewportChanged = viewportKey !== this.lastViewport;
    this.lastViewport = viewportKey;

    // Only what moved (everything, when the inset may have changed). Columns
    // that disappeared need no message: Rust drops their webviews itself.
    const changed = bounds.filter((b) => {
      const key = JSON.stringify(b);
      if (!viewportChanged && this.sent.get(b.id) === key) return false;
      this.sent.set(b.id, key);
      return true;
    });
    for (const id of this.sent.keys()) {
      if (!bounds.some((b) => b.id === id)) this.sent.delete(id);
    }
    // Skip the IPC round-trip when nothing moved (common during idle frames).
    if (changed.length === 0) return;

    this.inFlight = true;
    api
      .setColumnBounds(changed, viewport)
      .catch((err) => {
        console.error("[layout]", err);
        // Nothing is known to be in place any more: the next flush resends everything.
        this.invalidate();
        this.dirty = true;
      })
      .finally(() => {
        this.inFlight = false;
        if (!this.dirty) return;
        this.dirty = false;
        this.flush();
      });
  }

  /** Invalidate the cache so the next flush always reaches Rust (e.g. after show/hide). */
  invalidate(): void {
    this.sent.clear();
    this.lastViewport = "";
  }
}
