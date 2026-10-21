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
 */
import { api, type ColumnConfig, type Platform, type PlatformInfo } from "./api";
import type { LayoutEngine } from "./layout";

const PLATFORM_LABEL: Record<Platform, string> = {
  x: "X",
  threads: "Threads",
  bluesky: "Bluesky",
  mastodon: "Mastodon",
  facebook: "Facebook",
  linkedin: "LinkedIn",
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
      case "left":
        if (idx > 0) await this.move(idx, idx - 1);
        break;
      case "right":
        if (idx < this.columns.length - 1) await this.move(idx, idx + 1);
        break;
      case "remove":
        await api.removeColumn(id);
        this.columns.splice(idx, 1);
        this.sectionFor(id)?.remove();
        this.emptyEl.hidden = this.columns.length > 0;
        this.layout.schedule();
        break;
    }
  }

  private async move(from: number, to: number): Promise<void> {
    const [col] = this.columns.splice(from, 1);
    this.columns.splice(to, 0, col);
    await this.persistOrder();
  }

  private async persistOrder(): Promise<void> {
    const order = this.columns.map((c) => c.id);
    // Re-append DOM nodes in the new order; Rust only needs the id list.
    for (const id of order) {
      const el = this.sectionFor(id);
      if (el) this.deckEl.appendChild(el);
    }
    this.layout.schedule();
    await api.reorderColumns(order);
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
      lastX: e.clientX,
      active: false,
      raf: 0,
    };
    header.setPointerCapture(e.pointerId);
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
    if (!d.active) {
      if (Math.abs(e.clientX - d.startX) < DRAG_THRESHOLD) return;
      d.active = true;
      d.section.classList.add("is-dragging");
      document.body.classList.add("is-reordering");
      this.autoScroll();
    }
    this.placeDragged(e.clientX);
  };

  private readonly onPointerEnd = (e: PointerEvent): void => {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    this.drag = null;
    cancelAnimationFrame(d.raf);
    d.header.removeEventListener("pointermove", this.onPointerMove);
    d.header.removeEventListener("pointerup", this.onPointerEnd);
    d.header.removeEventListener("pointercancel", this.onPointerEnd);
    d.header.removeEventListener("lostpointercapture", this.onPointerEnd);
    if (d.header.hasPointerCapture(d.pointerId)) d.header.releasePointerCapture(d.pointerId);
    d.section.classList.remove("is-dragging");
    document.body.classList.remove("is-reordering");
    if (!d.active) return;

    // The DOM is already in the new order; sync the model and persist.
    const before = this.columns.map((c) => c.id);
    const after = this.domOrder();
    if (after.length === before.length && after.every((id, i) => id === before[i])) return;
    const byId = new Map(this.columns.map((c) => [c.id, c]));
    this.columns = after.map((id) => byId.get(id)!).filter(Boolean);
    this.layout.schedule();
    void api.reorderColumns(after).catch((err) => console.error("[columns] reorder", err));
  };

  /** Move the dragged section so that it sits where `x` falls among the others. */
  private placeDragged(x: number): void {
    const d = this.drag;
    if (!d) return;
    const all = [...this.deckEl.querySelectorAll<HTMLElement>(".column")];
    const others = all.filter((s) => s !== d.section);
    let index = 0;
    for (const s of others) {
      const r = s.getBoundingClientRect();
      if (x > r.left + r.width / 2) index++;
    }
    if (all.indexOf(d.section) === index) return;
    const anchor = others[index] ?? null;
    this.deckEl.insertBefore(d.section, anchor);
    this.layout.schedule();
  }

  /** Scroll the deck while the pointer is held near either edge. */
  private autoScroll(): void {
    const d = this.drag;
    if (!d || !d.active) return;
    const r = this.deckEl.getBoundingClientRect();
    if (d.lastX < r.left + AUTOSCROLL_EDGE) this.deckEl.scrollLeft -= AUTOSCROLL_STEP;
    else if (d.lastX > r.right - AUTOSCROLL_EDGE) this.deckEl.scrollLeft += AUTOSCROLL_STEP;
    this.placeDragged(d.lastX);
    d.raf = requestAnimationFrame(() => this.autoScroll());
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
  lastX: number;
  /** Set once the pointer has moved past DRAG_THRESHOLD. */
  active: boolean;
  raf: number;
}

/** Pixels of horizontal movement before a press on a header becomes a drag. */
const DRAG_THRESHOLD = 6;
/** Band at each deck edge (px) that auto-scrolls while dragging, and the per-frame step. */
const AUTOSCROLL_EDGE = 48;
const AUTOSCROLL_STEP = 14;

function prettyUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return raw;
  }
}
