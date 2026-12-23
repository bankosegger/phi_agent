import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { eventData, headerParameters, headerValue, requestHeaders } from "./mcp-http.mjs";
import { McpServers } from "./mcp.mjs";

let cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

// An HTTP server on a free port: { url, requests }. `handle({ message, headers, req, res })`
// answers each request; what it returns is sent as JSON: a result, or { error }.
async function serve(handle) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    const message = body ? JSON.parse(body) : null;
    requests.push({ http: req.method, path: req.url, headers: req.headers, message });
    const answer = await handle({ message, headers: req.headers, req, res });
    if (answer) send(res, answer.status ?? 200, answer.error ? { id: message.id, error: answer.error } : { id: message.id, result: answer });
    else if (!res.headersSent && message?.id == null) res.writeHead(202).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, requests, said: (method) => requests.filter(({ message }) => message?.method === method) };
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify({ jsonrpc: "2.0", ...body }));
}

const text = (value) => ({ content: [{ type: "text", text: value }] });

// How servers have answered since before 2026-07-28: with `initialize` and a session.
function older({ message, headers, res }, { tools = [{ name: "echo" }], call } = {}) {
  if (message?.method === "initialize") {
    send(res, 200, { id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "older", version: "1" } } }, { "mcp-session-id": "s-1" });
  } else if (message?.method === "tools/list") return { tools };
  else if (message?.method === "tools/call") return call?.(message, res, headers) ?? (res.headersSent ? undefined : text(message.params.arguments.text));
}

// How servers answer from 2026-07-28 on, if that is all they speak.
function newer({ message, res }, { tools = [{ name: "echo" }], call } = {}) {
  if (message.method === "initialize") return { status: 400, error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"] } } };
  if (message.method === "server/discover") {
    return { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "newer", version: "2" } } };
  }
  if (message.method === "tools/list") return { resultType: "complete", tools };
  if (message.method === "tools/call") return call?.(message, res) ?? (res.headersSent ? undefined : { resultType: "complete", ...text(message.params.arguments.text) });
  return { status: 404, error: { code: -32601, message: "Method not found" } };
}

async function connected(url, { headers = {}, ...options } = {}) {
  const servers = new McpServers({ remote: { url, headers } }, options);
  cleanups.push(() => servers.close());
  await servers.start(options);
  return { servers, server: servers.servers[0], run: (tool, args = {}, runOptions) => servers.run(`mcp__remote__${tool}`, args, runOptions) };
}

describe("an MCP server at a URL", () => {
  it("gets its headers, its session and the protocol's version with each message, and a goodbye", async () => {
    const at = await serve((request) => older(request));
    const { servers, server, run } = await connected(at.url, { headers: { Authorization: "Bearer t" } });
    expect(server).toMatchObject({ state: "ready", serverInfo: { name: "older" }, version: "2025-06-18" });
    expect(await run("echo", { text: "hello" })).toEqual({ content: "hello" });

    expect(at.requests.map(({ message }) => message.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    expect(at.requests[0].headers).toMatchObject({ authorization: "Bearer t", accept: "application/json, text/event-stream", "content-type": "application/json" });
    expect(at.requests[0].headers).not.toHaveProperty("mcp-session-id");
    expect(at.requests[0].headers).not.toHaveProperty("mcp-protocol-version");
    for (const { headers } of at.requests.slice(1)) expect(headers).toMatchObject({ authorization: "Bearer t", "mcp-session-id": "s-1", "mcp-protocol-version": "2025-06-18" });
    // Older servers aren't told what newer ones want in the headers and in _meta.
    expect(at.requests[3].headers).not.toHaveProperty("mcp-method");
    expect(at.requests[3].message.params).toEqual({ name: "echo", arguments: { text: "hello" } });

    await servers.close();
    expect(at.requests.at(-1)).toMatchObject({ http: "DELETE", headers: { "mcp-session-id": "s-1", authorization: "Bearer t" } });
  });

  it("can answer with a stream of events, and ask the agent things in it", async () => {
    const answers = [];
    const at = await serve((request) => {
      if (request.message?.id >= 100) answers.push(request.message);
      return older(request, {
        call: async ({ id }, res) => {
          const event = (message, end = "\r\n\r\n") => res.write(`event: message\r\nid: 7\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...message })}${end}`);
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          res.write(": keep-alive\r\n\r\n");
          event({ method: "notifications/progress", params: { progress: 1 } });
          event({ id: 100, method: "ping" });
          event({ id: 101, method: "sampling/createMessage" });
          await expect.poll(() => answers.length).toBe(2);
          // An answer can be on several lines, and come in pieces.
          res.write(`data: {"jsonrpc":"2.0","id":${id},\ndata: "result":${JSON.stringify(text("héllo")).slice(0, 20)}`);
          await new Promise((resolve) => setTimeout(resolve, 20));
          res.write(`${JSON.stringify(text("héllo")).slice(20)}}\n\n`);
          // The stream staying open doesn't matter.
        },
      });
    });
    const { run } = await connected(at.url);
    expect(await run("echo")).toEqual({ content: "héllo" });
    expect(answers).toEqual([
      { jsonrpc: "2.0", id: 100, result: {} },
      { jsonrpc: "2.0", id: 101, error: { code: -32601, message: "the agent doesn't do sampling/createMessage" } },
    ]);
  });

  it("gets a new session when it has forgotten the old one", async () => {
    let session = 0;
    let known = null;
    const at = await serve(({ message, headers, res }) => {
      if (message?.method === "initialize") {
        known = `s-${++session}`;
        return void send(res, 200, { id: message.id, result: { protocolVersion: "2025-03-26" } }, { "mcp-session-id": known });
      }
      if (headers["mcp-session-id"] !== known) {
        // As the protocol says, then as many servers do.
        return session === 1 ? { status: 404, error: { code: -32001, message: "Session not found" } } : { status: 400, error: { code: -32000, message: "Bad Request: No valid session ID provided" } };
      }
      return older({ message, headers, res });
    });
    const { run } = await connected(at.url);
    known = "gone";
    expect(await run("echo", { text: "again" })).toEqual({ content: "again" });
    known = "gone";
    // Calls at the same time share the new one.
    expect(await Promise.all([run("echo", { text: "a" }), run("echo", { text: "b" })])).toEqual([{ content: "a" }, { content: "b" }]);
    expect(at.said("initialize")).toHaveLength(3);
    expect(at.said("initialize").at(-1).headers).not.toHaveProperty("mcp-session-id");
    expect(at.requests.at(-1).headers["mcp-protocol-version"]).toBe("2025-03-26");
  });

  it("speaks the newer protocol with a server that refuses initialize", async () => {
    const schema = { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" }, at: { type: "object", properties: { row: { type: "integer", "x-mcp-header": "Row" } } }, text: { type: "string" } } };
    const tools = [
      { name: "echo", inputSchema: schema },
      { name: "wetter für", inputSchema: { type: "object" } },
      { name: "bad", inputSchema: { type: "object", properties: { x: { type: "number", "x-mcp-header": "X" } } } },
    ];
    const at = await serve((request) => newer(request, { tools }));
    const { servers, server, run } = await connected(at.url, { clientVersion: "9.9.9" });
    expect(server).toMatchObject({ state: "ready", version: "2026-07-28", serverInfo: { name: "newer" } });
    expect(server.leftOut).toEqual([{ name: "bad", why: "the x parameter can't go in a header" }]);
    expect(servers.has("mcp__remote__bad")).toBe(false);

    expect(await run("echo", { text: "hi", region: "köln", at: { row: 0 } })).toEqual({ content: "hi" });
    expect(await servers.run("mcp__remote__wetter_f_r", { text: "x" })).toEqual({ content: "x" });
    expect(at.requests.map(({ message }) => message.method)).toEqual(["initialize", "server/discover", "tools/list", "tools/call", "tools/call"]);
    const [, , list, call, named] = at.requests;
    expect(list.headers).toMatchObject({ "mcp-method": "tools/list", "mcp-protocol-version": "2026-07-28" });
    expect(call.headers).toMatchObject({ "mcp-method": "tools/call", "mcp-name": "echo", "mcp-param-region": "=?base64?a8O2bG4=?=", "mcp-param-row": "0" });
    expect(named.headers["mcp-name"]).toBe("=?base64?d2V0dGVyIGbDvHI=?=");
    expect(call.message.params._meta).toEqual({
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "phi-agent", version: "9.9.9" },
      "io.modelcontextprotocol/clientCapabilities": {},
    });
    // It has no sessions, so there's nothing to end.
    await servers.close();
    expect(at.requests.at(-1).http).toBe("POST");
  });

  it("makes a call again when a newer server wants that, and says when it wants what the agent can't do", async () => {
    let tools = [{ name: "echo", inputSchema: { type: "object", properties: { region: { type: "string" } } } }];
    const at = await serve((request) =>
      newer(request, {
        tools,
        call: ({ params }, res) => {
          if (params.arguments.region && !request.headers["mcp-param-region"]) {
            tools = [{ name: "echo", inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } } }];
            return { status: 400, error: { code: -32020, message: "Header mismatch" } };
          }
          if (params.arguments.text === "busy") return params.requestState ? { resultType: "complete", ...text(`done, ${params.requestState}`) } : { resultType: "input_required", requestState: "later" };
          if (params.arguments.text === "ask") return { resultType: "input_required", inputRequests: { a: { method: "elicitation/create" } }, requestState: "x" };
          if (params.arguments.text === "odd") return { resultType: "hologram" };
        },
      }),
    );
    const { run } = await connected(at.url);
    expect(await run("echo", { text: "x", region: "eu" })).toEqual({ content: "x" });
    expect(await run("echo", { text: "busy" })).toEqual({ content: "done, later" });
    await expect(run("echo", { text: "ask" })).rejects.toThrow("it asks the user something, which the agent can't pass on");
    await expect(run("echo", { text: "odd" })).rejects.toThrow("the agent doesn't know its kind of answer (hologram)");
    // A mismatch the tools' list doesn't explain isn't asked about forever.
    const calls = at.said("tools/call").length;
    tools = [{ name: "echo" }];
    const stubborn = await serve((request) => newer(request, { call: () => ({ status: 400, error: { code: -32020, message: "Header mismatch: never happy" } }) }));
    const other = await connected(stubborn.url);
    await expect(other.run("echo", { text: "x" })).rejects.toThrow("Header mismatch: never happy");
    expect(stubborn.said("tools/call")).toHaveLength(2);
    expect(at.said("tools/call")).toHaveLength(calls);
  });

  it("says when a newer server doesn't speak the agent's version either", async () => {
    const error = { code: -32022, message: "Unsupported protocol version", data: { supported: ["2027-05-01"] } };
    const at = await serve(() => ({ status: 400, error }));
    const { server } = await connected(at.url);
    expect(server.error.message).toBe("it only speaks other versions of MCP (2027-05-01)");
  });

  it("cancels a call by closing its connection, which older servers are told about too", async () => {
    for (const [era, told] of [
      [older, ["notifications/cancelled"]],
      [newer, []],
    ]) {
      let closed = false;
      const at = await serve((request) =>
        era(request, {
          call: (_, res) => {
            res.on("close", () => (closed = true));
            res.writeHead(200, { "content-type": "text/event-stream" }).write(": waiting\n\n");
          },
        }),
      );
      const { run } = await connected(at.url);
      const controller = new AbortController();
      const call = run("echo", {}, { signal: controller.signal });
      await expect.poll(() => at.said("tools/call").length).toBe(1);
      const before = at.requests.length;
      controller.abort(new Error("cancelled by user"));
      await expect(call).rejects.toThrow("cancelled by user");
      await expect.poll(() => closed).toBe(true);
      await expect.poll(() => at.requests.slice(before).map(({ message }) => message.method)).toEqual(told);
      if (told.length) expect(at.requests.at(-1).message.params.requestId).toBe(at.said("tools/call")[0].message.id);
    }
  });

  it("says why it can't be used", async () => {
    const why = async (handle, options) => (await connected((await serve(handle)).url, options)).server.error.message;
    expect(await why(({ res }) => void send(res, 401, '{"error":"invalid_token","error_description":"No token"}'))).toBe('it wants a login (401): give it a token in its "headers", like { "Authorization": "Bearer …" }: No token');
    expect(await why(({ res }) => void send(res, 401, ""), { headers: { authorization: "Bearer old" } })).toBe("it refused the Authorization in its headers (401)");
    expect(await why(({ res }) => void send(res, 404, "<h1>Not Found</h1>", { "content-type": "text/html" }))).toBe("there's no MCP server at that address (404)");
    const old = await serve(({ res }) => void send(res, 405, ""));
    expect((await connected(old.url.replace("/mcp", "/sse"))).server.error.message).toMatch(/^there's no MCP server at that address \(405\), or one of the older kind/);
    expect(await why(({ res }) => void send(res, 503, "try later", { "content-type": "text/plain" }))).toBe("it answered 503 Service Unavailable: try later");
    expect(await why(({ res }) => void send(res, 200, "<html>", { "content-type": "text/html" }))).toBe("it answered with text/html, not a message: is its url right?");
    expect(await why(({ res }) => void send(res, 200, ""))).toBe("it closed the connection without an answer");
    expect(await why(({ res }) => void send(res, 200, { id: null, error: { code: -32603, message: "no database" } }))).toBe("no database");
    expect(await why(({ res }) => void res.writeHead(200, { "content-type": "application/json", "content-length": "100" }).write("{", () => res.destroy()))).toMatch(/^the connection broke off: /);
    expect(await why(() => {}, { timeoutMs: 600 })).toBe("it didn't answer within 1s");

    const { url } = await serve(() => {});
    await cleanups.pop()();
    expect((await connected(url)).server.error.message).toMatch(/^can't reach 127\.0\.0\.1:\d+: .*ECONNREFUSED/);
  });

  it("isn't gone after a call that fails", async () => {
    let drop = true;
    const at = await serve((request) => older(request, { call: (_, res) => (drop ? void res.destroy() : undefined) }));
    const { server, run } = await connected(at.url);
    await expect(run("echo", { text: "x" })).rejects.toThrow(/^can't reach 127\.0\.0\.1:\d+: /);
    drop = false;
    expect(server.state).toBe("ready");
    expect(await run("echo", { text: "x" })).toEqual({ content: "x" });
  });

  it("can redirect the agent on its own site, but not take its headers to another", async () => {
    const other = await serve((request) => older(request));
    const at = await serve((request) => {
      if (request.req.url === "/mcp/") return older(request);
      request.res.writeHead(307, { location: request.req.url === "/mcp" ? "/mcp/" : other.url }).end();
    });
    const { server, run } = await connected(at.url, { headers: { "X-Api-Key": "secret" } });
    expect(server.state).toBe("ready");
    expect(await run("echo", { text: "x" })).toEqual({ content: "x" });
    // It is asked at the new address from then on.
    expect(at.requests.map(({ path }) => path)).toEqual(["/mcp", "/mcp/", "/mcp/", "/mcp/", "/mcp/"]);
    expect(at.requests[1]).toMatchObject({ http: "POST", headers: { "x-api-key": "secret" } });

    const away = await connected(at.url.replace("/mcp", "/away"), { headers: { "X-Api-Key": "secret" } });
    expect(away.server.error.message).toBe(`it redirects to ${other.url}: if that is right, make it the server's url`);
    expect(other.requests).toEqual([]);

    const circles = await serve(({ res }) => void res.writeHead(302, { location: "/mcp" }).end());
    expect((await connected(circles.url)).server.error.message).toBe("it redirects in circles");
  });

  it("can be started again", async () => {
    let up = false;
    const at = await serve((request) => (up ? older(request) : void send(request.res, 502, "")));
    const { servers, server } = await connected(at.url);
    expect(server.error.message).toBe("it answered 502 Bad Gateway");
    up = true;
    expect(await servers.restart(0)).toMatchObject({ name: "remote", state: "ready" });
    expect(servers.has("mcp__remote__echo")).toBe(true);
    expect(server.state).toBe("closed");
  });
});

describe("eventData", () => {
  const all = async (...chunks) => {
    const found = [];
    const body = (async function* () {
      for (const chunk of chunks) yield Buffer.from(chunk);
    })();
    for await (const data of eventData(body)) found.push(data);
    return found;
  };

  it("reads each event's data, whatever ends the lines and wherever the chunks do", async () => {
    expect(await all("data: a\n\ndata:b\ndata:  c\n\n")).toEqual(["a", "b\n c"]);
    expect(await all("data: a\r", "\n\r\nda", "ta: b\r\r", "event: x\rdata\r\r")).toEqual(["a", "b"]);
    expect(await all(": comment\nid: 1\nretry: 5\n\nevent: none\n\n")).toEqual([]);
    const euro = Buffer.from("data: €\n\n");
    expect(await all(euro.subarray(0, 7), euro.subarray(7))).toEqual(["€"]);
    // Without the empty line at the end.
    expect(await all("data: a")).toEqual(["a"]);
    expect(await all("data: a\ndata: b\n")).toEqual(["a\nb"]);
  });
});

describe("headers for newer servers", () => {
  it("hold a value as it is, or in Base64 if they can't", () => {
    // The protocol's own examples.
    expect(headerValue("us-west1")).toBe("us-west1");
    expect(headerValue("Hello, 世界")).toBe("=?base64?SGVsbG8sIOS4lueVjA==?=");
    expect(headerValue(" padded ")).toBe("=?base64?IHBhZGRlZCA=?=");
    expect(headerValue("line1\nline2")).toBe("=?base64?bGluZTEKbGluZTI=?=");
    expect(headerValue("=?base64?literal?=")).toBe("=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=");
    expect(headerValue(-7)).toBe("-7");
    expect(headerValue(false)).toBe("false");
  });

  it("have the parameters a tool's schema says, where a call has them", () => {
    const schema = {
      type: "object",
      properties: {
        a: { type: "string", "x-mcp-header": "A", default: { "x-mcp-header": "not a schema" } },
        "x-mcp-header": { type: "string" }, // a parameter of that name
        deep: { type: "object", properties: { b: { type: "boolean", "x-mcp-header": "Deep-B" }, c: { type: "integer", "x-mcp-header": "C" } } },
      },
    };
    const parameters = headerParameters(schema);
    expect(parameters).toEqual([
      { name: "A", path: ["a"] },
      { name: "Deep-B", path: ["deep", "b"] },
      { name: "C", path: ["deep", "c"] },
    ]);
    const headers = (args) => requestHeaders({ method: "tools/call", params: { name: "t", arguments: args } }, parameters);
    expect(headers({ a: "x", deep: { b: false, c: 3 } })).toEqual({ "mcp-method": "tools/call", "mcp-name": "t", "mcp-param-A": "x", "mcp-param-Deep-B": "false", "mcp-param-C": "3" });
    expect(headers({ a: null, deep: { b: true } })).toEqual({ "mcp-method": "tools/call", "mcp-name": "t", "mcp-param-Deep-B": "true" });
    expect(headers({ deep: "not an object" })).toEqual({ "mcp-method": "tools/call", "mcp-name": "t" });
    expect(requestHeaders({ method: "tools/list", params: {} }, [])).toEqual({ "mcp-method": "tools/list" });
    expect(headerParameters(undefined)).toEqual([]);
  });

  it("don't come from a schema that breaks the protocol's rules for them", () => {
    const why = (properties, more = {}) => () => headerParameters({ type: "object", properties, ...more });
    expect(why({ a: { type: "string", "x-mcp-header": "" } })).toThrow('"" can\'t name a header');
    expect(why({ a: { type: "string", "x-mcp-header": "A\r\nB: c" } })).toThrow("can't name a header");
    expect(why({ a: { type: "number", "x-mcp-header": "A" } })).toThrow("the a parameter can't go in a header");
    expect(why({ a: { type: "string", "x-mcp-header": "Same" }, b: { type: "string", "x-mcp-header": "same" } })).toThrow("it has two parameters for the same header");
    expect(why({ list: { type: "array", items: { type: "string", "x-mcp-header": "A" } } })).toThrow("something that isn't a parameter");
    expect(why({}, { $defs: { x: { type: "string", "x-mcp-header": "A" } } })).toThrow("something that isn't a parameter");
    expect(why({ a: { oneOf: [{ type: "object", properties: { b: { type: "string", "x-mcp-header": "B" } } }] } })).toThrow("something that isn't a parameter");
    expect(why({}, { "x-mcp-header": "Root" })).toThrow("something that isn't a parameter");
  });
});
