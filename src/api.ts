/**
 * Typed bridge to the Rust side.
 *
 * Only the shell webview (label "shell") is granted IPC. The column webviews
 * load remote origins and have no capability entry, so Tauri refuses any
 * `invoke` coming from them — the sites can never reach these commands.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Platform = "x" | "threads" | "facebook" | "linkedin" | "instagram" | "tiktok";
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
  /**
   * Which version of the site the column shows. The platform picks the
   * default (desktop where the site re-flows to column width, mobile where
   * only the phone site does); the header button switches it.
   */
  userAgent: UserAgentKind;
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
  /** false where the platform has no content-blocker API (Windows). */
  supported: boolean;
  enabled: boolean;
  state: AdblockCompileState;
  /** Content-blocker rules in the compiled list; 0 until ready. */
  rules: number;
  /** Names of the bundled lists, e.g. ["EasyList", "EasyPrivacy"]. */
  lists: string[];
  message?: string;
}

/** Where the site rules (injections + filter lists) in force came from. */
export type RulesSource = "bundled" | "remote";

export interface RulesStatus {
  version: number;
  bundledVersion: number;
  source: RulesSource;
  /** The bundle's generation stamp; "built in" for the compiled-in copy. */
  generated: string;
  /** Update URL; empty when updates are off. */
  url: string;
  /** Unix seconds of the last completed check, whatever its outcome. */
  checkedAt: number | null;
  error?: string;
  /** Live columns built with an older rule set; they pick the current one up on reload. */
  staleColumns: number;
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
  /** What the "Add column" dialog preselects. */
  defaultUserAgent: UserAgentKind;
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
  /** true → the site has no text-only posts (Instagram, TikTok). */
  required: boolean;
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
  | { type: "set_user_agent"; kind: UserAgentKind };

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
  /** Failed after Post was pressed: the post may be out. Ask before retrying. */
  uncertain: boolean;
  /** This target's own text, when it differs from the post's. */
  text?: string | null;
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
  /** The attachment files were deleted (30 days after sending); names remain. */
  mediaPruned: boolean;
}

export interface NewPost {
  text: string;
  targets: PostTarget[];
  /** epoch ms; omit to post now */
  scheduledAt?: number | null;
  /** Previously staged with `stageMedia`. */
  media?: MediaAttachment[];
  /** Per-target text, keyed `platform|profile`; others use `text`. */
  variants?: Record<string, string>;
}

/** Progress / outcome of a dry run against one target (`checkTargets`). */
export interface TargetCheck {
  target: PostTarget;
  state: "checking" | "ok" | "failed";
  message: string;
}


export type PostUpdate = ScheduledPost | { id: string; deleted: true };

// ---- Pro license -----------------------------------------------------------

export type LicenseKind = "unlicensed" | "active" | "offline" | "lapsed" | "invalid" | "dev";

/** Computed by Rust (`license.rs`); the shell only renders it. */
export interface LicenseStatus {
  pro: boolean;
  state: LicenseKind;
  /** Masked key, e.g. "****-E304DA". */
  displayKey: string | null;
  email: string | null;
  /** epoch ms */
  activatedAt: number | null;
  /** epoch ms of the last successful check */
  validatedAt: number | null;
  /** RFC 3339; null = perpetual */
  expiresAt: string | null;
  /** Days left while `offline`. */
  graceDaysLeft: number | null;
  /** The last error, or empty. */
  message: string;
  checkoutUrl: string | null;
  /** false → the build has no Polar organization id. */
  configured: boolean;
}

// ---- in-app updates ---------------------------------------------------------

export type UpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "installing"
  | "upToDate"
  | "error"
  | "disabled";

/** Computed by Rust (`update.rs`); the shell only renders it. */
export interface UpdateStatus {
  phase: UpdatePhase;
  currentVersion: string;
  /** The newer release, while `available`, `downloading`, `installing` or after a failed install. */
  version: string | null;
  /** Release notes (GitHub release body). */
  notes: string | null;
  /** RFC 3339 */
  date: string | null;
  downloaded: number;
  /** null until the server says how big the artifact is. */
  total: number | null;
  message: string;
  /** epoch ms of the last completed check */
  checkedAt: number | null;
  /** The last check was started by the user, so "up to date" is worth showing. */
  manual: boolean;
  /** `version` was skipped by the user; the banner stays away for automatic checks. */
  skipped: boolean;
  releasesUrl: string;
}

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

  getRules: () => invoke<RulesStatus>("get_rules"),
  /** Checks the update URL now; resolves once the check is done. */
  refreshRules: () => invoke<RulesStatus>("refresh_rules"),
  onRules: (handler: (s: RulesStatus) => void): Promise<UnlistenFn> =>
    listen<RulesStatus>("deck://rules", (ev) => handler(ev.payload)),

  onPageLoad: (handler: (e: PageLoadEvent) => void): Promise<UnlistenFn> =>
    listen<PageLoadEvent>("deck://page-load", (ev) => handler(ev.payload)),

  listPosts: () => invoke<ScheduledPost[]>("list_posts"),
  createPost: (req: NewPost) => invoke<ScheduledPost>("create_post", { req }),
  cancelPost: (id: string) => invoke<void>("cancel_post", { id }),
  retryPost: (id: string) => invoke<void>("retry_post", { id }),
  deletePost: (id: string) => invoke<void>("delete_post", { id }),
  onPostUpdate: (handler: (e: PostUpdate) => void): Promise<UnlistenFn> =>
    listen<PostUpdate>("deck://post-update", (ev) => handler(ev.payload)),
  /** Removes sent and cancelled posts (tombstones arrive via `onPostUpdate`). */
  clearHistory: () => invoke<number>("clear_history"),
  /** Dry run: reaches each target's composer without posting. Slow; see `onTargetCheck`. */
  checkTargets: (targets: PostTarget[]) => invoke<TargetCheck[]>("check_targets", { targets }),
  onTargetCheck: (handler: (c: TargetCheck) => void): Promise<UnlistenFn> =>
    listen<TargetCheck>("deck://target-check", (ev) => handler(ev.payload)),
  /** Fresh staged copies of an earlier post's attachments. */
  copyMedia: (media: MediaAttachment[]) => invoke<MediaAttachment[]>("copy_media", { media }),

  /**
   * Copies a picked file into the media directory. The bytes go as the raw
   * request body (no JSON/base64 detour); the name is percent-encoded because
   * header values are Latin-1 only.
   */
  stageMedia: async (file: File) =>
    invoke<MediaAttachment>("stage_media", new Uint8Array(await file.arrayBuffer()), {
      headers: { "x-sd-name": encodeURIComponent(file.name), "x-sd-type": file.type },
    }),
  /** Deletes staged files no post refers to. */
  discardMedia: (media: MediaAttachment[]) => invoke<void>("discard_media", { media }),

  getLicense: () => invoke<LicenseStatus>("get_license"),
  /** Activates the key for this computer (a network round trip). */
  activateLicense: (key: string) => invoke<LicenseStatus>("activate_license", { key }),
  refreshLicense: () => invoke<LicenseStatus>("refresh_license"),
  /** Releases this computer's activation and forgets the key. */
  deactivateLicense: () => invoke<LicenseStatus>("deactivate_license"),
  /** Opens the Polar checkout in the default browser. */
  openCheckout: () => invoke<void>("open_checkout"),
  onLicense: (handler: (s: LicenseStatus) => void): Promise<UnlistenFn> =>
    listen<LicenseStatus>("deck://license", (ev) => handler(ev.payload)),

  getUpdate: () => invoke<UpdateStatus>("get_update"),
  /** A user-initiated check; the outcome arrives in the status (and on `onUpdate`). */
  checkUpdate: () => invoke<UpdateStatus>("check_update"),
  /** Downloads, verifies and installs the available update, then relaunches. */
  installUpdate: () => invoke<UpdateStatus>("install_update"),
  skipUpdate: (version: string) => invoke<UpdateStatus>("skip_update", { version }),
  /** Opens the releases page in the default browser. */
  openReleases: () => invoke<void>("open_releases"),
  onUpdate: (handler: (s: UpdateStatus) => void): Promise<UnlistenFn> =>
    listen<UpdateStatus>("deck://update", (ev) => handler(ev.payload)),
};
