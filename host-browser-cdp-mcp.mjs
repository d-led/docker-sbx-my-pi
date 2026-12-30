#!/usr/bin/env node
/**
 * In-sandbox stdio MCP wrapper for official chrome-devtools-mcp -> host vanilla Chrome CDP.
 *
 * Runs inside the Docker Sandbox (Node 24+, zero external dependencies) so the
 * Windows host needs ONLY vanilla Chrome running with --remote-debugging-port
 * and --user-data-dir (no Python, uv, or Node.js on the host for browsing).
 *
 * Responsibilities:
 *  1. Starts a local 127.0.0.1:<ephemeral> TCP/HTTP/WebSocket CDP shim that
 *     forwards to host.docker.internal:<hostCdpPort>, rewriting the Host header
 *     to 127.0.0.1:<hostCdpPort> (required by Chrome CDP) and rewriting
 *     webSocketDebuggerUrl values to point back to the local shim.
 *  2. Spawns `npx -y chrome-devtools-mcp@latest --browserUrl http://127.0.0.1:<ephemeral>`
 *     over stdio.
 *  3. Intercepts MCP JSON-RPC tools/call messages to enforce configurable random
 *     per-origin (shared across tabs, falling back to pageId) click/navigation delays.
 */

import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import readline from "node:readline";

const CLICK_TOOLS = new Set(["click", "click_at"]);
const NAV_TOOLS = new Set(["navigate_page", "new_page"]);
const RATE_LIMITED_TOOLS = new Set([...CLICK_TOOLS, ...NAV_TOOLS]);
const PAGE_LINE_RE = /^\s*(\d+):\s+(\S+?)(\s+\[selected\])?\s*$/;

function parseArgs(argv) {
  const cfg = {
    hostCdpHost: process.env.HOST_BROWSER_CDP_HOST || "host.docker.internal",
    hostCdpPort: Number(process.env.HOST_BROWSER_CDP_PORT || process.env.HOST_BROWSER_PORT || 9222),
    clickDelayMin: Number(process.env.HOST_BROWSER_CLICK_DELAY_MIN ?? 1.0),
    clickDelayMax: Number(process.env.HOST_BROWSER_CLICK_DELAY_MAX ?? 2.0),
    packageSpec: process.env.CHROME_DEVTOOLS_MCP_PACKAGE || "chrome-devtools-mcp@latest",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === "--host-cdp-host") cfg.hostCdpHost = next();
    else if (a === "--host-cdp-port") cfg.hostCdpPort = Number(next());
    else if (a === "--click-delay-min") cfg.clickDelayMin = Number(next());
    else if (a === "--click-delay-max") cfg.clickDelayMax = Number(next());
    else if (a === "--package") cfg.packageSpec = next();
  }
  if (!Number.isInteger(cfg.hostCdpPort) || cfg.hostCdpPort < 1 || cfg.hostCdpPort > 65535) {
    throw new Error(`Invalid --host-cdp-port: ${cfg.hostCdpPort}`);
  }
  if (!Number.isFinite(cfg.clickDelayMin) || cfg.clickDelayMin < 0) {
    throw new Error(`Invalid --click-delay-min: ${cfg.clickDelayMin}`);
  }
  if (!Number.isFinite(cfg.clickDelayMax) || cfg.clickDelayMax < cfg.clickDelayMin) {
    throw new Error(`Invalid --click-delay-max: ${cfg.clickDelayMax}`);
  }
  return cfg;
}

function siteKeyFromUrl(rawUrl, pageId = null) {
  const s = String(rawUrl || "").trim();
  if (s) {
    try {
      const u = new URL(s);
      if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname) {
        return u.origin.toLowerCase();
      }
    } catch {}
  }
  return pageId != null ? `page:${pageId}` : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Raw TCP HTTP/1.1 helper to talk directly to host.docker.internal:<port>
 * without Node's HTTP_PROXY rewriting or rejecting Host: 127.0.0.1:<port>.
 */
function rawHttpForward(host, port, method, path, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const headerLines = [
      `${method} ${path} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      `Connection: close`,
    ];
    for (const [k, v] of Object.entries(extraHeaders)) {
      const lk = k.toLowerCase();
      if (lk === "host" || lk === "connection" || lk === "accept-encoding") continue;
      if (v !== undefined) headerLines.push(`${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
    }
    const reqBuf = Buffer.from(headerLines.join("\r\n") + "\r\n\r\n", "utf8");
    let raw = Buffer.alloc(0);
    let settled = false;

    const finish = (headText, bodyBuf) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      const lines = headText.split("\r\n");
      const statusMatch = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(lines[0] || "");
      const statusCode = statusMatch ? Number(statusMatch[1]) : 502;
      const headers = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }
      let body = bodyBuf;
      if ((headers["transfer-encoding"] || "").toLowerCase().includes("chunked")) {
        body = decodeChunked(body);
        delete headers["transfer-encoding"];
      }
      resolve({ statusCode, headers, body });
    };

    const tryComplete = (eof) => {
      const sep = raw.indexOf("\r\n\r\n");
      if (sep === -1) {
        if (eof && !settled) {
          settled = true;
          reject(new Error("Invalid HTTP response from host Chrome CDP"));
        }
        return;
      }
      const headText = raw.subarray(0, sep).toString("utf8");
      const bodyBuf = raw.subarray(sep + 4);
      const clMatch = /^content-length:\s*(\d+)/im.exec(headText);
      if (clMatch) {
        const expected = Number(clMatch[1]);
        if (bodyBuf.length >= expected) {
          finish(headText, bodyBuf.subarray(0, expected));
          return;
        }
      } else if (/^transfer-encoding:\s*.*chunked/im.test(headText)) {
        if (bodyBuf.includes("\r\n0\r\n\r\n") || bodyBuf.subarray(0, 5).toString("ascii") === "0\r\n\r\n") {
          finish(headText, bodyBuf);
          return;
        }
      }
      if (eof) {
        finish(headText, bodyBuf);
      }
    };

    sock.setTimeout(15000);
    sock.on("connect", () => sock.write(reqBuf));
    sock.on("data", (c) => {
      raw = Buffer.concat([raw, c]);
      tryComplete(false);
    });
    sock.on("timeout", () => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`CDP HTTP timeout connecting to ${host}:${port}${path}`));
      }
    });
    sock.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    sock.on("end", () => tryComplete(true));
  });
}

function decodeChunked(buf) {
  const parts = [];
  let offset = 0;
  while (offset < buf.length) {
    const crlf = buf.indexOf("\r\n", offset);
    if (crlf === -1) break;
    const sizeHex = buf.subarray(offset, crlf).toString("ascii").split(";")[0].trim();
    const size = parseInt(sizeHex, 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = crlf + 2;
    parts.push(buf.subarray(start, start + size));
    offset = start + size + 2;
  }
  return Buffer.concat(parts);
}

/**
 * Local 127.0.0.1:<ephemeral> shim forwarding CDP HTTP + WebSocket to host Chrome.
 */
function startCdpShim(hostCdpHost, hostCdpPort) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const upstream = await rawHttpForward(
          hostCdpHost,
          hostCdpPort,
          req.method || "GET",
          req.url || "/",
          req.headers
        );
        const addr = server.address();
        const localPort = typeof addr === "object" && addr ? addr.port : 0;
        let outBody = upstream.body;
        const ct = (upstream.headers["content-type"] || "").toLowerCase();
        if (ct.includes("json") || (req.url || "").startsWith("/json")) {
          const text = upstream.body
            .toString("utf8")
            .replaceAll(`ws://127.0.0.1:${hostCdpPort}/`, `ws://127.0.0.1:${localPort}/`)
            .replaceAll(`ws://localhost:${hostCdpPort}/`, `ws://127.0.0.1:${localPort}/`)
            .replaceAll(`127.0.0.1:${hostCdpPort}`, `127.0.0.1:${localPort}`);
          outBody = Buffer.from(text, "utf8");
        }
        const outHeaders = { ...upstream.headers, "content-length": String(outBody.length) };
        delete outHeaders["transfer-encoding"];
        delete outHeaders["connection"];
        res.writeHead(upstream.statusCode, outHeaders);
        res.end(outBody);
      } catch (err) {
        const msg = JSON.stringify({
          error: `Cannot reach host Chrome CDP at ${hostCdpHost}:${hostCdpPort}: ${err.message}. Ensure Chrome is running on the host with --remote-debugging-port=${hostCdpPort}.`,
        });
        res.writeHead(502, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(msg)),
        });
        res.end(msg);
      }
    });

    server.on("upgrade", (req, clientSocket, head) => {
      const upstream = net.connect({ host: hostCdpHost, port: hostCdpPort }, () => {
        const lines = [`GET ${req.url || "/"} HTTP/1.1`, `Host: 127.0.0.1:${hostCdpPort}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i];
          const v = req.rawHeaders[i + 1];
          if (k.toLowerCase() === "host") continue;
          lines.push(`${k}: ${v}`);
        }
        upstream.write(lines.join("\r\n") + "\r\n\r\n");
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      const cleanup = () => {
        upstream.destroy();
        clientSocket.destroy();
      };
      upstream.on("error", cleanup);
      clientSocket.on("error", cleanup);
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, localPort: addr.port });
    });
  });
}

class ClickPacer {
  constructor(minSeconds, maxSeconds) {
    this.minMs = minSeconds * 1000;
    this.maxMs = maxSeconds * 1000;
    this.pageOrigins = new Map();
    this.selectedPageId = null;
    this.lastActionAt = new Map();
  }

  extractPageId(args) {
    if (args && args.pageId != null) {
      const n = Number(args.pageId);
      if (Number.isFinite(n)) return n;
    }
    return this.selectedPageId;
  }

  shouldRateLimit(name, args) {
    if (this.maxMs <= 0) return false;
    if (CLICK_TOOLS.has(name)) return true;
    if (name === "new_page") {
      const u = typeof args?.url === "string" ? args.url.trim() : "";
      return Boolean(u) && u !== "about:blank";
    }
    if (name === "navigate_page") {
      const t = String(args?.type || "").trim().toLowerCase();
      return t !== "back" && t !== "forward";
    }
    return false;
  }

  resolveSiteKey(args) {
    const pid = this.extractPageId(args);
    if (typeof args?.url === "string" && args.url.trim()) {
      return siteKeyFromUrl(args.url, pid);
    }
    if (pid != null) {
      return this.pageOrigins.get(pid) || `page:${pid}`;
    }
    if (this.selectedPageId != null) {
      return this.pageOrigins.get(this.selectedPageId) || `page:${this.selectedPageId}`;
    }
    return "browser:default";
  }

  beforeCall(name, args) {
    const pid = this.extractPageId(args);
    if (name === "select_page" && pid != null) {
      this.selectedPageId = pid;
    } else if (name === "close_page" && pid != null) {
      this.pageOrigins.delete(pid);
      this.lastActionAt.delete(`page:${pid}`);
    }
  }

  async waitIfNeeded(name, args) {
    if (!this.shouldRateLimit(name, args)) return null;
    const siteKey = this.resolveSiteKey(args);
    if (!siteKey) return null;
    const last = this.lastActionAt.get(siteKey);
    if (last != null) {
      const target = this.minMs + Math.random() * (this.maxMs - this.minMs);
      const remaining = target - (Date.now() - last);
      if (remaining > 0) {
        await sleep(remaining);
      }
    }
    return siteKey;
  }

  updatePagesFromResult(result) {
    const content = result?.content;
    if (!Array.isArray(content)) return;
    for (const item of content) {
      if (typeof item?.text !== "string" || !item.text.includes("## Pages")) continue;
      let inPages = false;
      let parsedAny = false;
      const seen = new Set();
      for (const line of item.text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed === "## Pages") {
          inPages = true;
          continue;
        }
        if (inPages) {
          if (trimmed.startsWith("## ")) break;
          const m = PAGE_LINE_RE.exec(line);
          if (!m) continue;
          parsedAny = true;
          const pid = Number(m[1]);
          const url = m[2];
          const selected = Boolean(m[3]);
          seen.add(pid);
          const origin = siteKeyFromUrl(url, pid);
          if (origin) this.pageOrigins.set(pid, origin);
          if (selected) this.selectedPageId = pid;
        }
      }
      if (parsedAny) {
        for (const oldPid of [...this.pageOrigins.keys()]) {
          if (!seen.has(oldPid)) {
            this.pageOrigins.delete(oldPid);
            this.lastActionAt.delete(`page:${oldPid}`);
          }
        }
      }
    }
  }

  afterCall(name, args, siteKey, result) {
    this.updatePagesFromResult(result);
    const pid = this.extractPageId(args);
    if (name === "navigate_page" && pid != null && typeof args?.url === "string" && args.url.trim()) {
      const navOrigin = siteKeyFromUrl(args.url, pid);
      if (navOrigin) this.pageOrigins.set(pid, navOrigin);
    }
    if (this.maxMs <= 0 || !RATE_LIMITED_TOOLS.has(name)) return;
    const now = Date.now();
    if (siteKey) this.lastActionAt.set(siteKey, now);
    if (pid != null) {
      const finalKey = this.pageOrigins.get(pid);
      if (finalKey && (finalKey === siteKey || !finalKey.startsWith("page:"))) {
        this.lastActionAt.set(finalKey, now);
      }
    }
  }
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  const { server: shimServer, localPort } = await startCdpShim(cfg.hostCdpHost, cfg.hostCdpPort);
  const pacer = new ClickPacer(cfg.clickDelayMin, cfg.clickDelayMax);

  const childEnv = {
    ...process.env,
    CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1",
    NO_PROXY: [process.env.NO_PROXY, "127.0.0.1", "localhost", "::1"].filter(Boolean).join(","),
    no_proxy: [process.env.no_proxy, "127.0.0.1", "localhost", "::1"].filter(Boolean).join(","),
  };

  const child = spawn(
    "npx",
    [
      "-y",
      cfg.packageSpec,
      "--browserUrl",
      `http://127.0.0.1:${localPort}`,
      "--no-usage-statistics",
      "--no-performance-crux",
      "--no-category-performance",
      "--no-category-memory",
      "--no-devtools-comments",
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: childEnv,
    }
  );

  // Track pending tools/call requests by JSON-RPC id so we update pacer state on response.
  const pendingCalls = new Map();

  const childRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  childRl.on("line", (line) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line);
      if (msg && msg.id !== undefined && pendingCalls.has(msg.id)) {
        const meta = pendingCalls.get(msg.id);
        pendingCalls.delete(msg.id);
        pacer.afterCall(meta.name, meta.args, meta.siteKey, msg.result);
        meta.resolveDone();
      }
    } catch {}
    process.stdout.write(line + "\n");
  });

  // Serialize tools/call processing so consecutive clicks/navigations pace accurately.
  let callChain = Promise.resolve();

  const stdinRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  stdinRl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      child.stdin.write(line + "\n");
      return;
    }

    if (msg && msg.method === "tools/call" && msg.params && typeof msg.params.name === "string") {
      const name = msg.params.name;
      const args = msg.params.arguments || {};
      callChain = callChain.then(async () => {
        pacer.beforeCall(name, args);
        const siteKey = await pacer.waitIfNeeded(name, args);
        let resolveDone = () => {};
        const donePromise = new Promise((res) => {
          resolveDone = res;
        });
        if (msg.id !== undefined) {
          pendingCalls.set(msg.id, { name, args, siteKey, resolveDone });
        } else {
          resolveDone();
        }
        child.stdin.write(line + "\n");
        await donePromise;
      });
    } else {
      child.stdin.write(line + "\n");
    }
  });

  const shutdown = (code = 0) => {
    for (const meta of pendingCalls.values()) meta.resolveDone();
    pendingCalls.clear();
    try {
      child.kill();
    } catch {}
    try {
      shimServer.close();
    } catch {}
    process.exit(code);
  };

  stdinRl.on("close", () => shutdown(0));
  child.on("exit", (code) => shutdown(code ?? 0));
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
}

main().catch((err) => {
  process.stderr.write(`[host-browser-cdp-mcp] Fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
