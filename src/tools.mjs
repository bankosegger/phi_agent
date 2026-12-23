import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { imagePart } from "./images.mjs";
import { backgroundProcesses, killProcessTree, spawnShell } from "./processes.mjs";
import { fetchUrl, webSearch, webUrl } from "./web.mjs";

const ASSET_DIR = ".agent/assets";
const SHELL_TIMEOUT_DEFAULT = 120; // seconds
const SHELL_TIMEOUT_MAX = 600;
const BACKGROUND_START_WAIT = 3; // seconds to wait for a background command's first output
const MAX_OUTPUT_WAIT = 60;
const GIT_TIMEOUT_MS = 30_000;
const MAX_TOOL_OUTPUT = 10_000;
const MAX_SHELL_CAPTURE = 10 * 1024 * 1024;
// How long a command that is stopped gets to end by itself, and then to end once killed.
const STOP_WAIT_MS = 2000;
const MAX_LIST_ENTRIES = 500;
const MAX_FOUND_FILES = 200;
const MAX_GREP_MATCHES = 100;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
const MAX_IGNORED_NAMES = 5;
// delete_file and move_file keep what they change in memory, for /undo.
const MAX_TRACKED_FILES = 1000;
const MAX_TRACKED_MB = 50;
const SKIPPED_DIRS = new Set(["node_modules", ".git", ".agent"]);
const GIT_COMMANDS = ["status", "diff", "log", "show", "blame"];
// The ones that show what is in files.
const GIT_READS_FILES = new Set(["diff", "show", "blame"]);
const GIT_LOG_DEFAULT = 20;
const GIT_LOG_MAX = 100;
const SEARCH_IGNORED_FOLDER = "Naming a folder git ignores, like dist, searches it anyway.";
const TODO_STATUSES = ["pending", "in_progress", "completed"];
const MAX_TODOS = 30;

export const tools = [
  {
    type: "function",
    function: {
      name: "shell",
      description:
        "Run a shell command in the project directory. It gets no input, so interactive prompts fail: pass flags like --yes instead. Long output keeps its start and end.",
      parameters: {
        type: "object",
        properties: {
          cmd: { type: "string" },
          timeout: {
            type: "integer",
            description: `Seconds to wait before stopping the command, up to ${SHELL_TIMEOUT_MAX}. Defaults to ${SHELL_TIMEOUT_DEFAULT}; raise it for slow installs, builds or test runs.`,
          },
          background: {
            type: "boolean",
            description:
              "Keep the command running in the background, for a server or a watcher that doesn't exit. Returns its first output after a few seconds; read more with process_output, and stop it with stop_process once you no longer need it.",
          },
        },
        required: ["cmd"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "process_output",
      description: "Read what a background process printed since you last read it, and whether it is still running.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer", description: "The process number that shell gave when it started it" },
          wait: {
            type: "integer",
            description: `Seconds to wait for new output, or for the process to end, up to ${MAX_OUTPUT_WAIT}. Defaults to 0.`,
          },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "stop_process",
      description: "Stop a background process, and any processes it started. Returns its last output.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer" },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git",
      description:
        "Run a read-only git command in the project: status, diff, log, show (a commit's message and changes) or blame (who last changed each line of a file, when, and in which commit). Optionally limit to a project path. Does not change the repository. diff, show and blame leave out files that may hold secrets, like .env, unless one is the path, which asks the user first.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", enum: GIT_COMMANDS },
          path: { type: "string", description: "File or folder to limit the output to. Defaults to the whole project. blame needs a file." },
          rev: {
            type: "string",
            description: "A commit, branch or tag, like HEAD~2 or main, or for diff and log also a range, like main...HEAD. For diff: what to compare with. For show, log and blame: where to start, the last commit by default.",
          },
          staged: { type: "boolean", description: "For diff: show staged changes instead of unstaged." },
          count: { type: "integer", description: `For log: number of commits, 1-${GIT_LOG_MAX}. Defaults to ${GIT_LOG_DEFAULT}.` },
          start_line: { type: "integer", description: "For blame: the first line, from 1." },
          end_line: { type: "integer", description: "For blame: the last line, inclusive." },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a text file inside the project. Optionally read only a 1-indexed, inclusive line range. Long files are returned in parts that say which line to continue from. Reading a file that may hold secrets, like .env or a private key, asks the user first.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          start_line: { type: "integer" },
          end_line: { type: "integer" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "view_image",
      description: "Look at an image file in the project, like a screenshot, a diagram or a design: PNG, JPEG, GIF or WebP, up to 5 MB.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description:
        "List files and folders in a project directory. Folders end with /. Skips node_modules, .git and .agent; what git ignores is named at the end instead of listed.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory to list. Defaults to the project root." },
          recursive: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_files",
      description:
        "Find project files with a glob pattern, like *.test.js, src/**/*.ts or {README,CHANGELOG}.md. A pattern without / matches file names in any folder. Case is ignored. Skips node_modules, .git, .agent and files git ignores.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern: * and ? match within a folder name, ** matches any folders." },
          path: { type: "string", description: `Folder to search. Defaults to the project root. ${SEARCH_IGNORED_FOLDER}` },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description:
        "Search project files for a regular expression. Returns path:line:text matches. Skips node_modules, .git, .agent, files git ignores, and files that may hold secrets, like .env, unless one is the path.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "JavaScript regular expression" },
          path: { type: "string", description: `File or folder to search. Defaults to the project root. ${SEARCH_IGNORED_FOLDER}` },
          glob: { type: "string", description: "Only search files matching this glob pattern, like *.js or src/**/*.ts." },
          ignore_case: { type: "boolean", description: "Match regardless of upper or lower case." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_url",
      description:
        "Fetch a web page, or other text, over http or https: documentation, an issue, an API response, or a server you started. HTML comes back as readable text with its links. Long pages come in parts that say where to continue.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string" },
          start: { type: "integer", description: "The character to start from, to read the next part of a long page" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "Search the web for a query and get the top results, each with its title, URL and a short snippet (DuckDuckGo, no API key needed). Use it to find documentation, issues or answers; fetch_url a result to read it.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "What to search for, in a few words" },
          max_results: { type: "integer", description: "How many results to return, 1-10 (default 8)" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace one exact occurrence of old_string with new_string in a file. Fails if old_string is missing or appears more than once, so include enough context to make it unique, or set replace_all.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
          replace_all: { type: "boolean", description: "Replace every occurrence of old_string, like to rename something in the file" },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "append_file",
      description: "Append text to a file, creating it if needed. New files can't be created at the project root.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Write a text file, replacing it if it exists. New files can't be created at the project root: put them in a folder like src/. Use write_asset for generated output that isn't project source.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a file, or a folder and everything in it. Folders it leaves empty are removed too. The user can undo it.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "move_file",
      description:
        "Move or rename a file or folder. Fails if the new path exists. Creates the folders the new path needs, and removes those the move leaves empty. The user can undo it.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "The file or folder to move" },
          to: { type: "string", description: "Its new path, including the name, like lib/util.js" },
        },
        required: ["from", "to"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_asset",
      description:
        "Save generated output that isn't project source, like a report, a data export or an SVG, under .agent/assets/, which git ignores. Files are kept after the session; tell the user where you saved them.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative asset path, like notes/output.txt" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "subagent",
      description:
        "Hand a self-contained task to a helper with a context of its own, which looks around the project (and the web, if the task needs it) and replies with what it found. Use it for searches and research that would fill this conversation with file contents: where something is defined or used, how a part of the project works, what a library's docs say. It can't change anything. It sees only the task, not this conversation: say everything it needs to know, and what to report back.",
      parameters: {
        type: "object",
        properties: {
          description: { type: "string", description: 'A few words on what it does, shown to the user, like "Find the config loader"' },
          task: { type: "string", description: "The task, in full" },
        },
        required: ["task"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "todo_write",
      description:
        "Keep a to-do list for a task of several steps, which the user sees as you go. Write the whole list each time: first with every step pending, then again whenever a step starts (in_progress, one at a time) or is done (completed, right away, not all at the end). Add steps you find along the way. Not for a task of one or two steps.",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            description: "The whole list, in order",
            items: {
              type: "object",
              properties: {
                content: { type: "string", description: 'One step, like "Add tests for the parser"' },
                status: { type: "string", enum: TODO_STATUSES },
              },
              required: ["content", "status"],
            },
          },
        },
        required: ["todos"],
      },
    },
  },
];

/**
 * The to-do list of a todo_write call, as [{ content, status }]. Throws if it isn't one: each
 * item needs its content, and a status of pending, in_progress or completed.
 */
export function todoList(args) {
  const todos = args?.todos;
  if (!Array.isArray(todos)) throw new Error("todos must be a list of { content, status }");
  if (todos.length > MAX_TODOS) throw new Error(`a to-do list has at most ${MAX_TODOS} steps: make them bigger`);
  return todos.map((todo, i) => {
    const content = typeof todo?.content === "string" ? todo.content.trim() : "";
    if (!content) throw new Error(`todos[${i}] needs its content: the step to do`);
    if (!TODO_STATUSES.includes(todo.status)) throw new Error(`todos[${i}].status must be one of ${TODO_STATUSES.join(", ")}`);
    return { content, status: todo.status };
  });
}

// What todo_write tells the model: how far along the list is.
function updatedTodos(args) {
  const todos = todoList(args);
  if (!todos.length) return "The to-do list is cleared.";
  const count = (status) => todos.filter((todo) => todo.status === status).length;
  const active = count("in_progress");
  const note = active > 1 ? ` ${active} steps are in progress: work on one at a time, and mark the others pending.` : "";
  return `The to-do list is updated: ${count("completed")} of ${todos.length} done${active ? `, ${active} in progress` : ""}.${note}`;
}

/** The tools for a model: without view_image if it can't see images. */
export function toolsFor({ images = true } = {}) {
  return images ? tools : tools.filter((tool) => tool.function.name !== "view_image");
}

const CONFIRMED_TOOLS = new Set(["shell", "write_file", "write_asset", "edit_file", "append_file", "delete_file", "move_file", "fetch_url", "web_search"]);

// Files that hold secrets, like API keys, passwords and private keys, by name. Templates like
// .env.example hold none.
const SECRET_FILE = /^(\.env(\..+)?|.+\.env|id_(rsa|dsa|ecdsa|ed25519)|[._]netrc|\.npmrc|\.pypirc|\.git-credentials|credentials\.json)$|\.(pem|key|p12|pfx|jks|keystore)$/i;
const TEMPLATE_FILE = /\.(example|sample|template|dist|defaults)$/i;

/** Whether a file may hold secrets, going by its name, like .env or id_rsa. */
export function isSecretFile(path) {
  const name = basename(String(path ?? "").replaceAll("\\", "/"));
  return SECRET_FILE.test(name) && !TEMPLATE_FILE.test(name);
}

/** Whether what is read at `path` may be secret: by its name, or by that of the file it links to. */
export function mayHoldSecrets(path) {
  if (!path) return false;
  if (isSecretFile(path)) return true;
  try {
    return isSecretFile(realPath(resolve(String(path))));
  } catch {
    return false; // a broken link, say, which can't be read either
  }
}

/**
 * Whether a tool call needs the user's OK: one that changes files, runs a command or fetches a
 * page, and one that reads a file that may hold secrets, since what the model reads goes to its
 * provider.
 */
export function needsConfirmation(name, args) {
  if (name === "read_file" || name === "grep") return mayHoldSecrets(args?.path);
  if (name === "git") return GIT_READS_FILES.has(args?.command) && mayHoldSecrets(args.path);
  // An MCP server's tool (see mcp.mjs) can do anything the server can.
  if (/^mcp__/.test(String(name))) return true;
  return CONFIRMED_TOOLS.has(name);
}

// Whether `path` is `folder` or in it. (Names may start with "..", like "..cache".)
function isInside(folder, path) {
  const rel = relative(folder, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

// An existing path with its links followed. The native call also undoes Windows' short names,
// where GIT~1 is .git, but some RAM disks and network drives don't support it.
function followLinks(path) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw error;
    return realpathSync(path);
  }
}

/**
 * Where `fullPath` really is, with its links followed; the part of it that doesn't exist yet is
 * kept as it is. Throws for a broken link: writing to one would create what it points at.
 */
function realPath(fullPath) {
  const missing = [];
  for (let path = fullPath; ; path = dirname(path)) {
    try {
      return join(followLinks(path), ...missing);
    } catch (error) {
      if ((error.code !== "ENOENT" && error.code !== "ENOTDIR") || path === dirname(path)) throw error;
      if (isLink(path)) throw new Error(`${shownPath(path)} is a broken link`);
      missing.unshift(basename(path));
    }
  }
}

// Where a link itself is, rather than what it leads to: for deleting or moving it.
function realPlace(fullPath) {
  return join(realPath(dirname(fullPath)), basename(fullPath));
}

/**
 * The full path of a file or folder in the project. Throws for one outside it, also when it only
 * looks to be inside, but a link leads out. With `itself`, for a path that is a link, that
 * is about the link, not about what it leads to.
 */
export function safeProjectPath(path, { itself = false } = {}) {
  if (!path || isAbsolute(path)) throw new Error("Path must be relative");

  const root = process.cwd();
  const fullPath = resolve(root, path);
  if (!isInside(root, fullPath)) throw new Error("Path must stay inside the project");
  const real = itself && fullPath !== root ? realPlace(fullPath) : realPath(fullPath);
  if (!isInside(realPath(root), real)) throw new Error(`Path must stay inside the project, and a link in ${path} leads out of it`);
  return fullPath;
}

function safeAssetPath(path) {
  const assetRoot = safeProjectPath(ASSET_DIR);
  if (!path || isAbsolute(path)) throw new Error("Asset path must be relative");

  const fullPath = resolve(assetRoot, path);
  if (!isInside(assetRoot, fullPath) || !isInside(realPath(assetRoot), realPath(fullPath))) {
    throw new Error("Asset path must stay inside .agent/assets");
  }
  return fullPath;
}

// Files the file tools may change: not inside .git, and at the project root only files that
// exist already (like package.json), so new files go in folders instead of piling up there.
// A new folder at the root is fine. Links count for both where they are and where they lead.
function checkWritable(fullPath, { folder = false, itself = false } = {}) {
  const root = process.cwd();
  const real = relative(realPath(root), itself ? realPlace(fullPath) : realPath(fullPath));
  for (const rel of [relative(root, fullPath), real]) {
    if (rel.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")) {
      throw new Error("Files inside .git can't be changed.");
    }
    if (!folder && dirname(rel) === "." && !existsSync(fullPath)) {
      throw new Error("New files can't be created at the project root. Put them in a folder like src/, or save generated output with write_asset.");
    }
  }
}

function truncate(text) {
  if (text.length <= MAX_TOOL_OUTPUT) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT)}\n[truncated ${text.length - MAX_TOOL_OUTPUT} chars]`;
}

// Keeps the start and end of long command output: errors and summaries are usually at the end.
function truncateMiddle(text) {
  if (text.length <= MAX_TOOL_OUTPUT) return text;
  const head = Math.floor(MAX_TOOL_OUTPUT * 0.3);
  const tail = MAX_TOOL_OUTPUT - head;
  return `${text.slice(0, head)}\n[… ${text.length - head - tail} chars omitted …]\n${text.slice(-tail)}`;
}

// "\r\n" or "\n", whichever the text mostly uses; null when it has no line breaks.
function lineEnding(text) {
  const breaks = text.match(/\n/g)?.length ?? 0;
  if (!breaks) return null;
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  return crlf * 2 > breaks ? "\r\n" : "\n";
}

// Models write "\n" even for files checked out with "\r\n" (git's default on Windows).
// Rewriting their line breaks in the file's own style keeps edits matching and files consistent.
function withLineEndings(text, eol) {
  return eol ? text.replace(/\r?\n/g, eol) : text;
}

function existingLineEnding(fullPath) {
  return existsSync(fullPath) ? lineEnding(readFileSync(fullPath, "utf8")) : null;
}

function requireString(args, key) {
  if (typeof args[key] !== "string") throw new Error(`${key} must be a string`);
  return args[key];
}

// Seconds a shell command may run: the requested value within 1-SHELL_TIMEOUT_MAX, or the default.
export function shellTimeout(seconds) {
  return Math.min(Math.max(1, Math.round(Number(seconds)) || SHELL_TIMEOUT_DEFAULT), SHELL_TIMEOUT_MAX);
}

/**
 * Runs a shell command in the project folder. Resolves, once it has ended, to { stdout, stderr,
 * status, signal, error, stopped }, `stopped` being "cancelled" when `signal` stopped it or
 * "timeout" when `timeoutMs` did (without it, a command may take as long as it likes); see
 * formatResult. `onOutput(text, name)` is told what the command writes, as it comes, to "stdout"
 * or "stderr".
 */
export function runShell(cmd, { signal, timeoutMs, onOutput } = {}) {
  if (signal?.aborted) return Promise.resolve({ stopped: "cancelled" });

  return new Promise((resolvePromise) => {
    const child = spawnShell(cmd);
    const output = { stdout: "", stderr: "" };
    let stopped = null;
    let settled = false;
    let killTimer = null;

    for (const name of ["stdout", "stderr"]) {
      child[name].setEncoding("utf8").on("data", (text) => {
        if (output[name].length < MAX_SHELL_CAPTURE) output[name] += text;
        onOutput?.(text, name);
      });
    }

    const kill = () => {
      killProcessTree(child);
      // A process that escaped the kill can hold the output pipes open; stop waiting for it.
      killTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ status: child.exitCode, signal: child.signalCode });
      }, STOP_WAIT_MS);
    };
    // The command is interrupted first, as Ctrl+C in a terminal would, so it can clean up: git,
    // killed outright, leaves its lock file behind, and no git command works until it is gone.
    const stop = (reason) => {
      if (stopped) return;
      stopped = reason;
      killProcessTree(child, "SIGINT");
      killTimer = setTimeout(kill, STOP_WAIT_MS);
    };
    const onAbort = () => stop("cancelled");
    const timer = timeoutMs && setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      // What it had running in the background isn't stopped by an interrupt.
      if (stopped) killProcessTree(child);
      resolvePromise({ ...output, ...result, stopped });
    };
    child.on("error", (error) => finish({ error }));
    child.on("close", (status, exitSignal) => finish({ status, signal: exitSignal }));
  });
}

// "[process 2 is running]", or how it ended.
function processStatus(proc) {
  if (proc.running) return `[process ${proc.id} is running]`;
  if (proc.stopped) return `[process ${proc.id} was stopped]`;
  if (proc.exit.error) return `[process ${proc.id} couldn't start: ${proc.exit.error.message}]`;
  return `[process ${proc.id} exited with ${proc.exit.code != null ? `code ${proc.exit.code}` : proc.exit.signal}]`;
}

// What a background process printed since the model last read it, and how it is doing.
function processReport(proc) {
  const { text, lost } = proc.read();
  const parts = [];
  if (lost) parts.push(`[${lost} characters of output were dropped before they could be read]`);
  parts.push(text.trim() ? truncateMiddle(text.trimEnd()) : "(no new output)");
  parts.push(processStatus(proc));
  return parts.join("\n");
}

// Starts a command that keeps running, like a dev server, and returns its first output. If the
// task is cancelled meanwhile, the command is stopped again.
async function startInBackground(cmd, signal) {
  if (signal?.aborted) return formatResult({ stopped: "cancelled" });
  const proc = backgroundProcesses.start(cmd);
  await backgroundProcesses.waitForOutput(proc, BACKGROUND_START_WAIT, signal);
  if (signal?.aborted) await proc.stop();
  return `Started process ${proc.id} in the background.\n${processReport(proc)}`;
}

// No shell: arguments are passed to git as-is. --no-pager stops git waiting on a pager.
function spawnGit(argv) {
  return spawnSync("git", ["--no-pager", ...argv], { encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 });
}

// A revision can't be read as an option, like --output=<file>, nor name a file in a commit, like
// HEAD:.env, which may hold secrets.
const GIT_REVISION = /^[^-:\s][^:\s]*$/;

function runGit({ command, path, rev, staged, count, start_line, end_line }) {
  if (!GIT_COMMANDS.includes(command)) {
    throw new Error(`git command must be one of: ${GIT_COMMANDS.join(", ")}`);
  }
  if (rev && !GIT_REVISION.test(rev)) throw new Error("rev must be a commit, branch, tag or range, like HEAD~2 or main...HEAD");
  const rel = path ? relative(process.cwd(), safeProjectPath(path)).replaceAll("\\", "/") : "";
  // Paths go after "--" so git never reads them as options, and don't start with the ":" of git's
  // own ways to name them, like ":/" for the whole repository, which the project may be a part of.
  const paths = ["--", rel.startsWith(":") ? `./${rel}` : rel || "."];
  const revision = rev ? [String(rev)] : [];
  const run = (...argv) => formatResult(spawnGit([command, ...argv]), GIT_TIMEOUT_MS);

  if (command === "status") return run("--short", "--branch", ...paths);
  if (command === "log") {
    const max = Math.min(Math.max(1, Number(count) || GIT_LOG_DEFAULT), GIT_LOG_MAX);
    return run("--oneline", `--max-count=${max}`, ...revision, ...paths);
  }
  if (command === "blame") {
    if (!rel) throw new Error("blame needs the path of a file");
    const lines = start_line || end_line ? ["-L", `${Math.trunc(Number(start_line)) || 1},${Math.trunc(Number(end_line)) || ""}`] : [];
    return run("--no-textconv", "--date=short", ...lines, ...revision, ...paths);
  }

  // Only commits can be shown: the ID of anything else could be that of a file.
  const what = command === "show" ? [`${rev || "HEAD"}^{commit}`] : [...(staged ? ["--staged"] : []), ...revision];
  // The commit's message and author, without their email address.
  const show = ["--no-ext-diff", "--no-textconv", ...(command === "show" ? ["--format=commit %H%nAuthor: %an%nDate: %as%n%n%B", "--stat", "--patch"] : [])];
  if (mayHoldSecrets(path)) return run(...show, ...what, ...paths);

  const changed = spawnGit([command, "--name-only", "--no-renames", "-z", ...(command === "show" ? ["--format="] : []), ...what, ...paths]);
  if (changed.status !== 0) return formatResult(changed, GIT_TIMEOUT_MS);
  const secrets = changed.stdout.split("\0").map((name) => name.trim()).filter(isSecretFile);
  const output = run(...show, ...what, ...paths, ...secrets.map((name) => `:(top,exclude,literal)${name}`));
  return secrets.length ? `${output}\n[files that may hold secrets were left out: ${nameList(secrets)}]` : output;
}

/** What a command printed and how it ended (see runShell), as the model reads it. */
export function formatResult(result, timeoutMs) {
  const parts = [];
  if (result.stdout) parts.push(result.stdout);
  if (result.stderr) parts.push(`[stderr]\n${result.stderr}`);

  // The status goes after truncation so the model always sees how the command ended.
  let status = "";
  if (result.stopped === "cancelled") status = "[cancelled by user]";
  else if (result.stopped === "timeout" || result.error?.code === "ETIMEDOUT") status = `[timed out after ${timeoutMs / 1000}s]`;
  else if (result.error) status = `[error] ${result.error.message}`;
  else if (result.status !== 0) status = `[exit code ${result.status ?? result.signal}]`;

  return [truncateMiddle(parts.join("\n")), status].filter(Boolean).join("\n") || "(no output)";
}

function readFile({ path, start_line, end_line }) {
  const text = readFileSync(safeProjectPath(path), "utf8");
  if (text.includes("\0")) {
    const hint = /\.(png|jpe?g|gif|webp)$/i.test(path) ? "; look at images with view_image" : "";
    throw new Error(`${path} looks like a binary file; read_file only reads text${hint}`);
  }

  const lines = text.replaceAll("\r\n", "\n").split("\n");
  if (lines.at(-1) === "") lines.pop(); // a trailing newline does not start another line
  if (!lines.length) return "(empty file)";

  const from = Math.max(1, start_line ?? 1);
  const to = Math.min(lines.length, end_line ?? lines.length);
  if (from > lines.length) throw new Error(`Line ${from} is outside the file (${lines.length} lines)`);
  if (from > to) throw new Error(`end_line ${end_line} is before start_line ${from}`);

  // Whole lines up to the output limit (at least one), then a note saying where to carry on.
  let last = from - 1;
  let size = 0;
  while (last < to) {
    size += lines[last].length + 1;
    if (size > MAX_TOOL_OUTPUT && last >= from) break;
    last++;
  }

  const shown = truncate(lines.slice(from - 1, last).join("\n"));
  if (last === to) return shown;
  return `${shown}\n[showing lines ${from}-${last} of ${lines.length}; continue with start_line=${last + 1}]`;
}

// A path relative to `base` (the project by default), with "/" separators.
function shownPath(fullPath, base = process.cwd()) {
  return relative(base, fullPath).replaceAll("\\", "/");
}

// What git ignores in the project: relative paths with "/" separators, folders ending in "/".
// A folder that is ignored as a whole is one entry, not its contents. (When the whole project
// is ignored, as in a home folder kept in git with "*" in its .gitignore, that entry is "./",
// which hides nothing.) Null outside a git repository.
function gitIgnoredPaths() {
  const result = spawnSync("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return result.status === 0 ? new Set(result.stdout.split("\0").filter(Boolean)) : null;
}

// Whether git ignores the folder `path` (project-relative, ending in "/") or a folder it is in.
function insideIgnored(path, ignored) {
  for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
    if (ignored.has(path.slice(0, end + 1))) return true;
  }
  return false;
}

function byName(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Calls visit(fullPath, isDir) for each file and folder in `root`, and below it if `recursive`,
 * in name order. Skips SKIPPED_DIRS and what git ignores, except below a root that git ignores:
 * that was asked for by name. visit can return false to stop the walk.
 * Returns the ignored files and folders it skipped, as { fullPath, isDir }.
 */
function walk(root, visit, { recursive = true } = {}) {
  let ignored = gitIgnoredPaths();
  if (ignored && insideIgnored(`${shownPath(root)}/`, ignored)) ignored = null;
  const skipped = [];

  const visitDir = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (dir === root) throw error;
      return; // a folder below the root that can't be read is skipped, not fatal
    }

    for (const entry of entries.sort(byName)) {
      const isDir = entry.isDirectory();
      if (isDir && SKIPPED_DIRS.has(entry.name)) continue;

      const fullPath = join(dir, entry.name);
      if (ignored?.has(shownPath(fullPath) + (isDir ? "/" : ""))) {
        skipped.push({ fullPath, isDir });
        continue;
      }
      if (visit(fullPath, isDir) === false) return false;
      if (recursive && isDir && visitDir(fullPath) === false) return false;
    }
  };

  visitDir(root);
  return skipped;
}

// "a, b, c and 4 more"
function nameList(names) {
  const shown = names.slice(0, MAX_IGNORED_NAMES).join(", ");
  return names.length > MAX_IGNORED_NAMES ? `${shown} and ${names.length - MAX_IGNORED_NAMES} more` : shown;
}

/**
 * A case-insensitive RegExp for a glob pattern: * and ? match within one folder or file name,
 * ** matches any number of folders, {a,b} matches either, and [abc] matches one character.
 */
export function globToRegExp(glob) {
  let source = "";
  let openBraces = 0;

  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    const setEnd = char === "[" ? glob.indexOf("]", i + 2) : -1;

    if (glob.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      source += ".*";
      i += 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "{") {
      source += "(?:";
      openBraces++;
    } else if (char === "}" && openBraces) {
      source += ")";
      openBraces--;
    } else if (char === "," && openBraces) {
      source += "|";
    } else if (setEnd !== -1) {
      const set = glob.slice(i + 1, setEnd);
      source += `[${set.startsWith("!") ? `^${set.slice(1)}` : set}]`;
      i = setEnd;
    } else {
      source += char.replace(/[.+^$()|[\]{}\\]/, "\\$&");
    }
  }

  if (openBraces) throw new Error(`glob pattern ${glob} has an unclosed {`);
  return new RegExp(`^${source}$`, "i");
}

// Tests whether a file matches a glob pattern. A pattern without "/" matches file names. One
// with "/" matches paths from `root`, or from the project root, which models also write.
// A leading "./" or "/" means the same as none.
function globMatcher(pattern, root) {
  const glob = pattern.trim().replaceAll("\\", "/").replace(/^\.?\//, "");
  if (!glob) throw new Error("glob pattern must not be empty");
  const regex = globToRegExp(glob);

  if (!glob.includes("/")) return (fullPath) => regex.test(basename(fullPath));
  return (fullPath) => regex.test(shownPath(fullPath, root)) || regex.test(shownPath(fullPath));
}

function listDir(path, recursive) {
  const root = safeProjectPath(path);
  const shown = ({ fullPath, isDir }) => shownPath(fullPath, root) + (isDir ? "/" : "");
  const entries = [];
  let stopped = false;

  const skipped = walk(
    root,
    (fullPath, isDir) => {
      stopped = entries.length === MAX_LIST_ENTRIES;
      if (stopped) return false;
      entries.push(shown({ fullPath, isDir }));
    },
    { recursive: Boolean(recursive) },
  );

  const notes = [];
  if (stopped) notes.push(`[stopped at ${MAX_LIST_ENTRIES} entries]`);
  if (skipped.length) notes.push(`[ignored by git, not listed: ${nameList(skipped.map(shown))}]`);
  return [entries.sort().join("\n") || "(empty)", ...notes].join("\n");
}

function findFiles(pattern, path) {
  const root = safeProjectPath(path);
  const matches = globMatcher(pattern, root);
  if (!statSync(root).isDirectory()) throw new Error(`${path} is not a folder`);

  const found = [];
  const skipped = walk(root, (fullPath, isDir) => {
    if (!isDir && matches(fullPath)) found.push(shownPath(fullPath));
  });

  if (!found.length) return skipped.length ? "no files found (files git ignores were not searched)" : "no files found";
  const more = found.length - MAX_FOUND_FILES;
  return found.sort().slice(0, MAX_FOUND_FILES).join("\n") + (more > 0 ? `\n[${more} more; narrow the pattern or path]` : "");
}

function grep({ pattern, path, glob, ignoreCase }) {
  const regex = new RegExp(pattern, ignoreCase ? "i" : "");
  const root = safeProjectPath(path);
  const included = glob ? globMatcher(glob, root) : () => true;
  const matches = [];

  const searchFile = (fullPath) => {
    let text;
    try {
      // A link found on the way isn't followed: it can lead out of the project, or to a file
      // that holds secrets. What it leads to in the project is searched where it is.
      const stats = fullPath === root ? statSync(fullPath) : lstatSync(fullPath);
      if (!stats.isFile() || stats.size > MAX_GREP_FILE_BYTES) return;
      text = readFileSync(fullPath, "utf8");
    } catch {
      return; // unreadable, like a broken link
    }
    if (text.includes("\0")) return;

    const shown = shownPath(fullPath);
    for (const [i, line] of text.split("\n").entries()) {
      if (!regex.test(line)) continue;
      matches.push(`${shown}:${i + 1}:${line.trimEnd().slice(0, 300)}`);
      if (matches.length >= MAX_GREP_MATCHES) return false;
    }
  };

  // Files that may hold secrets are searched only when named as the path, which asks first.
  const secrets = [];
  let skipped = [];
  if (statSync(root).isDirectory()) {
    skipped = walk(root, (fullPath, isDir) => {
      if (isDir || !included(fullPath)) return;
      if (isSecretFile(fullPath)) return void secrets.push(shownPath(fullPath));
      return searchFile(fullPath);
    });
  } else {
    searchFile(root);
  }

  const secretNote = secrets.length ? `files that may hold secrets were not searched: ${nameList(secrets)}` : null;
  if (!matches.length) {
    const notes = [skipped.length && "files git ignores were not searched", secretNote].filter(Boolean);
    return notes.length ? `no matches (${notes.join("; ")})` : "no matches";
  }
  const suffix = matches.length >= MAX_GREP_MATCHES ? `\n[stopped at ${MAX_GREP_MATCHES} matches]` : "";
  return matches.join("\n") + suffix + (secretNote ? `\n[${secretNote}]` : "");
}

/**
 * Keeps the project's .agent folder (assets, saved conversations) out of git, the way
 * .pytest_cache does, by giving it a .gitignore that ignores everything in it.
 */
export function ignoreAgentFolder() {
  const ignoreFile = resolve(".agent/.gitignore");
  if (existsSync(ignoreFile)) return;
  mkdirSync(dirname(ignoreFile), { recursive: true });
  writeFileSync(ignoreFile, "*\n");
}

// Changes files through write(), recording them in `changes` (if given) so they can be undone.
function trackChange(changes, fullPath, write) {
  return changes ? changes.track(fullPath, write) : write();
}

function shellCommand(args) {
  if (!requireString(args, "cmd").trim()) throw new Error("cmd must not be empty");
  if (args.background) backgroundProcesses.checkRoom();
  return args.cmd;
}

// --- Why an edit's old_string doesn't match ---

const MAX_HINT_LINES = 12;
const MAX_HINT_LINE_CHARS = 500;
const MAX_HINT_FILE_LINES = 50_000;
const MAX_LISTED_LINES = 6;

// A line without its spaces and tabs, which models often get wrong: indentation above all.
function squeezed(line) {
  return line.replace(/\s+/g, "");
}

// Lines without the blank ones at the start and end, which models add or leave out.
function withoutBlankEnds(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start++;
  while (end > start && !lines[end - 1].trim()) end--;
  return lines.slice(start, end);
}

// How alike two lines are, from 0 to 1: the share of their pairs of characters they have in
// common (the Dice coefficient).
function likeness(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const pairs = new Map();
  for (let i = 0; i < a.length - 1; i++) pairs.set(a.slice(i, i + 2), (pairs.get(a.slice(i, i + 2)) ?? 0) + 1);
  let shared = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const count = pairs.get(b.slice(i, i + 2));
    if (count) {
      shared++;
      pairs.set(b.slice(i, i + 2), count - 1);
    }
  }
  return (2 * shared) / (a.length + b.length - 2);
}

/**
 * Where the file's `lines` come closest to old_string: { start, end, spacing } (0-based, end
 * exclusive), where `spacing` says they are the same apart from spaces and tabs. Old_string may
 * start and end within a line. Null when nothing in the file is much like it.
 */
function closestLines(lines, oldString) {
  const wanted = withoutBlankEnds(oldString.split(/\r?\n/)).map(squeezed);
  if (!wanted.length) return null;
  const file = lines.map(squeezed);
  const k = wanted.length;

  // The same text apart from spaces and tabs: file line `line` against old_string's line j.
  const fits = (line, j) => {
    if (k === 1) return line.includes(wanted[0]);
    if (j === 0) return line.endsWith(wanted[0]);
    if (j === k - 1) return line.startsWith(wanted[j]);
    return line === wanted[j];
  };
  for (let i = 0; i + k <= file.length; i++) {
    if (wanted.every((_, j) => fits(file[i + j], j))) return { start: i, end: i + k, spacing: true };
  }

  // Where most of old_string's lines are, each counting less the more often it is in the file.
  const where = new Map();
  file.forEach((line, i) => where.set(line, [...(where.get(line) ?? []), i]));
  const votes = new Map();
  wanted.forEach((line, j) => {
    if (!line) return; // a blank line could be any of them
    const found = where.get(line) ?? [];
    for (const i of found) votes.set(i - j, (votes.get(i - j) ?? 0) + 1 / found.length);
  });
  let best = null;
  for (const [start, weight] of votes) if (weight >= 0.5 && (!best || weight > best.weight)) best = { start, weight };

  // Or the line most like old_string's longest one.
  if (!best) {
    const anchor = wanted.reduce((longest, line, j) => (line.length > wanted[longest].length ? j : longest), 0);
    let closest = { i: -1, score: 0.6 };
    file.forEach((line, i) => {
      const score = likeness(line, wanted[anchor]);
      if (score > closest.score) closest = { i, score };
    });
    if (closest.i === -1) return null;
    best = { start: closest.i - anchor };
  }
  const start = Math.max(0, best.start);
  return { start, end: Math.min(file.length, Math.max(start + 1, best.start + k)), spacing: false };
}

// "4, 18 and 40", or "4, 18, 40, 52, 60 and 3 more"
function andList(items) {
  if (items.length > MAX_LISTED_LINES) return `${items.slice(0, MAX_LISTED_LINES - 1).join(", ")} and ${items.length - MAX_LISTED_LINES + 1} more`;
  return items.length < 2 ? String(items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

// Where `needle` is in `text`: "on line 4", or "on lines 4, 18 and 40".
function linesOf(text, needle) {
  const numbers = new Set();
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + needle.length)) {
    numbers.add(text.slice(0, index).split("\n").length);
  }
  return numbers.size === 1 ? `on line ${[...numbers][0]}` : `on lines ${andList([...numbers])}`;
}

/**
 * Why old_string isn't in the file, for the model: the text that comes closest to it, as it is
 * in the file, so it can fix the edit without reading the file again. The first line says it
 * in short, for the user.
 */
function editMiss(text, oldString) {
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_HINT_FILE_LINES) return "old_string not found";
  const found = closestLines(lines, oldString);
  if (!found) return "old_string not found, and nothing in the file is much like it.\nRead the file to see what it has now.";

  const { start, end, spacing } = found;
  const where = end - start === 1 ? `line ${start + 1}` : `lines ${start + 1}-${end}`;
  const head = spacing
    ? `old_string not found, but ${where} ${end - start === 1 ? "matches" : "match"} it apart from spaces and tabs:`
    : `old_string not found. The closest text, at ${where}, reads:`;
  const tail = spacing ? "Copy that text exactly into old_string." : "If that is what you meant to change, copy it exactly into old_string.";
  const shown = lines.slice(start, Math.min(end, start + MAX_HINT_LINES)).map((line) => (line.length > MAX_HINT_LINE_CHARS ? `${line.slice(0, MAX_HINT_LINE_CHARS)}…` : line));
  const more = end - start > MAX_HINT_LINES ? [`[… ${end - start - MAX_HINT_LINES} more lines]`] : [];
  return [head, ...shown, ...more, tail].join("\n");
}

/** Whether an edit_file call is to replace every occurrence. Some models send booleans as text. */
export const replacesAll = ({ replace_all: all }) => all === true || all === "true";

// What edit_file would write: the file's full path and new text, and how many times old_string is
// replaced in it. Throws if the edit can't be made.
function plannedEdit(args) {
  const path = safeProjectPath(args.path);
  if (!requireString(args, "old_string")) throw new Error("old_string must not be empty");
  requireString(args, "new_string");
  if (!existsSync(path)) throw new Error(`${args.path} does not exist; create it with write_file`);
  checkWritable(path);

  const text = readFileSync(path, "utf8");
  const eol = lineEnding(text);
  const oldString = text.includes(args.old_string) ? args.old_string : withLineEndings(args.old_string, eol);
  const newString = withLineEndings(args.new_string, eol);

  const count = text.split(oldString).length - 1;
  if (count === 0) throw new Error(editMiss(text, oldString));
  if (count > 1 && !replacesAll(args)) throw new Error(`old_string appears ${count} times, ${linesOf(text, oldString)}; add more context to make it unique, or set replace_all`);

  // Unlike replace, this has no special "$" patterns in new_string.
  return { path, text: text.split(oldString).join(newString), count };
}

// The full path and content of a write_file or append_file call. Throws if it can't be made.
function plannedWrite(args) {
  const content = requireString(args, "content");
  const path = safeProjectPath(args.path);
  checkWritable(path);
  return { path, content };
}

function plannedAsset(args) {
  const content = requireString(args, "content");
  return { path: safeAssetPath(args.path), content };
}

/**
 * Whether `fullPath` is a folder, and the files that deleting or moving it changes, all of which
 * are kept in memory for /undo. Throws for what undo couldn't put back as it was: a link, a .git
 * folder (another repository), or more than MAX_TRACKED_FILES files or MAX_TRACKED_MB.
 */
function filesToTrack(fullPath, shown, verb) {
  const folder = lstatSync(fullPath).isDirectory();
  const files = [];
  let bytes = 0;
  const visit = (path) => {
    const stats = lstatSync(path);
    if (stats.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (name.toLowerCase() === ".git") throw new Error(`${shown} contains a .git folder, which can't be changed`);
        visit(join(path, name));
      }
      return;
    }
    if (stats.isSymbolicLink()) throw new Error(`${shownPath(path)} is a link; use shell to ${verb} links`);
    if (!stats.isFile()) throw new Error(`${shownPath(path)} isn't a regular file; use shell to ${verb} it`);

    files.push(path);
    bytes += stats.size;
    if (files.length > MAX_TRACKED_FILES || bytes > MAX_TRACKED_MB * 1024 * 1024) {
      const size = folder ? `has more than ${MAX_TRACKED_FILES} files or ${MAX_TRACKED_MB} MB` : `is bigger than ${MAX_TRACKED_MB} MB`;
      throw new Error(`${shown} ${size}, too much to keep for undo; use shell to ${verb} it`);
    }
  };
  visit(fullPath);
  return { folder, files };
}

// Whether two existing paths are the same file, as names that differ only in case are on
// Windows and macOS.
function sameFile(a, b) {
  const [x, y] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
  return x.dev === y.dev && x.ino === y.ino;
}

// What delete_file would delete: the file or folder, whether it is a folder, and the files that
// go with it. Throws if it can't be deleted.
function plannedDelete(args) {
  const path = safeProjectPath(requireString(args, "path"), { itself: true });
  if (path === process.cwd()) throw new Error("The project folder itself can't be deleted");
  if (!existsSync(path) && !isLink(path)) throw new Error(`${args.path} does not exist`);
  checkWritable(path, { itself: true });
  return { path, ...filesToTrack(path, args.path, "delete") };
}

// What move_file would move, and the files it changes: those it moves, at both their old and
// new paths. Throws if the move can't be made.
function plannedMove(args) {
  const from = safeProjectPath(requireString(args, "from"), { itself: true });
  const to = safeProjectPath(requireString(args, "to"));
  if (from === process.cwd()) throw new Error("The project folder itself can't be moved");
  if (!existsSync(from) && !isLink(from)) throw new Error(`${args.from} does not exist`);
  checkWritable(from, { itself: true });
  if (existsSync(to)) {
    if (sameFile(from, to)) throw new Error(`${args.from} and ${args.to} are the same file; to change only the case of a name, use shell`);
    const into = statSync(to).isDirectory() ? `; to move it into that folder, include the name: ${args.to.replace(/[\\/]+$/, "")}/${basename(from)}` : "";
    throw new Error(`${args.to} already exists${into}`);
  }

  const { folder, files } = filesToTrack(from, args.from, "move");
  if (folder && isInside(from, to)) throw new Error(`${args.from} can't be moved into itself`);
  checkWritable(to, { folder });
  return { from, to, files: [...files, ...files.map((file) => join(to, relative(from, file)))] };
}

// Removes `dir` and the folders above it while they are empty, up to the project folder.
function removeEmptyFolders(dir) {
  const root = process.cwd();
  while (dir !== root && isInside(root, dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return; // not empty
    }
    dir = dirname(dir);
  }
}

function moveSync(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    // Another drive or mount, like node_modules in the Docker sandbox: copy, then delete.
    cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
    rmSync(from, { recursive: true });
  }
}

const CHECKS = {
  shell: shellCommand,
  edit_file: plannedEdit,
  write_file: plannedWrite,
  append_file: plannedWrite,
  write_asset: plannedAsset,
  delete_file: plannedDelete,
  move_file: plannedMove,
  fetch_url: (args) => webUrl(args.url),
  web_search: (args) => {
    if (!String(args?.query ?? "").trim()) throw new Error("query must not be empty");
  },
  todo_write: todoList,
  subagent: (args) => {
    if (typeof args?.task !== "string" || !args.task.trim()) throw new Error("task must say what the helper is to do");
  },
};

// Throws if a tool call that needs confirmation would fail anyway, like an edit whose
// old_string isn't in the file, so the user isn't asked to approve it. runTool checks again,
// since files can change while the user decides.
export function checkToolCall(name, args) {
  CHECKS[name]?.(args);
}

// Runs a tool and resolves to its text result, or for view_image to { content, parts }: the
// text result, and the message parts that show the image. Aborting `signal` stops a running
// shell command. File changes are recorded in `changes` (a FileChanges), if given, so they can
// be undone.
export async function runTool(name, args, { signal, changes } = {}) {
  if (name === "shell") {
    const cmd = shellCommand(args);
    if (args.background) return startInBackground(cmd, signal);
    const timeoutMs = shellTimeout(args.timeout) * 1000;
    return formatResult(await runShell(cmd, { signal, timeoutMs }), timeoutMs);
  }

  if (name === "process_output") {
    const proc = backgroundProcesses.get(args.id);
    const wait = Math.min(Math.max(0, Number(args.wait) || 0), MAX_OUTPUT_WAIT);
    await backgroundProcesses.waitForOutput(proc, wait, signal);
    return processReport(proc);
  }

  if (name === "stop_process") {
    const proc = backgroundProcesses.get(args.id);
    await proc.stop();
    return processReport(proc);
  }

  if (name === "git") {
    return runGit(args);
  }

  if (name === "read_file") {
    return readFile(args);
  }

  // The model can't take an image in a tool result: it comes in a message after the results.
  if (name === "view_image") {
    const part = imagePart(safeProjectPath(requireString(args, "path")), args.path);
    return { content: `${args.path} follows as an image.`, parts: [{ type: "text", text: `${args.path}:` }, part] };
  }

  if (name === "fetch_url") {
    return fetchUrl(args.url, { start: args.start, maxChars: MAX_TOOL_OUTPUT, signal });
  }

  if (name === "web_search") {
    return webSearch(requireString(args, "query"), { maxResults: args.max_results, signal });
  }

  // The list itself is for the user, who sees it as the call comes in (see preview.mjs).
  if (name === "todo_write") {
    return updatedTodos(args);
  }

  // A helper is a conversation of its own, which agentTurn runs (see agent-core.mjs).
  if (name === "subagent") {
    throw new Error("a helper runs in agentTurn, not as a tool of its own");
  }

  // Models often send "" or null for "the project root".
  if (name === "list_dir") {
    return listDir(args.path || ".", args.recursive);
  }

  if (name === "find_files") {
    return findFiles(requireString(args, "pattern"), args.path || ".");
  }

  if (name === "grep") {
    return grep({
      pattern: requireString(args, "pattern"),
      path: args.path || ".",
      glob: args.glob ? requireString(args, "glob") : null,
      ignoreCase: args.ignore_case,
    });
  }

  if (name === "edit_file") {
    const { path, text, count } = plannedEdit(args);
    trackChange(changes, path, () => writeFileSync(path, text));
    return count > 1 ? `ok, replaced ${count} times` : "ok";
  }

  if (name === "append_file") {
    const { path, content } = plannedWrite(args);
    trackChange(changes, path, () => {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, withLineEndings(content, existingLineEnding(path)));
    });
    return "ok";
  }

  if (name === "write_file") {
    const { path, content } = plannedWrite(args);
    trackChange(changes, path, () => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, withLineEndings(content, existingLineEnding(path)));
    });
    return "ok";
  }

  if (name === "delete_file") {
    const { path, folder, files } = plannedDelete(args);
    trackChange(changes, files, () => {
      rmSync(path, { recursive: true });
      removeEmptyFolders(dirname(path));
    });
    return folder ? `deleted ${args.path} (a folder with ${files.length === 1 ? "1 file" : `${files.length} files`})` : `deleted ${args.path}`;
  }

  if (name === "move_file") {
    const { from, to, files } = plannedMove(args);
    trackChange(changes, files, () => {
      mkdirSync(dirname(to), { recursive: true });
      moveSync(from, to);
      removeEmptyFolders(dirname(from));
    });
    return `moved ${args.from} to ${args.to}`;
  }

  if (name === "write_asset") {
    const { path, content } = plannedAsset(args);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);

    ignoreAgentFolder();
    return `saved to ${ASSET_DIR}/${args.path}`;
  }

  return `Unknown tool: ${name}`;
}

