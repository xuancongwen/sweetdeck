/**
 * SweetDeck Pro: license status and the dialog that enters, checks and
 * removes a Polar license key.
 *
 * Pro gates crossposting (Compose, scheduling, re-posting, retries and target
 * checks); columns are free. The backend decides (`get_license`, pushed
 * updates on `deck://license`); this class only renders the status and
 * routes the buttons. Like every modal here, the native column webviews are
 * hidden while the dialog is open.
 */
import { api, type LicenseStatus } from "./api";

/** Shown at the top of the dialog when a Pro feature opened it. */
export const PRO_REASON = "Posting to more than one column at once and scheduling are part of SweetDeck Pro.";

const FREE: LicenseStatus = {
  pro: false,
  state: "unlicensed",
  displayKey: null,
  email: null,
  activatedAt: null,
  validatedAt: null,
  expiresAt: null,
  graceDaysLeft: null,
  message: "",
  checkoutUrl: null,
  configured: false,
};

export class LicenseDialog {
  private readonly dialog = document.getElementById("license-dialog") as HTMLDialogElement;
  private readonly form = document.getElementById("license-form") as HTMLFormElement;
  private readonly reason = document.getElementById("license-reason") as HTMLElement;
  private readonly badge = document.querySelector<HTMLElement>("#license-status [data-role=badge]")!;
  private readonly headline = document.querySelector<HTMLElement>("#license-status [data-role=headline]")!;
  private readonly detail = document.querySelector<HTMLElement>("#license-status [data-role=detail]")!;
  private readonly entry = document.getElementById("license-entry") as HTMLElement;
  private readonly keyInput = document.getElementById("license-key") as HTMLInputElement;
  private readonly error = document.getElementById("license-error") as HTMLElement;
  private readonly buyBtn = document.getElementById("license-buy") as HTMLButtonElement;
  private readonly refreshBtn = document.getElementById("license-refresh") as HTMLButtonElement;
  private readonly deactivateBtn = document.getElementById("license-deactivate") as HTMLButtonElement;
  private readonly activateBtn = document.getElementById("license-activate") as HTMLButtonElement;
  private readonly closeBtn = document.getElementById("license-close") as HTMLButtonElement;
  private readonly topBtn = document.getElementById("open-license") as HTMLButtonElement;
  private status: LicenseStatus = FREE;
  private busy = false;

  constructor() {
    this.topBtn.addEventListener("click", () => void this.open());
    this.closeBtn.addEventListener("click", () => this.dialog.close());
    // Opened over Compose, closing must not reveal the columns under it.
    this.dialog.addEventListener("close", () => {
      if (!document.querySelector("dialog[open]")) void api.setColumnsVisible(true);
    });
    this.form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.activate();
    });
    this.buyBtn.addEventListener("click", () => void api.openCheckout().catch((err) => this.fail(String(err))));
    this.refreshBtn.addEventListener("click", () => void this.run(() => api.refreshLicense()));
    this.deactivateBtn.addEventListener("click", () => void this.run(() => api.deactivateLicense()));
  }

  get pro(): boolean {
    return this.status.pro;
  }

  async load(): Promise<void> {
    this.render(await api.getLicense());
  }

  /** Opens the dialog; `reason` explains which Pro feature brought the user here. */
  async open(reason?: string): Promise<void> {
    if (this.dialog.open) return;
    this.reason.textContent = reason ?? "";
    this.reason.hidden = !reason;
    this.fail("");
    await api.setColumnsVisible(false);
    this.dialog.showModal();
    (this.entry.hidden ? this.closeBtn : this.keyInput).focus();
  }

  render(s: LicenseStatus): void {
    this.status = s;
    const hasKey = s.state !== "unlicensed" && s.state !== "dev";
    const paid = s.pro && s.state !== "dev";

    this.topBtn.textContent = s.pro ? "★ Pro" : "★ Upgrade";
    this.topBtn.classList.toggle("is-active", s.pro);
    this.topBtn.classList.toggle("is-failed", s.state === "invalid" || s.state === "lapsed");
    this.topBtn.title = s.pro
      ? "SweetDeck Pro is active. Click for license details."
      : "Unlock posting to several columns at once and scheduling. Click to enter or buy a license key.";

    const d = describe(s);
    this.badge.textContent = d.badge;
    this.badge.className = `license__badge ${d.badgeClass}`.trim();
    this.headline.textContent = d.headline;
    this.detail.textContent = d.detail;

    this.entry.hidden = paid;
    this.activateBtn.hidden = paid;
    this.refreshBtn.hidden = !hasKey;
    this.deactivateBtn.hidden = !hasKey;
    this.buyBtn.hidden = paid || !s.checkoutUrl;
    this.activateBtn.disabled = !s.configured;
  }

  private async activate(): Promise<void> {
    const key = this.keyInput.value.trim();
    if (!key) return void this.keyInput.focus();
    await this.run(() => api.activateLicense(key));
    if (this.status.pro) this.keyInput.value = "";
  }

  private async run(op: () => Promise<LicenseStatus>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.fail("");
    const buttons = [this.activateBtn, this.refreshBtn, this.deactivateBtn];
    for (const b of buttons) b.disabled = true;
    this.dialog.classList.add("is-busy");
    try {
      this.render(await op());
    } catch (err) {
      this.fail(String(err));
    } finally {
      this.busy = false;
      this.dialog.classList.remove("is-busy");
      for (const b of buttons) b.disabled = false;
      this.activateBtn.disabled = !this.status.configured;
    }
  }

  private fail(message: string): void {
    this.error.textContent = message;
    this.error.hidden = !message;
  }
}

interface Description {
  badge: string;
  badgeClass: string;
  headline: string;
  detail: string;
}

function describe(s: LicenseStatus): Description {
  const expires = s.expiresAt ? ` · expires ${new Date(s.expiresAt).toLocaleDateString()}` : "";
  const key = s.displayKey ? `Key ${s.displayKey}` : "Key on file";
  switch (s.state) {
    case "active":
      return {
        badge: "Pro",
        badgeClass: "is-pro",
        headline: s.email ? `Licensed to ${s.email}` : "Licensed",
        detail: `${key} · checked ${ago(s.validatedAt)}${expires}`,
      };
    case "offline":
      return {
        badge: "Pro",
        badgeClass: "is-pro",
        headline: "Licensed · Polar unreachable",
        detail: `${s.message} Pro keeps working for ${s.graceDaysLeft ?? 0} more ${s.graceDaysLeft === 1 ? "day" : "days"} without a successful check.`,
      };
    case "lapsed":
      return {
        badge: "Free",
        badgeClass: "is-bad",
        headline: "License check overdue",
        detail: `${s.message} Polar has not confirmed the key for 14 days, so Pro is paused. Re-check once you are online.`,
      };
    case "invalid":
      return {
        badge: "Free",
        badgeClass: "is-bad",
        headline: "License no longer valid",
        detail: s.message || "Polar rejected the key.",
      };
    case "dev":
      return {
        badge: "Pro · dev",
        badgeClass: "is-pro",
        headline: "Development build",
        detail: "Debug builds run as Pro without a key (SWEETDECK_LICENSE=free tries the free tier). Enter a key to exercise the real flow.",
      };
    default:
      return {
        badge: "Free",
        badgeClass: "",
        headline: "No license on this computer",
        detail: s.configured
          ? s.message || "Enter your key below, or buy one."
          : "This build cannot check keys: it was built without a Polar organization id (see docs/LICENSING.md).",
      };
  }
}

function ago(ms: number | null): string {
  if (!ms) return "never";
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}
