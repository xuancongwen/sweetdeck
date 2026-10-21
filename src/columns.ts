/**
 * Column chrome: renders a `<section class="column">` per ColumnConfig, wires
 * the header buttons to Rust commands and implements drag-to-reorder.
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
  private dragId: string | null = null;

  constructor(
    private readonly deckEl: HTMLElement,
    private readonly layout: LayoutEngine,
  ) {
    this.template = document.getElementById("column-template") as HTMLTemplateElement;
    this.emptyEl = document.getElementById("deck-empty") as HTMLElement;
    this.deckEl.addEventListener("dragover", (e) => this.onDragOver(e));
    this.deckEl.addEventListener("drop", (e) => this.onDrop(e));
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
    header.addEventListener("dragstart", (e) => {
      this.dragId = col.id;
      section.classList.add("is-dragging");
      e.dataTransfer?.setData("text/plain", col.id);
      e.dataTransfer!.effectAllowed = "move";
    });
    header.addEventListener("dragend", () => {
      this.dragId = null;
      section.classList.remove("is-dragging");
      this.deckEl.querySelectorAll(".column.is-drop-target").forEach((c) => c.classList.remove("is-drop-target"));
    });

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

  private onDragOver(e: DragEvent): void {
    if (!this.dragId) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "move";
    const target = (e.target as HTMLElement).closest<HTMLElement>(".column");
    this.deckEl.querySelectorAll(".column.is-drop-target").forEach((c) => c.classList.remove("is-drop-target"));
    if (target && target.dataset.id !== this.dragId) target.classList.add("is-drop-target");
  }

  private onDrop(e: DragEvent): void {
    if (!this.dragId) return;
    e.preventDefault();
    const target = (e.target as HTMLElement).closest<HTMLElement>(".column");
    const from = this.columns.findIndex((c) => c.id === this.dragId);
    const to = target ? this.columns.findIndex((c) => c.id === target.dataset.id) : this.columns.length - 1;
    if (from < 0 || to < 0 || from === to) return;
    void this.move(from, to);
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

function prettyUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return raw;
  }
}
