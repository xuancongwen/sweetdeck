/**
 * Typed bridge to the Rust side.
 *
 * Only the shell webview (label "shell") is granted IPC. The column webviews
 * load remote origins and have no capability entry, so Tauri refuses any
 * `invoke` coming from them — the sites can never reach these commands.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Platform = "x" | "threads" | "bluesky" | "mastodon";
export type UserAgentKind = "desktop" | "mobile";

export interface ColumnConfig {
  id: string;
  platform: Platform;
  /** Start / "home" URL for the column. */
  url: string;
  title: string;
  /** Cookie-jar name. "default" shares the app-wide store. */
  profile: string;
  userAgent: UserAgentKind;
  /** Whether the site's own nav bars are shown inside the column. */
  navVisible: boolean;
}

export interface Deck {
  version: number;
  columnWidth: number;
  columns: ColumnConfig[];
}

export interface PlatformInfo {
  id: Platform;
  name: string;
  defaultUrl: string;
  hosts: string[];
  /** true when the user must supply an instance URL (Mastodon). */
  needsInstance: boolean;
  accent: string;
}

export interface ColumnBounds {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

export interface NewColumn {
  platform: Platform;
  url?: string;
  profile?: string;
  userAgent?: UserAgentKind;
}

export type ColumnAction =
  | { type: "reload" }
  | { type: "home" }
  | { type: "back" }
  | { type: "devtools" }
  | { type: "set_nav"; visible: boolean };

export interface PageLoadEvent {
  id: string;
  url: string;
  state: "started" | "finished";
}

export const api = {
  getDeck: () => invoke<Deck>("get_deck"),
  listPlatforms: () => invoke<PlatformInfo[]>("list_platforms"),
  addColumn: (req: NewColumn) => invoke<ColumnConfig>("add_column", { req }),
  removeColumn: (id: string) => invoke<void>("remove_column", { id }),
  reorderColumns: (ids: string[]) => invoke<void>("reorder_columns", { ids }),
  setColumnBounds: (bounds: ColumnBounds[]) => invoke<void>("set_column_bounds", { bounds }),
  setColumnsVisible: (visible: boolean) => invoke<void>("set_columns_visible", { visible }),
  columnAction: (id: string, action: ColumnAction) => invoke<void>("column_action", { id, action }),
  setColumnWidth: (width: number) => invoke<void>("set_column_width", { width }),

  onPageLoad: (handler: (e: PageLoadEvent) => void): Promise<UnlistenFn> =>
    listen<PageLoadEvent>("deck://page-load", (ev) => handler(ev.payload)),
};
