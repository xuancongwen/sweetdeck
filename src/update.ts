/**
 * In-app updates: the banner under the top bar and the version button.
 *
 * Rust owns the state (`update.rs`: a check shortly after launch and every
 * few hours, download, signature check, install, relaunch) and pushes
 * `deck://update` events; this class renders them and routes the buttons.
 * The banner is not a modal: the columns stay visible and the deck shrinks
 * under it (the layout engine observes the deck's size).
 *
 * Automatic checks only ever surface a newer version. "Up to date", a debug
 * build and failed checks show only after the user asked (version button or,
 * on macOS, the app menu).
 */
import { api, type UpdateStatus } from "./api";

const UP_TO_DATE_HIDE_MS = 6000;

export class UpdateBanner {
  private readonly bar = document.getElementById("updatebar") as HTMLElement;
  private readonly text = document.getElementById("updatebar-text") as HTMLElement;
  private readonly progress = document.getElementById("updatebar-progress") as HTMLProgressElement;
  private readonly notes = document.getElementById("updatebar-notes") as HTMLDetailsElement;
  private readonly notesBody = document.getElementById("updatebar-notes-body") as HTMLElement;
  private readonly installBtn = document.getElementById("updatebar-install") as HTMLButtonElement;
  private readonly laterBtn = document.getElementById("updatebar-later") as HTMLButtonElement;
  private readonly skipBtn = document.getElementById("updatebar-skip") as HTMLButtonElement;
  private readonly downloadBtn = document.getElementById("updatebar-download") as HTMLButtonElement;
  private readonly closeBtn = document.getElementById("updatebar-close") as HTMLButtonElement;
  private readonly versionBtn = document.getElementById("app-version") as HTMLButtonElement;
  private status: UpdateStatus | null = null;
  /** Version dismissed with "Later": no banner for it again this launch. */
  private later: string | null = null;
  /** The transient result (up to date, error) the user closed. */
  private closed: string | null = null;
  /** Release notes are collapsed again for each new version. */
  private notesFor: string | null = null;
  private hideTimer: number | undefined;

  constructor() {
    this.versionBtn.addEventListener("click", () => void this.onVersionClick());
    this.installBtn.addEventListener("click", () => {
      this.installBtn.disabled = true;
      void api.installUpdate().catch((err) => this.showError(String(err)));
    });
    this.laterBtn.addEventListener("click", () => {
      this.later = this.status?.version ?? null;
      this.hide();
    });
    this.skipBtn.addEventListener("click", () => {
      const version = this.status?.version;
      if (!version) return;
      void api
        .skipUpdate(version)
        .then(() => this.hide())
        .catch((err) => this.showError(String(err)));
    });
    this.downloadBtn.addEventListener("click", () => void api.openReleases().catch((err) => this.showError(String(err))));
    this.closeBtn.addEventListener("click", () => {
      this.closed = key(this.status);
      this.hide();
    });
  }

  async load(): Promise<void> {
    this.render(await api.getUpdate());
    await api.onUpdate((s) => this.render(s));
  }

  private async onVersionClick(): Promise<void> {
    const s = this.status;
    if (!s) return;
    if (s.phase === "available") {
      // Re-open a banner dismissed with "Later" (or a skipped version).
      this.later = null;
      this.closed = null;
      this.render({ ...s, manual: true });
      return;
    }
    if (s.phase === "checking" || s.phase === "downloading" || s.phase === "installing") return;
    this.closed = null;
    try {
      this.render(await api.checkUpdate());
    } catch (err) {
      this.showError(String(err));
    }
  }

  render(s: UpdateStatus): void {
    this.status = s;
    this.renderVersion(s);
    window.clearTimeout(this.hideTimer);

    const actionable = s.phase === "available" && !(s.skipped && !s.manual) && this.later !== s.version;
    const busy = s.phase === "downloading" || s.phase === "installing";
    const transient = (s.phase === "upToDate" || s.phase === "checking" || s.phase === "disabled") && s.manual;
    const failed = s.phase === "error" && (s.manual || s.version !== null);
    if (!(actionable || busy || transient || failed) || this.closed === key(s)) {
      this.hide();
      return;
    }

    this.bar.hidden = false;
    this.bar.classList.toggle("is-error", s.phase === "error");
    this.bar.classList.toggle("is-quiet", transient);
    this.text.textContent = describe(s);

    // Progress bar: determinate once the server said how big the file is.
    this.progress.hidden = !busy;
    if (busy && s.total) this.progress.value = Math.min(1, s.downloaded / s.total);
    else this.progress.removeAttribute("value");

    // Notes: only for an installable version; collapsed again per version.
    const showNotes = s.phase === "available" && !!s.notes;
    this.notes.hidden = !showNotes;
    if (showNotes) {
      this.notesBody.textContent = s.notes;
      if (this.notesFor !== s.version) {
        this.notes.open = false;
        this.notesFor = s.version;
      }
    }

    const canInstall = s.phase === "available" || (s.phase === "error" && s.version !== null);
    this.installBtn.hidden = !canInstall;
    this.installBtn.disabled = false;
    this.installBtn.textContent = s.phase === "error" ? "Try again" : "Install and relaunch";
    this.laterBtn.hidden = s.phase !== "available";
    this.skipBtn.hidden = s.phase !== "available" || s.skipped;
    this.downloadBtn.hidden = s.phase !== "error";
    this.closeBtn.hidden = s.phase === "available" || busy;

    if (s.phase === "upToDate") {
      this.hideTimer = window.setTimeout(() => this.hide(), UP_TO_DATE_HIDE_MS);
    }
  }

  private renderVersion(s: UpdateStatus): void {
    const b = this.versionBtn;
    b.hidden = false;
    const upgrade = s.phase === "available" && !s.skipped;
    b.textContent = upgrade ? `↑ ${s.version}` : `v${s.currentVersion}`;
    b.classList.toggle("is-update", upgrade);
    b.classList.toggle("is-busy", s.phase === "checking" || s.phase === "downloading" || s.phase === "installing");
    b.title = upgrade
      ? `SweetDeck ${s.version} is available. Click to install it.`
      : s.phase === "checking"
        ? "Checking for updates…"
        : s.phase === "disabled"
          ? `SweetDeck ${s.currentVersion}. Debug builds do not update themselves.`
          : `SweetDeck ${s.currentVersion}. Click to check for updates${s.checkedAt ? ` (last checked ${ago(s.checkedAt)})` : ""}.`;
  }

  private showError(message: string): void {
    const base = this.status ?? {
      phase: "idle" as const,
      currentVersion: "",
      version: null,
      notes: null,
      date: null,
      downloaded: 0,
      total: null,
      message: "",
      checkedAt: null,
      manual: true,
      skipped: false,
      releasesUrl: "",
    };
    this.closed = null;
    this.render({ ...base, phase: "error", message, manual: true });
  }

  private hide(): void {
    window.clearTimeout(this.hideTimer);
    this.bar.hidden = true;
  }
}

function describe(s: UpdateStatus): string {
  switch (s.phase) {
    case "checking":
      return "Checking for updates…";
    case "available": {
      const released = s.date ? ` (released ${new Date(s.date).toLocaleDateString()})` : "";
      const skipped = s.skipped ? " You skipped this version earlier." : "";
      return `SweetDeck ${s.version} is available${released}. You have ${s.currentVersion}.${skipped}`;
    }
    case "downloading":
      return `Downloading SweetDeck ${s.version}… ${bytes(s.downloaded)}${s.total ? ` of ${bytes(s.total)}` : ""}`;
    case "installing":
      return `Installing SweetDeck ${s.version}… it relaunches in a moment.`;
    case "upToDate":
      return `SweetDeck ${s.currentVersion} is up to date.`;
    case "error":
      return s.version ? `SweetDeck ${s.version} could not be installed. ${s.message}` : s.message || "The update check failed.";
    case "disabled":
      return s.message;
    default:
      return "";
  }
}

/** Identifies one check's outcome, so closing it does not hide the next one. */
function key(s: UpdateStatus | null): string | null {
  return s ? `${s.phase}|${s.checkedAt ?? ""}|${s.version ?? ""}|${s.message}` : null;
}

function bytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function ago(ms: number): string {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}
