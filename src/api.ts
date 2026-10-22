/**
 * Typed bridge to the Rust side.
 *
 * Only the shell webview (label "shell") is granted IPC. The column webviews
 * load remote origins and have no capability entry, so Tauri refuses any
 * `invoke` coming from them — the sites can never reach these commands.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";

export type Platform = "x" | "threads" | "facebook" | "linkedin";
export type UserAgentKind = "desktop" | "mobile";

export interface ColumnConfig {
  id: string;
  platform: Platform;
  /** Start / "home" URL for the column. */
  url: string;
  title: string;
  /**
   * Cookie-jar name. New columns get their own jar (the column id); columns
   * from older decks may still share the app-wide "default" store.
   */
  profile: string;
  /** "mobile" by default: columns show the site's mobile web version. */
  userAgent: UserAgentKind;
  /** Whether the site's own nav bars are shown inside the column. */
  navVisible: boolean;
}

export interface Deck {
  version: number;
  columnWidth: number;
  /** Global ad / tracker blocking in every column. */
  adblock: boolean;
  columns: ColumnConfig[];
}

/** Compile state of the bundled filter lists (independent of `enabled`). */
export type AdblockCompileState = "idle" | "compiling" | "ready" | "failed";

export interface AdblockStatus {
  enabled: boolean;
  state: AdblockCompileState;
  /** Content-blocker rules in the compiled list; 0 until ready. */
  rules: number;
  /** Names of the bundled lists, e.g. ["EasyList", "EasyPrivacy"]. */
  lists: string[];
  message?: string;
}

export interface PlatformInfo {
  id: Platform;
  name: string;
  defaultUrl: string;
  hosts: string[];
  accent: string;
  charLimit: number;
  /** false → the poster has no recipe for this platform yet; it is column-only. */
  crosspost: boolean;
  media: MediaLimits;
}

/** What a platform's composer accepts as attachments (see `media::check`). */
export interface MediaLimits {
  /** Attachments per post; 0 → none. */
  maxItems: number;
  imageBytes: number;
  /** 0 → the site takes no GIF uploads. */
  gifBytes: number;
  /** 0 → no video. */
  videoBytes: number;
  /** false → a GIF or video must be the only attachment. */
  mixed: boolean;
}

export type MediaKind = "image" | "gif" | "video";

/** A file copied into SweetDeck's media directory, ready to be attached. */
export interface MediaAttachment {
  id: string;
  /** The user's file name. */
  name: string;
  mime: string;
  kind: MediaKind;
  size: number;
  /** File name inside the media directory. */
  file: string;
}

/** Largest single file SweetDeck attaches (mirrors `media::MAX_FILE_BYTES`). */
export const MAX_MEDIA_BYTES = 512 * 1024 * 1024;
/** MIME types every supported composer takes; the file picker's `accept`. */
export const MEDIA_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4", "video/quicktime"];

export interface ColumnBounds {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

/** The shell's layout viewport; lets Rust translate DOM coords to native ones. */
export interface ShellViewport {
  height: number;
}

export interface NewColumn {
  platform: Platform;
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

// ---- crossposting / scheduling ------------------------------------------

export interface PostTarget {
  platform: Platform;
  profile: string;
  userAgent: UserAgentKind;
}

export type TargetState = "pending" | "posting" | "posted" | "failed";
export type PostStatus = "pending" | "posting" | "done" | "failed" | "cancelled";

export interface TargetResult {
  target: PostTarget;
  state: TargetState;
  message: string;
  finishedAt: number | null;
}

export interface ScheduledPost {
  id: string;
  text: string;
  /** epoch ms */
  scheduledAt: number;
  createdAt: number;
  status: PostStatus;
  results: TargetResult[];
  media: MediaAttachment[];
}

export interface NewPost {
  text: string;
  targets: PostTarget[];
  /** epoch ms; omit to post now */
  scheduledAt?: number | null;
  /** Previously staged with `stageMedia`. */
  media?: MediaAttachment[];
}

/**
 * Native drag and drop over the shell webview. Files arrive as paths, not
 * File objects; `enter` / `over` / `leave` let the UI show a drop area while
 * something is being dragged across the window.
 */
export type DragDropEvent =
  | { type: "enter" | "over" | "leave" }
  | { type: "drop"; paths: string[] };

export type PostUpdate = ScheduledPost | { id: string; deleted: true };

export const api = {
  getDeck: () => invoke<Deck>("get_deck"),
  listPlatforms: () => invoke<PlatformInfo[]>("list_platforms"),
  addColumn: (req: NewColumn) => invoke<ColumnConfig>("add_column", { req }),
  removeColumn: (id: string) => invoke<void>("remove_column", { id }),
  reorderColumns: (ids: string[]) => invoke<void>("reorder_columns", { ids }),
  setColumnBounds: (bounds: ColumnBounds[], viewport: ShellViewport) =>
    invoke<void>("set_column_bounds", { bounds, viewport }),
  setColumnsVisible: (visible: boolean) => invoke<void>("set_columns_visible", { visible }),
  columnAction: (id: string, action: ColumnAction) => invoke<void>("column_action", { id, action }),
  setColumnWidth: (width: number) => invoke<void>("set_column_width", { width }),
  /** JPEG of the column's current contents; empty on platforms that cannot render one. */
  snapshotColumn: (id: string) => invoke<ArrayBuffer>("snapshot_column", { id }),

  getAdblock: () => invoke<AdblockStatus>("get_adblock"),
  setAdblock: (enabled: boolean) => invoke<AdblockStatus>("set_adblock", { enabled }),
  onAdblock: (handler: (s: AdblockStatus) => void): Promise<UnlistenFn> =>
    listen<AdblockStatus>("deck://adblock", (ev) => handler(ev.payload)),

  onPageLoad: (handler: (e: PageLoadEvent) => void): Promise<UnlistenFn> =>
    listen<PageLoadEvent>("deck://page-load", (ev) => handler(ev.payload)),

  listPosts: () => invoke<ScheduledPost[]>("list_posts"),
  createPost: (req: NewPost) => invoke<ScheduledPost>("create_post", { req }),
  cancelPost: (id: string) => invoke<void>("cancel_post", { id }),
  retryPost: (id: string) => invoke<void>("retry_post", { id }),
  deletePost: (id: string) => invoke<void>("delete_post", { id }),
  onPostUpdate: (handler: (e: PostUpdate) => void): Promise<UnlistenFn> =>
    listen<PostUpdate>("deck://post-update", (ev) => handler(ev.payload)),

  /**
   * Copies a picked file into the media directory. The bytes go as the raw
   * request body (no JSON/base64 detour); the name is percent-encoded because
   * header values are Latin-1 only.
   */
  stageMedia: async (file: File) =>
    invoke<MediaAttachment>("stage_media", new Uint8Array(await file.arrayBuffer()), {
      headers: { "x-sd-name": encodeURIComponent(file.name), "x-sd-type": file.type },
    }),
  /** Copies files by path (drag and drop). One result per path, in order. */
  stageMediaPaths: (paths: string[]) =>
    invoke<Array<{ Ok: MediaAttachment } | { Err: string }>>("stage_media_paths", { paths }),
  /** Deletes staged files no post refers to. */
  discardMedia: (media: MediaAttachment[]) => invoke<void>("discard_media", { media }),
  /** Native drag and drop on the shell webview (Tauri swallows the HTML5 drag events). */
  onDragDrop: (handler: (e: DragDropEvent) => void): Promise<UnlistenFn> =>
    getCurrentWebview().onDragDropEvent((ev) => {
      const p = ev.payload;
      if (p.type === "drop") handler({ type: "drop", paths: p.paths });
      else handler({ type: p.type });
    }),
};
