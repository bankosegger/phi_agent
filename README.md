# Tiny Agent

A small coding agent for the terminal, with models on [OpenRouter](https://openrouter.ai/models) or Claude through the Claude API.

## Setup

Needs Node.js 22.1+.

```bash
npm install
cp .env.example .env   # add OPENROUTER_API_KEY, ANTHROPIC_API_KEY, or both
npm link               # optional: phi-agent in any folder
npm test
```

The agent reads the `.env` next to `agent.mjs`, wherever it runs. Without `npm link`, run `node path/to/agent.mjs`, or `npm run agent --` in this folder.

## Usage

The agent works on the folder it starts in. `--help` lists the options, `/help` the commands and keys.

```bash
phi-agent                               # chat
phi-agent "create hello.js and run it"  # start with a task
phi-agent -c                            # continue the last conversation here
```

| Command | Effect |
| --- | --- |
| `/clear` | Start a new conversation |
| `/resume [n]` | List saved conversations, or continue one; `/resume <words>` searches them, `/resume delete <n>` deletes one |
| `/compact` | Summarize the conversation to free up context (also automatic as it fills) |
| `/undo` | Revert the last task's file changes; again for the task before |
| `/plan` | Plan mode on or off (`--plan` starts in it): the agent only looks around and replies with a plan |
| `/model [id]` | Show the model, or switch (see [Models](#models)) |
| `/processes`, `/stop <n>`, `/stop all` | List or stop commands left running in the background, like dev servers |
| `/permissions` | List what runs without asking; `/permissions remove <n>` takes one back |
| `/mcp` | List the MCP servers and their tools |
| `/exit` | Quit |

`@path` attaches a file to your message: text up to 100 KB, or a PNG, JPEG, GIF or WebP image up to 5 MB for models that see images (or drag the image into the terminal). Files that may hold secrets are left out.

`.phi-agent/commands/<name>.md`, in the project or your home folder, is your own command `/<name>`. `$ARGUMENTS` stands for what you write after it; the front matter is optional:

```markdown
---
description: Review a file for bugs
argument-hint: <file>
model: claude-opus-5-5
---
Review $ARGUMENTS for bugs.
```

The agent follows the project's `AGENTS.md` and your `~/.phi-agent/AGENTS.md`; where they disagree, the project's wins.

## Models

The model ID picks the service:

- With a slash, like `openai/gpt-4o-mini`: OpenRouter, with `OPENROUTER_API_KEY`.
- Starting with `claude-`, like `claude-opus-5-5`: the Claude API, with `ANTHROPIC_API_KEY` from the [Claude Console](https://platform.claude.com). It's billed per token, which a Claude Pro or Max plan doesn't cover; costs marked `~` are estimates.

The default is `openai/gpt-4o-mini`, or `claude-opus-5-5` with only an Anthropic key.

## Settings

In `.env`, or in the project's `.phi-agent/settings.json`, or in your own `~/.phi-agent/settings.json` for all projects. Command-line options win over the project's settings, those over yours, and yours over `.env`.

| `.env` | `settings.json` | Effect |
| --- | --- | --- |
| `MODEL` | `model` | The model to start with |
| `EFFORT` | `effort` | How much Claude models think: `low`, `medium`, `high`, `xhigh` or `max` |
| `MAX_TOOL_ROUNDS` | `maxToolRounds` | Model requests per task (default 25) |
| `SANDBOX=docker` | `sandbox` | `true`: always use the [Docker sandbox](#docker-sandbox) |
| `SANDBOX_DOCKER_ARGS` | | More `docker run` options, like `--memory 4g -p 3000:3000` |
| `BELL=off` | `bell` | `false`: no bell when the agent needs you |
| | `statusLine` | `false` hides the line above the prompt; a command\* prints your own |
| | `allow`\* | Tool calls that run without asking (see [Permissions](#permissions-and-safety)) |
| | `mcpServers`\* | [MCP](https://modelcontextprotocol.io) servers whose tools the model gets |

\* Only in your own file, since anyone can commit a project's.

```json
{
  "model": "claude-opus-5-5",
  "allow": ["shell: npm test", "fetch_url: docs.python.org", "edit_file", "mcp__github__get_issue"],
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "…" }
    }
  }
}
```

MCP servers start with the agent, in the project folder, without your API keys in their environment (`env` adds to it). `"disabled": true` keeps one from starting, and servers at a URL aren't supported. Their tools, `mcp__<server>__<tool>`, ask before they run.

A `statusLine` command gets JSON on stdin (`model`, `project`, `git`, `plan`, `sandbox`, `context`, `cost`, `conversation`, `version`), and the first line it prints within 2 seconds is shown.

## Permissions and safety

Commands, file changes and web requests ask first. Reading and searching don't, except files that may hold secrets (`.env`, private keys, `.npmrc`, `credentials.json`, …): those ask every time, as what the model reads goes to its provider, and `grep` skips them.

At a confirmation, `a` (always) allows calls like it in this project: `shell` commands that start the same way (`npm test` allows `npm test -- --watch`), `fetch_url` pages from the same site, or all calls of a file tool. Commands that chain or redirect (`&&`, `;`, `|`, `>`, `$(…)`), and ones like `rm`, `sudo`, `chmod` or `kill`, always ask. Rules are saved in `.agent/permissions.json`.

- File tools only take relative paths inside the project, can't touch `.git`, and can't create files at the project root (reports go to `.agent/assets/`).
- `/undo` covers the file tools only, not what `shell` commands change.
- Commands don't get your API keys in their environment.
- Saved conversations in `.agent/sessions` (git-ignored) hold what the agent read: keep them private.

## Docker sandbox

`--sandbox` runs the agent in a Docker container. The first start builds the `phi-agent-sandbox` image from the `Dockerfile`.

- The container sees only the project, at `/workspace` with its `.git` read-only, and `~/.phi-agent`, read-only.
- `node_modules` is a Docker volume, so packages are built for Linux and yours stay as they are.
- It has network access and your API keys. Commands don't get the keys in their environment but could still find them: use keys with a spending limit.
- MCP servers start inside it, so their commands must work on Linux.
- To reach a server started inside, publish its port (`SANDBOX_DOCKER_ARGS=-p 3000:3000`) and have it listen on `0.0.0.0`.

It protects your computer from the agent's commands, not from the code it writes: review that before running it outside. To clean up, `docker image rm phi-agent-sandbox` and `docker volume rm` the `phi-agent-node-modules-…` volumes.

## Scripts and CI

`--print` (`-p`) runs one task and exits: the reply goes to stdout, everything else to stderr, and piped input is added to the task. Tool calls that would ask are skipped unless a rule allows them or `--yes` (`-y`) approves everything. The exit code is 0 when done, 1 on failure, 2 without a task, and 130 when cancelled. `--json` prints one JSON line instead: `ok`, `reply` or `error`, `task`, `model`, `usage`, `changes` and `elapsed_ms`.

```bash
git diff | phi-agent -p "review this change"
phi-agent --sandbox -p -y "run the tests and fix what fails"
phi-agent -p --json "summarize README.md" | jq -r .reply
```

## Tools

- **Ask first:** `shell` (stopped after 120 s, up to 600; servers run in the background), `edit_file`, `write_file`, `append_file`, `delete_file`, `move_file`, `write_asset`, `fetch_url`, `web_search` (DuckDuckGo)
- **Don't ask:** `read_file`, `list_dir`, `find_files`, `grep`, `git` (read-only), `view_image`, `process_output`, `stop_process`, `todo_write`, `subagent` (a helper that looks around in a context of its own)
