/**
 * "Remove column?" confirmation.
 *
 * A column is expensive to recreate (it is a login in its own cookie jar), so
 * the ✕ in its header asks first. Same modal mechanics as the Add dialog:
 * native column webviews paint above the shell, so every column is hidden
 * while the dialog is open and shown again when it closes. Cancel has focus
 * when it opens, so Enter or Esc keeps the column.
 */
import { api, type ColumnConfig } from "./api";

export class RemoveColumnDialog {
  private readonly dialog = document.getElementById("remove-dialog") as HTMLDialogElement;
  private readonly title = document.getElementById("remove-title") as HTMLElement;
  private readonly body = document.getElementById("remove-body") as HTMLElement;
  private readonly cancelBtn = document.getElementById("remove-cancel") as HTMLButtonElement;
  private readonly confirmBtn = document.getElementById("remove-confirm") as HTMLButtonElement;

  constructor() {
    this.cancelBtn.addEventListener("click", () => this.dialog.close("cancel"));
    this.confirmBtn.addEventListener("click", () => this.dialog.close("remove"));
    this.dialog.addEventListener("close", () => void api.setColumnsVisible(true));
  }

  /** Resolves `true` when the user chose to remove the column. */
  async ask(col: ColumnConfig, platformName: string): Promise<boolean> {
    if (this.dialog.open) return false;
    const name = col.title === platformName ? platformName : `${col.title} (${platformName})`;
    this.title.textContent = `Remove the ${name} column?`;
    this.body.textContent =
      "Its login is kept in this column only, so you would have to add the column again and sign in from scratch.";
    await api.setColumnsVisible(false);
    this.dialog.returnValue = "cancel";
    this.dialog.showModal();
    this.cancelBtn.focus();
    await new Promise<void>((resolve) => this.dialog.addEventListener("close", () => resolve(), { once: true }));
    return this.dialog.returnValue === "remove";
  }
}
