// MCP servers at a URL (see mcp.mjs): each message is a POST, which the server answers with a JSON
// message, or with a stream of them (server-sent events) that ends in the answer.

const SESSION = "mcp-session-id";
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_ERROR_TEXT = 200;
const GOODBYE_TIMEOUT_MS = 1000;

// --- Headers ---

/**
 * A value as an HTTP header can hold it: as it is, or, with characters a header can't have, in
 * Base64, marked as the protocol says.
 */
export function headerValue(value) {
  const text = String(value);
  const plain = /^[\t\x20-\x7e]*$/.test(text) && text === text.trim() && !/^=\?base64\?.*\?=$/.test(text);
  return plain ? text : `=?base64?${Buffer.from(text, "utf8").toString("base64")}?=`;
}

// Where a JSON schema holds more schemas by name, and where it holds plain values.
const SCHEMAS_BY_NAME = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const VALUES = new Set(["default", "const", "enum", "examples", "x-mcp-header"]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * The parameters a tool's schema wants in headers too ("x-mcp-header"), for proxies on the way to
 * the server to go by: [{ name, path }]. Throws if one can't be, as the protocol has it: such a
 * tool isn't offered.
 */
export function headerParameters(schema) {
  const found = [];
  // `path` is null where a parameter can't be told by its place alone, like in a list.
  const visit = (node, path) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, null);
      return;
    }
    const name = node["x-mcp-header"];
    if (name !== undefined) {
      if (!path?.length) throw new Error("it wants a header from something that isn't a parameter");
      if (typeof name !== "string" || !HEADER_NAME.test(name)) throw new Error(`${JSON.stringify(name)} can't name a header`);
      if (!["string", "integer", "boolean"].includes(node.type)) throw new Error(`the ${path.join(".")} parameter can't go in a header`);
      if (found.some((other) => other.name.toLowerCase() === name.toLowerCase())) throw new Error(`it has two parameters for the ${name} header`);
      found.push({ name, path });
    }
    for (const [key, value] of Object.entries(node)) {
      if (VALUES.has(key)) continue;
      if (SCHEMAS_BY_NAME.has(key) && value && typeof value === "object" && !Array.isArray(value)) {
        for (const [property, inner] of Object.entries(value)) visit(inner, key === "properties" && path ? [...path, property] : null);
      } else {
        visit(value, null);
      }
    }
  };
  visit(schema, []);
  return found;
}

/**
 * What the headers of a request say about it, in versions of the protocol that want that: its
 * method, the tool it runs, and the `parameters` (see headerParameters) it gives that.
 */
export function requestHeaders({ method, params }, parameters = []) {
  const headers = { "mcp-method": method };
  if (method !== "tools/call") return headers;
  headers["mcp-name"] = headerValue(params.name);
  for (const { name, path } of parameters) {
    const value = path.reduce((inside, key) => (inside && typeof inside === "object" && Object.hasOwn(inside, key) ? inside[key] : undefined), params.arguments);
    if (["string", "number", "boolean"].includes(typeof value)) headers[`mcp-param-${name}`] = headerValue(value);
  }
  return headers;
}

// --- Answers ---

/** The data of each event in a stream of server-sent events. */
export async function* eventData(body) {
  const decoder = new TextDecoder();
  let buffered = "";
  let data = [];
  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    // A \r at the end may be half of a \r\n, so it waits for what follows.
    const lines = buffered.split(/\r\n|\n|\r(?!$)/);
    buffered = lines.pop();
    for (const line of lines) {
      if (line === "") {
        if (data.length) yield data.join("\n");
        data = [];
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
  }
  // Some servers leave out the empty line after the last event.
  if (buffered.startsWith("data:")) data.push(buffered.slice(5).replace(/^ /, ""));
  if (data.length) yield data.join("\n");
}

// What a refused request's body says, on a line: a JSON error's message, or its text if it isn't a page.
function refusalText(text, type) {
  let said = /html/i.test(type) ? "" : text;
  try {
    const body = JSON.parse(text);
    said = [body?.error?.message, body?.error_description, body?.message, body?.error].find((value) => typeof value === "string") ?? "";
  } catch {
    // not JSON
  }
  const line = said.replace(/\s+/g, " ").trim();
  return line.length > MAX_ERROR_TEXT ? `${line.slice(0, MAX_ERROR_TEXT - 1)}…` : line;
}

/**
 * A connection to an MCP server at a URL, by its { url, headers } in the settings. `onMessage`
 * gets each message from the server. When the server refuses one, the error has the HTTP `status`,
 * the `session` the message was sent in, and the `code` and `data` of the server's own error.
 */
export class HttpTransport {
  constructor({ url, headers = {} }, { onMessage }) {
    this.url = url;
    this.headers = headers;
    this.onMessage = onMessage;
    this.version = null; // of the protocol, once that is agreed on: later messages name it
    this.session = null; // the one the server started, if it did
    this.stopped = new AbortController();
  }

  #fetch(init, headers) {
    const all = new Headers(this.headers);
    for (const [name, value] of Object.entries(headers)) all.set(name, value);
    if (this.version) all.set("mcp-protocol-version", this.version);
    if (this.session) all.set(SESSION, this.session);
    return fetch(this.url, { ...init, headers: all, redirect: "manual" });
  }

  // Posts a message, following the server's redirects as long as they stay on its own site: the
  // settings' headers may hold a token, which no other site should get.
  async #post(message, signal, headers) {
    const init = { method: "POST", body: JSON.stringify(message), signal };
    for (let hops = 0; ; hops++) {
      const response = await this.#fetch(init, { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers }).catch((error) => {
        throw signal.aborted ? signal.reason : new Error(`can't reach ${new URL(this.url).host}: ${error.cause?.message || error.cause?.code || error.message}`);
      });
      const location = response.headers.get("location");
      if (!REDIRECTS.has(response.status) || !location) return response;
      await response.body?.cancel();
      if (hops === MAX_REDIRECTS) throw new Error("it redirects in circles");
      const next = URL.canParse(location, this.url) ? new URL(location, this.url) : null;
      if (next?.origin !== new URL(this.url).origin) throw new Error(`it redirects to ${next ? next.origin + next.pathname : location}: if that is right, make it the server's url`);
      this.url = next.href;
    }
  }

  async #refusal(response, session) {
    const { status } = response;
    const text = await response.text().catch(() => "");
    let answer;
    try {
      answer = JSON.parse(text)?.error;
    } catch {
      // not JSON
    }
    const said = refusalText(text, response.headers.get("content-type") ?? "");
    const why =
      status === 401
        ? Object.keys(this.headers).some((name) => name.toLowerCase() === "authorization")
          ? "it refused the Authorization in its headers (401)"
          : 'it wants a login (401): give it a token in its "headers", like { "Authorization": "Bearer …" }'
        : status === 404 || status === 405
          ? `there's no MCP server at that address (${status})${/\/sse\/?$/.test(new URL(this.url).pathname) ? ", or one of the older kind, which the agent doesn't do: many of those have a newer one at /mcp" : ""}`
          : `it answered ${status} ${response.statusText}`.trim();
    // An error of the protocol's own says it all, except what to do about a login.
    const own = Number.isInteger(answer?.code);
    const error = new Error(own && said && status !== 401 ? said : said ? `${why}: ${said}` : why);
    return Object.assign(error, { status, session, ...(own && { code: answer.code, data: answer.data }) });
  }

  /**
   * Sends a message. For a request, resolves once its answer has come, and rejects if none did.
   * Aborting `signal` closes the connection.
   */
  async send(message, { signal, headers = {} } = {}) {
    const either = signal ? AbortSignal.any([signal, this.stopped.signal]) : this.stopped.signal;
    const starts = message.method === "initialize";
    if (starts) this.session = this.version = null;
    const { session } = this;
    const response = await this.#post(message, either, headers);
    if (!response.ok) throw await this.#refusal(response, session);
    if (starts) this.session = response.headers.get(SESSION);
    if (message.id == null || !message.method) {
      await response.body?.cancel();
      return;
    }

    let answered = false;
    const receive = (text) => {
      let messages;
      try {
        messages = [JSON.parse(text)].flat();
      } catch {
        return; // not a message
      }
      for (const received of messages.filter((one) => one && typeof one === "object")) {
        if (received.error && received.id == null) received.id = message.id; // who else would it be for?
        if (received.id === message.id && !received.method) answered = true;
        this.onMessage(received);
      }
    };
    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    try {
      if (type === "text/event-stream") {
        for await (const data of eventData(response.body)) {
          receive(data);
          if (answered) break;
        }
      } else if (type === "application/json") {
        receive(await response.text());
      } else {
        await response.body?.cancel();
        throw new Error(`it answered with ${type || "nothing"}, not a message: is its url right?`);
      }
    } catch (error) {
      if (either.aborted) throw either.reason;
      // How fetch says that a connection broke off.
      throw error instanceof TypeError ? new Error(`the connection broke off: ${error.cause?.message || error.message}`) : error;
    }
    if (!answered) throw new Error("it closed the connection without an answer");
  }

  /** Ends the connection, and the session, if the server started one. */
  async close() {
    this.kill();
    if (!this.session) return;
    const goodbye = this.#fetch({ method: "DELETE", signal: AbortSignal.timeout(GOODBYE_TIMEOUT_MS) }, {});
    this.session = null;
    try {
      await (await goodbye).body?.cancel();
    } catch {
      // the server forgets it by itself in time
    }
  }

  /** Ends the connection at once. */
  kill() {
    this.stopped.abort(new Error("the server was stopped"));
  }
}
