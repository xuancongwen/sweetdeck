#!/usr/bin/env node
/**
 * Trackstar MCP server (stdio).
 *
 * Exposes a self-hosted Trackstar instance — a Pivotal-Tracker-style tracker
 * with projects, stories (feature/bug/chore), sections (icebox, backlog,
 * current, done) and a state machine
 * (unstarted → started → finished → delivered → accepted | rejected) — as MCP
 * tools, so an LLM client can query, create, update and close work items.
 *
 * Configuration (environment variables):
 *   TRACKSTAR_API_URL     base URL of the REST API, e.g. https://track.example.com/api/v1
 *   TRACKSTAR_AUTH_TOKEN  bearer token / API key
 *   TRACKSTAR_AUTH_HEADER optional, default "Authorization"
 *   TRACKSTAR_AUTH_SCHEME optional, default "Bearer" ("" to send the raw token)
 *   TRACKSTAR_PROJECT     optional default project id/slug
 *
 * If the variables are missing, ~/.config/trackstar/env (KEY=VALUE lines) is
 * read as a fallback — handy for GUI clients like Claude Desktop that do not
 * inherit your shell environment.
 *
 * Every endpoint is defined once in `ROUTES` below; adjust those paths if your
 * instance's API differs. All HTTP calls go through `http()`.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ----------------------------------------------------------------- config

function loadFallbackEnv(): void {
  const file = join(homedir(), ".config", "trackstar", "env");
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    const [, key, value] = m;
    if (!process.env[key]) process.env[key] = value.replace(/^["']|["']$/g, "");
  }
}
loadFallbackEnv();

const API_URL = (process.env.TRACKSTAR_API_URL ?? "").replace(/\/+$/, "");
const AUTH_TOKEN = process.env.TRACKSTAR_AUTH_TOKEN ?? "";
const AUTH_HEADER = process.env.TRACKSTAR_AUTH_HEADER ?? "Authorization";
const AUTH_SCHEME = process.env.TRACKSTAR_AUTH_SCHEME ?? "Bearer";
const DEFAULT_PROJECT = process.env.TRACKSTAR_PROJECT ?? "";

if (!API_URL || !AUTH_TOKEN) {
  console.error(
    "trackstar-mcp: TRACKSTAR_API_URL and TRACKSTAR_AUTH_TOKEN must be set (env or ~/.config/trackstar/env)",
  );
  process.exit(2);
}

// ----------------------------------------------------------------- routes

/** Single place to adapt to your instance's URL scheme. */
const ROUTES = {
  projects: () => `/projects`,
  stories: (project: string) => `/projects/${enc(project)}/stories`,
  story: (id: string) => `/stories/${enc(id)}`,
  comments: (id: string) => `/stories/${enc(id)}/comments`,
  move: (id: string) => `/stories/${enc(id)}/move`,
};

const enc = encodeURIComponent;

// ----------------------------------------------------------------- http

class TrackstarError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

async function http<T>(method: string, path: string, body?: unknown, query?: Record<string, string | undefined>): Promise<T> {
  const url = new URL(API_URL + path);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, v);

  const headers: Record<string, string> = { Accept: "application/json" };
  headers[AUTH_HEADER] = AUTH_SCHEME ? `${AUTH_SCHEME} ${AUTH_TOKEN}` : AUTH_TOKEN;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new TrackstarError(`${method} ${url.pathname} → ${res.status}: ${text.slice(0, 500)}`, res.status);
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new TrackstarError(`non-JSON response from ${url.pathname}: ${text.slice(0, 200)}`);
  }
}

// ----------------------------------------------------------------- schemas

const Section = z.enum(["icebox", "backlog", "current", "done"]);
const State = z.enum(["unstarted", "started", "finished", "delivered", "accepted", "rejected"]);
const StoryType = z.enum(["feature", "bug", "chore"]);

const projectArg = z
  .string()
  .optional()
  .describe(`Project id or slug. Defaults to TRACKSTAR_PROJECT${DEFAULT_PROJECT ? ` (${DEFAULT_PROJECT})` : ""}.`);

function project(p?: string): string {
  const v = p || DEFAULT_PROJECT;
  if (!v) throw new TrackstarError("no project given and TRACKSTAR_PROJECT is not set");
  return v;
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text" as const, text: `Trackstar error: ${msg}` }] };
}

// ----------------------------------------------------------------- server

const server = new McpServer({ name: "trackstar", version: "0.1.0" });

server.registerTool(
  "trackstar_list_projects",
  { title: "List projects", description: "List all Trackstar projects visible to the token.", inputSchema: {} },
  async () => {
    try {
      return ok(await http("GET", ROUTES.projects()));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "trackstar_list_stories",
  {
    title: "List / search stories",
    description: "Query stories in a project, optionally filtered by section, state, label or free text.",
    inputSchema: {
      project: projectArg,
      section: Section.optional(),
      state: State.optional(),
      label: z.string().optional(),
      query: z.string().optional().describe("Free-text search over title and description."),
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ project: p, section, state, label, query, limit }) => {
    try {
      return ok(
        await http("GET", ROUTES.stories(project(p)), undefined, {
          section,
          state,
          label,
          q: query,
          limit: limit?.toString(),
        }),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "trackstar_get_story",
  {
    title: "Get story",
    description: "Fetch one story with its comments and activity.",
    inputSchema: { id: z.string().describe("Story id, e.g. 439") },
  },
  async ({ id }) => {
    try {
      return ok(await http("GET", ROUTES.story(id)));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "trackstar_create_story",
  {
    title: "Create story",
    description:
      "Create a story (feature/bug/chore). Reference other stories in the description as [#<id>]. New stories land in the icebox unless `section` is given.",
    inputSchema: {
      project: projectArg,
      title: z.string().min(1),
      description: z.string().optional(),
      type: StoryType.default("feature"),
      estimate: z.number().int().min(0).max(8).optional().describe("Points (features only unless the project estimates bugs/chores)."),
      labels: z.array(z.string()).optional(),
      section: Section.optional(),
      blocked_by: z.array(z.string()).optional().describe("Ids of stories that block this one."),
    },
  },
  async ({ project: p, ...story }) => {
    try {
      return ok(await http("POST", ROUTES.stories(project(p)), story));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "trackstar_update_story",
  {
    title: "Update story",
    description:
      "Change title, description, type, estimate, labels or workflow state. States: unstarted → started → finished → delivered → accepted | rejected.",
    inputSchema: {
      id: z.string(),
      title: z.string().optional(),
      description: z.string().optional(),
      type: StoryType.optional(),
      estimate: z.number().int().min(0).max(8).optional(),
      labels: z.array(z.string()).optional(),
      state: State.optional(),
    },
  },
  async ({ id, ...patch }) => {
    try {
      return ok(await http("PATCH", ROUTES.story(id), patch));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "trackstar_move_story",
  {
    title: "Move story",
    description: "Move a story to a section and/or position it before/after a neighbour (omit both neighbours for the top).",
    inputSchema: {
      id: z.string(),
      section: Section,
      prev_id: z.string().optional().describe("Place after this story."),
      next_id: z.string().optional().describe("Place before this story."),
    },
  },
  async ({ id, ...move }) => {
    try {
      return ok(await http("POST", ROUTES.move(id), move));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "trackstar_close_story",
  {
    title: "Close story",
    description:
      "Mark a story finished, delivered or accepted (default: accepted) and optionally leave a closing comment, e.g. the commit that resolved it.",
    inputSchema: {
      id: z.string(),
      state: z.enum(["finished", "delivered", "accepted"]).default("accepted"),
      comment: z.string().optional(),
    },
  },
  async ({ id, state, comment }) => {
    try {
      if (comment) await http("POST", ROUTES.comments(id), { text: comment });
      return ok(await http("PATCH", ROUTES.story(id), { state }));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "trackstar_add_comment",
  {
    title: "Add comment",
    description: "Append a comment to a story. Use [#<id>] to link other stories.",
    inputSchema: { id: z.string(), text: z.string().min(1) },
  },
  async ({ id, text }) => {
    try {
      return ok(await http("POST", ROUTES.comments(id), { text }));
    } catch (e) {
      return fail(e);
    }
  },
);

// ----------------------------------------------------------------- main

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`trackstar-mcp: connected to ${API_URL}${DEFAULT_PROJECT ? ` (project ${DEFAULT_PROJECT})` : ""}`);
