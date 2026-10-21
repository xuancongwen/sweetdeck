/**
 * Crossposting UI: the Compose dialog (one text → many targets, now or
 * scheduled) and the Posts dialog (queue + history, live-updated by Rust).
 *
 * Targets are derived from the columns on the deck: every distinct
 * platform · profile (· Mastodon host) is a logged-in session the poster
 * webview can reuse. No column → no target.
 */
import {
  api,
  type ColumnConfig,
  type PlatformInfo,
  type PostTarget,
  type PostUpdate,
  type ScheduledPost,
} from "./api";

interface TargetOption {
  key: string;
  target: PostTarget;
  name: string;
  meta: string;
  accent: string;
  limit: number;
}

function targetsFromColumns(columns: readonly ColumnConfig[], platforms: Map<string, PlatformInfo>): TargetOption[] {
  const out = new Map<string, TargetOption>();
  for (const col of columns) {
    const info = platforms.get(col.platform);
    if (!info || !info.crosspost) continue;
    const host = info.needsInstance ? safeHost(col.url) : null;
    const target: PostTarget = { platform: col.platform, profile: col.profile, host, userAgent: col.userAgent };
    const key = `${col.platform}|${col.profile}|${host ?? ""}`;
    if (out.has(key)) continue;
    out.set(key, {
      key,
      target,
      name: info.name,
      meta: [host ?? info.hosts[0], col.profile !== "default" ? col.profile : null].filter(Boolean).join(" · "),
      accent: info.accent,
      limit: info.charLimit,
    });
  }
  return [...out.values()];
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

async function withColumnsHidden<T>(dialog: HTMLDialogElement, run: () => T): Promise<T> {
  await api.setColumnsVisible(false);
  dialog.addEventListener("close", () => void api.setColumnsVisible(true), { once: true });
  return run();
}

// ------------------------------------------------------------------ compose

export class ComposeDialog {
  private readonly dialog = document.getElementById("compose-dialog") as HTMLDialogElement;
  private readonly form = document.getElementById("compose-form") as HTMLFormElement;
  private readonly text = document.getElementById("compose-text") as HTMLTextAreaElement;
  private readonly counter = document.getElementById("compose-counter") as HTMLElement;
  private readonly targetsEl = document.getElementById("compose-targets") as HTMLElement;
  private readonly when = document.getElementById("compose-when") as HTMLInputElement;
  private readonly platforms: Map<string, PlatformInfo>;
  private options: TargetOption[] = [];

  constructor(
    platforms: PlatformInfo[],
    private readonly columns: () => readonly ColumnConfig[],
  ) {
    this.platforms = new Map(platforms.map((p) => [p.id, p]));
    document.getElementById("compose-cancel")!.addEventListener("click", () => this.dialog.close());
    document.getElementById("compose-schedule")!.addEventListener("click", () => void this.submit(true));
    this.form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.submit(false);
    });
    this.text.addEventListener("input", () => this.updateCounter());
    this.targetsEl.addEventListener("change", () => this.updateCounter());
    this.text.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") void this.submit(false);
    });
  }

  async open(): Promise<void> {
    this.options = targetsFromColumns(this.columns(), this.platforms);
    this.renderTargets();
    this.when.value = "";
    this.when.min = toLocalInput(Date.now() + 60_000);
    this.updateCounter();
    await withColumnsHidden(this.dialog, () => this.dialog.showModal());
    this.text.focus();
  }

  private renderTargets(): void {
    if (this.options.length === 0) {
      this.targetsEl.replaceChildren(
        Object.assign(document.createElement("p"), {
          className: "targets__empty",
          textContent: "Add a column and log in first — each column is a place you can post to.",
        }),
      );
      return;
    }
    this.targetsEl.replaceChildren(
      ...this.options.map((o, i) => {
        const label = document.createElement("label");
        label.className = "target";
        label.dataset.key = o.key;
        label.style.setProperty("--accent", o.accent);
        label.innerHTML = `
          <input type="checkbox" name="target" value="${i}" checked />
          <span class="target__name">${o.name}</span>
          <span class="target__meta">${o.meta} · ${o.limit}</span>`;
        return label;
      }),
    );
  }

  private selected(): TargetOption[] {
    return [...this.targetsEl.querySelectorAll<HTMLInputElement>('input[name="target"]:checked')].map(
      (i) => this.options[Number(i.value)],
    );
  }

  private updateCounter(): void {
    const len = [...this.text.value.trim()].length;
    const chosen = this.selected();
    const over = chosen.filter((o) => len > o.limit);
    for (const label of this.targetsEl.querySelectorAll<HTMLElement>(".target")) {
      const opt = this.options.find((o) => o.key === label.dataset.key);
      label.classList.toggle("is-over", !!opt && len > opt.limit);
    }
    const tightest = chosen.length ? Math.min(...chosen.map((o) => o.limit)) : null;
    this.counter.textContent =
      tightest === null ? `${len} characters` : `${len} / ${tightest}${over.length ? ` — too long for ${over.map((o) => o.name).join(", ")}` : ""}`;
    this.counter.classList.toggle("counter--over", over.length > 0);
  }

  private async submit(schedule: boolean): Promise<void> {
    const text = this.text.value.trim();
    const targets = this.selected();
    if (!text) return void this.text.focus();
    if (targets.length === 0) return void alert("Pick at least one target.");
    if (targets.some((o) => [...text].length > o.limit)) return void alert("The text is too long for one of the selected targets.");

    let scheduledAt: number | null = null;
    if (schedule) {
      if (!this.when.value) return void this.when.focus();
      scheduledAt = new Date(this.when.value).getTime();
      if (Number.isNaN(scheduledAt) || scheduledAt < Date.now() - 60_000) return void alert("Pick a time in the future.");
    }

    const buttons = this.form.querySelectorAll<HTMLButtonElement>("button");
    buttons.forEach((b) => (b.disabled = true));
    try {
      await api.createPost({ text, targets: targets.map((o) => o.target), scheduledAt });
      this.text.value = "";
      this.dialog.close();
    } catch (err) {
      alert(`Could not queue the post:\n${String(err)}`);
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  }
}

// -------------------------------------------------------------------- posts

export class PostsDialog {
  private readonly dialog = document.getElementById("scheduled-dialog") as HTMLDialogElement;
  private readonly list = document.getElementById("posts-list") as HTMLElement;
  private readonly template = document.getElementById("post-template") as HTMLTemplateElement;
  private readonly badge = document.getElementById("scheduled-count") as HTMLElement;
  private posts = new Map<string, ScheduledPost>();

  constructor() {
    document.getElementById("scheduled-close")!.addEventListener("click", () => this.dialog.close());
    this.list.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
      const article = btn?.closest<HTMLElement>(".post");
      if (btn && article?.dataset.id) void this.action(article.dataset.id, btn.dataset.action!);
    });
  }

  async load(): Promise<void> {
    this.posts = new Map((await api.listPosts()).map((p) => [p.id, p]));
    this.render();
  }

  apply(update: PostUpdate): void {
    if ("deleted" in update) this.posts.delete(update.id);
    else this.posts.set(update.id, update);
    this.render();
  }

  async open(): Promise<void> {
    await this.load();
    await withColumnsHidden(this.dialog, () => this.dialog.showModal());
  }

  private async action(id: string, action: string): Promise<void> {
    try {
      if (action === "cancel") await api.cancelPost(id);
      else if (action === "retry") await api.retryPost(id);
      else if (action === "delete") await api.deletePost(id);
    } catch (err) {
      alert(String(err));
    }
  }

  private render(): void {
    const sorted = [...this.posts.values()].sort((a, b) => b.scheduledAt - a.scheduledAt);
    const queued = sorted.filter((p) => p.status === "pending" || p.status === "posting").length;
    this.badge.textContent = String(queued);
    this.badge.hidden = queued === 0;

    if (!this.dialog.open) return;
    if (sorted.length === 0) {
      this.list.replaceChildren(
        Object.assign(document.createElement("p"), { className: "posts__empty", textContent: "Nothing queued or sent yet." }),
      );
      return;
    }
    this.list.replaceChildren(...sorted.map((p) => this.renderPost(p)));
  }

  private renderPost(p: ScheduledPost): HTMLElement {
    const frag = this.template.content.cloneNode(true) as DocumentFragment;
    const el = frag.querySelector<HTMLElement>(".post")!;
    el.dataset.id = p.id;

    const status = el.querySelector<HTMLElement>('[data-role="status"]')!;
    status.textContent = p.status;
    status.dataset.status = p.status;

    const time = el.querySelector<HTMLTimeElement>('[data-role="time"]')!;
    const when = new Date(p.scheduledAt);
    time.dateTime = when.toISOString();
    time.textContent = (p.status === "pending" ? "scheduled for " : "") + when.toLocaleString();

    el.querySelector<HTMLElement>('[data-role="text"]')!.textContent = p.text;

    const targets = el.querySelector<HTMLElement>('[data-role="targets"]')!;
    targets.replaceChildren(
      ...p.results.map((r) => {
        const li = document.createElement("li");
        li.className = "post__target";
        li.dataset.state = r.state;
        const name = r.target.platform === "mastodon" ? (r.target.host ?? "mastodon") : r.target.platform;
        li.textContent = `${name}${r.target.profile !== "default" ? ` · ${r.target.profile}` : ""} — ${r.state}${r.message ? `: ${r.message}` : ""}`;
        return li;
      }),
    );

    el.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.hidden = p.status !== "pending";
    el.querySelector<HTMLButtonElement>('[data-action="retry"]')!.hidden = p.status !== "failed" && p.status !== "cancelled";
    el.querySelector<HTMLButtonElement>('[data-action="delete"]')!.hidden = p.status === "posting";
    return el;
  }
}

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
