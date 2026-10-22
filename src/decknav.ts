/**
 * Deck navigation: the two rows between the top bar and the columns.
 *
 *   1. A strip of tabs, one per column (platform badge + title, in deck
 *      order). The tabs of the columns currently on screen are highlighted.
 *      Click a tab to bring its column into view; drag a tab to reorder the
 *      columns (the column headers can still be dragged as before).
 *   2. A plain horizontal scrollbar for the column strip: the thumb's width
 *      is the visible fraction of the deck, so it grows and shrinks as
 *      columns come and go or the window resizes. Drag the thumb to scrub,
 *      click the track to jump, wheel over either row to scroll, and ←/→/
 *      Home/End while the bar is focused.
 *
 * The deck's own scrollbar sits at the bottom edge, under the native column
 * webviews, and macOS only shows it while a scroll is in flight — which wheel
 * gestures over the columns never start, because those events go to the
 * native views and never reach the shell. So the shell draws its own.
 *
 * The per-frame work is deliberately small: the deck is already asking Rust
 * to move every native webview on each scroll frame, so this module only
 * reads the deck's scroll metrics plus one `offsetLeft` per column, then
 * writes the thumb transform and toggles the tab highlight classes. Nothing
 * is measured per tab and no node is moved while scrolling. Tabs are
 * (re)built only when the deck's children change.
 */

const MIN_THUMB_PX = 40;
/** Pixels of movement before a press on a tab becomes a drag. */
const DRAG_THRESHOLD = 5;
/** A wheel gesture is over once no wheel event has arrived for this long. */
const WHEEL_QUIET_MS = 120;
/** ...and the deck has settled once no scroll event has arrived for this long. */
const SETTLE_QUIET_MS = 160;
/** After a wheel gesture, snap to the nearest column if it is within this fraction of a step. */
const SNAP_PROXIMITY = 1 / 3;

export class DeckNav {
  private readonly tabsEl: HTMLElement;
  private readonly barEl: HTMLElement;
  private readonly track: HTMLElement;
  private readonly thumb: HTMLElement;
  private readonly tabs = new Map<string, HTMLElement>();
  private pending = false;
  private lastThumbW = -1;
  /** Pointer offset from the thumb's left edge while scrubbing. */
  private grab: { pointerId: number; offset: number } | null = null;
  private drag: TabDrag | null = null;
  /** Set when a press on a tab turned into a drag, so the click that follows is ignored. */
  private suppressClick = false;
  /** Timers for the wheel gesture: end of the gesture, then the deck coming to rest. */
  private wheelTimer = 0;
  private settleTimer = 0;

  constructor(
    private readonly deckEl: HTMLElement,
    navEl: HTMLElement,
    /** Distance of one keyboard step, in CSS px (one column width + gap). */
    private readonly step: () => number,
    /** Apply a new column order (ids, deck order) decided by a tab drag. */
    private readonly reorder: (order: string[]) => void,
  ) {
    this.tabsEl = navEl.querySelector<HTMLElement>('[data-role="tabs"]')!;
    this.barEl = navEl.querySelector<HTMLElement>('[data-role="bar"]')!;
    this.track = navEl.querySelector<HTMLElement>('[data-role="track"]')!;
    this.thumb = navEl.querySelector<HTMLElement>('[data-role="thumb"]')!;

    deckEl.addEventListener(
      "scroll",
      () => {
        this.schedule();
        if (this.wheeling) this.armSettle();
      },
      { passive: true },
    );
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
      this.rebuildTabs();
      this.schedule();
    }).observe(deckEl, { childList: true });

    // Tabs: click to go, drag to reorder.
    this.tabsEl.addEventListener("click", (e) => this.onTabClick(e));
    this.tabsEl.addEventListener("pointerdown", (e) => this.onTabDown(e));

    // Scrollbar.
    this.thumb.addEventListener("pointerdown", (e) => this.onThumbDown(e));
    this.thumb.addEventListener("pointermove", (e) => this.onThumbMove(e));
    this.thumb.addEventListener("pointerup", (e) => this.onThumbUp(e));
    this.thumb.addEventListener("pointercancel", (e) => this.onThumbUp(e));
    this.track.addEventListener("pointerdown", (e) => this.onTrackDown(e));
    this.barEl.addEventListener("keydown", (e) => this.onKey(e));

    navEl.addEventListener(
      "wheel",
      (e) => this.scrollByWheel(Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY),
      { passive: true },
    );

    this.rebuildTabs();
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

  // ---------------------------------------------------------------- wheel

  /**
   * Scroll the deck by a wheel delta (the nav rows and the top bar route
   * their wheel events here, since wheel over the native webviews never
   * reaches the shell).
   *
   * CSS snapping is held off for the whole gesture. Each wheel event is a
   * programmatic scroll, and with `scroll-snap-type` live WebKit answers
   * every one with its own snap animation, which the next event then
   * interrupts. Interrupted that way, WebKit's compositor was seen ending up
   * several hundred px from the position `scrollLeft` reports: the column
   * headers drew in one place while the thumb and the native webviews, both
   * placed from `scrollLeft`, sat in another, until the next scroll. So the
   * gesture runs with snapping off (as the thumb drag does), the nearest
   * column is snapped to from here once the wheel goes quiet, and snapping
   * comes back only after the deck has stopped moving.
   */
  scrollByWheel(delta: number): void {
    if (!this.wheeling) document.body.classList.add("is-wheeling");
    window.clearTimeout(this.wheelTimer);
    window.clearTimeout(this.settleTimer);
    this.deckEl.scrollBy({ left: delta });
    this.wheelTimer = window.setTimeout(() => this.afterWheel(), WHEEL_QUIET_MS);
  }

  private get wheeling(): boolean {
    return document.body.classList.contains("is-wheeling");
  }

  /** The wheel has gone quiet: snap to a nearby column, then wait for the deck to settle. */
  private afterWheel(): void {
    const target = this.nearestSnap();
    const from = this.deckEl.scrollLeft;
    const d = target === null ? 0 : target - from;
    if (target !== null && Math.abs(d) >= 1 && Math.abs(d) < this.step() * SNAP_PROXIMITY) {
      this.deckEl.scrollTo({ left: target, behavior: "smooth" });
    }
    this.armSettle();
  }

  /** Re-enable snapping once no scroll event has arrived for a while. */
  private armSettle(): void {
    window.clearTimeout(this.settleTimer);
    this.settleTimer = window.setTimeout(() => document.body.classList.remove("is-wheeling"), SETTLE_QUIET_MS);
  }

  /**
   * The scroll position that aligns the nearest column with the deck's
   * padding edge, which is where `scroll-snap-align: start` plus
   * `scroll-padding-inline-start` would put it; null with no columns.
   */
  private nearestSnap(): number | null {
    const pad = parseFloat(getComputedStyle(this.deckEl).paddingLeft) || 0;
    const maxScroll = Math.max(0, this.deckEl.scrollWidth - this.deckEl.clientWidth);
    const at = this.deckEl.scrollLeft;
    let best: number | null = null;
    for (const s of this.deckEl.querySelectorAll<HTMLElement>(".column")) {
      const left = Math.min(maxScroll, Math.max(0, s.offsetLeft - pad));
      if (best === null || Math.abs(left - at) < Math.abs(best - at)) best = left;
    }
    return best;
  }

  // ----------------------------------------------------------------- tabs

  /** One tab per column, in deck order; existing tabs are reused and moved. */
  private rebuildTabs(): void {
    if (this.drag) return; // the strip is being rearranged by hand; the drop rebuilds it
    const seen = new Set<string>();
    for (const s of this.deckEl.querySelectorAll<HTMLElement>(".column")) {
      const id = s.dataset.id;
      if (!id) continue;
      seen.add(id);
      let tab = this.tabs.get(id);
      if (!tab) {
        const btn = document.createElement("button");
        btn.type = "button";
        tab = btn;
        tab.className = "tab";
        tab.dataset.id = id;
        tab.draggable = false;
        const badge = document.createElement("span");
        badge.className = "tab__badge";
        const title = document.createElement("span");
        title.className = "tab__title";
        tab.append(badge, title);
        this.tabs.set(id, tab);
      }
      const srcBadge = s.querySelector<HTMLElement>('[data-role="badge"]');
      const accent = srcBadge?.style.getPropertyValue("--accent");
      if (accent) tab.style.setProperty("--accent", accent);
      const platform = srcBadge?.textContent ?? "";
      const title = s.querySelector<HTMLElement>('[data-role="title"]')?.textContent ?? "";
      tab.querySelector(".tab__badge")!.textContent = platform;
      tab.querySelector(".tab__title")!.textContent = title;
      tab.title = `${platform ? `${platform} · ` : ""}${title}\nClick to show, drag to move`;
      // appendChild moves an existing node, so this also fixes the order.
      this.tabsEl.appendChild(tab);
    }
    for (const [id, tab] of this.tabs) {
      if (!seen.has(id)) {
        tab.remove();
        this.tabs.delete(id);
      }
    }
    this.tabsEl.hidden = this.tabs.size === 0;
  }

  private onTabClick(e: MouseEvent): void {
    if (this.suppressClick) {
      this.suppressClick = false;
      return;
    }
    const tab = (e.target as HTMLElement).closest<HTMLElement>(".tab");
    const section = tab?.dataset.id ? this.sectionFor(tab.dataset.id) : null;
    section?.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
  }

  // ------------------------------------------------------------ tab drag

  private onTabDown(e: PointerEvent): void {
    if (e.button !== 0 || this.drag) return;
    const tab = (e.target as HTMLElement).closest<HTMLElement>(".tab");
    if (!tab) return;
    this.drag = {
      tab,
      pointerId: e.pointerId,
      startX: e.clientX,
      grabX: e.clientX - tab.getBoundingClientRect().left,
      active: false,
      order0: this.tabOrder(),
    };
    try {
      tab.setPointerCapture(e.pointerId);
    } catch {
      // Pointer already gone (or synthetic): the drag degrades instead of dying.
    }
    tab.addEventListener("pointermove", this.onTabMove);
    tab.addEventListener("pointerup", this.onTabEnd);
    tab.addEventListener("pointercancel", this.onTabEnd);
    tab.addEventListener("lostpointercapture", this.onTabEnd);
  }

  private readonly onTabMove = (e: PointerEvent): void => {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    if (!d.active) {
      if (Math.abs(e.clientX - d.startX) < DRAG_THRESHOLD) return;
      d.active = true;
      d.tab.classList.add("is-dragging");
      this.tabsEl.classList.add("is-reordering");
      window.addEventListener("keydown", this.onDragKey, true);
    }
    this.placeTab(e.clientX);
    // Follow the pointer, relative to wherever the tab now sits in the strip.
    const left = e.clientX - d.grabX;
    d.tab.style.transform = `translateX(${left - this.layoutLeft(d.tab)}px)`;
  };

  private readonly onTabEnd = (e: PointerEvent): void => {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    this.endTabDrag(false);
  };

  private readonly onDragKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    this.endTabDrag(true);
  };

  private endTabDrag(cancel: boolean): void {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    d.tab.removeEventListener("pointermove", this.onTabMove);
    d.tab.removeEventListener("pointerup", this.onTabEnd);
    d.tab.removeEventListener("pointercancel", this.onTabEnd);
    d.tab.removeEventListener("lostpointercapture", this.onTabEnd);
    if (d.tab.hasPointerCapture(d.pointerId)) d.tab.releasePointerCapture(d.pointerId);
    if (!d.active) return;

    window.removeEventListener("keydown", this.onDragKey, true);
    // The click that follows this pointerup must not act as "show column".
    // It arrives in the same task, so a timeout clears the flag if it never comes.
    this.suppressClick = true;
    setTimeout(() => (this.suppressClick = false), 0);
    d.tab.classList.remove("is-dragging");
    this.tabsEl.classList.remove("is-reordering");
    d.tab.style.transform = "";
    for (const t of this.tabs.values()) t.style.transform = "";

    const order = this.tabOrder();
    const same = order.length === d.order0.length && order.every((id, i) => id === d.order0[i]);
    if (cancel || same) {
      this.rebuildTabs(); // back to deck order
      return;
    }
    this.reorder(order);
    // The deck's children just moved; the mutation observer re-syncs the
    // tabs, which are already in this order. Show the moved column.
    const section = d.tab.dataset.id ? this.sectionFor(d.tab.dataset.id) : null;
    section?.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
  }

  /** Move the dragged tab so that it sits where `x` falls among the others (FLIP for the rest). */
  private placeTab(x: number): void {
    const d = this.drag;
    if (!d) return;
    const all = [...this.tabsEl.querySelectorAll<HTMLElement>(".tab")];
    const others = all.filter((t) => t !== d.tab);
    let index = 0;
    for (const t of others) {
      if (x > this.layoutLeft(t) + t.offsetWidth / 2) index++;
    }
    if (all.indexOf(d.tab) === index) return;
    const before = new Map(others.map((t) => [t, t.offsetLeft]));
    this.tabsEl.insertBefore(d.tab, others[index] ?? null);
    for (const t of others) {
      const dx = (before.get(t) ?? t.offsetLeft) - t.offsetLeft + currentTranslateX(t);
      if (dx === 0) continue;
      t.classList.add("no-transition");
      t.style.transform = `translateX(${dx}px)`;
      void t.offsetWidth; // commit the start position
      t.classList.remove("no-transition");
      t.style.transform = "";
    }
  }

  /** Viewport x of a tab's layout box, ignoring any transform on it. */
  private layoutLeft(t: HTMLElement): number {
    return this.tabsEl.getBoundingClientRect().left + t.offsetLeft - this.tabsEl.scrollLeft;
  }

  private tabOrder(): string[] {
    return [...this.tabsEl.querySelectorAll<HTMLElement>(".tab")].map((t) => t.dataset.id!).filter(Boolean);
  }

  // ------------------------------------------------------------- geometry

  private sync(): void {
    const { scrollWidth, clientWidth, scrollLeft } = this.deckEl;
    const trackW = this.track.clientWidth;
    if (trackW === 0 || scrollWidth === 0) return;

    // Reads first, writes after, so this costs one layout per frame.
    const sections = this.deckEl.querySelectorAll<HTMLElement>(".column");
    const onScreen: { id: string; visible: boolean }[] = [];
    for (const s of sections) {
      const id = s.dataset.id;
      if (!id) continue;
      const mid = s.offsetLeft + s.offsetWidth / 2;
      onScreen.push({ id, visible: mid > scrollLeft && mid < scrollLeft + clientWidth });
    }

    const maxScroll = Math.max(0, scrollWidth - clientWidth);
    const scale = trackW / scrollWidth;
    const thumbW = Math.min(trackW, Math.max(MIN_THUMB_PX, clientWidth * scale));
    const left = maxScroll > 0 ? (scrollLeft / maxScroll) * (trackW - thumbW) : 0;

    for (const { id, visible } of onScreen) this.tabs.get(id)?.classList.toggle("is-visible", visible);
    this.barEl.classList.toggle("is-overflowing", maxScroll > 0);
    if (thumbW !== this.lastThumbW) {
      this.lastThumbW = thumbW;
      this.thumb.style.width = `${thumbW}px`;
    }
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

  // ------------------------------------------------------------ scrollbar

  private onThumbDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation(); // not a track click
    this.grab = { pointerId: e.pointerId, offset: e.clientX - this.thumb.getBoundingClientRect().left };
    this.thumb.setPointerCapture(e.pointerId);
    // No snapping while scrubbing: WebKit would otherwise pull every
    // programmatic scrollLeft back toward the nearest column.
    document.body.classList.add("is-scrubbing");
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
    document.body.classList.remove("is-scrubbing");
  }

  /** Click on the track (outside the thumb): jump so the thumb centres there. */
  private onTrackDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    e.preventDefault();
    this.barEl.focus({ preventScroll: true });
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

interface TabDrag {
  tab: HTMLElement;
  pointerId: number;
  startX: number;
  /** Pointer offset from the tab's left edge at the press. */
  grabX: number;
  /** Set once the pointer has moved past DRAG_THRESHOLD. */
  active: boolean;
  /** Tab order at the press, restored on Esc. */
  order0: string[];
}

function currentTranslateX(el: HTMLElement): number {
  const t = getComputedStyle(el).transform;
  if (!t || t === "none") return 0;
  return new DOMMatrixReadOnly(t).m41;
}
