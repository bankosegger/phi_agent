# Tiny Agent

A small coding agent for the terminal, with models on [OpenRouter](https://openrouter.ai/models) or Claude through the Claude API.

## Setup

Needs Node.js 22.1+.

```bash
npm install
cp .env.example .env   # add OPENROUTER_API_KEY and/or ANTHROPIC_API_KEY
npm link               # phi-agent in any folder (or: node path/to/agent.mjs)
npm test
```

Model IDs with a slash, like `openai/gpt-4o-mini`, use OpenRouter; ones like `claude-opus-5-6` use the Claude API, which is billed per token, apart from a Claude plan (Max, Ultra and Team plans do [include monthly credits](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers) for it).

## Usage

```bash
phi-agent                               # chat about the folder you're in
phi-agent "create hello.js and run it"  # start with a task
phi-agent -c                            # continue the last conversation here
git diff | phi-agent -p "review this"   # print the reply and exit
```

`-p` prints only the reply on stdout and skips tool calls that would ask, unless `-y` approves them all; `--json` prints one JSON line instead (`ok`, `reply` or `error`, `usage`, `changes`, …). It exits with 0 when done, 1 on failure, 2 without a task and 130 when cancelled.

`--help` lists the options, `/help` the commands: `/clear`, `/resume`, `/compact`, `/diff`, `/undo`, `/plan`, `/model`, `/effort`, `/processes`, `/stop`, `/permissions`, `/mcp`, `/exit`. `@path` attaches a file or image to a message, and `!npm test` runs a shell command yourself: the model sees what it printed.

The agent follows `AGENTS.md` in the project and in `~/.phi-agent`. A prompt in `.phi-agent/commands/<name>.md`, in the project or your home folder, runs as `/<name>`: `$ARGUMENTS` is what follows it, and front matter can set `description`, `argument-hint` and `model`.

## Settings

In `.env`, the project's `.phi-agent/settings.json`, or your own `~/.phi-agent/settings.json`. The command line wins, then the project's, then yours, then `.env`.

| `.env` | `settings.json` | Effect |
| --- | --- | --- |
| `MODEL` | `model` | The model to start with |
| `EFFORT` | `effort` | How much the model thinks, if it takes a level: `low`, `medium`, `high`, `xhigh` or `max` |
| `MAX_TOOL_ROUNDS` | `maxToolRounds` | Model requests per task (default 25) |
| `SANDBOX=docker` | `sandbox` | Always run in the Docker sandbox (`true`) |
| `SANDBOX_DOCKER_ARGS` | | More `docker run` options |
| `BELL=off` | `bell` | Silence the bell (`false`) |
| | `statusLine` | `false` hides the status line; a command\* prints your own, given JSON on stdin |
| | `allow`\* | Tool calls that run without asking |
| | `mcpServers`\* | [MCP](https://modelcontextprotocol.io) servers: a program's `command`, `args` and `env`, or a `url` and its `headers` (`${NAME}` is an environment variable) |

\* Only in your own file:

```json
{
  "allow": ["shell: npm test", "fetch_url: docs.python.org", "edit_file"],
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp"] },
    "tracker": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${TRACKER_TOKEN}" } }
  }
}
```

## Safety

Tool commands, file changes and web requests ask first, and so does reading a file that may hold secrets, like `.env`. Answering `a` allows calls like it in this project (commands that start the same way, the same site, the same file tool), which is kept in `~/.phi-agent/permissions.json`; chained commands and ones like `rm` always ask. A `!command` you type runs directly; pasted or piped commands ask first. Any other answer, like "use pnpm instead", means no and tells the model why. File tools can't leave the project, not through links either, or touch `.git`, `/undo` reverts their changes, and commands don't inherit your API keys.

`--sandbox` runs the agent in Docker, where it sees only the project (at `/workspace`, with `.git` read-only) and `~/.phi-agent`. It has network access and your API keys, so use keys with a spending limit. To reach a server it starts, add `-p 3000:3000` to `SANDBOX_DOCKER_ARGS` and have the server listen on `0.0.0.0`.
