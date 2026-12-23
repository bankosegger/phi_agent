import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { USER_DIR } from "./agent-core.mjs";
import { needsConfirmation } from "./tools.mjs";

// Tool calls the user allowed for good in a project, as rules like "shell: npm test" (shell
// commands that start with it), "fetch_url: docs.python.org" (pages on that host) or "edit_file"
// (every call of that tool). They are saved in the user's own folder, by project:
//
//   { "/home/me/code/app": ["shell: npm test", "edit_file"] }
//
// not in the project, where anyone who can commit to it, or a command run in it, could add some.

const FILE_NAME = "permissions.json";
export const PERMISSIONS_FILE = `~/${USER_DIR}/${FILE_NAME}`;
// Where the rules were saved before, in the project.
export const OLD_PERMISSIONS_FILE = ".agent/permissions.json";

// What can make one command run others, or write files: a rule for "npm test" mustn't allow
// "npm test && rm -rf ~" or "npm test > package.json". Quotes don't help: they are kept in.
const CHAINING = /[;&|`<>\n\r]|\$\(/;
// Commands whose damage can't be undone, which are never allowed for good.
const DANGEROUS = new Set(["rm", "rmdir", "del", "erase", "rd", "sudo", "su", "doas", "dd", "mkfs", "format", "shutdown", "reboot", "chmod", "chown", "kill", "killall", "pkill", "taskkill"]);
// Commands that run whatever script or code follows: a rule names the script too.
const INTERPRETERS = new Set(["node", "python", "python3", "py", "ruby", "perl", "php", "bash", "sh", "zsh", "pwsh", "powershell", "deno", "bun", "tsx"]);
// Subcommands that run a script named next, like "npm run build".
const RUNNERS = new Set(["run", "exec", "x", "run-script"]);

// The command's words, with runs of spaces as one.
function words(cmd) {
  return String(cmd ?? "").trim().split(/\s+/).filter(Boolean);
}

// The program a word names, without a folder or a Windows extension: "./node_modules/.bin/vitest" is vitest.
function program(word) {
  return basename(word.replaceAll("\\", "/")).replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

/**
 * The start of a shell command that a rule allowing it would name: "npm test" for "npm test --
 * --run", "npm run build" for "npm run build", "node scripts/x.js" for "node scripts/x.js --fast",
 * "ls" for "ls -la". Null for a command no rule may allow: one that chains others or redirects
 * output, or one that can do damage that can't be undone, like rm.
 */
export function commandPrefix(cmd) {
  if (CHAINING.test(cmd ?? "")) return null;
  // Settings like CI=1 before the program stay in the prefix, but aren't the program.
  const all = words(cmd);
  const settings = all.slice(0, Math.max(0, all.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word))));
  const [first, second, third] = all.slice(settings.length);
  const prefix = (...parts) => [...settings, ...parts].join(" ");

  if (!first || DANGEROUS.has(program(first))) return null;
  if (!second) return prefix(first);
  // "node -e ..." runs any code it is given: only that exact command.
  if (INTERPRETERS.has(program(first))) return second.startsWith("-") ? all.join(" ") : prefix(first, second);
  // An option or a file ("ls -la", "pytest tests/a.py") isn't part of what the command does.
  if (second.startsWith("-") || /[/\\.]/.test(second)) return prefix(first);
  if (RUNNERS.has(second) && third && !third.startsWith("-")) return prefix(first, second, third);
  return prefix(first, second);
}

/**
 * The rule that would allow this tool call for good, like "shell: npm test", or null if the
 * call can't be allowed for good, like a command that chains others.
 */
export function ruleFor(name, args) {
  if (name === "shell") {
    const prefix = commandPrefix(args?.cmd);
    return prefix && `shell: ${prefix}`;
  }
  if (name === "fetch_url") {
    const host = URL.parse(String(args?.url ?? "").trim())?.host;
    return host ? `fetch_url: ${host}` : null;
  }
  // Reading a file that may hold secrets asks every time.
  if (["read_file", "grep", "git"].includes(name)) return null;
  return needsConfirmation(name, args) ? name : null;
}

// Whether a rule allows a tool call.
function matches(rule, name, args) {
  const [tool, scope] = rule.split(/: (.*)/s);
  if (tool !== name) return false;
  if (name === "shell") {
    if (!scope || CHAINING.test(args?.cmd ?? "") || commandPrefix(args?.cmd) == null) return false;
    const command = words(args.cmd).join(" ");
    return command === scope || command.startsWith(`${scope} `);
  }
  if (name === "fetch_url") return Boolean(scope) && URL.parse(String(args?.url ?? "").trim())?.host === scope;
  return scope === undefined;
}

/** Whether one of the rules allows a tool call without asking. */
export function allows(rules, name, args) {
  return rules.some((rule) => matches(rule, name, args));
}

function onlyRules(list) {
  return Array.isArray(list) ? list.filter((rule) => typeof rule === "string" && rule.trim()) : [];
}

// The rules of all projects. Throws if there is a file, but it can't be read.
function readStore(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  try {
    const store = JSON.parse(text);
    if (typeof store === "object" && store !== null && !Array.isArray(store)) return store;
  } catch {
    // said below
  }
  throw new Error(`${PERMISSIONS_FILE} isn't valid JSON`);
}

// A project's name in the file: its folder. Windows ignores case in paths. (The sandbox, which is
// Linux, can get a Windows path too.)
function projectKey(project) {
  return /^([a-z]:[\\/]|\\\\)/i.test(project) ? project.toLowerCase() : project;
}

/** The rules the user saved for a project, given its full path, or null if they never saved any. */
export function loadRules(project = process.cwd(), { home = homedir() } = {}) {
  try {
    const store = readStore(join(home, USER_DIR, FILE_NAME));
    const key = projectKey(project);
    return Object.hasOwn(store, key) ? onlyRules(store[key]) : null;
  } catch {
    return null;
  }
}

/** Saves a project's rules, replacing the file in one step. Those of other projects stay. */
export function saveRules(rules, project = process.cwd(), { home = homedir() } = {}) {
  const file = join(home, USER_DIR, FILE_NAME);
  const store = { ...readStore(file), [projectKey(project)]: rules };
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`);
  renameSync(temp, file);
}

/** The rules in the project's own folder, where older versions saved them: no longer trusted. */
export function oldRules(file = OLD_PERMISSIONS_FILE) {
  try {
    return onlyRules(JSON.parse(readFileSync(file, "utf8")).allow);
  } catch {
    return [];
  }
}
