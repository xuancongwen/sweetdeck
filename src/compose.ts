/**
 * Crossposting UI: the Compose dialog (one text → many targets, now or
 * scheduled) and the Posts dialog (queue + history, live-updated by Rust).
 *
 * Targets are derived from the columns on the deck: every column is a
 * logged-in session (its own cookie jar) the poster webview can reuse.
 * No column → no target.
 */
import {
  api,
  MAX_MEDIA_BYTES,
  MEDIA_MIME_TYPES,
  type ColumnConfig,
  type MediaAttachment,
  type MediaKind,
  type MediaLimits,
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
  /** The site has no text-only posts: offered unticked until media is attached. */
  mediaOnly: boolean;
}

function targetsFromColumns(columns: readonly ColumnConfig[], platforms: Map<string, PlatformInfo>): TargetOption[] {
  const out = new Map<string, TargetOption>();
  const perPlatform = new Map<string, number>();
  for (const col of columns) {
    const info = platforms.get(col.platform);
    if (!info || !info.crosspost) continue;
    const target: PostTarget = { platform: col.platform, profile: col.profile, userAgent: col.userAgent };
    // Columns from older decks may share the "default" jar; they are one target.
    const key = `${col.platform}|${col.profile}`;
    if (out.has(key)) continue;
    const n = (perPlatform.get(col.platform) ?? 0) + 1;
    perPlatform.set(col.platform, n);
    out.set(key, {
      key,
      target,
      name: info.name,
      // Two X columns are two accounts; number them in deck order so they can be told apart.
      meta: n > 1 ? `${info.hosts[0]} · column ${n}` : info.hosts[0],
      accent: info.accent,
      limit: info.charLimit,
      mediaOnly: info.media.required,
    });
  }
  return [...out.values()];
}

async function withColumnsHidden<T>(dialog: HTMLDialogElement, run: () => T): Promise<T> {
  await api.setColumnsVisible(false);
  dialog.addEventListener("close", () => void api.setColumnsVisible(true), { once: true });
  return run();
}

// -------------------------------------------------------------------- media

/** A staged attachment plus the object URL used for its thumbnail. */
interface Attached {
  media: MediaAttachment;
  preview: string | null;
}

/**
 * Why `media` will not go through `limits`, or null if it will. Mirrors
 * `media::check` in Rust, which is what actually decides; this only drives
 * the live hint so the problem shows before Post is pressed.
 */
export function mediaProblem(name: string, limits: MediaLimits, media: readonly MediaAttachment[]): string | null {
  if (media.length === 0) {
    return limits.required ? `${name} posts need ${limits.imageBytes ? "a photo or video" : "a video"}` : null;
  }
  if (limits.maxItems === 0) return `${name} posts cannot carry media`;
  if (media.length > limits.maxItems) return `${name} allows ${limits.maxItems} attachments`;
  for (const m of media) {
    const cap = m.kind === "image" ? limits.imageBytes : m.kind === "gif" ? limits.gifBytes : limits.videoBytes;
    if (cap === 0) return `${name} does not accept ${kindLabel(m.kind)} uploads`;
    if (m.size > cap) return `${name} allows ${kindLabel(m.kind)}s up to ${fmtBytes(cap)}`;
  }
  if (!limits.mixed && media.length > 1 && media.some((m) => m.kind !== "image")) {
    return `on ${name} a GIF or video has to be the only attachment`;
  }
  return null;
}

function kindLabel(kind: MediaKind): string {
  return kind === "gif" ? "GIF" : kind;
}

export function fmtBytes(n: number): string {
  const MB = 1024 * 1024;
  if (n >= 1024 * MB) return `${(n / (1024 * MB)).toFixed(1)} GB`;
  if (n >= MB) return `${Math.round(n / MB)} MB`;
  return `${Math.ceil(n / 1024)} KB`;
}

// ------------------------------------------------------------------ compose

export class ComposeDialog {
  private readonly dialog = document.getElementById("compose-dialog") as HTMLDialogElement;
  private readonly form = document.getElementById("compose-form") as HTMLFormElement;
  private readonly text = document.getElementById("compose-text") as HTMLTextAreaElement;
  private readonly counter = document.getElementById("compose-counter") as HTMLElement;
  private readonly targetsEl = document.getElementById("compose-targets") as HTMLElement;
  private readonly when = document.getElementById("compose-when") as HTMLInputElement;
  private readonly attachmentsEl = document.getElementById("compose-attachments") as HTMLElement;
  private readonly mediaList = document.getElementById("compose-media") as HTMLElement;
  private readonly mediaHint = document.getElementById("compose-media-hint") as HTMLElement;
  private readonly fileInput = document.getElementById("compose-file") as HTMLInputElement;
  private readonly attachBtn = document.getElementById("compose-attach") as HTMLButtonElement;
  private readonly dropzone = document.getElementById("compose-dropzone") as HTMLElement;
  private readonly postBtn = document.getElementById("compose-now") as HTMLButtonElement;
  private readonly scheduleBtn = document.getElementById("compose-schedule") as HTMLButtonElement;
  private readonly platforms: Map<string, PlatformInfo>;
  private options: TargetOption[] = [];
  private media: Attached[] = [];
  /** Files being copied in right now; Post waits for them. */
  private staging = 0;
  /** Nesting of dragenter over dragleave; zero once a drag has left the window. */
  private dragDepth = 0;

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
    this.when.addEventListener("input", () => this.refreshButtons());
    this.text.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !this.postBtn.disabled) void this.submit(false);
    });

    // ---- attachments ------------------------------------------------------
    this.fileInput.accept = MEDIA_MIME_TYPES.join(",");
    this.attachBtn.addEventListener("click", () => this.fileInput.click());
    this.fileInput.addEventListener("change", () => {
      const files = [...(this.fileInput.files ?? [])];
      this.fileInput.value = "";
      void this.addFiles(files);
    });
    this.mediaList.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-remove]");
      if (btn) void this.remove(btn.dataset.remove!);
    });
    // While composing, the whole window is the drop area: the columns are
    // hidden behind the modal, so a file dragged anywhere over SweetDeck
    // raises the overlay and lands in the post wherever it is let go. The
    // shell webview runs without Tauri's native drag handler (lib.rs), so
    // these are ordinary HTML5 events with `File` objects — which also
    // covers drags that carry no path, such as images from Photos or a
    // browser. Outside composing a drop is swallowed, never navigated to.
    const dragging = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;
    const over = (e: DragEvent) => {
      e.preventDefault();
      if (!this.dialog.open || !dragging(e)) return;
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      this.setDropping(true);
    };
    // Crossing from one element to the next fires dragenter on the new one
    // and then dragleave on the old, and WebKit leaves relatedTarget null on
    // both, so a leave alone cannot tell a child boundary from the window
    // edge. Counting does: enter precedes leave, so the depth stays above
    // zero for as long as the pointer is anywhere over the page and only
    // reaches zero once it has left the window (or the drop landed).
    document.addEventListener("dragenter", (e) => {
      this.dragDepth++;
      over(e);
    });
    document.addEventListener("dragover", over);
    document.addEventListener("dragleave", () => {
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) this.setDropping(false);
    });
    document.addEventListener("drop", (e) => {
      e.preventDefault();
      this.dragDepth = 0;
      this.setDropping(false);
      if (!this.dialog.open) return;
      void this.addFiles([...(e.dataTransfer?.files ?? [])]);
    });
    // Closing the dialog any way (Cancel, Esc, a successful post) tidies up:
    // after a post the list is already empty, so nothing in use is touched.
    this.dialog.addEventListener("close", () => void this.clearMedia(true));
  }

  async open(): Promise<void> {
    this.options = targetsFromColumns(this.columns(), this.platforms);
    this.dragDepth = 0;
    this.setDropping(false);
    this.renderTargets();
    this.when.value = "";
    this.when.min = toLocalInput(Date.now() + 60_000);
    this.renderMedia();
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
        // Media-first sites cannot take a text post, so they start unticked
        // (and flagged as a problem if ticked) until something is attached.
        label.innerHTML = `
          <input type="checkbox" name="target" value="${i}" ${o.mediaOnly && this.media.length === 0 ? "" : "checked"} />
          <span class="target__name">${o.name}</span>
          <span class="target__meta">${o.meta} · ${o.limit}${o.mediaOnly ? " · media only" : ""}</span>`;
        return label;
      }),
    );
  }

  private selected(): TargetOption[] {
    return [...this.targetsEl.querySelectorAll<HTMLInputElement>('input[name="target"]:checked')].map(
      (i) => this.options[Number(i.value)],
    );
  }

  private attachments(): MediaAttachment[] {
    return this.media.map((a) => a.media);
  }

  /** Per selected target: why the post would be refused, if it would. */
  private problems(): Map<string, string> {
    const len = [...this.text.value.trim()].length;
    const media = this.attachments();
    const out = new Map<string, string>();
    for (const o of this.options) {
      const info = this.platforms.get(o.target.platform);
      const why = len > o.limit ? "too long" : info ? mediaProblem(o.name, info.media, media) : null;
      if (why) out.set(o.key, why);
    }
    return out;
  }

  private updateCounter(): void {
    const len = [...this.text.value.trim()].length;
    const chosen = this.selected();
    const problems = this.problems();
    for (const label of this.targetsEl.querySelectorAll<HTMLElement>(".target")) {
      label.classList.toggle("is-over", problems.has(label.dataset.key!));
      label.title = problems.get(label.dataset.key!) ?? "";
    }
    const over = chosen.filter((o) => len > o.limit);
    const tightest = chosen.length ? Math.min(...chosen.map((o) => o.limit)) : null;
    this.counter.textContent =
      tightest === null ? `${len} characters` : `${len} / ${tightest}${over.length ? ` — too long for ${over.map((o) => o.name).join(", ")}` : ""}`;
    this.counter.classList.toggle("counter--over", over.length > 0);

    const mediaIssues = chosen
      .filter((o) => problems.has(o.key) && !(len > o.limit))
      .map((o) => problems.get(o.key)!);
    const n = this.media.length;
    this.mediaHint.textContent = mediaIssues.length
      ? mediaIssues[0]
      : n === 0
        ? "Images, GIFs or video — or drop files here."
        : `${n} attachment${n === 1 ? "" : "s"} · ${fmtBytes(this.media.reduce((s, a) => s + a.media.size, 0))}`;
    this.mediaHint.classList.toggle("attachments__hint--over", mediaIssues.length > 0);
    this.refreshButtons();
  }

  /**
   * Why the post cannot go out right now, or null if it can: nothing to
   * post, a file still being copied in, no target ticked, or a ticked
   * target the post does not satisfy (too long, media it cannot take, or a
   * media-only site with nothing attached). `submit` re-checks the same
   * things; this only keeps the buttons honest as the form changes.
   */
  private blocker(): string | null {
    if (this.staging > 0) return "Still copying an attachment";
    if (!this.text.value.trim() && this.media.length === 0) return "Write something or attach media";
    const targets = this.selected();
    if (targets.length === 0) return "Pick at least one target";
    const problems = this.problems();
    const blocked = targets.filter((o) => problems.has(o.key));
    if (blocked.length) return blocked.map((o) => `${o.name}: ${problems.get(o.key)}`).join("\n");
    return null;
  }

  /** Post now / Schedule are enabled only while every requirement is met. */
  private refreshButtons(): void {
    const why = this.blocker();
    this.postBtn.disabled = why !== null;
    this.postBtn.title = why ?? "";
    const whenOk = this.when.value !== "" && !Number.isNaN(new Date(this.when.value).getTime());
    this.scheduleBtn.disabled = why !== null || !whenOk;
    this.scheduleBtn.title = why ?? (whenOk ? "" : "Pick a time under Schedule for");
  }

  // ---- attachments --------------------------------------------------------

  private setDropping(on: boolean): void {
    this.dropzone.hidden = !on;
    this.attachmentsEl.classList.toggle("is-dropping", on);
  }

  private async addFiles(files: File[]): Promise<void> {
    const errors: string[] = [];
    this.staging += files.length;
    this.attachBtn.disabled = true;
    this.refreshButtons();
    try {
      for (const file of files) {
        if (!MEDIA_MIME_TYPES.includes(file.type)) {
          errors.push(`${file.name}: use JPEG, PNG, WebP, GIF, MP4 or MOV`);
          continue;
        }
        if (file.size > MAX_MEDIA_BYTES) {
          errors.push(`${file.name}: files can be up to ${fmtBytes(MAX_MEDIA_BYTES)}`);
          continue;
        }
        try {
          const media = await api.stageMedia(file);
          this.media.push({ media, preview: URL.createObjectURL(file) });
          this.renderMedia();
        } catch (err) {
          errors.push(`${file.name}: ${String(err)}`);
        }
      }
    } finally {
      this.staging -= files.length;
      this.attachBtn.disabled = false;
      this.renderMedia();
      this.updateCounter();
    }
    if (errors.length) alert(`Could not attach:\n${errors.join("\n")}`);
  }

  private async remove(id: string): Promise<void> {
    const idx = this.media.findIndex((a) => a.media.id === id);
    if (idx < 0) return;
    const [gone] = this.media.splice(idx, 1);
    if (gone.preview) URL.revokeObjectURL(gone.preview);
    this.renderMedia();
    this.updateCounter();
    await api.discardMedia([gone.media]).catch((err) => console.warn("discarding media failed", err));
  }

  /** Forgets every attachment; `discard` also deletes the staged copies. */
  private async clearMedia(discard: boolean): Promise<void> {
    const gone = this.media;
    this.media = [];
    for (const a of gone) if (a.preview) URL.revokeObjectURL(a.preview);
    this.renderMedia();
    if (discard && gone.length) {
      await api.discardMedia(gone.map((a) => a.media)).catch((err) => console.warn("discarding media failed", err));
    }
  }

  private renderMedia(): void {
    this.mediaList.replaceChildren(
      ...this.media.map(({ media, preview }) => {
        const li = document.createElement("li");
        li.className = "attachment";
        li.title = `${media.name} · ${fmtBytes(media.size)}`;
        let thumb: HTMLElement;
        if (preview && media.kind === "video") {
          const v = document.createElement("video");
          v.className = "attachment__thumb";
          v.src = preview;
          v.muted = true;
          v.preload = "metadata";
          thumb = v;
        } else if (preview) {
          const img = document.createElement("img");
          img.className = "attachment__thumb";
          img.src = preview;
          img.alt = "";
          thumb = img;
        } else {
          thumb = document.createElement("div");
          thumb.className = "attachment__thumb attachment__thumb--empty";
          thumb.textContent = media.kind === "video" ? "🎬" : "🖼";
        }
        const kind = document.createElement("span");
        kind.className = "attachment__kind";
        kind.textContent = kindLabel(media.kind);
        const name = document.createElement("span");
        name.className = "attachment__name";
        name.textContent = media.name;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "btn btn--icon attachment__remove";
        remove.dataset.remove = media.id;
        remove.title = "Remove";
        remove.textContent = "✕";
        li.append(thumb, kind, name, remove);
        return li;
      }),
    );
    this.attachmentsEl.classList.toggle("is-busy", this.staging > 0);
  }

  // ---- submit -------------------------------------------------------------

  private async submit(schedule: boolean): Promise<void> {
    const text = this.text.value.trim();
    const targets = this.selected();
    const media = this.attachments();
    if (this.staging > 0) return void alert("Still copying an attachment — one moment.");
    if (!text && media.length === 0) return void this.text.focus();
    if (targets.length === 0) return void alert("Pick at least one target.");
    const problems = this.problems();
    const blocked = targets.filter((o) => problems.has(o.key));
    if (blocked.length) {
      return void alert(blocked.map((o) => `${o.name}: ${problems.get(o.key)}`).join("\n"));
    }

    let scheduledAt: number | null = null;
    if (schedule) {
      if (!this.when.value) return void this.when.focus();
      scheduledAt = new Date(this.when.value).getTime();
      if (Number.isNaN(scheduledAt) || scheduledAt < Date.now() - 60_000) return void alert("Pick a time in the future.");
    }

    const buttons = this.form.querySelectorAll<HTMLButtonElement>("button");
    buttons.forEach((b) => (b.disabled = true));
    try {
      await api.createPost({ text, targets: targets.map((o) => o.target), scheduledAt, media });
      this.text.value = "";
      // The post owns the files now; just forget them (the close handler
      // would otherwise offer them for discarding — Rust keeps in-use files
      // anyway, this merely saves the round trip).
      await this.clearMedia(false);
      this.dialog.close();
    } catch (err) {
      alert(`Could not queue the post:\n${String(err)}`);
    } finally {
      buttons.forEach((b) => (b.disabled = false));
      this.refreshButtons();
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

    el.querySelector<HTMLElement>('[data-role="media"]')!.replaceChildren(
      ...(p.media ?? []).map((m) => {
        const li = document.createElement("li");
        li.textContent = `📎 ${m.name} · ${kindLabel(m.kind)} · ${fmtBytes(m.size)}`;
        return li;
      }),
    );

    const targets = el.querySelector<HTMLElement>('[data-role="targets"]')!;
    targets.replaceChildren(
      ...p.results.map((r) => {
        const li = document.createElement("li");
        li.className = "post__target";
        li.dataset.state = r.state;
        li.textContent = `${r.target.platform} — ${r.state}${r.message ? `: ${r.message}` : ""}`;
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
