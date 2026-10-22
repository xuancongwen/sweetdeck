/**
 * Deck scrollbar: the prominent, always-visible horizontal scrollbar for the
 * column strip, drawn in the shell directly under the top bar.
 *
 * The deck's own scrollbar sits at the bottom edge, under the native column
 * webviews, and macOS only ever shows it while a scroll is in flight — which
 * wheel gestures over the columns never start, because those events go to
 * the native views and never reach the shell. So the shell draws its own:
 * a minimap with one segment per column (platform colour + title) and a
 * thumb framing the part of the strip that is on screen.
 *
 *   • drag the thumb to scrub,
 *   • click a column segment to bring that column into view,
 *   • wheel over the bar to scroll,
 *   • ←/→/Home/End while the bar is focused.
 *
 * Geometry is read from the deck (`scrollLeft`, `scrollWidth`, the columns'
 * `offsetLeft`/`offsetWidth`) and never stored, so the bar cannot drift from
 * the real scroll position. It re-syncs on deck scroll/resize, when columns
 * are added, removed or reordered, and when the column width changes.
 */

const MIN_THUMB_PX = 40;

export class DeckScrollbar {
  private readonly track: HTMLElement;
  private readonly thumb: HTMLElement;
  private readonly segmentsEl: HTMLElement;
  private readonly segments = new Map<string, HTMLElement>();
  private pending = false;
  /** Pointer offset from the thumb's left edge while scrubbing. */
  private grab: { pointerId: number; offset: number } | null = null;

  constructor(
    private readonly deckEl: HTMLElement,
    private readonly barEl: HTMLElement,
    /** Distance of one keyboard step, in CSS px (one column width + gap). */
    private readonly step: () => number,
  ) {
    this.track = barEl.querySelector<HTMLElement>('[data-role="track"]')!;
    this.thumb = barEl.querySelector<HTMLElement>('[data-role="thumb"]')!;
    this.segmentsEl = barEl.querySelector<HTMLElement>('[data-role="segments"]')!;

    deckEl.addEventListener("scroll", () => this.schedule(), { passive: true });
    window.addEventListener("resize", () => this.schedule());

    // The deck resizes with the window; the columns resize with the width
    // slider. Observing both covers every change to the strip's geometry.
    const ro = new ResizeObserver(() => this.schedule());
    ro.observe(deckEl);
    const observeColumns = () => {
      for (const s of deckEl.querySelectorAll<HTMLElement>(".column")) ro.observe(s);
    };
    observeColumns();
    new MutationObserver(() => {
      observeColumns();
      this.schedule();
    }).observe(deckEl, { childList: true });

    this.thumb.addEventListener("pointerdown", (e) => this.onThumbDown(e));
    this.thumb.addEventListener("pointermove", (e) => this.onThumbMove(e));
    this.thumb.addEventListener("pointerup", (e) => this.onThumbUp(e));
    this.thumb.addEventListener("pointercancel", (e) => this.onThumbUp(e));
    this.track.addEventListener("pointerdown", (e) => this.onTrackDown(e));

    barEl.addEventListener(
      "wheel",
      (e) => {
        const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        deckEl.scrollBy({ left: d });
      },
      { passive: true },
    );
    barEl.addEventListener("keydown", (e) => this.onKey(e));

    this.schedule();
  }

  /** Re-measure on the next frame; cheap to call from anywhere. */
  schedule(): void {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.sync();
    });
  }

  // ------------------------------------------------------------- geometry

  private sync(): void {
    const { scrollWidth, clientWidth, scrollLeft } = this.deckEl;
    const trackW = this.track.clientWidth;
    if (trackW === 0 || scrollWidth === 0) return;

    const maxScroll = Math.max(0, scrollWidth - clientWidth);
    const scale = trackW / scrollWidth;
    this.barEl.classList.toggle("is-overflowing", maxScroll > 0);

    // One segment per column, in deck order. `offsetLeft` is relative to the
    // deck (its offset parent) and ignores the slide transforms a reorder
    // drag applies, so the map always shows the committed order.
    const sections = this.deckEl.querySelectorAll<HTMLElement>(".column");
    const seen = new Set<string>();
    for (const s of sections) {
      const id = s.dataset.id;
      if (!id) continue;
      seen.add(id);
      let seg = this.segments.get(id);
      if (!seg) {
        seg = document.createElement("div");
        seg.className = "deckbar__segment";
        seg.dataset.id = id;
        this.segments.set(id, seg);
      }
      const badge = s.querySelector<HTMLElement>('[data-role="badge"]');
      const accent = badge?.style.getPropertyValue("--accent");
      if (accent) seg.style.setProperty("--accent", accent);
      const title = s.querySelector<HTMLElement>('[data-role="title"]')?.textContent ?? "";
      const label = badge?.textContent ? `${badge.textContent} · ${title}` : title;
      if (seg.textContent !== label) {
        seg.textContent = label;
        seg.title = label;
      }
      seg.style.left = `${s.offsetLeft * scale + 1}px`;
      seg.style.width = `${Math.max(2, s.offsetWidth * scale - 2)}px`;
      // appendChild moves an existing node, so this also fixes the order.
      this.segmentsEl.appendChild(seg);
    }
    for (const [id, seg] of this.segments) {
      if (!seen.has(id)) {
        seg.remove();
        this.segments.delete(id);
      }
    }

    const thumbW = Math.min(trackW, Math.max(MIN_THUMB_PX, clientWidth * scale));
    const left = maxScroll > 0 ? (scrollLeft / maxScroll) * (trackW - thumbW) : 0;
    this.thumb.style.width = `${thumbW}px`;
    this.thumb.style.transform = `translateX(${left}px)`;
    this.barEl.setAttribute("aria-valuenow", String(maxScroll > 0 ? Math.round((scrollLeft / maxScroll) * 100) : 0));
  }

  /** Scroll position for a thumb left edge, inverse of the mapping above. */
  private scrollForThumbLeft(left: number): number {
    const trackW = this.track.clientWidth;
    const thumbW = this.thumb.offsetWidth;
    const maxScroll = Math.max(0, this.deckEl.scrollWidth - this.deckEl.clientWidth);
    const range = trackW - thumbW;
    if (range <= 0) return 0;
    const ratio = Math.min(1, Math.max(0, left / range));
    return ratio * maxScroll;
  }

  // ------------------------------------------------------------- pointer

  private onThumbDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation(); // not a track click
    this.grab = { pointerId: e.pointerId, offset: e.clientX - this.thumb.getBoundingClientRect().left };
    this.thumb.setPointerCapture(e.pointerId);
    this.barEl.classList.add("is-scrubbing");
  }

  private onThumbMove(e: PointerEvent): void {
    if (!this.grab || e.pointerId !== this.grab.pointerId) return;
    const left = e.clientX - this.track.getBoundingClientRect().left - this.grab.offset;
    this.deckEl.scrollLeft = this.scrollForThumbLeft(left);
  }

  private onThumbUp(e: PointerEvent): void {
    if (!this.grab || e.pointerId !== this.grab.pointerId) return;
    this.thumb.releasePointerCapture(e.pointerId);
    this.grab = null;
    this.barEl.classList.remove("is-scrubbing");
  }

  /** Click on the map (outside the thumb): go to that column, or jump there. */
  private onTrackDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    e.preventDefault();
    this.barEl.focus({ preventScroll: true });
    const seg = (e.target as HTMLElement).closest<HTMLElement>(".deckbar__segment");
    const section = seg?.dataset.id ? this.sectionFor(seg.dataset.id) : null;
    if (section) {
      section.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
      return;
    }
    const x = e.clientX - this.track.getBoundingClientRect().left;
    this.deckEl.scrollTo({ left: this.scrollForThumbLeft(x - this.thumb.offsetWidth / 2), behavior: "smooth" });
  }

  private onKey(e: KeyboardEvent): void {
    let left: number | undefined;
    switch (e.key) {
      case "ArrowLeft":
        left = this.deckEl.scrollLeft - this.step();
        break;
      case "ArrowRight":
        left = this.deckEl.scrollLeft + this.step();
        break;
      case "Home":
        left = 0;
        break;
      case "End":
        left = this.deckEl.scrollWidth;
        break;
      default:
        return;
    }
    e.preventDefault();
    this.deckEl.scrollTo({ left, behavior: "smooth" });
  }

  private sectionFor(id: string): HTMLElement | null {
    return this.deckEl.querySelector<HTMLElement>(`.column[data-id="${CSS.escape(id)}"]`);
  }
}
