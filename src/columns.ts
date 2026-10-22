/**
 * Column chrome: renders a `<section class="column">` per ColumnConfig, wires
 * the header buttons to Rust commands and implements drag-to-reorder.
 *
 * Reordering uses pointer capture, not HTML5 drag-and-drop. An HTML5 drag
 * starts a native drag session, and the native column webviews sitting above
 * the shell are drop targets of their own: the drop lands in whatever site is
 * under the cursor (pasting the payload or navigating), and the shell never
 * sees it. With pointer capture every move/up event after the mousedown on a
 * header is delivered to the shell no matter what view is under the cursor,
 * so the deck can reorder live and nothing reaches the sites.
 *
 * The gesture itself is pure DOM, Finder-style: native views always paint
 * above the shell, so a ghost dragged across them would vanish behind them.
 * When a drag begins every column is snapshotted (`snapshot_column`), the
 * picture is laid over its viewport and the live view hidden (`is-frozen`,
 * see layout.ts). The dragged column turns into a dashed slot, a ghost built
 * from its snapshot follows the pointer, and the other columns slide aside
 * with a FLIP transform. On release the ghost settles into the slot, the
 * order is persisted and the live views come back.
 */
import { api, type ColumnConfig, type Platform, type PlatformInfo } from "./api";
import type { LayoutEngine } from "./layout";

const PLATFORM_LABEL: Record<Platform, string> = {
  x: "X",
  threads: "Threads",
  facebook: "Facebook",
  linkedin: "LinkedIn",
  instagram: "Instagram",
  tiktok: "TikTok",
};

export class ColumnManager {
  private columns: ColumnConfig[] = [];
  private platforms = new Map<Platform, PlatformInfo>();
  private readonly template: HTMLTemplateElement;
  private readonly emptyEl: HTMLElement;
  private drag: DragState | null = null;

  constructor(
    private readonly deckEl: HTMLElement,
    private readonly layout: LayoutEngine,
  ) {
    this.template = document.getElementById("column-template") as HTMLTemplateElement;
    this.emptyEl = document.getElementById("deck-empty") as HTMLElement;
  }

  setPlatforms(list: PlatformInfo[]): void {
    this.platforms = new Map(list.map((p) => [p.id, p]));
  }

  setColumns(columns: ColumnConfig[]): void {
    this.columns = [...columns];
    this.renderAll();
  }

  get list(): readonly ColumnConfig[] {
    return this.columns;
  }

  // ---------------------------------------------------------------- rendering

  private renderAll(): void {
    for (const el of this.deckEl.querySelectorAll(".column")) el.remove();
    for (const col of this.columns) this.deckEl.appendChild(this.renderOne(col));
    this.emptyEl.hidden = this.columns.length > 0;
    this.layout.schedule();
  }

  private renderOne(col: ColumnConfig): HTMLElement {
    const frag = this.template.content.cloneNode(true) as DocumentFragment;
    const section = frag.querySelector<HTMLElement>(".column")!;
    section.dataset.id = col.id;
    section.dataset.platform = col.platform;

    const info = this.platforms.get(col.platform);
    const badge = section.querySelector<HTMLElement>('[data-role="badge"]')!;
    badge.textContent = PLATFORM_LABEL[col.platform];
    if (info) badge.style.setProperty("--accent", info.accent);

    section.querySelector<HTMLElement>('[data-role="title"]')!.textContent = col.title;
    section.querySelector<HTMLElement>('[data-role="url"]')!.textContent = prettyUrl(col.url);

    const navBtn = section.querySelector<HTMLButtonElement>('[data-action="nav"]')!;
    navBtn.classList.toggle("is-active", col.navVisible);

    section.querySelector(".column__actions")!.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
      if (btn) void this.handleAction(col.id, btn.dataset.action!);
    });

    const header = section.querySelector<HTMLElement>(".column__header")!;
    header.addEventListener("pointerdown", (e) => this.onPointerDown(e, section));

    return section;
  }

  private sectionFor(id: string): HTMLElement | null {
    return this.deckEl.querySelector<HTMLElement>(`.column[data-id="${CSS.escape(id)}"]`);
  }

  // ------------------------------------------------------------------ actions

  async add(col: ColumnConfig): Promise<void> {
    this.columns.push(col);
    this.deckEl.appendChild(this.renderOne(col));
    this.emptyEl.hidden = true;
    this.layout.flush();
    this.sectionFor(col.id)?.scrollIntoView({ behavior: "smooth", inline: "end", block: "nearest" });
  }

  /** Reload every column's webview (e.g. after the column width settles). */
  async reloadAll(): Promise<void> {
    await Promise.allSettled(this.columns.map((c) => api.columnAction(c.id, { type: "reload" })));
  }

  private async handleAction(id: string, action: string): Promise<void> {
    const idx = this.columns.findIndex((c) => c.id === id);
    if (idx < 0) return;
    const col = this.columns[idx];

    switch (action) {
      case "home":
        await api.columnAction(id, { type: "home" });
        break;
      case "back":
        await api.columnAction(id, { type: "back" });
        break;
      case "reload":
        await api.columnAction(id, { type: "reload" });
        break;
      case "nav": {
        col.navVisible = !col.navVisible;
        this.sectionFor(id)
          ?.querySelector('[data-action="nav"]')
          ?.classList.toggle("is-active", col.navVisible);
        await api.columnAction(id, { type: "set_nav", visible: col.navVisible });
        break;
      }
      case "remove":
        await api.removeColumn(id);
        this.columns.splice(idx, 1);
        this.sectionFor(id)?.remove();
        this.emptyEl.hidden = this.columns.length > 0;
        this.layout.schedule();
        break;
    }
  }

  /**
   * Apply an order decided elsewhere (a tab drag in the deck nav): DOM,
   * model and Rust, in that order. Ids that are not columns are ignored and
   * columns missing from `order` keep their relative order at the end.
   */
  reorder(order: string[]): void {
    if (this.drag) return;
    const before = this.columns.map((c) => c.id);
    const known = new Set(before);
    const full = [...order.filter((id) => known.has(id)), ...before.filter((id) => !order.includes(id))];
    if (full.every((id, i) => id === before[i])) return;
    // Moving nodes must not move the viewport (scroll anchoring / snapping).
    const scrollLeft = this.deckEl.scrollLeft;
    this.applyOrder(full);
    if (this.deckEl.scrollLeft !== scrollLeft) this.deckEl.scrollLeft = scrollLeft;
    const byId = new Map(this.columns.map((c) => [c.id, c]));
    this.columns = full.map((id) => byId.get(id)!);
    void api.reorderColumns(full).catch((err) => console.error("[columns] reorder", err));
    this.layout.flush();
  }

  // ------------------------------------------------------------ drag reorder

  private onPointerDown(e: PointerEvent, section: HTMLElement): void {
    if (e.button !== 0 || this.drag) return;
    // Header buttons keep their click behaviour.
    if ((e.target as HTMLElement).closest("button, a, input, select")) return;
    const header = e.currentTarget as HTMLElement;
    this.drag = {
      section,
      header,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      active: false,
      raf: 0,
      origin: { left: 0, top: 0 },
      ghost: null,
      order0: [],
      urls: [],
    };
    try {
      header.setPointerCapture(e.pointerId);
    } catch {
      // Pointer already gone (or synthetic): events still arrive while the
      // pointer stays over the header, so the drag degrades instead of dying.
    }
    header.addEventListener("pointermove", this.onPointerMove);
    header.addEventListener("pointerup", this.onPointerEnd);
    header.addEventListener("pointercancel", this.onPointerEnd);
    header.addEventListener("lostpointercapture", this.onPointerEnd);
    e.preventDefault();
  }

  private readonly onPointerMove = (e: PointerEvent): void => {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    d.lastX = e.clientX;
    d.lastY = e.clientY;
    if (!d.active) {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < DRAG_THRESHOLD) return;
      this.beginDrag(d);
    }
    this.moveGhost(d);
    this.placeDragged(e.clientX);
  };

  private readonly onPointerEnd = (e: PointerEvent): void => {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    this.endDrag(false);
  };

  private readonly onDragKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || !this.drag?.active) return;
    e.preventDefault();
    e.stopPropagation();
    this.endDrag(true);
  };

  /** The press became a drag: lift the column into a ghost and freeze the deck. */
  private beginDrag(d: DragState): void {
    d.active = true;
    d.order0 = this.domOrder();
    const rect = d.section.getBoundingClientRect();
    d.origin = { left: rect.left, top: rect.top };

    // Ask for the pictures first: IPC runs in order on the main thread, so
    // the captures happen before the layout frame below hides the views.
    for (const section of this.deckEl.querySelectorAll<HTMLElement>(".column")) {
      void this.freeze(d, section);
    }

    d.ghost = this.buildGhost(d.section, rect);
    document.body.appendChild(d.ghost);
    d.section.classList.add("is-dragging"); // becomes the dashed slot; layout hides its view
    document.body.classList.add("is-reordering");
    window.addEventListener("keydown", this.onDragKey, true);
    // The first frame's flush hides the lifted column's live view, one frame
    // after its snapshot request went out.
    this.frame();
  }

  /** Swap one column's live webview for a snapshot (or a labelled card). */
  private async freeze(d: DragState, section: HTMLElement): Promise<void> {
    const id = section.dataset.id!;
    let url: string | null = null;
    try {
      const buf = await api.snapshotColumn(id);
      if (buf.byteLength > 0) url = URL.createObjectURL(new Blob([buf], { type: "image/jpeg" }));
    } catch (err) {
      console.warn("[columns] snapshot", id, err);
    }
    if (this.drag !== d) {
      if (url) URL.revokeObjectURL(url);
      return;
    }
    if (url) d.urls.push(url);

    if (section === d.section) {
      // The dragged column's picture goes into the ghost.
      const img = d.ghost?.querySelector("img");
      if (img && url) {
        img.onload = () => {
          d.ghost?.classList.add("has-image");
          img.style.opacity = "1";
        };
        img.src = url;
      }
      return;
    }
    if (url) {
      const img = document.createElement("img");
      img.className = "column__snapshot";
      img.alt = "";
      img.draggable = false;
      img.decoding = "sync";
      img.src = url;
      await img.decode().catch(() => undefined);
      if (this.drag !== d) return;
      section.querySelector('[data-role="viewport"]')?.appendChild(img);
    }
    // With the picture in place (or none available) the live view can go.
    section.classList.add("is-frozen");
    this.layout.flush();
  }

  private buildGhost(section: HTMLElement, rect: DOMRect): HTMLElement {
    const ghost = document.createElement("div");
    ghost.className = "drag-ghost";
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;

    const header = section.querySelector(".column__header")!.cloneNode(true) as HTMLElement;
    header.querySelector(".column__actions")?.remove();
    header.querySelector(".column__progress")?.remove();
    ghost.appendChild(header);

    const body = document.createElement("div");
    body.className = "drag-ghost__body";
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    const label = document.createElement("div");
    label.className = "drag-ghost__label";
    label.textContent = section.querySelector('[data-role="title"]')?.textContent ?? "";
    body.append(img, label);
    ghost.appendChild(body);
    return ghost;
  }

  private moveGhost(d: DragState): void {
    if (!d.ghost) return;
    const dx = d.lastX - d.startX;
    const dy = d.lastY - d.startY;
    d.ghost.style.transform = `translate(${dx}px, ${dy}px) scale(${GHOST_SCALE})`;
  }

  /**
   * Per frame while dragging: auto-scroll at the deck edges, re-place, and
   * keep any column whose picture has not arrived yet glued to its live
   * view. The flush is deduped, so it costs nothing once all are frozen.
   */
  private frame(): void {
    const d = this.drag;
    if (!d || !d.active) return;
    const r = this.deckEl.getBoundingClientRect();
    if (d.lastX < r.left + AUTOSCROLL_EDGE) this.deckEl.scrollLeft -= AUTOSCROLL_STEP;
    else if (d.lastX > r.right - AUTOSCROLL_EDGE) this.deckEl.scrollLeft += AUTOSCROLL_STEP;
    this.placeDragged(d.lastX);
    this.layout.flush();
    d.raf = requestAnimationFrame(() => this.frame());
  }

  private endDrag(cancel: boolean): void {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    cancelAnimationFrame(d.raf);
    d.header.removeEventListener("pointermove", this.onPointerMove);
    d.header.removeEventListener("pointerup", this.onPointerEnd);
    d.header.removeEventListener("pointercancel", this.onPointerEnd);
    d.header.removeEventListener("lostpointercapture", this.onPointerEnd);
    if (d.header.hasPointerCapture(d.pointerId)) d.header.releasePointerCapture(d.pointerId);
    window.removeEventListener("keydown", this.onDragKey, true);
    if (!d.active) return;

    if (cancel) this.shiftFrom(() => this.applyOrder(d.order0));

    // Sync the model and persist before the animation so a quick quit cannot lose it.
    const before = this.columns.map((c) => c.id);
    const after = this.domOrder();
    if (!cancel && !(after.length === before.length && after.every((id, i) => id === before[i]))) {
      const byId = new Map(this.columns.map((c) => [c.id, c]));
      this.columns = after.map((id) => byId.get(id)!).filter(Boolean);
      void api.reorderColumns(after).catch((err) => console.error("[columns] reorder", err));
    }

    // The ghost glides into its slot, then the live views take over.
    const finish = () => {
      d.ghost?.remove();
      d.section.classList.remove("is-dragging");
      // Clear any residual FLIP transform before the live views return, or a
      // column left mid-slide would keep its offset and its webview would land
      // on top of a neighbour. `is-reordering` is still set, so suppress the
      // transition for this reset; it is removed a few frames later.
      for (const s of this.deckEl.querySelectorAll<HTMLElement>(".column")) {
        s.classList.remove("is-frozen");
        if (s === d.section) continue;
        s.classList.add("no-transition");
        s.style.transform = "";
      }
      void this.deckEl.offsetWidth;
      for (const s of this.deckEl.querySelectorAll<HTMLElement>(".column.no-transition")) {
        s.classList.remove("no-transition");
      }
      this.layout.invalidate();
      this.layout.flush();
      // A neighbour still sliding when the drop landed keeps moving for up to
      // SETTLE_MS; follow it so its live view lands where its section does.
      this.settleFrames(SETTLE_MS + 100);
      // Leave the pictures up until the native views are back on screen.
      setTimeout(() => {
        this.deckEl.querySelectorAll(".column__snapshot").forEach((img) => img.remove());
        for (const url of d.urls) URL.revokeObjectURL(url);
        document.body.classList.remove("is-reordering");
      }, UNFREEZE_DELAY);
    };

    const slot = d.section.getBoundingClientRect();
    if (d.ghost) {
      const ghost = d.ghost;
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        finish();
      };
      ghost.classList.add("is-settling");
      ghost.style.transform = `translate(${slot.left - d.origin.left}px, ${slot.top - d.origin.top}px) scale(1)`;
      ghost.addEventListener("transitionend", once, { once: true });
      setTimeout(once, SETTLE_MS + 60);
    } else {
      finish();
    }
  }

  /** Flush the layout every frame for `ms`; deduped, so idle frames cost nothing. */
  private settleFrames(ms: number): void {
    const until = performance.now() + ms;
    const tick = () => {
      this.layout.flush();
      if (performance.now() < until) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  /** Move the dragged section so that it sits where `x` falls among the others. */
  private placeDragged(x: number): void {
    const d = this.drag;
    if (!d) return;
    const all = [...this.deckEl.querySelectorAll<HTMLElement>(".column")];
    const others = all.filter((s) => s !== d.section);
    let index = 0;
    for (const s of others) {
      // Layout position, so an in-flight slide cannot flip the decision back.
      if (x > this.layoutLeft(s) + s.offsetWidth / 2) index++;
    }
    if (all.indexOf(d.section) === index) return;
    const anchor = others[index] ?? null;
    this.shiftFrom(() => this.deckEl.insertBefore(d.section, anchor));
  }

  /** Viewport x of a column's layout box, ignoring any transform on it. */
  private layoutLeft(s: HTMLElement): number {
    return this.deckEl.getBoundingClientRect().left + s.offsetLeft - this.deckEl.scrollLeft;
  }

  /**
   * Run a DOM reorder and let every column that changed place slide from
   * where it was to where it is (FLIP). A column already mid-slide keeps its
   * current visual position as the starting point, so quick back-and-forth
   * never jumps.
   */
  private shiftFrom(reorder: () => void): void {
    const cols = [...this.deckEl.querySelectorAll<HTMLElement>(".column")];
    const before = new Map(cols.map((s) => [s, s.offsetLeft]));
    // Moving a node must not move the viewport (scroll anchoring / snapping).
    const scrollLeft = this.deckEl.scrollLeft;
    reorder();
    if (this.deckEl.scrollLeft !== scrollLeft) this.deckEl.scrollLeft = scrollLeft;
    for (const s of cols) {
      if (s.classList.contains("is-dragging")) continue;
      const dx = (before.get(s) ?? s.offsetLeft) - s.offsetLeft + currentTranslateX(s);
      if (dx === 0) continue;
      s.classList.add("no-transition");
      s.style.transform = `translateX(${dx}px)`;
      void s.offsetWidth; // commit the start position
      s.classList.remove("no-transition");
      s.style.transform = "";
    }
  }

  private applyOrder(order: string[]): void {
    for (const id of order) {
      const el = this.sectionFor(id);
      if (el) this.deckEl.appendChild(el);
    }
  }

  private domOrder(): string[] {
    return [...this.deckEl.querySelectorAll<HTMLElement>(".column")].map((s) => s.dataset.id!).filter(Boolean);
  }

  // ------------------------------------------------------------- page events

  updatePageState(id: string, url: string, state: "started" | "finished"): void {
    const section = this.sectionFor(id);
    if (!section) return;
    section.querySelector<HTMLElement>('[data-role="url"]')!.textContent = prettyUrl(url);
    section.querySelector<HTMLElement>('[data-role="progress"]')!.hidden = state !== "started";
    section.querySelector<HTMLElement>(".column__placeholder")?.remove();
  }
}

interface DragState {
  section: HTMLElement;
  header: HTMLElement;
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  /** Set once the pointer has moved past DRAG_THRESHOLD. */
  active: boolean;
  raf: number;
  /** Where the column sat when lifted; the ghost is positioned relative to it. */
  origin: { left: number; top: number };
  ghost: HTMLElement | null;
  /** DOM order at lift time, restored on Esc. */
  order0: string[];
  /** Object URLs of the snapshots, revoked when the drag is over. */
  urls: string[];
}

/** Pixels of movement before a press on a header becomes a drag. */
const DRAG_THRESHOLD = 6;
/** Band at each deck edge (px) that auto-scrolls while dragging, and the per-frame step. */
const AUTOSCROLL_EDGE = 48;
const AUTOSCROLL_STEP = 14;
/** The lifted column is drawn slightly larger, like a picked-up file. */
const GHOST_SCALE = 1.02;
/** Must match the `.drag-ghost.is-settling` transition in style.css. */
const SETTLE_MS = 200;
/** How long the pictures stay after the native views were asked to show. */
const UNFREEZE_DELAY = 120;

function currentTranslateX(el: HTMLElement): number {
  const t = getComputedStyle(el).transform;
  if (!t || t === "none") return 0;
  return new DOMMatrixReadOnly(t).m41;
}

function prettyUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return raw;
  }
}
