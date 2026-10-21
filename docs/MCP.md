# Trackstar over MCP

`mcp/trackstar-server` is a small stdio MCP server that lets an LLM client
query, create, update, move and close stories on a self-hosted
[Trackstar](https://github.com/) instance while we work through milestones.

## Tools

| Tool | What it does |
| --- | --- |
| `trackstar_list_projects` | projects visible to the token |
| `trackstar_list_stories` | filter by `section` (icebox/backlog/current/done), `state`, `label`, free-text `query` |
| `trackstar_get_story` | one story with comments/activity |
| `trackstar_create_story` | feature/bug/chore with estimate, labels, section, `blocked_by` |
| `trackstar_update_story` | title/description/type/estimate/labels/`state` |
| `trackstar_move_story` | section + position (`prev_id`/`next_id`) |
| `trackstar_close_story` | finished/delivered/**accepted** (+ optional closing comment) |
| `trackstar_add_comment` | comment; `[#439]` links another story |

## Build

```bash
npm run mcp:build        # → mcp/trackstar-server/dist/index.js
```

## Configuration

Environment variables (never committed):

| Variable | Meaning |
| --- | --- |
| `TRACKSTAR_API_URL` | base URL of the REST API, e.g. `https://track.example.com/api/v1` |
| `TRACKSTAR_AUTH_TOKEN` | bearer token / API key |
| `TRACKSTAR_PROJECT` | optional default project id/slug (`sweetdeck`) |
| `TRACKSTAR_AUTH_HEADER` / `TRACKSTAR_AUTH_SCHEME` | optional; default `Authorization: Bearer <token>` |

GUI clients don't inherit your shell, so the server also reads
`~/.config/trackstar/env` (`KEY=VALUE` lines, see
`mcp/trackstar-server/env.example`; `chmod 600`).

The REST paths are centralised in `ROUTES` at the top of
`mcp/trackstar-server/src/index.ts`; adapt them if your instance differs.

### Claude Code (project scope) — `.mcp.json` (committed)

```json
{
  "mcpServers": {
    "trackstar": {
      "command": "node",
      "args": ["mcp/trackstar-server/dist/index.js"],
      "env": {
        "TRACKSTAR_API_URL": "${TRACKSTAR_API_URL}",
        "TRACKSTAR_AUTH_TOKEN": "${TRACKSTAR_AUTH_TOKEN}",
        "TRACKSTAR_PROJECT": "${TRACKSTAR_PROJECT:-sweetdeck}"
      }
    }
  }
}
```

Claude Code expands `${VAR}` / `${VAR:-default}` from your environment at
launch, so the secret never lands in the repo.

### Claude Desktop — `claude_desktop_config.json`

(`~/Library/Application Support/Claude/` on macOS, `~/.config/Claude/` on Linux)

```json
{
  "mcpServers": {
    "trackstar": {
      "command": "node",
      "args": ["/home/you/dev/tauri-deck/main/mcp/trackstar-server/dist/index.js"],
      "env": {
        "TRACKSTAR_API_URL": "https://track.example.com/api/v1",
        "TRACKSTAR_AUTH_TOKEN": "paste-token-here",
        "TRACKSTAR_PROJECT": "sweetdeck"
      }
    }
  }
}
```

Claude Desktop does not expand variables; either paste values here or leave
`env` out and rely on `~/.config/trackstar/env`.

### Note on the hosted connector

If your MCP client already has a Trackstar connector attached (as the
claude.ai connector does), you can use that directly; this server exists for
clients that talk to the self-hosted REST API without the connector.

## Working agreement

* File a plan as one `create_stories` batch in **backlog**, in execution order.
* `started` when work begins in a worktree, `finished` when it compiles and
  passes checks, `delivered` when pushed; the project owner **accepts**.
* Close with a comment naming the commit that resolved the story.
