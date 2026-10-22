/**
 * "Add column" dialog.
 *
 * Only two choices: the platform and how it renders. The column starts at the
 * platform's home page and gets its own cookie jar, so adding a second column
 * of the same platform is how you sign into a second account.
 *
 * Native child webviews always paint above the shell, so an HTML modal cannot
 * visually cover them. We therefore hide every column webview while the dialog
 * is open and show them again when it closes.
 */
import { api, type NewColumn, type Platform, type PlatformInfo, type UserAgentKind } from "./api";

export class AddColumnDialog {
  private readonly dialog = document.getElementById("add-dialog") as HTMLDialogElement;
  private readonly form = document.getElementById("add-form") as HTMLFormElement;
  private readonly list = document.getElementById("platform-list") as HTMLElement;
  private readonly uaSelect = document.getElementById("ua-select") as HTMLSelectElement;
  private readonly submitBtn = document.getElementById("add-submit") as HTMLButtonElement;
  private platforms: PlatformInfo[] = [];
  private selected: Platform = "x";

  constructor(private readonly onSubmit: (req: NewColumn) => Promise<void>) {
    document.getElementById("add-cancel")!.addEventListener("click", () => this.dialog.close());
    this.form.addEventListener("submit", (e) => void this.submit(e));
    this.dialog.addEventListener("close", () => void this.restoreColumns());
    this.list.addEventListener("change", (e) => {
      const input = e.target as HTMLInputElement;
      if (input.name === "platform") this.select(input.value as Platform);
    });
  }

  setPlatforms(platforms: PlatformInfo[]): void {
    this.platforms = platforms;
    this.list.replaceChildren(
      ...platforms.map((p, i) => {
        const label = document.createElement("label");
        label.className = "platform";
        label.style.setProperty("--accent", p.accent);
        label.innerHTML = `
          <input type="radio" name="platform" value="${p.id}" ${i === 0 ? "checked" : ""} />
          <span class="platform__name">${p.name}</span>
          <span class="platform__host">${p.hosts[0] ?? ""}</span>`;
        return label;
      }),
    );
    this.select(platforms[0]?.id ?? "x");
  }

  async open(): Promise<void> {
    await api.setColumnsVisible(false);
    this.form.reset();
    this.select(this.selected);
    this.dialog.showModal();
    this.submitBtn.focus();
  }

  private select(id: Platform): void {
    const info = this.platforms.find((p) => p.id === id);
    if (!info) return;
    this.selected = id;
    this.uaSelect.value = info.defaultUserAgent;
    for (const radio of this.list.querySelectorAll<HTMLInputElement>('input[name="platform"]')) {
      radio.checked = radio.value === id;
      radio.toggleAttribute("checked", radio.value === id); // survives form.reset()
    }
  }

  private async submit(e: Event): Promise<void> {
    e.preventDefault();
    const req: NewColumn = {
      platform: this.selected,
      userAgent: this.uaSelect.value as UserAgentKind,
    };
    this.submitBtn.disabled = true;
    try {
      await this.onSubmit(req);
      this.dialog.close();
    } catch (err) {
      alert(`Could not add column:\n${String(err)}`);
    } finally {
      this.submitBtn.disabled = false;
    }
  }

  private async restoreColumns(): Promise<void> {
    await api.setColumnsVisible(true);
  }
}
