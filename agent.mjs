#!/usr/bin/env node
import Anthropic from "@anthropic-ai/sdk";
import dotenv from "dotenv";
import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MODEL,
  INSTRUCTIONS_FILE,
  SKIPPED,
  USER_DIR,
  agentTurn,
  compactMessages,
  createMessages,
  readProjectInstructions,
  readUserInstructions,
} from "./src/agent-core.mjs";
import { FileChanges, combineChanges } from "./src/changes.mjs";
import { DEFAULT_CLAUDE_MODEL, EFFORTS, claudeEfforts, dropThinking, fetchClaudeModels, isClaudeModel } from "./src/claude.mjs";
import { USAGE, parseArgs } from "./src/cli-args.mjs";
import { commandPath, commandTask, findCommand, isCommandLine, loadCommands, nearCommand, shellLine } from "./src/commands.mjs";
import { ContextWindow, fetchModels, isOverflowError, modelInfo } from "./src/context.mjs";
import { imagePart, imagePathsIn } from "./src/images.mjs";
import { mentionParts } from "./src/mentions.mjs";
import { createMarkdownWriter } from "./src/markdown.mjs";
import { completeLine } from "./src/complete.mjs";
import { createInput } from "./src/input.mjs";
import { commandEnding, previewFileChange, previewToolCall, previewToolResult } from "./src/preview.mjs";
import { backgroundProcesses, killCommands } from "./src/processes.mjs";
import { OLD_PERMISSIONS_FILE, PERMISSIONS_FILE, allows, loadRules, oldRules, ruleFor, saveRules } from "./src/permissions.mjs";
import { runInSandbox } from "./src/sandbox.mjs";
import { loadSettings } from "./src/settings.mjs";
import { commandStatus, fitLine, gitState, statusText } from "./src/statusline.mjs";
import { McpServers } from "./src/mcp.mjs";
import { deleteSession, listSessions, loadHistory, loadSession, newSessionFile, saveHistory, saveSession, searchSessions } from "./src/sessions.mjs";
import { createStatus } from "./src/status.mjs";
import { displayWidth, glyphs, hasColors, onlyStyles, plainText, theme, truncateEnd, visible } from "./src/theme.mjs";
import { formatResult, needsConfirmation, runShell } from "./src/tools.mjs";
import {
  banner,
  changedFileLine,
  commandLines,
  confirmPrompt,
  createLineWriter,
  detailLines,
  excerpt,
  formatDuration,
  formatTokens,
  helpLines,
  lineWidth,
  markdownAsText,
  nameList,
  numberedLines,
  outcomeLine,
  plural,
  questionLine,
  taskFooter,
  toolCallLine,
  toolLabel,
} from "./src/ui.mjs";

// Settings come from the .env next to this file, not the current directory, so the agent
// can be started from any project folder.
const AGENT_DIR = dirname(fileURLToPath(import.meta.url));
const ENV_FILE = join(AGENT_DIR, ".env");
dotenv.config({ path: ENV_FILE, quiet: true });

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(AGENT_DIR, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
})();

const cliArgs = process.argv.slice(2);
let options;
let firstTask;
try {
  ({ options, task: firstTask } = parseArgs(cliArgs));
} catch (error) {
  console.error(theme.danger(`${error.message}\nRun with --help for the options.`));
  process.exit(2);
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}
if (options.version) {
  console.log(VERSION ?? "unknown");
  process.exit(0);
}

// With --print, the agent runs one task without reading the terminal: the reply goes to stdout,
// and everything else (tool calls, errors, usage) to stderr, so a script gets just the reply.
// (Starting the sandbox needs to know too, before anything else is set up.)
const HEADLESS = options.print || options.json; // --json implies --print

// Settings files (see settings.mjs): the project's .phi-agent/settings.json over the user's own
// ~/.phi-agent/settings.json, and both over .env. Options on the command line win over them.
const { settings, from: settingsFrom, files: settingsFiles, problems: settingsProblems } = loadSettings();

// OpenRouter's key is for the models it has, like openai/gpt-4o-mini; Anthropic's for Claude
// models through the Claude API, like claude-opus-5-6. Either will do, or both.
if (!process.env.OPENROUTER_API_KEY && !process.env.ANTHROPIC_API_KEY) {
  console.error(
    theme.danger(
      `Neither OPENROUTER_API_KEY nor ANTHROPIC_API_KEY is set. Add one to ${ENV_FILE} or to your environment: OpenRouter's for its models, Anthropic's for Claude models through the Claude API.`,
    ),
  );
  process.exit(1);
}

const openai = process.env.OPENROUTER_API_KEY ? new OpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey: process.env.OPENROUTER_API_KEY }) : null;
const claude = process.env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) : null;

// Why a model can't be used, for want of its API key, or null.
function keyProblem(name) {
  if (isClaudeModel(name) && !claude) {
    return `${name} is a Claude API model: it needs ANTHROPIC_API_KEY in .env. Through OpenRouter, Claude models start with anthropic/.`;
  }
  if (!isClaudeModel(name) && !openai) {
    return `${name} is an OpenRouter model: it needs OPENROUTER_API_KEY in .env. Claude API models start with claude-, like ${DEFAULT_CLAUDE_MODEL}.`;
  }
  return null;
}

let model = options.model || settings.model || process.env.MODEL || (openai ? DEFAULT_MODEL : DEFAULT_CLAUDE_MODEL);
if (keyProblem(model)) {
  const from = !options.model && settings.model ? ` The model is set in ${settingsFrom.model}.` : "";
  console.error(theme.danger(`${keyProblem(model)}${from}`));
  process.exit(1);
}

// With --sandbox (or SANDBOX=docker in .env, or "sandbox": true in a settings file), this process
// only starts the agent in a Docker container, attached to this terminal, and exits with its
// exit code.
const IN_SANDBOX = process.env.PHI_AGENT_SANDBOX === "1";
// `npm run agent --sandbox`, without the "--", leaves the flag to npm, which passes it on as
// npm_config_sandbox. Honor it rather than run outside the sandbox the user asked for.
const sandboxRequested = options.sandbox || settings.sandbox || process.env.SANDBOX === "docker" || process.env.npm_config_sandbox === "true";
if (!IN_SANDBOX && sandboxRequested) {
  process.exit(
    await runInSandbox({
      agentDir: AGENT_DIR,
      agentArgs: cliArgs.filter((arg) => arg !== "--sandbox"),
      // --print only reads input that is piped in. Attaching a terminal would leave the agent
      // in the container waiting for input that the user never types.
      attachInput: !HEADLESS || !process.stdin.isTTY,
      info: (text) => console.error(theme.muted(text)),
      warn: (text) => console.error(theme.danger(text)),
    }),
  );
}

// The project folder, as the user knows it: in the sandbox, where it is at /workspace, the folder
// it is on the host.
const projectDir = IN_SANDBOX ? process.env.PHI_AGENT_HOST_PROJECT || process.cwd() : process.cwd();

// What is wrong in the settings files, said once: by the agent in the sandbox, if there is one.
for (const problem of settingsProblems) console.error(theme.warning(`${glyphs.warn} ${problem}`));

// --effort, "effort" in a settings file, or EFFORT in .env: how much a model that takes a level
// thinks, from low to max. Null for as much as each model does by itself. /effort changes it.
const envEffort = EFFORTS.find((level) => level === process.env.EFFORT?.trim().toLowerCase()) ?? null;
if (!options.effort && !settings.effort && process.env.EFFORT?.trim() && !envEffort) {
  console.error(theme.warning(`${glyphs.warn} EFFORT=${process.env.EFFORT} isn't a level (${EFFORTS.join(", ")}), so each model uses its default.`));
}
let effort = options.effort ?? settings.effort ?? envEffort;

// The MCP servers in the user's own settings (see mcp.mjs) start with the agent, in the
// background; a task waits a while for them (see waitForMcp), so their tools are there.
const mcp = new McpServers(settings.mcpServers ?? {}, { cwd: process.cwd(), clientVersion: VERSION ?? "1.0.0" });
mcp.start();

// For Tab completion.
const COMMANDS = ["/help", "/clear", "/resume", "/compact", "/diff", "/undo", "/plan", "/model", "/effort", "/processes", "/stop", "/permissions", "/mcp", "/exit", "/quit"];

// The user's own slash commands (see commands.mjs), read afresh each time, so a command file
// that was added or changed works at once.
function customCommands() {
  return loadCommands({ builtIn: COMMANDS }).commands;
}

// Plan mode (/plan, or --plan): tasks only look around and end in a plan.
let planMode = options.plan;

// Commands, like the processes the model left running in the background, end with the agent,
// however it ends. (Quitting normally stops them before this.) On POSIX they have their own
// process group, so closing the terminal wouldn't stop them otherwise. So do the MCP servers.
process.on("exit", () => {
  killCommands();
  mcp.kill();
});
for (const [signal, code] of [
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  process.on(signal, () => process.exit(code));
}

let messages;
const context = new ContextWindow();
// What the model lists say about each model (OpenRouter's, and the Claude API's), once one is
// in, and which of the two are: "openrouter", "claude".
let models = null;
const listed = new Set();

// Requests of a conversation through OpenRouter go to the provider that has its prompt cached.
let sessionId = randomUUID();

// The conversation's saved file and what the list of saved conversations shows about it:
// { file, created, title, lastTask, tasks }. Null until it is first saved.
let session = null;
let saveFailed = false;

// Starts a conversation with the project's AGENTS.md and the user's own, read afresh. Returns
// the instructions files it follows, for the banner, like ["AGENTS.md"].
function newConversation() {
  const instructions = readProjectInstructions();
  const userInstructions = readUserInstructions();
  messages = createMessages({ instructions, userInstructions, sandbox: IN_SANDBOX });
  context.reset();
  session = null;
  sessionId = randomUUID();
  return [instructions != null && INSTRUCTIONS_FILE, userInstructions != null && `~/${USER_DIR}/${INSTRUCTIONS_FILE}`].filter(Boolean);
}

// Text on one line, cut to `max` characters.
function oneLine(text, max = 80) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// Saves the conversation in .agent/sessions, so that it can be continued later. `task` is the
// task that just ran, if any; the first one names the conversation in /resume's list.
function saveConversation(task) {
  if (messages.length < 2) return;
  session ??= { file: newSessionFile(), created: new Date().toISOString(), title: oneLine(task ?? "untitled"), lastTask: null, tasks: 0 };
  if (task != null) {
    session.tasks++;
    session.lastTask = oneLine(task);
  }
  const { file, ...about } = session;
  try {
    saveSession(file, { ...about, model, messages });
  } catch (error) {
    if (!saveFailed) print(warning(`Couldn't save the conversation: ${error.message}`));
    saveFailed = true;
  }
}

// Continues a saved conversation, which is saved to its own file from now on. Its system prompt
// is written afresh, since the project's AGENTS.md may have changed, so Claude's thinking from
// before no longer matches the conversation.
function resumeConversation(saved) {
  newConversation();
  messages.push(...saved.messages.slice(1));
  dropThinking(messages);
  const { file, created, title, lastTask, tasks } = saved;
  session = { file, created, title, lastTask, tasks: tasks ?? 0 };
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

// "today 14:05", "yesterday 09:12" or "Nov 19 17:30", in the local time zone.
function when(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "some time ago";
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000);
  if (days === 0) return `today ${time}`;
  if (days === 1) return `yesterday ${time}`;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

// What a resumed conversation was about: its first and last task, and the last reply.
function showResumed(saved) {
  const tasks = saved.tasks ?? 0;
  print(`${theme.accent(glyphs.arrow)} Continuing ${theme.strong(saved.title || "untitled")} ${theme.muted(`from ${when(saved.updated)} · ${plural(tasks, "task")}`)}`);
  if (saved.lastTask && tasks > 1) print(theme.muted(`  Last task: ${saved.lastTask}`));
  const reply = messages.findLast((message) => message.role === "assistant" && typeof message.content === "string" && message.content.trim());
  if (reply) {
    const lines = reply.content.trim().split("\n");
    const shown = [...lines.slice(0, 4).map(markdownAsText), ...(lines.length > 4 ? ["…"] : [])];
    shown.forEach((line, i) => print(theme.muted(`  ${i === 0 ? "Last reply: " : ""}${line}`)));
  }
}

// The model lists load in the background. Until the model's has (or if it can't), the context
// window is assumed to be 128k tokens and the usage line shows the context in tokens, not
// percent, and the model is assumed to see images.
function loadModels(source, fetchList) {
  fetchList().then(
    (list) => {
      models = new Map([...(models ?? []), ...list]);
      listed.add(source);
      context.limit = modelInfo(models, model)?.contextLength ?? null;
    },
    () => {},
  );
}
if (openai) loadModels("openrouter", () => fetchModels(openai));
if (claude) loadModels("claude", () => fetchClaudeModels(claude));

// What the model list says about a model (by default, the one in use), for requests.
function aboutModel(name = model) {
  return modelInfo(models, name);
}

function canSeeImages(name = model) {
  return modelInfo(models, name)?.images !== false;
}

// Replies go to stdout, and everything else to stderr without a terminal (see HEADLESS).
const messageOutput = HEADLESS ? process.stderr : output;

const info = (text) => theme.muted(text);
const warning = (text) => theme.warning(`${glyphs.warn} ${text}`);
const failure = (text) => theme.danger(`${glyphs.fail} ${text}`);

// Ctrl+C cancels the running task (and drops messages entered for after it), or quits when
// the agent is idle at the prompt. Ctrl+D (end of input) closes the input: open prompts give
// up, but a running task finishes.
let activeTask = null;
let userInput = null;
if (!HEADLESS) {
  userInput = createInput({
    onQueued: () => print(info(`  ${glyphs.arrow} Queued: runs after the current task`)),
    // The up arrow brings back what was entered in this project before.
    history: loadHistory(),
    onHistory: (lines) => {
      try {
        saveHistory(lines);
      } catch {
        // A read-only project just doesn't keep its history.
      }
    },
    completer: (line) =>
      completeLine(line, {
        commands: [...COMMANDS, ...[...customCommands().keys()].map((name) => `/${name}`)],
        choices: { "/model": models ? [...models.keys()] : [], "/effort": [...(effortLevels() ?? EFFORTS), "default"] },
      }),
    // A line ended with "\" goes on in the next one.
    continuationPrompt: `${theme.muted(glyphs.continued)} `,
    // Ctrl+R searches what was entered before: "search: pars ❯ fix the parser".
    searchPrompt: (query, { found }) => `${found ? theme.muted("search:") : theme.warning("no match:")} ${query} ${theme.accent(glyphs.prompt)} `,
  });
  userInput.onInterrupt(() => {
    // At the prompt, Ctrl+C throws away what was typed, and with nothing typed, quits.
    if (!activeTask) return userInput.discardDraft() || userInput.close();
    activeTask.abort();
    const dropped = userInput.clearQueue();
    if (dropped) print(info(`  Dropped ${plural(dropped, "queued message")}`));
  });
}

// A spinner shows what the agent is waiting on. It steps aside while the user types ahead.
const status = createStatus({
  output: HEADLESS ? { isTTY: false } : output,
  paused: () => Boolean(userInput?.typing),
  hint: "Ctrl+C to cancel",
});
userInput?.beforeKeypress(() => status.erase());

// The model's replies, rendered as markdown as they stream into a terminal. Without colors
// (NO_COLOR, say), rendering would only hide what marks code, so the markdown stays as it is.
const replyWriter = createMarkdownWriter({
  write: (text) => output.write(text),
  columns: () => output.columns || 80,
  enabled: Boolean(output.isTTY) && !HEADLESS && hasColors(),
});

// Ends the reply's line in progress, if any, so other output starts on a line of its own.
function endLine() {
  replyWriter.endLine();
}

// The usage as fields for --json: token counts by name, and the cost in dollars, if known.
function usageJson(usage) {
  return { requests: usage.requests, input_tokens: usage.input, output_tokens: usage.output, cached_tokens: usage.cached, cost: usage.cost, cost_estimated: usage.estimated };
}

// Prints a line of output, on its own line, in place of the spinner (which comes back after). What
// it quotes, like an error or a file's name, can't change the terminal: only colors get through.
function print(text = "") {
  status.erase();
  endLine();
  messageOutput.write(`${onlyStyles(text)}\n`);
}

function printLines(lines) {
  for (const line of lines) print(line);
}

// What was shown last in a task, for spacing: a blank line goes between the model's text and
// tool calls, and around a tool call that shows more than its own line, like a diff.
// "none" at the start of a task, then "text", "tool" (a call on one line), "details" (a call
// with lines under it) or "info" (like what a task changed).
let lastBlock = "none";

function startBlock(kind) {
  if (lastBlock !== "none" && (kind !== lastBlock || kind === "details")) print();
  lastBlock = kind;
}

// Writes streamed text from the model: markdown, or with `style` (like a dimmed summary) as it is.
function writeToken(text, style = null) {
  const token = plainText(text);
  status.stop();
  if (lastBlock !== "text") {
    // Blank tokens before the text starts would only push it down.
    if (!token.trim()) return;
    startBlock("text");
    replyWriter.reset();
  }
  if (style) replyWriter.write(style(token), { plain: true });
  else replyWriter.write(token);
}

const WRITING = { write_file: "Writing", write_asset: "Writing", append_file: "Appending to", edit_file: "Editing", delete_file: "Deleting" };

// What a running tool is doing, like "Running the command".
function runningText({ name, args }) {
  if (name === "shell") return args?.background ? "Starting the command in the background" : "Running the command";
  if (name === "process_output") return `Waiting for output from process ${args?.id}`;
  if (name === "stop_process") return `Stopping process ${args?.id}`;
  if (name === "fetch_url") return `Fetching ${URL.parse(args?.url)?.host ?? "the page"}`;
  if (name === "subagent") return "Starting a helper";
  return `Running ${toolLabel(name)}`;
}

// When the tool call running now started, for how long a command took.
let toolStartedAt = 0;

function activityText(activity) {
  // What a helper (the subagent tool) is doing: "Helper · Find the config loader", or the tool it runs.
  if (activity.subagent) return `Helper · ${activity.type === "waiting" ? helper.about : activityText({ ...activity, subagent: false })}`;
  if (activity.type === "waiting") return currentStep ?? "Thinking";
  if (activity.type === "compacting") return "Summarizing the conversation to free up context";
  if (activity.type === "running") return runningText(activity);
  // A tool call streaming in, like the content of a file the model is writing.
  let doing = activity.name === "shell" ? "Preparing a command" : `Preparing ${activity.name}`;
  if (activity.path && WRITING[activity.name]) doing = `${WRITING[activity.name]} ${activity.path}`;
  return activity.chars >= 1000 ? `${doing} · ${formatTokens(activity.chars)} characters` : doing;
}

function showActivity(activity) {
  // A command's time counts from when it starts, not from when it was asked about.
  if (activity.type === "running") toolStartedAt = Date.now();
  if (!status.enabled) return;
  endLine(); // the spinner needs a line of its own
  status.set(activityText(activity));
}

// The step of the model's to-do list (see todo_write) it is working on, like "Step 2 of 5: Add
// tests", which the spinner shows while it waits on the model. Each task starts without one.
let currentStep = null;

function followTodos(args) {
  const todos = Array.isArray(args?.todos) ? args.todos : [];
  const index = todos.findIndex((todo) => todo?.status === "in_progress");
  currentStep = index >= 0 ? `Step ${index + 1} of ${todos.length}: ${String(todos[index].content ?? "").trim()}` : null;
}

// The helper (see the subagent tool) at work now, if any: what it does, when it started, and how
// many tool calls it made, for the line after it.
const helper = { about: "Looking around", startedAt: 0, calls: 0 };

// A helper's tool call, under the helper's line: dimmed, and without what it would show under it.
function showHelperCall(name, args) {
  helper.calls++;
  print(`  ${toolCallLine(name, previewToolCall(name, args).summary)}`);
}

// How a helper's tool call went, when it didn't: an error, or that the user skipped it.
function showHelperResult(name, result) {
  if (result.status === "skipped") print(`    ${theme.muted(`${glyphs.skip} Skipped`)}`);
  else if (result.status === "error") printLines(detailLines(previewToolResult(name, result)).map((line) => `  ${line}`));
}

function showToolCall(name, args, { subagent = false } = {}) {
  status.stop();
  if (subagent) return showHelperCall(name, args);
  if (name === "todo_write") followTodos(args);
  if (name === "subagent") Object.assign(helper, { about: String(args?.description || "Looking around").trim(), startedAt: Date.now(), calls: 0 });
  const { summary, lines } = previewToolCall(name, args);
  startBlock(lines.length ? "details" : "tool");
  print(toolCallLine(name, summary));
  printLines(detailLines(lines));
  toolStartedAt = Date.now();
}

// How a command ended (see commandEnding), or that it went well, and how long it took.
function withDuration(ending) {
  const ms = Date.now() - toolStartedAt;
  const took = ms >= 100 ? formatDuration(ms) : null; // "0.0s" would say nothing
  if (!ending) return { kind: "ok", text: took ?? "done" };
  return ending.kind === "error" && took ? { ...ending, text: `${ending.text} · ${took}` } : ending;
}

function showToolResult(name, result, { subagent = false } = {}) {
  status.stop();
  if (subagent) return showHelperResult(name, result);
  const lines = previewToolResult(name, result);
  // A helper's report, and how much it took to find.
  if (name === "subagent" && result.status === "ok") lines.push({ kind: "ok", text: `${plural(helper.calls, "tool call")} · ${formatDuration(Date.now() - helper.startedAt)}` });
  // (A command started in the background ends with a note on how it is doing.)
  if (name === "shell" && result.status === "ok") {
    lines.push(withDuration(["error", "note"].includes(lines.at(-1)?.kind) ? lines.pop() : null));
  }
  if (result.status === "skipped" && !HEADLESS) lines.push({ kind: "note", text: `${glyphs.skip} Skipped${result.content === SKIPPED ? "" : ", and told the model why"}` });
  if (!lines.length) return;
  if (lastBlock === "tool") lastBlock = "details";
  printLines(detailLines(lines));
}

const CONTEXT_CHANGES = {
  trimmed: () => info("Removed old tool output to make room in the model's context."),
  compacted: () => info("Summarized the earlier conversation to make room in the model's context."),
  compactFailed: ({ error }) => warning(`Couldn't summarize the earlier conversation: ${error.message}`),
};

function showContextChange(change) {
  status.stop();
  startBlock("info");
  print(CONTEXT_CHANGES[change.type](change));
}

// What happened to a reply along the way (see agentTurn and streamClaudeReply).
const NOTICES = {
  cutOff: () => info(`The reply stopped at the model's output limit. Say "continue" for the rest.`),
  fallback: ({ from, to, category }) => warning(`${from ?? "The model"} declined this${category ? ` (${category})` : ""}, so ${to ?? "another model"} took over.`),
  retry: ({ error }) => warning(`The reply broke off (${error.message}), so the agent asks again.`),
};

function showNotice(notice) {
  const line = NOTICES[notice.type]?.(notice);
  if (!line) return;
  status.stop();
  startBlock("info");
  print(line);
}

// The terminal's bell, which can flash the window or mark its tab, rings when the agent needs
// the user after working for a while, since they may have turned to something else: at a
// confirmation, or at the end of a long task. "bell": false in a settings file, or BELL=off in
// .env, silences it.
const BELL_AFTER_CONFIRM_MS = 10_000;
const BELL_AFTER_TASK_MS = 30_000;
const BELL_ON = settings.bell ?? process.env.BELL !== "off";
let taskStartedAt = 0;

function bell() {
  if (output.isTTY && !HEADLESS && BELL_ON) output.write("\x07");
}

// Tool calls allowed for good in this project (see permissions.mjs). A rule the user adds is
// saved, or if it can't be, kept until the agent quits. The user's own settings can allow tool
// calls in all their projects too ("allow" in ~/.phi-agent/settings.json).
let rules = loadRules(projectDir) ?? [];
const settingsRules = settings.allow ?? [];

// Uses `changed` as the project's rules from now on, and saves them. Returns why they couldn't be
// saved, or null. The sandbox can't: nothing in it can change what runs without asking outside.
function changeRules(changed) {
  rules = changed;
  if (IN_SANDBOX) return "the sandbox can't change your settings";
  try {
    saveRules(rules, projectDir);
    return null;
  } catch (error) {
    return error.message;
  }
}

function describeRule(rule) {
  if (rule.startsWith("shell: ")) return `commands that start with "${rule.slice(7)}" run`;
  if (rule.startsWith("fetch_url: ")) return `pages on ${rule.slice(11)} are fetched`;
  return `${toolLabel(rule)} runs`;
}

function allowForGood(rule) {
  const problem = changeRules([...new Set([...rules, rule])]);
  if (problem) print(outcomeLine(`Allowed until you quit: the rule couldn't be saved (${problem}).`, { style: theme.warning, symbol: glyphs.warn }));
  else printLines(detailLines([{ kind: "ok", text: `From now on, ${describeRule(rule)} without asking here.` }]));
}

// Rules used to be saved in the project, where anyone who can commit to it, or a command run in it,
// could add some. If there are any, the user says once whether they are theirs.
async function adoptOldRules() {
  const found = oldRules();
  if (!found.length || IN_SANDBOX || loadRules(projectDir)) return;
  print(warning(`This project's ${OLD_PERMISSIONS_FILE} lets these through without asking:`));
  printLines(found.map((rule) => `  ${theme.muted(glyphs.bullet)} ${visible(describeRule(rule))}`));
  print(info("  It no longer counts, since anyone can commit that file: rules are kept in your home folder now."));
  if (!process.stdin.isTTY) return;
  const keep = await askYesNo("Did you allow these yourself, and want to keep them?");
  const problem = changeRules(keep ? found : []);
  if (problem) print(warning(`This couldn't be saved: ${problem}`));
  else print(info(keep ? `Saved in ${PERMISSIONS_FILE}. /permissions lists them.` : "Then the agent asks again."));
  print();
}

async function confirmTool(name, args, signal) {
  if (!needsConfirmation(name, args) || options.yes || allows([...rules, ...settingsRules], name, args)) return true;
  // A command that chains others, one that does damage that can't be undone, or reading a file
  // that may hold secrets, has no "always".
  const rule = ruleFor(name, args);
  if (HEADLESS) {
    const how = rule ? 'Run with --yes, or allow it for good by answering "a" in an interactive session.' : "Run with --yes to approve it.";
    print(outcomeLine(`Skipped: it needs approval. ${how}`, { style: theme.warning, symbol: glyphs.skip }));
    return false;
  }

  if (Date.now() - taskStartedAt >= BELL_AFTER_CONFIRM_MS) bell();
  status.stop();
  endLine();
  let { cut = false } = previewToolCall(name, args);
  for (;;) {
    const said = (await userInput.ask(confirmPrompt(name, args, rule, glyphs, output.columns, { cut }), signal))?.trim() ?? "";
    if (lastBlock === "tool") lastBlock = "details";
    const answer = said.toLowerCase();
    if (answer === "y" || answer === "yes") return true;
    if (["", "n", "no"].includes(answer)) return false;
    if (answer === "a" || answer === "always") {
      if (rule) {
        allowForGood(rule);
        return true;
      }
      print(outcomeLine("This always asks: answer y to let it through once."));
    } else if (answer === "v") {
      if (cut) printLines(detailLines(previewToolCall(name, args, { full: true }).lines));
      else print(outcomeLine("That is all of it."));
      cut = false;
    } else {
      return said;
    }
  }
}

// Asks the user something outside a task. Ctrl+C says no, rather than quitting the agent.
async function askYesNo(question, choices = "y/N") {
  const controller = new AbortController();
  activeTask = controller;
  try {
    const answer = await userInput.ask(questionLine(question, choices), controller.signal);
    return /^y(es)?$/i.test(answer?.trim() ?? "");
  } finally {
    activeTask = null;
  }
}

// /permissions lists what runs without asking; /permissions remove <n> takes a rule back.
function permissions(argument) {
  const remove = argument.match(/^remove\s+(\d+)$/i);
  if (remove) {
    const rule = rules[Number(remove[1]) - 1];
    if (!rule) {
      print(warning(`There's no rule ${remove[1]}. /permissions lists them.`));
      return;
    }
    const problem = changeRules(rules.filter((other) => other !== rule));
    print(problem ? warning(`Removed until you quit: the rules couldn't be saved (${problem}).`) : info(`Removed: ${describeRule(rule)} without asking.`));
    return;
  }
  if (argument) {
    print(warning("Use /permissions to list the rules, and /permissions remove <n> to remove one."));
    return;
  }

  if (options.yes) print(warning("--yes is on: every tool call runs without asking."));
  if (settingsRules.length) {
    print(theme.strong(`Runs without asking in all your projects, from ${settingsFrom.allow}`));
    printLines(settingsRules.map((rule) => `  ${theme.muted(glyphs.bullet)} ${describeRule(rule)}`));
    print(info("Change these in that file."));
    if (rules.length) print();
  }
  if (!rules.length) {
    if (!settingsRules.length) print(info('Nothing runs without asking yet. Answer "a" at a confirmation to allow something for good.'));
    return;
  }
  print(theme.strong("Runs without asking in this project"));
  printLines(numberedLines(rules.map(describeRule)));
  print(info(`Remove one with /permissions remove <n>. The rules are saved in ${PERMISSIONS_FILE}.`));
}

// The file changes of each task that changed files, newest last, for /undo.
const undoStack = [];
let sessionCost = 0;
let sessionEstimated = false;

function newUsage() {
  return { requests: 0, input: 0, output: 0, cached: 0, cost: null, estimated: false };
}

function addUsage(total, usage) {
  total.requests++;
  total.input += usage.prompt_tokens ?? 0;
  total.output += usage.completion_tokens ?? 0;
  total.cached += usage.prompt_tokens_details?.cached_tokens ?? 0;
  // OpenRouter reports what the request cost; for the Claude API, it is estimated from list prices.
  if (typeof usage.cost === "number") {
    total.cost = (total.cost ?? 0) + usage.cost;
    if (usage.cost_estimated) total.estimated = true;
  }
}

// After a task or /compact: how long it took, what it cost, and how full the model's context is.
function showFooter(usage, startedAt) {
  sessionCost += usage.cost ?? 0;
  if (usage.estimated) sessionEstimated = true;
  startBlock("info");
  print(taskFooter({ elapsed: Date.now() - startedAt, usage, sessionCost, sessionEstimated, context }, messageOutput.columns));
}

// How the agent reaches a model (by default, the one in use), for agentTurn and compactMessages.
// `maxRounds` ("maxToolRounds" in a settings file) is for agentTurn: unset, it takes
// MAX_TOOL_ROUNDS from .env, or its default. The MCP servers' tools come with the agent's own.
function modelOptions(name = model) {
  return {
    openai,
    claude,
    model: name,
    sessionId,
    modelInfo: aboutModel(name),
    effort,
    canSeeImages: canSeeImages(name),
    maxRounds: settings.maxToolRounds,
    moreTools: mcp.servers.length ? mcp : null,
  };
}

// How long the first task waits for the MCP servers to start; one that starts later has its tools
// from the next request on.
const MCP_WAIT_MS = 15_000;
let mcpWaited = false;

// Before the first task: waits for the MCP servers to start (or `signal` to abort), and says which
// couldn't, once.
async function waitForMcp(signal) {
  if (mcpWaited || !mcp.servers.length) return;
  if (mcp.servers.some((server) => server.state === "starting")) {
    if (status.enabled) status.set("Starting the MCP servers");
    await Promise.race([mcp.ready(MCP_WAIT_MS), new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }))]);
    status.stop();
  }
  if (signal?.aborted) return;
  mcpWaited = true;
  for (const server of mcp.servers.filter(({ state }) => state === "failed")) {
    print(warning(`The ${server.name} MCP server isn't running: ${server.error?.message ?? "it failed"}. /mcp lists the servers.`));
  }
}

function showError(error, signal) {
  startBlock("info");
  if (signal.aborted) return print(theme.warning(`${glyphs.skip} Cancelled`));
  print(failure(error.message));
  if (isOverflowError(error)) print(info("  The conversation is too long for this model. /compact summarizes it; /clear starts over."));
}

// The files a task for `name` (a model) names, as message parts: its images (see taskImages),
// and its @-mentioned text files (see mentionParts), saying which were attached and which were
// left out.
function taskAttachments(task, name = model) {
  const parts = taskImages(task, name);
  const mentions = mentionParts(task);
  for (const part of mentions.parts) {
    parts.push({ type: "text", text: part.text });
    print(info(`${glyphs.arrow} Attached ${part.shown}`));
  }
  for (const { shown, reason } of mentions.leftOut) print(warning(`Left out ${shown}: ${reason}`));
  return parts;
}

// The images a task for `name` (a model) names (see imagePathsIn), as message parts, saying
// which were attached.
function taskImages(task, name = model) {
  const paths = imagePathsIn(task);
  if (!paths.length) return [];
  if (!canSeeImages(name)) {
    print(warning(`${name} can't see images, so the model only gets their names. /model switches to one that can.`));
    return [];
  }
  const parts = [];
  for (const path of paths) {
    try {
      parts.push(imagePart(path));
      print(info(`${glyphs.arrow} Attached ${path}`));
    } catch (error) {
      print(warning(`Couldn't attach ${error.message}`));
    }
  }
  return parts;
}

// Runs a task. `title`, if given, is what the user entered for it, like "/review src", which
// stands for it in the list of saved conversations. `taskModel`, if given, is the model for
// this task only, like the one a command's file names; the context window is that model's while
// it runs.
async function runTask(task, { title = task, model: taskModel = model } = {}) {
  const controller = new AbortController();
  const changes = new FileChanges();
  const usage = newUsage();
  const saved = [];
  lastBlock = "none";
  currentStep = null;
  const attachments = taskAttachments(task, taskModel);
  activeTask = controller;
  taskStartedAt = Date.now();
  let streamed = false;
  if (taskModel !== model) context.limit = aboutModel(taskModel)?.contextLength ?? null;

  try {
    await waitForMcp(controller.signal);
    const reply = await agentTurn({
      ...modelOptions(taskModel),
      task,
      attachments,
      planMode,
      messages,
      changes,
      context,
      confirmTool,
      signal: controller.signal,
      onToolCall: showToolCall,
      onToolResult: (name, result, nested) => {
        if (name === "write_asset" && result.status === "ok") saved.push(result.content.replace(/^saved to /, ""));
        showToolResult(name, result, nested);
      },
      onUsage: (requestUsage) => addUsage(usage, requestUsage),
      onToken: (token) => {
        streamed = true;
        writeToken(token);
      },
      onActivity: showActivity,
      onContextChange: showContextChange,
      onNotice: showNotice,
    });
    // Replies arrive through onToken, so only print here if nothing was streamed.
    if (!streamed && reply) {
      startBlock("text");
      print(reply);
    }
  } catch (error) {
    status.stop();
    showError(error, controller.signal);
  } finally {
    activeTask = null;
    status.stop();
    endLine();
    if (taskModel !== model) context.limit = aboutModel()?.contextLength ?? null;
  }

  const changed = changes.paths;
  if (changed.length) {
    undoStack.push(changes);
    startBlock("info");
    print(info(`Changed ${nameList(changed)} · /diff shows how, /undo reverts`));
  }
  if (saved.length) {
    startBlock("info");
    print(info(`Saved ${nameList(saved)}`));
  }
  showFooter(usage, taskStartedAt);
  saveConversation(title);
  if (Date.now() - taskStartedAt >= BELL_AFTER_TASK_MS) bell();
}

// /diff: how the last task changed files. /diff all: how all of them since the agent started did,
// taken together. /diff <path>: how they changed a file (or those in a folder), all of it.
function showDiff(argument) {
  if (!undoStack.length) {
    print(info("The agent hasn't changed any files yet. (What its commands change doesn't show here: git diff does.)"));
    return;
  }
  const all = argument.toLowerCase() === "all";
  const path = all || !argument ? "" : relative(process.cwd(), resolve(argument.replace(/^@/, ""))).replaceAll("\\", "/");
  const files = combineChanges(all || path ? undoStack : undoStack.slice(-1)).filter((file) => !path || file.path === path || file.path.startsWith(`${path}/`));
  if (!files.length) {
    print(info(path ? `The agent hasn't changed ${path}.` : "Taken together, the changes come to nothing."));
    return;
  }
  const changes = files.map((file) => previewFileChange(file, { full: Boolean(path) }));
  for (const [index, change] of changes.entries()) {
    if (index) print();
    print(changedFileLine(change));
    printLines(detailLines(change.lines));
  }
  if (changes.some(({ cut }) => cut)) print(info("/diff <path> shows all of a file's changes."));
}

const UNDO_RESULTS = {
  restored: (path) => `${theme.success(glyphs.ok)} Restored ${path}`,
  deleted: (path) => `${theme.success(glyphs.ok)} Deleted ${path} ${info("(the agent created it)")}`,
  kept: (path) => warning(`Kept ${path}: it changed again after the agent wrote it`),
};

function undo() {
  const changes = undoStack.pop();
  if (!changes) {
    print(info("Nothing to undo."));
    return;
  }

  const results = changes.undo();
  for (const { path, action } of results) print(UNDO_RESULTS[action](path));

  // Tell the model, which would otherwise assume its changes are still there.
  const reverted = results.filter(({ action }) => action !== "kept").map(({ path }) => path);
  if (reverted.length) {
    messages.push({
      role: "user",
      content: `(I undid your changes to ${reverted.join(", ")}. Those files are back to how they were before you changed them.)`,
    });
  }
}

// Replaces the conversation so far with a summary the model writes, which is shown as it comes.
async function compact() {
  if (messages.length < 3) {
    print(info("Nothing to compact yet."));
    return;
  }

  const controller = new AbortController();
  const usage = newUsage();
  const before = context.estimate(messages);
  const startedAt = Date.now();
  lastBlock = "none";
  activeTask = controller;
  showActivity({ type: "compacting" });
  try {
    await compactMessages({
      ...modelOptions(),
      messages,
      context,
      signal: controller.signal,
      onUsage: (requestUsage) => addUsage(usage, requestUsage),
      onToken: (token) => writeToken(token, theme.muted),
      onNotice: showNotice,
    });
    endLine();
    context.reset();
    startBlock("info");
    print(`${theme.success(glyphs.ok)} Compacted the conversation from about ${formatTokens(before)} tokens to ${formatTokens(context.estimate(messages))}.`);
  } catch (error) {
    status.stop();
    showError(error, controller.signal);
  } finally {
    activeTask = null;
    status.stop();
    endLine();
  }
  showFooter(usage, startedAt);
}

// /mcp: the MCP servers, how each is doing, and the tools of those that run. /mcp restart <name>
// starts one afresh; without a name, those that failed.
async function mcpServers(argument) {
  if (!mcp.servers.length) {
    print(info('No MCP servers. Add them to "mcpServers" in your own ~/.phi-agent/settings.json; the README says how.'));
    return;
  }
  const [action, name] = argument.split(/\s+/);
  if (action && action.toLowerCase() !== "restart") {
    print(warning("/mcp lists the servers; /mcp restart <name> starts one afresh."));
    return;
  }
  if (action) {
    const chosen = [...mcp.servers.keys()].filter((index) => (name ? mcp.servers[index].name === name : mcp.servers[index].state === "failed"));
    if (!chosen.length) {
      print(name ? warning(`There's no MCP server ${name}. /mcp lists them.`) : info("None of them failed. /mcp restart <name> starts one afresh."));
      return;
    }
    if (status.enabled) status.set(`Starting ${chosen.length === 1 ? mcp.servers[chosen[0]].name : "the MCP servers"}`);
    await Promise.all(chosen.map((index) => mcp.restart(index)));
    status.stop();
  }
  print(theme.strong("MCP servers"));
  const width = lineWidth(output.columns);
  for (const server of mcp.servers) {
    const state =
      server.state === "ready"
        ? theme.success(`${glyphs.ok} ${plural(server.tools.length, "tool")}`)
        : server.state === "starting"
          ? info("starting…")
          : theme.danger(`${glyphs.fail} ${server.error?.message ?? server.state}`);
    const { url } = server.config;
    // Without what follows a "?", which may hold a token.
    const address = url && server.state !== "failed" ? info(`  ${url.split(/[?#]/)[0]}`) : "";
    print(truncateEnd(`  ${theme.accent(server.name)}  ${state}${address}`, width));
    if (server.state !== "ready") continue;
    if (server.tools.length) print(info(truncateEnd(`     ${nameList(server.tools.map((tool) => tool.name), 8)}`, width)));
    for (const { name, why } of server.leftOut) print(info(truncateEnd(`     without ${name}: ${why}`, width)));
  }
  print(info("Their tools ask before they run; answer a to allow one for good. The model sees them as mcp__<server>__<tool>."));
}

function processState(proc) {
  if (proc.running) return `running for ${formatDuration(Date.now() - proc.startedAt)}`;
  if (proc.stopped) return "stopped";
  if (proc.exit.error) return `couldn't start: ${proc.exit.error.message}`;
  return proc.exit.code != null ? `exited with code ${proc.exit.code}` : `ended by ${proc.exit.signal}`;
}

function showProcesses() {
  const { list, running } = backgroundProcesses;
  if (!list.length) {
    print(info("No background processes. The agent starts them for servers and watchers that keep running."));
    return;
  }
  print(theme.strong("Background processes"));
  const width = lineWidth(output.columns);
  for (const proc of list) {
    const state = processState(proc);
    const cmd = truncateEnd(proc.cmd, Math.max(20, width - displayWidth(`  ${proc.id}  ${state}`) - 2));
    print(`  ${theme.accent(String(proc.id))}  ${cmd}  ${proc.running ? theme.success(state) : info(state)}`);
    if (proc.lastLine) print(info(truncateEnd(`     ${glyphs.gutter} ${proc.lastLine}`, width)));
  }
  if (running.length) print(info("Stop one with /stop <number>, or all of them with /stop all."));
}

async function stopProcesses(argument) {
  if (!argument) {
    print(warning("Which one? /stop <number> stops a background process, /stop all stops them all."));
    return;
  }
  const procs = argument === "all" ? backgroundProcesses.running : [backgroundProcesses.get(argument)];
  const running = procs.filter((proc) => proc.running);
  if (!running.length) {
    print(info(argument === "all" ? "No background process is running." : `Process ${argument} isn't running.`));
    return;
  }

  await Promise.all(running.map((proc) => proc.stop()));
  const names = running.map((proc) => `${proc.id} (${proc.cmd})`).join(", ");
  const shown = running.map((proc) => `${proc.id} ${info(`(${truncateEnd(proc.cmd, 40)})`)}`).join(", ");
  print(`${theme.success(glyphs.ok)} Stopped ${running.length === 1 ? "process" : "processes"} ${shown}`);
  // Tell the model, which would otherwise expect them to be running.
  messages.push({ role: "user", content: `(I stopped background ${running.length === 1 ? "process" : "processes"} ${names}.)` });
}

// "Claude API · 1M tokens of context · sees images", as far as the model's list says.
function modelDetails() {
  const about = aboutModel();
  const details = [isClaudeModel(model) ? "Claude API" : "OpenRouter"];
  if (about?.contextLength) details.push(`${formatTokens(about.contextLength)} tokens of context`);
  if (about?.images != null) details.push(about.images ? "sees images" : "text only");
  if (effortInUse()) details.push(`${effort} effort`);
  return details.join(" · ");
}

// The effort levels a model takes: none for one that has no say in it, and null for an OpenRouter
// model while the list isn't in.
function effortLevels(name = model) {
  const about = aboutModel(name);
  if (isClaudeModel(name)) return claudeEfforts(name, about);
  return about ? (about.efforts ?? []) : null;
}

// The level set for the model in use, unless it doesn't take that.
function effortInUse() {
  return (effortLevels()?.includes(effort) ?? true) ? effort : null;
}

// /effort: how much the model thinks. /effort <level> sets it, until the agent quits.
function changeEffort(argument) {
  const level = argument.toLowerCase();
  if (level && level !== "default" && !EFFORTS.includes(level)) {
    print(warning(`${argument} isn't a level. There are ${EFFORTS.join(", ")}, and default, for the model's own.`));
    return;
  }
  if (level) effort = level === "default" ? null : level;
  const now = theme.strong(effort ?? "the model's own");
  print(level ? `${theme.success(glyphs.ok)} Effort from the next task on: ${now}` : `${theme.accent(glyphs.tool)} Effort: ${now}`);

  const levels = effortLevels();
  if (levels && !levels.length) print(info(`${model} takes no level, so this is for other models.`));
  else if (effort && !effortInUse()) print(warning(`${model} takes ${levels.join(", ")}: with another, it thinks as much as it does by itself.`));
  else if (!level) print(info(`Set it with /effort <level>: ${(levels ?? EFFORTS).join(", ")}, or default. "effort" in a settings file sets it for good.`));
}

// Warnings about a model (by default, the one in use): one its list doesn't have, or one that
// can't call tools.
function modelWarning(name = model) {
  const claudeModel = isClaudeModel(name);
  if (!listed.has(claudeModel ? "claude" : "openrouter")) return null;
  const about = aboutModel(name);
  if (!about && claudeModel) return `${name} isn't in the Claude API's model list. /model and Tab list the ones there are.`;
  if (!about) return `${name} isn't in OpenRouter's model list; check the name at openrouter.ai/models.`;
  if (about.tools === false) return `${name} can't call tools, so it can only talk: it can't read or change files, or run commands.`;
  return null;
}

// The model one of the user's commands runs with: the one its file names, if any, unless that
// one's API key isn't set; then the one in use, saying why. Warns about a model its list
// doesn't have.
function commandModel(command) {
  if (!command.model || command.model === model) return model;
  const missing = keyProblem(command.model);
  if (missing) {
    print(warning(`${missing} So /${command.name} runs with ${model}.`));
    return model;
  }
  const problem = modelWarning(command.model);
  if (problem) print(warning(problem));
  return command.model;
}

function showModel() {
  print(`${theme.accent(glyphs.tool)} ${theme.strong(model)}${info(`  ${modelDetails()}`)}`);
  const problem = modelWarning();
  if (problem) print(warning(problem));
  if (openai && claude) print(info(`Switch with /model <name>: an OpenRouter model ID, or a Claude model like ${DEFAULT_CLAUDE_MODEL}.`));
  else if (claude) print(info(`Switch with /model <name>, using a Claude model like ${DEFAULT_CLAUDE_MODEL} (Tab completes them).`));
  else print(info("Switch with /model <name>, using a model ID from openrouter.ai/models (Tab completes them)."));
}

function switchModel(name) {
  const missing = keyProblem(name);
  if (missing) {
    print(warning(missing));
    return;
  }
  model = name;
  context.limit = modelInfo(models, model)?.contextLength ?? null;
  const details = modelDetails();
  print(`${theme.success(glyphs.ok)} Using ${theme.strong(model)} from the next task on${details ? info(`  ${details}`) : ""}`);
  const problem = modelWarning();
  if (problem) print(warning(problem));
}

// Stops the background processes, which a conversation started next wouldn't know about.
async function stopForNewConversation() {
  const stopped = await backgroundProcesses.stopAll();
  if (stopped) print(info(`Stopped ${stopped === 1 ? "1 background process" : `${stopped} background processes`}.`));
}

// How many saved conversations /resume lists; /resume <words> finds the others.
const LISTED_SESSIONS = 10;

// A saved conversation in /resume's list: its title, when it was used last, and its tasks.
function sessionLine(saved) {
  const current = saved.file === session?.file ? theme.accent("  (this one)") : "";
  return `${saved.title || "untitled"}  ${info(`${when(saved.updated)} · ${plural(saved.tasks ?? 0, "task")}`)}${current}`;
}

// The saved conversation numbered `argument` in /resume's list, or null, saying why.
function savedConversation(argument) {
  const chosen = /^\d+$/.test(argument) ? listSessions()[Number(argument) - 1] : null;
  if (!chosen) print(warning(`There's no saved conversation ${argument}. /resume lists them.`));
  return chosen ?? null;
}

// /resume lists the saved conversations, used last first; /resume <n> continues one of them,
// /resume <words> finds them by what the user asked in them, and /resume delete <n> deletes one.
async function resume(argument) {
  const remove = argument.match(/^(?:delete|remove|rm)\b\s*(.*)$/i);
  if (remove) return deleteConversation(remove[1].trim());
  if (argument && !/^\d+$/.test(argument)) return findConversations(argument);

  if (!argument) {
    const sessions = listSessions();
    if (!sessions.length) {
      print(info("No saved conversations in this project yet. Each one is saved after its first task."));
      return;
    }
    print(theme.strong("Saved conversations, last used first"));
    printLines(numberedLines(sessions.slice(0, LISTED_SESSIONS).map(sessionLine)));
    const more = sessions.length - LISTED_SESSIONS;
    if (more > 0) print(info(`${plural(more, "older one")} too: /resume <words> finds conversations by their tasks.`));
    print(info("Continue one with /resume <number>, or delete it with /resume delete <number>."));
    return;
  }

  const chosen = savedConversation(argument);
  if (!chosen) return;
  const saved = loadSession(chosen.file);
  await stopForNewConversation();
  resumeConversation(saved);
  showResumed(saved);
}

// /resume <words>: the saved conversations in which the user asked for something with the words,
// each with where they are, unless its title has them all.
function findConversations(query) {
  const found = searchSessions(query);
  if (!found.length) {
    print(info(`No saved conversation has "${query}" in its tasks. /resume lists them.`));
    return;
  }
  const words = query.split(/\s+/);
  const width = Math.min(lineWidth(output.columns), 100) - 10;
  print(theme.strong(`Saved conversations with "${query}"`));
  printLines(
    numberedLines(
      found.map((saved) => (saved.match ? [sessionLine(saved), info(`${glyphs.gutter} ${excerpt(saved.match, words, width)}`)] : sessionLine(saved))),
      found.map(({ number }) => number),
    ),
  );
  print(info("Continue one with /resume <number>."));
}

// /resume delete <n>: deletes a saved conversation, once the user says so. Not the one going on,
// which would only be saved again after its next task.
async function deleteConversation(argument) {
  if (!argument) {
    print(warning("Which one? /resume delete <number> deletes a saved conversation; /resume lists them."));
    return;
  }
  const chosen = savedConversation(argument);
  if (!chosen) return;
  const title = chosen.title || "untitled";
  if (chosen.file === session?.file) {
    print(warning(`That's this conversation. /clear starts a new one; then /resume delete can delete "${title}".`));
    return;
  }

  if (!(await askYesNo(`Delete "${title}"?`, `${when(chosen.updated)} · ${plural(chosen.tasks ?? 0, "task")} · y/N`))) {
    print(info("Kept it."));
    return;
  }
  deleteSession(chosen.file);
  print(`${theme.success(glyphs.ok)} Deleted ${theme.strong(title)}`);
}

// Runs a slash command. Resolves to false when the CLI should quit.
async function runCommand(line) {
  const command = line.split(/\s+/)[0].toLowerCase();
  const argument = line.slice(command.length).trim();

  if (command === "/exit" || command === "/quit") return false;

  if (command === "/help") {
    const name = argument.split(/\s+/)[0]?.replace(/^\//, "").toLowerCase() ?? "";
    const own = name ? customCommands().get(name) : null;
    if (own) {
      printLines(commandLines(own, commandPath(own)));
    } else if (!name || COMMANDS.includes(`/${name}`)) {
      const { commands, skipped } = loadCommands({ builtIn: COMMANDS });
      printLines(helpLines(output.columns, glyphs, [...commands.values()], skipped.map((s) => ({ file: commandPath(s), reason: s.reason }))));
    } else {
      const near = nearCommand(name, [...customCommands().keys()]);
      print(warning(`No command /${name}.${near ? ` Did you mean /${near}?` : " Type /help for commands."}`));
    }
  } else if (command === "/clear") {
    await stopForNewConversation();
    const following = newConversation();
    print(`${theme.success(glyphs.ok)} Started a new conversation${following.length ? info(` (following ${following.join(" and ")})`) : ""}. ${info("/resume goes back to an earlier one.")}`);
  } else if (command === "/resume") {
    await resume(argument);
  } else if (command === "/permissions") {
    permissions(argument);
  } else if (command === "/plan") {
    planMode = !planMode;
    print(
      planMode
        ? `${theme.plan("Plan mode on:")} ${info("the agent looks around and replies with a plan, changing nothing.")}`
        : `${theme.success("Plan mode off:")} ${info("the agent can make changes again (they still ask first).")}`,
    );
  } else if (command === "/mcp") {
    await mcpServers(argument);
  } else if (command === "/processes") {
    showProcesses();
  } else if (command === "/stop") {
    await stopProcesses(argument);
  } else if (command === "/compact") {
    await compact();
  } else if (command === "/diff") {
    showDiff(argument);
  } else if (command === "/undo") {
    undo();
  } else if (command === "/model" && argument) {
    switchModel(argument);
  } else if (command === "/model") {
    showModel();
  } else if (command === "/effort") {
    changeEffort(argument);
  } else {
    const near = nearCommand(command.slice(1), [...COMMANDS.map((name) => name.slice(1)), ...customCommands().keys()]);
    print(warning(`Unknown command ${command}.${near ? ` Did you mean /${near}?` : " Type /help for commands."}`));
  }
  // /undo, /compact and /stop tell the model something; keep that in the saved conversation.
  if (["/undo", "/compact", "/stop"].includes(command)) saveConversation();
  return true;
}

const following = newConversation();

// The project folder as the banner shows it: in the home folder, from ~.
function shownPath(path) {
  const home = homedir();
  if (!home || IN_SANDBOX) return path;
  return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

// --continue: the conversation saved last in this project.
let continued = null;
if (options.continue) {
  const latest = listSessions()[0];
  try {
    continued = latest && loadSession(latest.file);
  } catch (error) {
    print(warning(error.message));
  }
}

if (continued) {
  resumeConversation(continued);
} else if (options.continue) {
  print(info("There's no saved conversation in this project yet, so this is a new one."));
}

// How long --print waits for piped input to start when the task was given as an argument too.
// Some parents leave the agent's input open without ever writing to it.
const PIPED_INPUT_WAIT_MS = 3000;

// What was piped in, for --print: `git diff | phi-agent -p "review this"`. Without a task
// argument, the input is the task, so it waits for all of it.
function readPipedInput({ hasTask }) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    const chunks = [];
    const done = () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };
    const timer = hasTask
      ? setTimeout(() => {
          if (chunks.length) return;
          process.stdin.destroy();
          done();
        }, PIPED_INPUT_WAIT_MS)
      : null;
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

// --print: runs one task and writes the model's reply to stdout. Resolves to the exit code: 0
// when the task ran, 1 when it failed, 2 without a task, 130 when cancelled with Ctrl+C.
async function runPrint() {
  const entered = [firstTask, await readPipedInput({ hasTask: Boolean(firstTask) })].filter(Boolean).join("\n\n");
  if (!entered) {
    print(failure("--print needs a task: give it as an argument, or pipe it in."));
    if (options.json) output.write(`${JSON.stringify({ ok: false, error: "--print needs a task: give it as an argument, or pipe it in." })}\n`);
    return 2;
  }
  // One of the user's own commands runs its prompt, with what was piped in as its arguments, and
  // with the model its file names, if any: for this one task, that is the model.
  const own = findCommand(entered, customCommands());
  const task = own ? commandTask(own.command, own.args) : entered;
  if (own) {
    model = commandModel(own.command);
    context.limit = aboutModel()?.contextLength ?? null;
  }

  const controller = new AbortController();
  // Ctrl+C cancels the task, stopping the request or command it is waiting on; twice quits.
  process.on("SIGINT", () => (controller.signal.aborted ? process.exit(130) : controller.abort()));
  const changes = new FileChanges();
  const usage = newUsage();
  const startedAt = Date.now();
  let progress = ""; // what the model writes before calling tools, which isn't the reply
  let exitCode = 0;

  try {
    await waitForMcp(controller.signal);
    const reply = await agentTurn({
      ...modelOptions(),
      task,
      attachments: taskAttachments(task),
      planMode,
      messages,
      changes,
      context,
      confirmTool,
      signal: controller.signal,
      onToken: (token) => (progress += token),
      onToolCall: (name, args, nested) => {
        if (progress.trim()) {
          startBlock("text");
          print(info(progress.trim()));
        }
        progress = "";
        showToolCall(name, args, nested);
      },
      onToolResult: showToolResult,
      onUsage: (requestUsage) => addUsage(usage, requestUsage),
      onContextChange: showContextChange,
      onNotice: showNotice,
    });
    if (options.json) {
      output.write(`${JSON.stringify({ ok: true, reply, task: entered, model, usage: usageJson(usage), changes: changes.paths, elapsed_ms: Date.now() - startedAt })}\n`);
    } else if (reply) {
      // A script gets the reply as it is; a terminal, without what could change it.
      const text = output.isTTY ? plainText(reply) : reply;
      output.write(text.endsWith("\n") ? text : `${text}\n`);
    }
  } catch (error) {
    showError(error, controller.signal);
    exitCode = controller.signal.aborted ? 130 : 1;
    if (options.json) {
      output.write(`${JSON.stringify({ ok: false, error: error.message, task: entered, model, usage: usageJson(usage), changes: changes.paths, elapsed_ms: Date.now() - startedAt })}\n`);
    }
  }

  if (changes.paths.length) {
    startBlock("info");
    print(info(`Changed ${nameList(changes.paths)}`));
  }
  showFooter(usage, startedAt);
  saveConversation(entered);
  await backgroundProcesses.stopAll();
  return exitCode;
}

// The prompt: "❯ ", or "plan ❯ " in plan mode.
function prompt() {
  const mark = theme.accent(theme.strong(glyphs.prompt));
  return planMode ? `${theme.plan("plan")} ${mark} ` : `${mark} `;
}

// "!npm test": a shell command the user runs. A typed command needs no confirmation; pasted or
// piped text does, since it may not be what the user meant to execute. Its output goes to the model.
async function runOwnCommand(cmd, pasted = false) {
  if (!cmd) {
    print(warning("Write a command after the !, like !git status."));
    return;
  }
  // Pasted text can start with a ! too.
  const count = cmd.split("\n").length;
  if ((pasted || count > 1) && !(await askYesNo(count > 1 ? `Run these ${count} lines in the shell?` : "Run this pasted command in the shell?"))) return;

  const controller = new AbortController();
  const lines = createLineWriter(print);
  activeTask = controller;
  showActivity({ type: "running", name: "shell" });
  const result = await runShell(cmd, { signal: controller.signal, onOutput: lines.write });
  activeTask = null;
  status.stop();
  lines.end();

  const content = formatResult(result);
  printLines(detailLines([withDuration(commandEnding(content.split("\n").at(-1)))]));
  // The output is a part of its own, like an attachment, so /resume's search leaves it out.
  messages.push({
    role: "user",
    content: [
      { type: "text", text: `(I ran a command in the shell myself: ${cmd})` },
      { type: "text", text: content },
    ],
  });
  if (session) saveConversation();
  if (Date.now() - toolStartedAt >= BELL_AFTER_TASK_MS) bell();
}

// Runs what the user entered: a command, one of their own commands, or a task. Resolves to
// false when the CLI should quit.
async function handleInput(line) {
  // "/help" is a command; "/src/app.js is broken" is a task.
  if (!isCommandLine(line)) {
    print();
    await runTask(line);
    print();
    return true;
  }

  const own = findCommand(line, customCommands());
  if (own) {
    print();
    const taskModel = commandModel(own.command);
    const using = taskModel === model ? "" : `, with ${taskModel}`;
    print(info(`${glyphs.arrow} /${own.command.name}, from ${commandPath(own.command)}${using}`));
    await runTask(commandTask(own.command, own.args), { title: line, model: taskModel });
    print();
    return true;
  }

  let going = true;
  try {
    going = await runCommand(line.split("\n")[0]);
  } catch (error) {
    print(failure(error.message));
  }
  print();
  return going;
}

// What a status line command (see statusline.mjs) is given, as JSON on its input.
function statusInfo(git) {
  const percent = context.used != null && context.limit ? Math.round((100 * context.used) / context.limit) : null;
  return {
    version: VERSION,
    model,
    effort: effortInUse(),
    project: projectDir,
    git,
    plan: planMode,
    sandbox: IN_SANDBOX,
    context: { used: context.used ?? null, limit: context.limit ?? null, percent },
    cost: { session: sessionCost, estimated: sessionEstimated },
    conversation: session ? { title: session.title, tasks: session.tasks, file: session.file } : null,
  };
}

// The status line above the prompt: the model, the git branch and the modes, or the line the
// user's own command prints ("statusLine" in their settings), or none ("statusLine": false).
async function showStatusLine() {
  if (settings.statusLine === false) return;
  const width = lineWidth(output.columns);
  const git = await gitState();
  if (typeof settings.statusLine === "string") {
    const line = await commandStatus(settings.statusLine, statusInfo(git));
    if (line) print(fitLine(line, width));
    return;
  }
  print(theme.muted(fitLine(statusText({ model, effort: effortInUse(), git, plan: planMode, sandbox: IN_SANDBOX, yes: options.yes }), width)));
}

async function runInteractive() {
  printLines(
    banner(
      { version: VERSION, model, project: shownPath(projectDir), following, settings: settingsFiles, sandbox: IN_SANDBOX, plan: planMode, yes: options.yes },
      output.columns,
    ),
  );
  if (continued) showResumed(continued);
  print();
  await adoptOldRules();

  let going = true;
  if (firstTask) {
    print(`${prompt()}${firstTask}`);
    going = await handleInput(firstTask);
  }

  // The status line shows before the prompt after something ran, not again for an empty line.
  let statusDue = true;
  while (going) {
    if (statusDue) await showStatusLine();
    statusDue = false;
    const text = await userInput.next(prompt());
    if (text == null) break;
    const pasted = userInput.wasPasted;
    const line = text.trim();
    if (!line) continue;
    // Only here: a task given as an argument may be text from elsewhere, and isn't run in the shell.
    const command = shellLine(line);
    if (command == null) {
      going = await handleInput(line);
    } else {
      await runOwnCommand(command, pasted);
      print();
    }
    statusDue = true;
  }

  const stopped = await backgroundProcesses.stopAll();
  if (stopped) print(info(`Stopped ${stopped === 1 ? "1 background process" : `${stopped} background processes`}.`));
  userInput.close();
}

try {
  if (HEADLESS) {
    process.exitCode = await runPrint();
  } else {
    await runInteractive();
  }
} finally {
  // The MCP servers' pipes would keep the agent from ending.
  await mcp.close();
}
