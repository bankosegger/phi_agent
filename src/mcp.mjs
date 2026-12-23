import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { HttpTransport, headerParameters, requestHeaders } from "./mcp-http.mjs";
import { commandEnv, killProcessTree } from "./processes.mjs";

// MCP (the Model Context Protocol) servers give the model more tools: a server lists its tools and
// runs them when asked, in JSON-RPC messages. It is a program the agent starts, or it is at a URL
// (see mcp-http.mjs). The servers are in the user's own settings:
//
//   "mcpServers": {
//     "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp"], "env": { "DEBUG": "pw:mcp" } },
//     "github": { "url": "https://api.githubcopilot.com/mcp/", "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" } }
//   }
//
// Their tools are offered to the model as mcp__<server>__<tool>.

// The protocol's version for `initialize`, and the one that did away with it.
export const PROTOCOL_VERSION = "2025-06-18";
export const MODERN_VERSION = "2026-07-28";
const META = "io.modelcontextprotocol/";
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

const START_TIMEOUT_MS = 30_000; // to start and list the tools: npx may download the server first
const CALL_TIMEOUT_MS = 600_000;
const STOP_WAIT_MS = 2000; // for a program to end by itself, then when told to
const KILL_WAIT_MS = 1000;
const MAX_CALLS_AGAIN = 10;
const MAX_RESULT_CHARS = 20_000;
const MAX_DESCRIPTION = 1000;
const KEPT_LOG_LINES = 20;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

const jsonRpc = (message) => ({ jsonrpc: "2.0", ...message });

const unsupported = (versions) => new Error(`it only speaks other versions of MCP${versions?.length ? ` (${versions.join(", ")})` : ""}`);

// Whether a request failed because the server wouldn't take it, rather than on the way to it, or
// for want of a login.
const isRefusal = ({ code, status }) => code != null || (status >= 400 && status < 500 && ![401, 403, 407, 408, 429].includes(status));

// --- Starting a server ---

// On Windows, the file a command names: as it is, or with an extension from PATHEXT, in the
// folders of PATH. Null if there's none.
function findOnPath(command, env) {
  const key = (name) => Object.keys(env).find((other) => other.toUpperCase() === name);
  const extensions = (env[key("PATHEXT")] || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const folders = /[\\/]/.test(command) || isAbsolute(command) ? [""] : ["", ...(env[key("PATH")] || "").split(";").filter(Boolean)];
  const names = /\.[^\\/.]+$/.test(command) ? [command, ...extensions.map((ext) => command + ext)] : extensions.map((ext) => command + ext);
  for (const folder of folders) {
    for (const name of names) {
      const file = folder ? join(folder, name) : name;
      try {
        if (existsSync(file) && statSync(file).isFile()) return file;
      } catch {
        // can't be read: not this one
      }
    }
  }
  return null;
}

// cmd.exe's special characters, which a ^ makes literal.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

// An argument for a command line cmd.exe reads, quoted as programs read their arguments, and
// with cmd.exe's special characters escaped; twice for a node_modules/.bin shim, which passes
// its arguments through cmd.exe again. (As cross-spawn does; see https://qntm.org/cmd.)
export function cmdArgument(arg, shim = false) {
  const quoted = `"${String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`.replace(CMD_META, "^$1");
  return shim ? quoted.replace(CMD_META, "^$1") : quoted;
}

/**
 * How to start a server: { command, args, options } for spawn. On Windows, a .cmd or .bat file,
 * like npx.cmd, can only run in cmd.exe, so it runs there, with its arguments escaped for it.
 */
export function serverSpawn({ command, args = [], env = {} }, { cwd = process.cwd(), platform = process.platform, baseEnv = commandEnv() } = {}) {
  const environment = { ...baseEnv, ...env };
  const options = { cwd, env: environment, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: platform !== "win32" }; // see killProcessTree
  if (platform !== "win32") return { command, args, options };
  const file = findOnPath(command, environment) ?? command;
  if (!/\.(cmd|bat)$/i.test(file)) return { command: file, args, options };
  const shim = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);
  const line = [normalize(file).replace(CMD_META, "^$1"), ...args.map((arg) => cmdArgument(arg, shim))].join(" ");
  return { command: environment.ComSpec || environment.COMSPEC || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], options: { ...options, windowsVerbatimArguments: true } };
}

// --- Names ---

// A name the model's API takes for a server's tool: mcp__<server>__<tool>, at most 64
// characters of letters, digits, _ and -. A name cut to fit ends with a hash of the whole.
export function exposedName(server, tool) {
  const safe = (text) => String(text).replace(/[^a-zA-Z0-9_-]/g, "_");
  const name = `mcp__${safe(server)}__${safe(tool)}`;
  if (name.length <= 64) return name;
  const hash = createHash("sha256").update(`${server}\n${tool}`).digest("hex").slice(0, 8);
  return `${name.slice(0, 55)}_${hash}`;
}

/** Whether a tool name is an MCP server's tool, like mcp__github__create_issue. */
export function isMcpTool(name) {
  return /^mcp__/.test(String(name ?? ""));
}

// --- Results ---

function clipText(text) {
  if (text.length <= MAX_RESULT_CHARS) return text;
  const half = MAX_RESULT_CHARS / 2;
  return `${text.slice(0, half)}\n[… ${text.length - MAX_RESULT_CHARS} characters left out …]\n${text.slice(-half)}`;
}

/**
 * A tools/call result as the agent's tools return theirs: { content, parts }, the text for the
 * model and the images that follow it (see agentTurn). Throws with the text of a result that is
 * an error.
 */
export function toolResult(result) {
  const texts = [];
  const parts = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (item?.type === "text") texts.push(String(item.text ?? ""));
    else if (item?.type === "image" && item.data) {
      parts.push({ type: "image_url", image_url: { url: `data:${item.mimeType || "image/png"};base64,${item.data}` } });
      texts.push(`[image ${parts.length} follows]`);
    } else if (item?.type === "resource") {
      const { uri, text, mimeType } = item.resource ?? {};
      texts.push(text != null ? `${uri ? `${uri}:\n` : ""}${text}` : `[resource ${uri ?? ""}${mimeType ? ` (${mimeType})` : ""}]`);
    } else if (item?.type === "resource_link") {
      texts.push(`[link: ${item.uri}${item.name ? ` (${item.name})` : ""}]`);
    } else if (item?.type) {
      texts.push(`[${item.type} left out]`);
    }
  }
  if (!texts.length && result?.structuredContent !== undefined) texts.push(JSON.stringify(result.structuredContent, null, 2));
  const content = clipText(texts.join("\n").trim() || "(no output)");
  if (result?.isError) throw new Error(content);
  return parts.length ? { content, parts } : { content };
}

// --- A program's messages ---

const isMessage = (value) => typeof value === "object" && value !== null;

/**
 * A connection to an MCP server that is a program: starting it is the connection, and a message is
 * a line of JSON on its input or output. `onMessage` gets each message from the server, and
 * `onEnd` why it ended, whenever that is.
 */
class ProgramTransport {
  constructor(config, { cwd, baseEnv, onMessage, onEnd }) {
    const { command, args, options } = serverSpawn(config, { cwd, ...(baseEnv && { baseEnv }) });
    this.log = []; // the last lines it wrote that aren't messages, to say why it failed
    this.stopping = null;
    this.child = spawn(command, args, options);
    let buffered = "";
    this.child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffered += chunk;
      let end;
      while ((end = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          // a line of its log, or an empty one
        }
        if (isMessage(message)) onMessage(message);
        else this.#keep(line);
      }
    });
    this.child.stderr.setEncoding("utf8").on("data", (chunk) => chunk.split(/\r?\n/).forEach((line) => this.#keep(line)));
    this.child.stdin.on("error", () => {}); // a server that ended: the exit says so
    this.ended = new Promise((resolve) => this.child.once("exit", resolve).once("error", resolve));
    this.child.on("error", onEnd);
    // "close" rather than "exit": what the server wrote before it ended has been read by then.
    this.child.on("close", (code, signal) => {
      const why = this.log.at(-1);
      onEnd(new Error(`it exited${code != null ? ` with code ${code}` : ` (${signal})`}${why ? `: ${why}` : ""}`));
    });
  }

  #keep(line) {
    if (line.trim()) this.log = [...this.log, line].slice(-KEPT_LOG_LINES);
  }

  get running() {
    return this.child.pid != null && this.child.exitCode == null && this.child.signalCode == null;
  }

  async send(message) {
    if (!this.child.stdin.writable) throw new Error("it isn't running");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** Asks the program to end by closing its input, and makes it if it doesn't. */
  close() {
    this.stopping ??= this.#stop();
    return this.stopping;
  }

  async #stop() {
    const endsWithin = (ms) => {
      let timer;
      return Promise.race([this.ended.then(() => true), new Promise((resolve) => (timer = setTimeout(resolve, ms, false)))]).finally(() => clearTimeout(timer));
    };
    this.child.stdin.end();
    let ended = await endsWithin(STOP_WAIT_MS);
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      if (ended) break;
      killProcessTree(this.child, signal);
      ended = await endsWithin(KILL_WAIT_MS);
    }
    // Something it started may still hold these open, which would keep the agent from ending.
    this.child.stdout.destroy();
    this.child.stderr.destroy();
  }

  /** Ends the program at once. */
  kill() {
    if (this.running) killProcessTree(this.child);
  }
}

// --- A server ---

/**
 * A connection to one MCP server, by its name in the settings and its { command, args, env } or
 * { url, headers }. state is "starting", "ready", "failed" (with `error`) or "closed". `tools` are
 * the server's, as the server lists them; `leftOut` those it can't offer, as { name, why }.
 */
export class McpServer {
  #transport = null;
  #pending = new Map();
  #nextId = 1;
  #introducing = null;

  constructor(name, config, { cwd = process.cwd(), clientVersion = "1.0.0", baseEnv } = {}) {
    this.name = name;
    this.config = config;
    this.cwd = cwd;
    this.clientVersion = clientVersion;
    this.baseEnv = baseEnv;
    this.state = "starting";
    this.error = null;
    this.tools = [];
    this.leftOut = [];
    this.serverInfo = null;
    this.version = null; // of the protocol, as agreed with the server
    this.onToolsChanged = null;
  }

  /** Connects to the server, introduces the agent, and lists its tools. Never rejects: see `state`. */
  async start({ timeoutMs = START_TIMEOUT_MS } = {}) {
    const onMessage = (message) => this.#receive(message);
    try {
      this.#transport = this.config.url
        ? new HttpTransport(this.config, { onMessage })
        : new ProgramTransport(this.config, { cwd: this.cwd, baseEnv: this.baseEnv, onMessage, onEnd: (error) => this.#fail(error) });
      const deadline = AbortSignal.timeout(timeoutMs);
      await this.#introduce(deadline);
      await this.#listTools(deadline);
      if (this.state === "starting") this.state = "ready";
    } catch (error) {
      this.#fail(error.name === "TimeoutError" ? new Error(`it didn't ${this.config.url ? "answer" : "start"} within ${Math.round(timeoutMs / 1000)}s`) : error);
    }
    return this;
  }

  // Since 2026-07-28 there's nothing to agree on before the first request, only a question a client
  // may ask (server/discover). `initialize`, which came before that, still goes first: most servers
  // know it, and some of those never answer what they don't know. A server that doesn't know it
  // refuses it, and gets asked the question.
  async #introduce(signal) {
    this.version = null;
    let refusal;
    try {
      const params = { protocolVersion: PROTOCOL_VERSION, capabilities: { roots: { listChanged: false } }, clientInfo: this.#clientInfo };
      const { serverInfo, protocolVersion } = (await this.#ask("initialize", params, { signal })) ?? {};
      this.serverInfo = serverInfo ?? null;
      this.version = this.#transport.version = protocolVersion ?? PROTOCOL_VERSION;
      await this.#transport.send(jsonRpc({ method: "notifications/initialized" }), { signal }).catch((error) => {
        if (!isRefusal(error)) throw error; // one that won't be told may still answer the rest
      });
      return;
    } catch (error) {
      if (this.version || !isRefusal(error)) throw error;
      refusal = error;
    }
    this.version = this.#transport.version = MODERN_VERSION;
    try {
      const { supportedVersions, _meta } = (await this.#ask("server/discover", {}, { signal })) ?? {};
      if (Array.isArray(supportedVersions) && !supportedVersions.includes(MODERN_VERSION)) throw unsupported(supportedVersions);
      this.serverInfo = _meta?.[`${META}serverInfo`] ?? null;
    } catch (error) {
      if (error.code === UNSUPPORTED_VERSION) throw unsupported(error.data?.supported);
      // What an older server says to a question it doesn't know wouldn't explain anything.
      throw isRefusal(error) && !(error.code <= HEADER_MISMATCH && error.code > -32100) ? refusal : error;
    }
  }

  get #clientInfo() {
    return { name: "phi-agent", version: this.clientVersion };
  }

  get #modern() {
    return this.version === MODERN_VERSION;
  }

  #fail(error) {
    if (this.state === "failed" || this.state === "closed") return;
    this.state = "failed";
    this.error = error;
    this.#rejectAll(error);
    this.#transport?.close();
  }

  #rejectAll(error) {
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
  }

  #receive(message) {
    if (message.id != null && !message.method) {
      const waiting = this.#pending.get(message.id);
      if (message.error) waiting?.reject(Object.assign(new Error(message.error.message || `error ${message.error.code}`), { code: message.error.code, data: message.error.data }));
      else waiting?.resolve(message.result);
    } else if (message.method && message.id != null) {
      this.#answer(message);
    } else if (message.method === "notifications/tools/list_changed" && this.state === "ready") {
      this.#listTools(AbortSignal.timeout(START_TIMEOUT_MS)).then(
        () => this.onToolsChanged?.(this),
        () => {},
      );
    }
  }

  // The server's requests to the agent: it answers pings, and gives the project folder as the
  // root the server works in. It can't do the rest, like sampling.
  #answer({ id, method }) {
    if (this.#modern) return; // where servers have none, and clients send no answers
    const answer =
      method === "ping"
        ? { result: {} }
        : method === "roots/list"
          ? { result: { roots: [{ uri: pathToFileURL(this.cwd).href, name: "project" }] } }
          : { error: { code: -32601, message: `the agent doesn't do ${method}` } };
    this.#transport.send(jsonRpc({ id, ...answer })).catch(() => {}); // the server ended
  }

  // One request, and what the server answers.
  #ask(method, params, { signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const id = this.#nextId++;
      const settle = (how) => (value) => {
        signal?.removeEventListener("abort", onAbort);
        this.#pending.delete(id);
        how(value);
      };
      const onAbort = () => {
        settle(reject)(signal.reason);
        // At a URL, closing the connection cancels the request, as far as newer servers go; and
        // `initialize` is never cancelled.
        if ((this.#modern && this.config.url) || method === "initialize") return;
        this.#transport.send(jsonRpc({ method: "notifications/cancelled", params: { requestId: id, reason: "cancelled by the user" } })).catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      const request = { method, params: this.#modern ? { ...params, _meta: this.#meta } : params };
      this.#transport.send(jsonRpc({ id, ...request }), { signal, headers: this.#headers(request) }).catch((error) => this.#pending.get(id)?.reject(error));
    });
  }

  // What each request says about the agent, in versions of the protocol without `initialize`.
  get #meta() {
    return { [`${META}protocolVersion`]: MODERN_VERSION, [`${META}clientInfo`]: this.#clientInfo, [`${META}clientCapabilities`]: {} };
  }

  #headers(request) {
    if (!this.#modern || !this.config.url) return {};
    const tool = request.method === "tools/call" ? this.tools.find(({ name }) => name === request.params.name) : null;
    return requestHeaders(request, tool ? headerParameters(tool.inputSchema) : []);
  }

  /** Sends a request and resolves to its result. Aborting `signal` cancels it at the server. */
  async request(method, params, { signal } = {}) {
    try {
      return await this.#ask(method, params, { signal });
    } catch (error) {
      // A server at a URL can forget its session, like when it restarts: a new one takes its place.
      const lost = error.session && (error.status === 404 || (error.status === 400 && /session/i.test(error.message)));
      if (!lost) throw error;
      if (error.session === this.#transport.session) this.#introducing ??= this.#introduce(AbortSignal.timeout(START_TIMEOUT_MS)).finally(() => (this.#introducing = null));
      await this.#introducing;
      return this.#ask(method, params, { signal });
    }
  }

  async #listTools(signal) {
    const tools = [];
    const leftOut = [];
    let cursor;
    do {
      const page = await this.request("tools/list", cursor ? { cursor } : {}, { signal });
      for (const tool of Array.isArray(page?.tools) ? page.tools : []) {
        if (!tool?.name) continue;
        try {
          if (this.#modern && this.config.url) headerParameters(tool.inputSchema);
          tools.push(tool);
        } catch (error) {
          leftOut.push({ name: String(tool.name), why: error.message });
        }
      }
      cursor = page?.nextCursor;
    } while (cursor);
    this.tools = tools;
    this.leftOut = leftOut;
  }

  // Calls a tool. The server can want the call made again: with headers that fit how the tool is
  // now, which listing the tools tells, or with a state it gave.
  async #call(params, signal, again = 0) {
    let result;
    try {
      result = await this.request("tools/call", params, { signal });
    } catch (error) {
      if (error.code !== HEADER_MISMATCH || again) throw error;
      await this.#listTools(signal);
      return this.#call(params, signal, again + 1);
    }
    const { resultType = "complete", inputRequests, requestState } = result ?? {};
    if (resultType === "complete") return result;
    if (resultType === "input_required" && !inputRequests && requestState !== undefined && again < MAX_CALLS_AGAIN) return this.#call({ ...params, requestState }, signal, again + 1);
    throw new Error(resultType === "input_required" ? "it asks the user something, which the agent can't pass on" : `the agent doesn't know its kind of answer (${resultType})`);
  }

  /** Runs one of the server's tools, by its own name. See toolResult for what it resolves to. */
  async callTool(tool, args, { signal, timeoutMs = CALL_TIMEOUT_MS } = {}) {
    if (this.state !== "ready") throw new Error(`the ${this.name} server isn't running${this.error ? `: ${this.error.message}` : ""}`);
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      return toolResult(await this.#call({ name: tool, arguments: args ?? {} }, signal ? AbortSignal.any([signal, timeout]) : timeout));
    } catch (error) {
      if (timeout.aborted && !signal?.aborted) throw new Error(`${tool} took over ${Math.round(timeoutMs / 1000)}s`);
      throw error;
    }
  }

  /** Stops the server. Resolves once it has ended. */
  async close() {
    this.#stopped();
    await this.#transport?.close();
  }

  /** Stops the server at once, for when the agent is exiting and can't wait. */
  kill() {
    this.#stopped();
    this.#transport?.kill();
  }

  #stopped() {
    this.state = "closed";
    this.#rejectAll(new Error(`the ${this.name} server was stopped`));
  }
}

// --- All of them ---

/**
 * The MCP servers of the settings (`servers`, as "mcpServers" has them), started together.
 * `tools` are their tools as the model gets them, and `run(name, args, { signal })` runs one.
 */
export class McpServers {
  constructor(servers = {}, options = {}) {
    this.options = options;
    this.servers = Object.entries(servers).map(([name, config]) => new McpServer(name, config, options));
    this.started = null;
  }

  /** Starts the servers, resolving once each is ready or has failed. */
  start(options) {
    this.started ??= Promise.all(this.servers.map((server) => server.start(options)));
    return this.started;
  }

  /** Resolves when the servers have started, or after `timeoutMs`, whichever is first. */
  async ready(timeoutMs) {
    if (!this.started) return;
    let timer;
    await Promise.race([this.started, new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
  }

  /** Starts a server afresh, by its place in `servers`. Resolves to the new one. */
  async restart(index, options) {
    const old = this.servers[index];
    const server = new McpServer(old.name, old.config, this.options);
    this.servers[index] = server;
    await old.close();
    return server.start(options);
  }

  // The ready servers' tools by the names the model knows them by, as { server, tool }: made
  // afresh each time, since a server can end, or change its tools, at any time.
  #byName() {
    const byName = new Map();
    for (const server of this.servers) {
      if (server.state !== "ready") continue;
      for (const tool of server.tools) {
        const name = exposedName(server.name, tool.name);
        if (TOOL_NAME.test(name) && !byName.has(name)) byName.set(name, { server, tool });
      }
    }
    return byName;
  }

  /** The ready servers' tools, as the agent's tools are defined (see tools.mjs). */
  get tools() {
    return [...this.#byName()].map(([name, { server, tool }]) => {
      const schema = tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : {};
      const description = String(tool.description ?? tool.title ?? "").trim();
      const shown = description.length > MAX_DESCRIPTION ? `${description.slice(0, MAX_DESCRIPTION - 1)}…` : description;
      return {
        type: "function",
        function: {
          name,
          description: `${shown} (from the ${server.name} MCP server)`.trim(),
          parameters: { ...schema, type: "object", properties: schema.properties ?? {} },
        },
      };
    });
  }

  /** Whether `name` is a ready server's tool, by the name the model knows it by. */
  has(name) {
    return this.#byName().has(name);
  }

  /** Runs a tool by the name the model knows it by. See toolResult for what it resolves to. */
  async run(name, args, { signal } = {}) {
    const found = this.#byName().get(name);
    if (!found) throw new Error(`there's no MCP tool ${name}`);
    return found.server.callTool(found.tool.name, args, { signal });
  }

  /** Stops them all. Resolves once they have ended. */
  async close() {
    await Promise.all(this.servers.map((server) => server.close()));
  }

  /** Stops them all at once, for when the agent is exiting and can't wait. */
  kill() {
    for (const server of this.servers) server.kill();
  }
}
