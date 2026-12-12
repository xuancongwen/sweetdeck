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
  type TargetCheck,
  type TargetRef,
  type TargetResult,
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

/** Columns from older decks may share the "default" jar; they are one target. */
const targetKey = (t: PostTarget) => `${t.platform}|${t.profile}`;

function targetsFromColumns(columns: readonly ColumnConfig[], platforms: Map<string, PlatformInfo>): TargetOption[] {
  const out = new Map<string, TargetOption>();
  const perPlatform = new Map<string, number>();
  for (const col of columns) {
    const info = platforms.get(col.platform);
    if (!info || !info.crosspost) continue;
    const target: PostTarget = { platform: col.platform, profile: col.profile, userAgent: col.userAgent };
    const key = targetKey(target);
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

// Visibility changes are serialised: the IPC commands are async on the Rust
// side, so two in flight could land in either order. Closing the Posts
// dialog into Compose ("Post again") queues show-then-hide back to back, and
// the hide must win.
let visibility: Promise<void> = Promise.resolve();
function setColumnsVisible(visible: boolean): Promise<void> {
  visibility = visibility.then(() => api.setColumnsVisible(visible)).catch((err) => console.error("toggling columns failed", err));
  return visibility;
}

async function withColumnsHidden<T>(dialog: HTMLDialogElement, run: () => T): Promise<T> {
  await setColumnsVisible(false);
  dialog.addEventListener("close", () => void setColumnsVisible(true), { once: true });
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

/** What Compose starts from: an earlier post, or the saved draft. */
export interface ComposePrefill {
  text: string;
  targets: readonly PostTarget[];
  variants?: Record<string, string>;
  /** Already staged (copied) for this post. */
  media?: MediaAttachment[];
  scheduledAt?: number | null;
  /** Pending post to delete once this one is queued ("Edit"). */
  replaces?: string | null;
}

interface Draft {
  text: string;
  targets: string[];
  variants: Record<string, string>;
  when: string;
}

const DRAFT_KEY = "sweetdeck.compose.draft";

export class ComposeDialog {
  private readonly dialog = document.getElementById("compose-dialog") as HTMLDialogElement;
  private readonly form = document.getElementById("compose-form") as HTMLFormElement;
  private readonly text = document.getElementById("compose-text") as HTMLTextAreaElement;
  private readonly counter = document.getElementById("compose-counter") as HTMLElement;
  private readonly targetsEl = document.getElementById("compose-targets") as HTMLElement;
  private readonly whenDate = document.getElementById("compose-when-date") as HTMLInputElement;
  private readonly whenTime = document.getElementById("compose-when-time") as HTMLInputElement;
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
  /** Per-target text (key → text); a target without one uses the main text. */
  private variants = new Map<string, string>();
  /** Id of the pending post this one replaces once queued ("Edit"). */
  private replaces: string | null = null;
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
    this.text.addEventListener("input", () => {
      this.updateCounter();
      this.saveDraft();
    });
    this.targetsEl.addEventListener("change", () => {
      this.updateCounter();
      this.saveDraft();
    });
    this.targetsEl.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-variant]");
      if (!btn) return;
      e.preventDefault(); // inside the <label>: do not toggle the checkbox
      this.toggleVariant(btn.dataset.variant!);
    });
    this.targetsEl.addEventListener("input", (e) => {
      const area = e.target as HTMLElement;
      if (!(area instanceof HTMLTextAreaElement) || !area.dataset.variantFor) return;
      this.variants.set(area.dataset.variantFor, area.value);
      this.updateCounter();
      this.saveDraft();
    });
    for (const input of [this.whenDate, this.whenTime]) {
      input.addEventListener("input", () => {
        this.refreshButtons();
        this.saveDraft();
      });
    }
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

  /**
   * Opens the dialog. With `prefill` (Posts dialog: "Post again", "Edit") it
   * starts from an earlier post: text, per-target texts, targets ticked
   * where the column still exists, attachments (already copied by the
   * caller — each post owns its files), the scheduled time, and for an edit
   * the id of the post to replace once this one is queued. Without it, the
   * last unsent draft comes back.
   */
  async open(prefill?: ComposePrefill): Promise<void> {
    this.options = targetsFromColumns(this.columns(), this.platforms);
    this.dragDepth = 0;
    this.setDropping(false);
    this.variants.clear();
    this.replaces = null;
    this.whenDate.min = toLocalInput(Date.now() + 60_000).slice(0, 10);
    this.setWhen("");
    await this.clearMedia(false);

    const start: ComposePrefill | null = prefill ?? this.loadDraft();
    if (start) {
      this.text.value = start.text;
      for (const [key, text] of Object.entries(start.variants ?? {})) if (text.trim()) this.variants.set(key, text);
      this.media = (start.media ?? []).map((media) => ({ media, preview: null }));
      this.replaces = start.replaces ?? null;
      if (start.scheduledAt && start.scheduledAt > Date.now()) this.setWhen(toLocalInput(start.scheduledAt));
    } else {
      this.text.value = "";
    }
    this.renderTargets();
    if (start) {
      const wanted = new Set(start.targets.map(targetKey));
      for (const input of this.targetsEl.querySelectorAll<HTMLInputElement>('input[name="target"]')) {
        input.checked = wanted.has(this.options[Number(input.value)].key);
      }
    }
    this.renderMedia();
    this.updateCounter();
    await withColumnsHidden(this.dialog, () => this.dialog.showModal());
    this.text.focus();
    if (start) this.text.setSelectionRange(this.text.value.length, this.text.value.length);
  }

  // ---- drafts -------------------------------------------------------------
  // What is typed survives closing the dialog (and the app): text, per-target
  // texts, ticked targets and the time. Attachments do not — the staged files
  // are discarded on close — so they have to be added again.

  private saveDraft(): void {
    if (this.replaces) return; // an edit is a copy of a queued post, not a draft
    const draft: Draft = {
      text: this.text.value,
      targets: this.selected().map((o) => o.key),
      variants: Object.fromEntries([...this.variants].filter(([, t]) => t.trim())),
      when: this.when(),
    };
    try {
      if (!draft.text.trim() && !Object.keys(draft.variants).length) localStorage.removeItem(DRAFT_KEY);
      else localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {
      /* storage unavailable: the draft lives as long as the page does */
    }
  }

  private loadDraft(): ComposePrefill | null {
    let draft: Draft | null = null;
    try {
      draft = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "null");
    } catch {
      return null;
    }
    if (!draft || typeof draft.text !== "string") return null;
    const byKey = new Map(this.options.map((o) => [o.key, o.target]));
    return {
      text: draft.text,
      targets: (draft.targets ?? []).map((k) => byKey.get(k)).filter((t): t is PostTarget => !!t),
      variants: draft.variants ?? {},
      scheduledAt: draft.when ? new Date(draft.when).getTime() : null,
    };
  }

  private clearDraft(): void {
    try {
      localStorage.removeItem(DRAFT_KEY);
    } catch {
      /* nothing to clear */
    }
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
          <span class="target__meta">${o.meta} · ${o.limit}${o.mediaOnly ? " · media only" : ""}</span>
          <button type="button" class="target__variant-toggle" data-variant="${o.key}" title="Write a different text for ${o.name}">✎</button>`;
        // The per-target text lives in its own textarea after the chip, on
        // its own line; shown while it has text or the pencil is active.
        const area = document.createElement("textarea");
        area.className = "target__variant";
        area.dataset.variantFor = o.key;
        area.rows = 3;
        area.placeholder = `Text for ${o.name} only — leave empty to use the main text`;
        area.value = this.variants.get(o.key) ?? "";
        area.hidden = !area.value;
        label.querySelector("button")!.classList.toggle("is-active", !area.hidden);
        return [label, area];
      }).flat(),
    );
  }

  private toggleVariant(key: string): void {
    const area = this.targetsEl.querySelector<HTMLTextAreaElement>(`textarea[data-variant-for="${CSS.escape(key)}"]`);
    const btn = this.targetsEl.querySelector<HTMLButtonElement>(`button[data-variant="${CSS.escape(key)}"]`);
    if (!area || !btn) return;
    if (area.hidden) {
      area.hidden = false;
      if (!area.value) area.value = this.text.value; // start from the main text
      this.variants.set(key, area.value);
      btn.classList.add("is-active");
      area.focus();
    } else {
      area.hidden = true;
      area.value = "";
      this.variants.delete(key);
      btn.classList.remove("is-active");
    }
    this.updateCounter();
    this.saveDraft();
  }

  /** The text a target would get: its own, or the main one. */
  private textFor(o: TargetOption): string {
    const own = this.variants.get(o.key)?.trim();
    return own || this.text.value.trim();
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
    const media = this.attachments();
    const out = new Map<string, string>();
    for (const o of this.options) {
      const info = this.platforms.get(o.target.platform);
      const len = [...this.textFor(o)].length;
      const why =
        len > o.limit
          ? `too long: ${len} / ${o.limit}`
          : len === 0 && media.length === 0
            ? "nothing to post"
            : info
              ? mediaProblem(o.name, info.media, media)
              : null;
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
    // The main counter speaks for the targets that use the main text; a
    // target with its own text is judged on that (its chip turns red).
    const onMain = chosen.filter((o) => !this.variants.get(o.key)?.trim());
    const over = onMain.filter((o) => len > o.limit);
    const tightest = onMain.length ? Math.min(...onMain.map((o) => o.limit)) : null;
    const custom = chosen.length - onMain.length;
    this.counter.textContent =
      (tightest === null ? `${len} characters` : `${len} / ${tightest}${over.length ? ` — too long for ${over.map((o) => o.name).join(", ")}` : ""}`) +
      (custom ? ` · ${custom} target${custom === 1 ? " has its" : "s have their"} own text` : "");
    this.counter.classList.toggle("counter--over", over.length > 0);

    const mediaIssues = chosen
      .filter((o) => problems.has(o.key) && !problems.get(o.key)!.startsWith("too long"))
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
    if (!this.text.value.trim() && this.media.length === 0 && this.variants.size === 0) return "Write something or attach media";
    const targets = this.selected();
    if (targets.length === 0) return "Pick at least one target";
    const problems = this.problems();
    const blocked = targets.filter((o) => problems.has(o.key));
    if (blocked.length) return blocked.map((o) => `${o.name}: ${problems.get(o.key)}`).join("\n");
    return null;
  }

  /** The scheduled time as "YYYY-MM-DDTHH:MM" (local), or "" until both parts are set. */
  private when(): string {
    return this.whenDate.value && this.whenTime.value ? `${this.whenDate.value}T${this.whenTime.value}` : "";
  }

  private setWhen(local: string): void {
    const [date = "", time = ""] = local.split("T");
    this.whenDate.value = date;
    this.whenTime.value = time;
  }

  /** Post now / Schedule are enabled only while every requirement is met. */
  private refreshButtons(): void {
    const why = this.blocker();
    this.postBtn.disabled = why !== null;
    this.postBtn.title = why ?? "";
    const when = this.when();
    const whenOk = when !== "" && !Number.isNaN(new Date(when).getTime());
    this.scheduleBtn.disabled = why !== null || !whenOk;
    this.scheduleBtn.title = why ?? (whenOk ? "" : "Pick a date and time under Schedule for");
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
    if (!text && media.length === 0 && this.variants.size === 0) return void this.text.focus();
    if (targets.length === 0) return void alert("Pick at least one target.");
    const variants: Record<string, string> = {};
    for (const o of targets) {
      const own = this.variants.get(o.key)?.trim();
      if (own && own !== text) variants[o.key] = own;
    }
    const problems = this.problems();
    const blocked = targets.filter((o) => problems.has(o.key));
    if (blocked.length) {
      return void alert(blocked.map((o) => `${o.name}: ${problems.get(o.key)}`).join("\n"));
    }

    let scheduledAt: number | null = null;
    if (schedule) {
      const when = this.when();
      if (!when) return void (this.whenDate.value ? this.whenTime : this.whenDate).focus();
      scheduledAt = new Date(when).getTime();
      if (Number.isNaN(scheduledAt) || scheduledAt < Date.now() - 60_000) return void alert("Pick a time in the future.");
    }

    const buttons = this.form.querySelectorAll<HTMLButtonElement>("button");
    buttons.forEach((b) => (b.disabled = true));
    try {
      await api.createPost({ text, targets: targets.map((o) => o.target), scheduledAt, media, variants });
      // An edit: the original pending post gives way to the new one. If it
      // went out meanwhile (the scheduler got there first) it stays, and
      // the new post is a second copy — said so, not silently.
      if (this.replaces) {
        await api.deletePost(this.replaces).catch((err) => alert(`The original post could not be removed:\n${String(err)}`));
        this.replaces = null;
      }
      this.text.value = "";
      this.variants.clear();
      this.clearDraft();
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

type PostsFilter = "all" | "queued" | "sent" | "failed";

const FILTERS: Record<PostsFilter, { test: (p: ScheduledPost) => boolean; empty: string }> = {
  all: { test: () => true, empty: "Nothing queued or sent yet." },
  queued: { test: (p) => p.status === "pending" || p.status === "posting", empty: "Nothing waiting to go out." },
  sent: { test: (p) => p.status === "done", empty: "Nothing has gone out yet." },
  failed: { test: (p) => p.status === "failed", empty: "No failures." },
};

/**
 * Queue and history of crossposts: one card per post, one row per target
 * with its outcome, live-updated as Rust works through the queue. Posts can
 * be retried (failed targets only), cancelled while pending, deleted, edited
 * while pending, or used as the starting point of a new one ("Post again").
 * The tools row runs a dry run against every column ("Check targets")
 * and clears the history.
 *
 * Published targets whose address the poster caught can be ticked and
 * deleted from their sites in bulk ("Delete from sites…", or 🗑 on a post
 * for all of its targets), after a confirmation that lists every one.
 * "Test delete" rehearses it without deleting. Removing a post from this
 * list (✕) never touches the sites.
 */
export class PostsDialog {
  private readonly dialog = document.getElementById("scheduled-dialog") as HTMLDialogElement;
  private readonly list = document.getElementById("posts-list") as HTMLElement;
  private readonly filters = document.getElementById("posts-filters") as HTMLElement;
  private readonly template = document.getElementById("post-template") as HTMLTemplateElement;
  private readonly badge = document.getElementById("scheduled-count") as HTMLElement;
  private readonly checkBtn = document.getElementById("posts-check") as HTMLButtonElement;
  private readonly clearBtn = document.getElementById("posts-clear") as HTMLButtonElement;
  private readonly checksEl = document.getElementById("posts-checks") as HTMLElement;
  private readonly pickBar = document.getElementById("posts-pick") as HTMLElement;
  private readonly pickCount = document.getElementById("posts-pick-count") as HTMLElement;
  private readonly removeBtn = document.getElementById("posts-remove") as HTMLButtonElement;
  private readonly removeCheckBtn = document.getElementById("posts-remove-check") as HTMLButtonElement;
  /** Targets ticked for "Delete from sites", as `postId#index`. */
  private readonly picked = new Set<string>();
  private readonly platforms: Map<string, PlatformInfo>;
  private posts = new Map<string, ScheduledPost>();
  private filter: PostsFilter = "all";
  /** Cards whose text the user unfolded; survives re-renders from updates. */
  private readonly expanded = new Set<string>();
  /** Latest dry-run result per target key. */
  private checks = new Map<string, TargetCheck>();

  constructor(
    platforms: PlatformInfo[],
    private readonly columns: () => readonly ColumnConfig[],
    private readonly hooks: {
      repost: (post: ScheduledPost, mode: "again" | "edit") => Promise<void> | void;
      openColumn: (target: PostTarget) => void;
    },
  ) {
    this.platforms = new Map(platforms.map((p) => [p.id, p]));
    document.getElementById("scheduled-close")!.addEventListener("click", () => this.dialog.close());
    this.filters.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-filter]");
      if (!btn) return;
      this.filter = btn.dataset.filter as PostsFilter;
      this.render();
    });
    this.list.addEventListener("change", (e) => {
      const box = (e.target as HTMLElement).closest<HTMLInputElement>("input[data-pick]");
      if (!box) return;
      if (box.checked) this.picked.add(box.dataset.pick!);
      else this.picked.delete(box.dataset.pick!);
      this.renderPickBar();
    });
    this.list.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.closest("input[data-pick], label.target-row__pick")) return;
      const btn = target.closest<HTMLButtonElement>("button[data-action]");
      const article = target.closest<HTMLElement>(".post");
      if (!article?.dataset.id) return;
      if (btn) return void this.action(article.dataset.id, btn.dataset.action!, btn.closest<HTMLElement>(".target-row"));
      // Long posts are folded; a click on the text unfolds it.
      if (target.closest(".post__text") && !window.getSelection()?.toString()) {
        const id = article.dataset.id;
        if (this.expanded.has(id)) this.expanded.delete(id);
        else this.expanded.add(id);
        article.classList.toggle("is-expanded", this.expanded.has(id));
      }
    });
    this.checkBtn.addEventListener("click", () => void this.checkTargets());
    this.clearBtn.addEventListener("click", () => void this.clearHistory());
    this.removeBtn.addEventListener("click", () => void this.removeFromSites(this.pickedRefs()));
    this.removeCheckBtn.addEventListener("click", () => void this.checkRemovals(this.pickedRefs()));
    document.getElementById("posts-pick-clear")!.addEventListener("click", () => {
      this.picked.clear();
      this.render();
    });
    void api.onTargetCheck((c) => {
      this.checks.set(targetKey(c.target), c);
      this.renderChecks();
    });
  }

  async load(): Promise<void> {
    this.posts = new Map((await api.listPosts()).map((p) => [p.id, p]));
    this.render();
  }

  apply(update: PostUpdate): void {
    if ("deleted" in update) {
      this.posts.delete(update.id);
      this.expanded.delete(update.id);
    } else this.posts.set(update.id, update);
    this.render();
  }

  async open(): Promise<void> {
    await this.load();
    await withColumnsHidden(this.dialog, () => this.dialog.showModal());
    // render() only fills the list while the dialog is open, so once more now.
    this.render();
  }

  private async action(id: string, action: string, row: HTMLElement | null): Promise<void> {
    const post = this.posts.get(id);
    if (!post) return;
    try {
      if (action === "cancel") await api.cancelPost(id);
      else if (action === "delete") await api.deletePost(id);
      else if (action === "retry") {
        // A target that failed after Post was pressed may well be out; a
        // retry would then post it twice.
        const unsure = post.results.filter((r) => r.state === "failed" && r.uncertain);
        if (unsure.length) {
          const names = unsure.map((r) => platformName(r.target.platform, this.platforms)).join(", ");
          if (!confirm(`${names}: Post was pressed but the site did not confirm. The post may already be there — check the column first.\n\nRetry anyway? (It would be posted twice if it did go out.)`)) return;
        }
        await api.retryPost(id);
      } else if (action === "again" || action === "edit") {
        // After the close handlers (columns back), so Compose hides them again.
        this.dialog.addEventListener("close", () => void this.hooks.repost(post, action), { once: true });
        this.dialog.close();
      } else if (action === "remove") {
        const refs = post.results.flatMap((r, index) => (removable(r) ? [{ postId: id, index }] : []));
        await this.removeFromSites(refs);
      } else if (action === "view" && row?.dataset.index) {
        await api.openPostLink({ postId: id, index: Number(row.dataset.index) });
      } else if (action === "open" && row?.dataset.target) {
        const r = post.results.find((r) => targetKey(r.target) === row.dataset.target);
        if (!r) return;
        this.dialog.addEventListener("close", () => this.hooks.openColumn(r.target), { once: true });
        this.dialog.close();
      }
    } catch (err) {
      alert(String(err));
    }
  }

  private async clearHistory(): Promise<void> {
    const n = [...this.posts.values()].filter((p) => !FILTERS.queued.test(p)).length;
    if (n === 0) return void alert("Nothing to clear: only queued posts, which stay until they go out or are cancelled.");
    if (!confirm(`Remove ${n} sent, failed or cancelled post${n === 1 ? "" : "s"} and their attachments from this list? Queued posts stay.\n\nThe posts stay on the sites, but SweetDeck forgets their links, so they can no longer be deleted from here.`)) return;
    this.clearBtn.disabled = true;
    try {
      await api.clearHistory();
      await this.load();
    } catch (err) {
      alert(String(err));
    } finally {
      this.clearBtn.disabled = false;
    }
  }

  // ---- delete from sites --------------------------------------------------

  private pickedRefs(): TargetRef[] {
    return [...this.picked].map((k) => {
      const at = k.lastIndexOf("#");
      return { postId: k.slice(0, at), index: Number(k.slice(at + 1)) };
    });
  }

  /** One line per target for the confirmation: site, column, start of the text. */
  private describeRefs(refs: TargetRef[]): string[] {
    const options = new Map(targetsFromColumns(this.columns(), this.platforms).map((o) => [o.key, o]));
    return refs.flatMap((ref) => {
      const p = this.posts.get(ref.postId);
      const r = p?.results[ref.index];
      if (!p || !r) return [];
      const text = (r.text || p.text || "(no text)").replace(/\s+/g, " ").trim();
      const where = options.get(targetKey(r.target))?.meta;
      return [`• ${platformName(r.target.platform, this.platforms)}${where ? ` (${where})` : ""}: “${text.length > 60 ? text.slice(0, 57) + "…" : text}”`];
    });
  }

  private async removeFromSites(refs: TargetRef[]): Promise<void> {
    if (refs.length === 0) {
      return void alert("Nothing here can be deleted from the sites: only posts that went out after this feature arrived carry the link SweetDeck needs (and not TikTok yet).");
    }
    const lines = this.describeRefs(refs);
    const n = lines.length;
    const ok = confirm(
      `Delete ${n === 1 ? "this post" : `these ${n} posts`} from the site${n === 1 ? "" : "s"}?\n\n${lines.join("\n")}\n\n` +
        "This cannot be undone. SweetDeck opens each post in its column's login and uses the site's own Delete, a few seconds apart per site. Facebook moves posts to its trash, which empties after 30 days.",
    );
    if (!ok) return;
    try {
      await api.removePublished(refs);
      for (const ref of refs) this.picked.delete(`${ref.postId}#${ref.index}`);
      this.render();
    } catch (err) {
      alert(String(err));
    }
  }

  private async checkRemovals(refs: TargetRef[]): Promise<void> {
    if (refs.length === 0) return;
    this.removeCheckBtn.disabled = true;
    this.removeCheckBtn.textContent = "Testing…";
    try {
      const results = await api.checkRemovals(refs);
      const lines = this.describeRefs(results);
      alert(
        "Nothing was deleted.\n\n" +
          results.map((c, i) => `${c.ok ? "✓" : "✕"} ${lines[i] ?? ""}\n    ${c.message}`).join("\n"),
      );
    } catch (err) {
      alert(String(err));
    } finally {
      this.removeCheckBtn.disabled = false;
      this.removeCheckBtn.textContent = "Test delete";
    }
  }

  private renderPickBar(): void {
    const n = this.picked.size;
    this.pickBar.hidden = n === 0;
    this.pickCount.textContent = `${n} ticked`;
  }

  // ---- dry run ------------------------------------------------------------

  private async checkTargets(): Promise<void> {
    const options = targetsFromColumns(this.columns(), this.platforms);
    if (options.length === 0) return void alert("No columns to check — add a column and log in first.");
    this.checkBtn.disabled = true;
    this.checks = new Map(options.map((o) => [o.key, { target: o.target, state: "checking" as const, message: "waiting…" }]));
    this.renderChecks();
    try {
      await api.checkTargets(options.map((o) => o.target));
    } catch (err) {
      alert(String(err));
    } finally {
      this.checkBtn.disabled = false;
      this.renderChecks();
    }
  }

  private renderChecks(): void {
    this.checksEl.hidden = this.checks.size === 0;
    if (this.checks.size === 0) return;
    const options = new Map(targetsFromColumns(this.columns(), this.platforms).map((o) => [o.key, o]));
    const rows = [...this.checks.values()].map((c) => {
      const li = document.createElement("li");
      li.className = "target-row";
      li.dataset.state = c.state === "ok" ? "posted" : c.state === "failed" ? "failed" : "posting";
      const info = this.platforms.get(c.target.platform);
      li.style.setProperty("--accent", info?.accent ?? "var(--text-muted)");
      const name = document.createElement("span");
      name.className = "target-row__name";
      name.textContent = platformName(c.target.platform, this.platforms);
      const meta = document.createElement("span");
      meta.className = "target-row__meta";
      meta.textContent = options.get(targetKey(c.target))?.meta ?? "";
      const state = document.createElement("span");
      state.className = "target-row__state";
      state.textContent = { checking: "checking…", ok: "✓ reachable", failed: "✕ problem" }[c.state];
      const msg = document.createElement("span");
      msg.className = "target-row__msg";
      msg.textContent = c.message;
      li.append(name, meta, state, document.createElement("span"), document.createElement("span"), msg);
      return li;
    });
    const hint = document.createElement("li");
    hint.className = "checks__hint";
    const busy = [...this.checks.values()].some((c) => c.state === "checking");
    hint.textContent = busy
      ? "Opening each column's composer in the background and stopping before Post. About a minute per column at most."
      : "Nothing was posted. A problem here means that column would fail a real post: log in again, or the site changed and the recipe needs updating.";
    this.checksEl.replaceChildren(hint, ...rows);
  }

  // ---- posts --------------------------------------------------------------

  private render(): void {
    const all = [...this.posts.values()].sort((a, b) => b.scheduledAt - a.scheduledAt);
    const counts = Object.fromEntries(
      (Object.keys(FILTERS) as PostsFilter[]).map((f) => [f, all.filter(FILTERS[f].test).length]),
    ) as Record<PostsFilter, number>;

    // The top-bar pill: failures first (they need a decision), else the queue.
    const failed = counts.failed;
    this.badge.textContent = failed ? `${failed} failed` : String(counts.queued);
    this.badge.classList.toggle("pill--danger", failed > 0);
    this.badge.hidden = failed === 0 && counts.queued === 0;

    for (const k of [...this.picked]) {
      const at = k.lastIndexOf("#");
      const r = this.posts.get(k.slice(0, at))?.results[Number(k.slice(at + 1))];
      if (!r || !removable(r)) this.picked.delete(k);
    }
    this.renderPickBar();

    if (!this.dialog.open) return;
    for (const btn of this.filters.querySelectorAll<HTMLButtonElement>("button[data-filter]")) {
      const f = btn.dataset.filter as PostsFilter;
      btn.classList.toggle("is-active", f === this.filter);
      btn.setAttribute("aria-pressed", String(f === this.filter));
      btn.querySelector<HTMLElement>(".filter__count")!.textContent = String(counts[f]);
    }

    const shown = all.filter(FILTERS[this.filter].test);
    if (shown.length === 0) {
      this.list.replaceChildren(
        Object.assign(document.createElement("p"), { className: "posts__empty", textContent: FILTERS[this.filter].empty }),
      );
      return;
    }
    const options = new Map(targetsFromColumns(this.columns(), this.platforms).map((o) => [o.key, o]));
    this.list.replaceChildren(...shown.map((p) => this.renderPost(p, options)));
  }

  private renderPost(p: ScheduledPost, options: Map<string, TargetOption>): HTMLElement {
    const frag = this.template.content.cloneNode(true) as DocumentFragment;
    const el = frag.querySelector<HTMLElement>(".post")!;
    el.dataset.id = p.id;
    el.classList.toggle("is-expanded", this.expanded.has(p.id));

    const status = el.querySelector<HTMLElement>('[data-role="status"]')!;
    status.textContent = p.status === "done" ? "sent" : p.status;
    status.dataset.status = p.status;

    const posted = p.results.filter((r) => r.state === "posted").length;
    const failed = p.results.filter((r) => r.state === "failed").length;
    const n = p.results.length;
    el.querySelector<HTMLElement>('[data-role="summary"]')!.textContent =
      p.status === "done"
        ? `posted to ${n === 1 ? platformName(p.results[0].target.platform, this.platforms) : `${n} targets`}`
        : p.status === "failed"
          ? `${failed} of ${n} failed`
          : p.status === "posting"
            ? `sending… ${posted} of ${n} done`
            : p.status === "cancelled"
              ? `${n} target${n === 1 ? "" : "s"}, not sent`
              : `${n} target${n === 1 ? "" : "s"}`;

    const time = el.querySelector<HTMLTimeElement>('[data-role="time"]')!;
    const when = new Date(p.scheduledAt);
    time.dateTime = when.toISOString();
    time.title = when.toLocaleString();
    time.textContent = p.status === "pending" ? `scheduled for ${fmtWhen(when)}` : fmtWhen(when);

    el.querySelector<HTMLElement>('[data-role="text"]')!.textContent = p.text || "(no text)";

    const mediaEl = el.querySelector<HTMLElement>('[data-role="media"]')!;
    mediaEl.replaceChildren(
      ...(p.media ?? []).map((m) => {
        const li = document.createElement("li");
        li.textContent = `📎 ${m.name} · ${kindLabel(m.kind)} · ${fmtBytes(m.size)}`;
        return li;
      }),
    );
    if (p.mediaPruned && p.media?.length) {
      const li = document.createElement("li");
      li.textContent = "files removed after 30 days";
      mediaEl.append(li);
    }

    const targets = el.querySelector<HTMLElement>('[data-role="targets"]')!;
    targets.replaceChildren(...p.results.map((r, i) => this.renderTarget(p.id, i, r, options.get(targetKey(r.target)))));

    el.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.hidden = p.status !== "pending";
    el.querySelector<HTMLButtonElement>('[data-action="edit"]')!.hidden = p.status !== "pending";
    el.querySelector<HTMLButtonElement>('[data-action="retry"]')!.hidden = p.status !== "failed" && p.status !== "cancelled";
    el.querySelector<HTMLButtonElement>('[data-action="delete"]')!.hidden =
      p.status === "posting" || p.results.some((r) => r.removal?.state === "queued" || r.removal?.state === "deleting");
    el.querySelector<HTMLButtonElement>('[data-action="remove"]')!.hidden = !p.results.some(removable);
    el.querySelector<HTMLButtonElement>('[data-action="again"]')!.hidden = p.status === "posting" || p.status === "pending";
    return el;
  }

  /** One row per target: where it went, how it went, when, and why not. */
  private renderTarget(postId: string, index: number, r: TargetResult, option: TargetOption | undefined): HTMLElement {
    const li = document.createElement("li");
    li.className = "target-row";
    li.dataset.state = r.state;
    li.dataset.target = targetKey(r.target);
    li.dataset.index = String(index);
    if (r.removal) li.dataset.removal = r.removal.state;
    const info = this.platforms.get(r.target.platform);
    li.style.setProperty("--accent", info?.accent ?? "var(--text-muted)");

    const name = document.createElement("span");
    name.className = "target-row__name";
    name.textContent = platformName(r.target.platform, this.platforms);
    if (removable(r)) {
      const pick = document.createElement("label");
      pick.className = "target-row__pick";
      pick.title = "Tick to delete from the site";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.dataset.pick = `${postId}#${index}`;
      box.checked = this.picked.has(box.dataset.pick);
      pick.append(box);
      name.prepend(pick);
    }

    const meta = document.createElement("span");
    meta.className = "target-row__meta";
    // The column the post went through; gone from the deck → say so, a
    // retry would need it back (same platform, logged in again).
    meta.textContent = option ? option.meta : "column removed";

    const state = document.createElement("span");
    state.className = "target-row__state";
    state.textContent = { pending: "queued", posting: "posting…", posted: "✓ posted", failed: r.uncertain ? "? unconfirmed" : "✕ failed" }[r.state];
    if (r.removal) {
      state.textContent = {
        queued: "🗑 queued",
        deleting: "deleting…",
        deleted: "🗑 deleted",
        failed: r.removal.uncertain ? "? delete unconfirmed" : "✕ delete failed",
      }[r.removal.state];
    }

    const when = document.createElement("time");
    when.className = "target-row__when";
    if (r.finishedAt) {
      const d = new Date(r.finishedAt);
      when.dateTime = d.toISOString();
      when.title = d.toLocaleString();
      when.textContent = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }

    // The post itself when its address was caught; else the column it
    // posted through, where the post is at the top.
    const links = document.createElement("span");
    links.className = "target-row__links";
    if (r.url && r.removal?.state !== "deleted") {
      const view = document.createElement("button");
      view.type = "button";
      view.className = "btn target-row__open";
      view.dataset.action = "view";
      view.textContent = "view ↗";
      view.title = r.url;
      links.append(view);
    }
    const open = document.createElement("button");
    open.type = "button";
    open.className = "btn target-row__open";
    open.dataset.action = "open";
    open.textContent = "open column";
    open.title = option ? `Scroll to the ${name.textContent} column` : "That column is no longer on the deck";
    open.disabled = !option;

    links.append(open);
    li.append(name, meta, state, when, links);

    if (r.text) {
      const own = document.createElement("span");
      own.className = "target-row__text";
      own.textContent = r.text;
      li.append(own);
    }
    // The poster's "posted at hh:mm" duplicates the time; only what adds
    // something is shown: the failure reason, or that a scheduled post went
    // out late.
    if (r.removal?.state === "failed") {
      const note = document.createElement("span");
      note.className = "target-row__msg";
      note.textContent = r.removal.uncertain
        ? `Delete was confirmed but the site did not show it gone (${r.removal.message}). Check with “view ↗” before trying again.`
        : `Delete failed: ${r.removal.message}`;
      li.append(note);
    } else if (r.removal?.state === "deleted" && /already gone/.test(r.removal.message)) {
      const note = document.createElement("span");
      note.className = "target-row__msg";
      note.textContent = "was already gone from the site";
      li.append(note);
    }
    if (r.state === "failed" && r.uncertain) {
      const note = document.createElement("span");
      note.className = "target-row__note";
      note.textContent = `Post was pressed but the site did not confirm (${r.message}). It may be there — check the column before retrying.`;
      li.append(note);
    } else {
      const text = r.state === "failed" ? r.message : /\(sent late\)/.test(r.message) ? "sent late — SweetDeck was not running at the scheduled time" : "";
      if (text) {
        const msg = document.createElement("span");
        msg.className = "target-row__msg";
        msg.textContent = text;
        li.append(msg);
      }
    }
    return li;
  }
}

/**
 * Can go to "Delete from sites": posted, its address known, a site with a
 * delete recipe, and not deleted or being deleted. A failed delete may be
 * tried again. Mirrors `TargetResult::removal_blocker` in posts.rs.
 */
function removable(r: TargetResult): boolean {
  return (
    r.state === "posted" &&
    !!r.url &&
    r.target.platform !== "tiktok" &&
    (!r.removal || r.removal.state === "failed")
  );
}

function platformName(id: string, platforms: Map<string, PlatformInfo>): string {
  return platforms.get(id)?.name ?? id;
}

/** "today 11:29 PM", "yesterday 8:40 PM", "Oct 3, 8:40 PM", "Oct 3, 2025" for older. */
function fmtWhen(d: Date): string {
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, now)) return `today ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return `yesterday ${time}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (sameDay(d, tomorrow)) return `tomorrow ${time}`;
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
  }
  return d.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
}

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
