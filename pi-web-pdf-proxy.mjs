#!/usr/bin/env node
/**
 * In-sandbox HTTP/WebSocket reverse proxy wrapper for @agegr/pi-web.
 *
 * Intercepts PDF files attached/dropped/pasted in Pi Web's chat composer
 * (`POST /api/files/<cwd>?type=upload&conflict=skip`) and stages them into a
 * sandbox-local directory outside the workspace (`/tmp/pi-native-pdf/<bucket>/...`,
 * mode 0700) instead of writing them into `cwd`, preventing accidental commits
 * or leaks in git repositories.
 *
 * Design:
 *  - Zero external dependencies (Node 24+ built-ins only).
 *  - Delegates auth, CSRF, allowed-root, and workspace conflict checks to
 *    upstream `pi-web` via `POST /api/files/<cwd>?type=upload-check` before
 *    writing anything.
 *  - Leaves non-PDF uploads and explicit Files-sidebar uploads untouched.
 *  - Serves staged PDFs transparently on `GET /api/files/...?type=meta|read|download`
 *    only after upstream `pi-web` passes auth/root checks and returns 404, so
 *    clicking `@file.pdf` in chat still previews/downloads cleanly.
 *  - Pairs with `pi-extensions/native-pdf.js`, which reads staged PDFs as a
 *    fallback when `<cwd>/<file.pdf>` is not present.
 *
 * Set PI_WEB_PDF_PROXY=0 to exec pi-web directly without proxying, or
 * PI_NATIVE_PDF_STAGE_DIR=<dir> to override the staging root.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MAX_UPLOAD_BYTES = 0x6400000; // 100 MiB (matches @agegr/pi-web)
const MAX_BODY_BYTES = 0x7400000; // 116 MiB multipart envelope (matches @agegr/pi-web)
const DEFAULT_PORT = 30141;
const DEFAULT_HOSTNAME = "0.0.0.0";
const PROXY_HEADER = "x-my-pi-pdf-proxy";

const FORWARDED_AUTH_HEADERS = [
  "host",
  "origin",
  "referer",
  "cookie",
  "authorization",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-forwarded-for",
  "user-agent",
];

export function getPdfStageRoot() {
  const configured = String(process.env.PI_NATIVE_PDF_STAGE_DIR || "").trim();
  return configured ? path.resolve(configured) : path.join(os.tmpdir(), "pi-native-pdf");
}

export function getCwdStageBucket(cwd) {
  return crypto.createHash("sha256").update(path.resolve(String(cwd || process.cwd()))).digest("hex").slice(0, 16);
}

export function getCwdStageDir(cwd, stageRoot = getPdfStageRoot()) {
  return path.join(stageRoot, getCwdStageBucket(cwd));
}

export function isPathInside(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function sanitizeRelativeUploadPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized.includes("\0")) return null;
  if (/^[a-zA-Z]:/.test(normalized)) return null;
  const parts = normalized.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") return null;
  }
  return parts.join("/");
}

export function decodeApiFilesPath(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/api/files/")) return null;
  const rawRest = pathname.slice("/api/files/".length);
  if (!rawRest) return null;
  const segments = rawRest.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const decoded = [];
  for (const seg of segments) {
    try {
      decoded.push(decodeURIComponent(seg));
    } catch {
      return null;
    }
  }
  const joined = decoded.join("/").replace(/\\/g, "/");
  if (/^[a-zA-Z]:$/.test(joined)) return `${joined}/`;
  if (/^[a-zA-Z]:\//.test(joined) || joined.startsWith("//")) return joined;
  return "/" + joined.replace(/^\/+/, "");
}

export function isPdfPath(filePath) {
  return typeof filePath === "string" && filePath.toLowerCase().endsWith(".pdf");
}

function ensureSecureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch { /* best effort */ }
}

export function stagePdfBuffer(cwd, relPath, buf, stageRoot = getPdfStageRoot()) {
  const safeRel = sanitizeRelativeUploadPath(relPath);
  if (!safeRel || !isPdfPath(safeRel)) {
    throw new Error("Invalid PDF upload path");
  }
  ensureSecureDir(stageRoot);
  const bucketDir = getCwdStageDir(cwd, stageRoot);
  ensureSecureDir(bucketDir);

  const targetPath = path.resolve(bucketDir, safeRel);
  if (!isPathInside(bucketDir, targetPath)) {
    throw new Error("Upload path escapes staging directory");
  }
  const parentDir = path.dirname(targetPath);
  ensureSecureDir(parentDir);

  const realBucket = fs.realpathSync(bucketDir);
  const realParent = fs.realpathSync(parentDir);
  if (realParent !== realBucket && !isPathInside(realBucket, realParent)) {
    throw new Error("Staging parent escapes staging directory");
  }
  if (fs.existsSync(targetPath)) {
    const lstat = fs.lstatSync(targetPath);
    if (lstat.isSymbolicLink() || lstat.isDirectory()) {
      throw new Error("Invalid existing staging entry");
    }
  }

  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch { /* best effort */ }
    throw err;
  }
  return targetPath;
}

export function findStagedPdfForVirtualPath(virtualAbsPath, stageRoot = getPdfStageRoot()) {
  if (!isPdfPath(virtualAbsPath)) return null;
  if (!fs.existsSync(stageRoot)) return null;
  const normalized = path.resolve(virtualAbsPath);
  let dir = path.dirname(normalized);
  for (let depth = 0; depth < 12; depth++) {
    const rel = path.relative(dir, normalized);
    const safeRel = sanitizeRelativeUploadPath(rel);
    if (safeRel) {
      const bucketDir = getCwdStageDir(dir, stageRoot);
      const candidate = path.resolve(bucketDir, safeRel);
      if (isPathInside(bucketDir, candidate)) {
        try {
          const stat = fs.statSync(candidate);
          if (stat.isFile()) {
            const realBucket = fs.realpathSync(bucketDir);
            const realCandidate = fs.realpathSync(candidate);
            if (isPathInside(realBucket, realCandidate)) {
              return { absPath: realCandidate, stat };
            }
          }
        } catch { /* best effort */ }
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error("Uploads must total 100MB or less");
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function copyAuthHeaders(srcHeaders) {
  const out = {};
  for (const key of FORWARDED_AUTH_HEADERS) {
    if (srcHeaders[key] !== undefined) out[key] = srcHeaders[key];
  }
  return out;
}

function upstreamRequest({ upstreamHost, upstreamPort, method, reqPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    delete reqHeaders["transfer-encoding"];
    if (body !== undefined) {
      reqHeaders["content-length"] = String(body.length);
    }
    const req = http.request(
      {
        host: upstreamHost,
        port: upstreamPort,
        method,
        path: reqPath,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode || 502,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined && body.length > 0) req.write(body);
    req.end();
  });
}

function sendJson(res, statusCode, obj) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(buf.length),
    "cache-control": "no-store",
    [PROXY_HEADER]: "1",
  });
  res.end(buf);
}

function encodeContentDispositionFilename(filename) {
  const ascii = filename.replace(/["\\\r\n]/g, "_").replace(/[^\x20-\x7e]/g, "_");
  const utf8 = encodeURIComponent(filename);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

function parseSingleByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== "string" || !rangeHeader.startsWith("bytes=")) return null;
  const spec = rangeHeader.slice("bytes=".length).split(",")[0].trim();
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return null;
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(Number(rawEnd), totalSize - 1) : totalSize - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return { invalid: true };
  }
  return { start, end };
}

function serveStagedPdf(req, res, staged, reqType) {
  const { absPath, stat } = staged;
  if (reqType === "meta") {
    sendJson(res, 200, {
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      language: "plaintext",
      mime: "application/pdf",
      previewKind: "pdf",
    });
    return;
  }

  const baseHeaders = {
    "content-type": "application/pdf",
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    [PROXY_HEADER]: "1",
  };
  if (reqType === "download") {
    baseHeaders["content-disposition"] = encodeContentDispositionFilename(path.basename(absPath));
  }

  const range = parseSingleByteRange(req.headers.range, stat.size);
  if (range?.invalid) {
    res.writeHead(416, {
      "content-range": `bytes */${stat.size}`,
      [PROXY_HEADER]: "1",
    });
    res.end();
    return;
  }

  if (range) {
    const length = range.end - range.start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      "content-range": `bytes ${range.start}-${range.end}/${stat.size}`,
      "content-length": String(length),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(absPath, { start: range.start, end: range.end });
    stream.on("error", () => res.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    "content-length": String(stat.size),
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = fs.createReadStream(absPath);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

function forwardStreamingHttp(req, res, upstreamHost, upstreamPort) {
  const headers = { ...req.headers };
  const proxyReq = http.request(
    {
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: req.url,
      headers,
    },
    (proxyRes) => {
      const outHeaders = { ...proxyRes.headers, [PROXY_HEADER]: "1" };
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.pipe(res);
    }
  );
  proxyReq.on("error", (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { error: `Upstream pi-web unavailable: ${err.message}` });
    } else {
      res.destroy();
    }
  });
  req.on("aborted", () => proxyReq.destroy());
  req.pipe(proxyReq);
}

async function handlePdfUploadInterception(req, res, parsedUrl, upstreamHost, upstreamPort, stageRoot) {
  const targetDir = decodeApiFilesPath(parsedUrl.pathname);
  if (!targetDir) {
    forwardStreamingHttp(req, res, upstreamHost, upstreamPort);
    return;
  }

  let rawBody;
  try {
    rawBody = await readRequestBody(req, MAX_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 413, { error: err.message });
    return;
  }

  let formData;
  try {
    const webReq = new Request("http://127.0.0.1/upload", {
      method: "POST",
      headers: { "content-type": req.headers["content-type"] || "" },
      body: rawBody,
    });
    formData = await webReq.formData();
  } catch {
    // Malformed multipart; let upstream pi-web return its normal error response.
    const up = await upstreamRequest({
      upstreamHost,
      upstreamPort,
      method: req.method,
      reqPath: req.url,
      headers: req.headers,
      body: rawBody,
    });
    res.writeHead(up.statusCode, { ...up.headers, [PROXY_HEADER]: "1" });
    res.end(up.body);
    return;
  }

  const files = formData.getAll("files").filter((v) => typeof v !== "string");
  const rawPaths = formData.getAll("paths");
  if (
    files.length === 0 ||
    (rawPaths.length > 0 && (rawPaths.length !== files.length || rawPaths.some((p) => typeof p !== "string")))
  ) {
    const up = await upstreamRequest({
      upstreamHost,
      upstreamPort,
      method: req.method,
      reqPath: req.url,
      headers: req.headers,
      body: rawBody,
    });
    res.writeHead(up.statusCode, { ...up.headers, [PROXY_HEADER]: "1" });
    res.end(up.body);
    return;
  }

  const totalSize = files.reduce((sum, f) => sum + (f.size || 0), 0);
  if (totalSize > MAX_UPLOAD_BYTES) {
    sendJson(res, 413, { error: "Uploads must total 100MB or less" });
    return;
  }

  const items = files.map((file, i) => ({
    file,
    relPath: rawPaths.length > 0 ? String(rawPaths[i]) : String(file.name || ""),
  }));
  const pdfItems = items.filter((item) => isPdfPath(item.relPath));
  const otherItems = items.filter((item) => !isPdfPath(item.relPath));

  // No PDFs in this upload: forward exact original payload untouched.
  if (pdfItems.length === 0) {
    const up = await upstreamRequest({
      upstreamHost,
      upstreamPort,
      method: req.method,
      reqPath: req.url,
      headers: req.headers,
      body: rawBody,
    });
    res.writeHead(up.statusCode, { ...up.headers, [PROXY_HEADER]: "1" });
    res.end(up.body);
    return;
  }

  // Delegate auth, CSRF, allowed-root, path safety, and workspace conflict checks to upstream pi-web.
  const checkBody = Buffer.from(JSON.stringify({ paths: pdfItems.map((it) => it.relPath) }), "utf8");
  const checkRes = await upstreamRequest({
    upstreamHost,
    upstreamPort,
    method: "POST",
    reqPath: `${parsedUrl.pathname}?type=upload-check`,
    headers: {
      ...copyAuthHeaders(req.headers),
      "content-type": "application/json",
    },
    body: checkBody,
  });
  if (checkRes.statusCode !== 200) {
    res.writeHead(checkRes.statusCode, { ...checkRes.headers, [PROXY_HEADER]: "1" });
    res.end(checkRes.body);
    return;
  }

  let checkData = {};
  try {
    checkData = JSON.parse(checkRes.body.toString("utf8"));
  } catch { /* best effort */ }
  const cwdConflicts = new Set(Array.isArray(checkData.conflicts) ? checkData.conflicts : []);

  const uploaded = [];
  const skipped = [];
  const errors = [];

  for (const item of pdfItems) {
    // If the file already exists in the workspace, respect conflict=skip without touching cwd.
    if (cwdConflicts.has(item.relPath)) {
      skipped.push(item.relPath);
      continue;
    }
    try {
      const buf = Buffer.from(await item.file.arrayBuffer());
      stagePdfBuffer(targetDir, item.relPath, buf, stageRoot);
      uploaded.push(item.relPath);
    } catch (err) {
      errors.push({ name: item.relPath, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // If the same drop also contained non-PDF files, forward only those to upstream pi-web.
  if (otherItems.length > 0) {
    const fd = new FormData();
    for (const item of otherItems) fd.append("files", item.file, item.file.name);
    for (const item of otherItems) fd.append("paths", item.relPath);
    const rebuilt = new Response(fd);
    const rebuiltContentType = rebuilt.headers.get("content-type") || "";
    const rebuiltBuf = Buffer.from(await rebuilt.arrayBuffer());
    const otherRes = await upstreamRequest({
      upstreamHost,
      upstreamPort,
      method: "POST",
      reqPath: req.url,
      headers: {
        ...copyAuthHeaders(req.headers),
        "content-type": rebuiltContentType,
      },
      body: rebuiltBuf,
    });
    if (otherRes.statusCode !== 200 && otherRes.statusCode !== 207) {
      res.writeHead(otherRes.statusCode, { ...otherRes.headers, [PROXY_HEADER]: "1" });
      res.end(otherRes.body);
      return;
    }
    try {
      const otherData = JSON.parse(otherRes.body.toString("utf8"));
      if (Array.isArray(otherData.uploaded)) uploaded.push(...otherData.uploaded);
      if (Array.isArray(otherData.skipped)) skipped.push(...otherData.skipped);
      if (Array.isArray(otherData.errors)) errors.push(...otherData.errors);
    } catch { /* best effort */ }
  }

  sendJson(res, errors.length > 0 ? 207 : 200, { uploaded, skipped, errors });
}

function handlePdfReadFallback(req, res, parsedUrl, reqType, upstreamHost, upstreamPort, stageRoot) {
  const virtualAbsPath = decodeApiFilesPath(parsedUrl.pathname);
  if (!virtualAbsPath || !isPdfPath(virtualAbsPath)) {
    forwardStreamingHttp(req, res, upstreamHost, upstreamPort);
    return;
  }

  // Forward to upstream pi-web first so auth, CSRF, sensitive-path, and allowed-root checks always run.
  const proxyReq = http.request(
    {
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: req.url,
      headers: { ...req.headers },
    },
    (proxyRes) => {
      if (proxyRes.statusCode === 404) {
        const staged = findStagedPdfForVirtualPath(virtualAbsPath, stageRoot);
        if (staged) {
          proxyRes.resume();
          serveStagedPdf(req, res, staged, reqType);
          return;
        }
      }
      const outHeaders = { ...proxyRes.headers, [PROXY_HEADER]: "1" };
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.pipe(res);
    }
  );
  proxyReq.on("error", (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { error: `Upstream pi-web unavailable: ${err.message}` });
    } else {
      res.destroy();
    }
  });
  req.on("aborted", () => proxyReq.destroy());
  proxyReq.end();
}

export function createPdfProxyServer({
  upstreamHost = "127.0.0.1",
  upstreamPort,
  stageRoot = getPdfStageRoot(),
}) {
  const server = http.createServer((req, res) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      forwardStreamingHttp(req, res, upstreamHost, upstreamPort);
      return;
    }

    const method = String(req.method || "GET").toUpperCase();
    const pathname = parsedUrl.pathname;

    // Intercept chat-composer PDF attachments (`type=upload&conflict=skip`).
    if (
      method === "POST" &&
      pathname.startsWith("/api/files/") &&
      (parsedUrl.searchParams.get("type") ?? "upload") === "upload" &&
      parsedUrl.searchParams.get("conflict") === "skip" &&
      String(req.headers["content-type"] || "").toLowerCase().includes("multipart/form-data")
    ) {
      handlePdfUploadInterception(req, res, parsedUrl, upstreamHost, upstreamPort, stageRoot).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        } else {
          res.destroy();
        }
      });
      return;
    }

    // Fallback preview/download/meta for staged PDFs after upstream returns 404.
    const reqType = parsedUrl.searchParams.get("type") ?? "list";
    if (
      (method === "GET" || method === "HEAD") &&
      pathname.startsWith("/api/files/") &&
      (reqType === "read" || reqType === "download" || reqType === "meta") &&
      isPdfPath(decodeApiFilesPath(pathname) || "")
    ) {
      handlePdfReadFallback(req, res, parsedUrl, reqType, upstreamHost, upstreamPort, stageRoot);
      return;
    }

    forwardStreamingHttp(req, res, upstreamHost, upstreamPort);
  });

  // Raw TCP WebSocket tunnel (preserves Host/Origin/Cookie/Sec-WebSocket-* for /api/terminal etc.).
  server.on("upgrade", (req, clientSocket, head) => {
    const lines = [`${req.method || "GET"} ${req.url || "/"} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    const upstreamSocket = net.connect({ host: upstreamHost, port: upstreamPort }, () => {
      upstreamSocket.write(lines.join("\r\n") + "\r\n\r\n");
      if (head && head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    const cleanup = () => {
      upstreamSocket.destroy();
      clientSocket.destroy();
    };
    upstreamSocket.on("error", cleanup);
    clientSocket.on("error", cleanup);
  });

  return server;
}

function getPidFilePath(port) {
  return path.join(os.tmpdir(), `pi-web-pdf-proxy-${port}.json`);
}

function readPidRecord(port) {
  try {
    const parsed = JSON.parse(fs.readFileSync(getPidFilePath(port), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writePidRecord(port, record) {
  try {
    fs.writeFileSync(getPidFilePath(port), JSON.stringify(record) + "\n", { mode: 0o600 });
  } catch { /* best effort */ }
}

function removePidRecord(port, expectedPid) {
  try {
    const cur = readPidRecord(port);
    if (!cur || !expectedPid || cur.pid === expectedPid) {
      fs.unlinkSync(getPidFilePath(port));
    }
  } catch { /* best effort */ }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopPid(pid, timeoutMs = 4000) {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(100);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch { /* best effort */ }
}

function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function waitForTcpPort(host, port, timeoutMs, child) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve();
    };
    const onExit = (code, sig) => finish(new Error(`pi-web exited before listening (code=${code}, signal=${sig})`));
    child.once("exit", onExit);
    const probe = () => {
      if (done) return;
      const sock = net.connect({ host, port });
      sock.once("connect", () => {
        sock.destroy();
        child.off("exit", onExit);
        finish();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() >= deadline) {
          child.off("exit", onExit);
          finish(new Error(`Timed out waiting for upstream pi-web on ${host}:${port}`));
        } else {
          setTimeout(probe, 100);
        }
      });
    };
    probe();
  });
}

export function resolvePiWebBin(explicitBin) {
  if (explicitBin) return explicitBin;
  if (process.env.PI_WEB_BIN) return process.env.PI_WEB_BIN;
  const candidates = [
    "/usr/local/bin/pi-web",
    path.join(os.homedir(), ".pi-web-voice-pi-web", "node_modules", ".bin", "pi-web"),
  ];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch { /* best effort */ }
  }
  return "pi-web";
}

export function parseCliArgs(argv) {
  const opts = {
    command: "start",
    port: Number(process.env.PORT || DEFAULT_PORT),
    hostname: process.env.PI_WEB_HOSTNAME || DEFAULT_HOSTNAME,
    piWebBin: "",
    passthrough: [],
  };
  let i = 0;
  if (argv[0] === "stop" || argv[0] === "start") {
    opts.command = argv[0];
    i = 1;
  }
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port" || a === "-p") {
      opts.port = Number(argv[++i]);
    } else if (a.startsWith("--port=")) {
      opts.port = Number(a.slice("--port=".length));
    } else if (a === "--hostname" || a === "-H") {
      opts.hostname = String(argv[++i] || DEFAULT_HOSTNAME);
    } else if (a.startsWith("--hostname=")) {
      opts.hostname = a.slice("--hostname=".length);
    } else if (a === "--pi-web-bin") {
      opts.piWebBin = String(argv[++i] || "");
    } else if (a.startsWith("--pi-web-bin=")) {
      opts.piWebBin = a.slice("--pi-web-bin=".length);
    } else {
      opts.passthrough.push(a);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error(`Invalid port: ${opts.port}`);
  }
  return opts;
}

function runCommandQuiet(bin, args) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: "ignore" });
    child.on("error", () => resolve(1));
    child.on("exit", (code) => resolve(code ?? 0));
  });
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const piWebBin = resolvePiWebBin(opts.piWebBin);

  if (opts.command === "stop") {
    const rec = readPidRecord(opts.port);
    if (rec) {
      if (rec.pid) await stopPid(rec.pid);
      if (rec.upstreamPort) await runCommandQuiet(piWebBin, ["stop", "--port", String(rec.upstreamPort)]);
      if (rec.upstreamPid) await stopPid(rec.upstreamPid);
      removePidRecord(opts.port);
    }
    await runCommandQuiet(piWebBin, ["stop", "--port", String(opts.port)]);
    return;
  }

  // Allow disabling the proxy via env var while keeping the exact same launcher CLI.
  if (process.env.PI_WEB_PDF_PROXY === "0") {
    const direct = spawn(
      piWebBin,
      ["--port", String(opts.port), "--hostname", opts.hostname, ...opts.passthrough],
      { stdio: "inherit", env: process.env }
    );
    direct.on("exit", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
    process.on("SIGINT", () => direct.kill("SIGINT"));
    process.on("SIGTERM", () => direct.kill("SIGTERM"));
    return;
  }

  const upstreamPort = await findFreeLoopbackPort();
  const childEnv = {
    ...process.env,
    PORT: String(upstreamPort),
    PI_WEB_HOSTNAME: "127.0.0.1",
  };
  const child = spawn(
    piWebBin,
    ["--port", String(upstreamPort), "--hostname", "127.0.0.1", ...opts.passthrough],
    {
      stdio: ["ignore", "inherit", "inherit"],
      env: childEnv,
    }
  );

  let proxyServer = null;
  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    removePidRecord(opts.port, process.pid);
    try {
      proxyServer?.close();
      proxyServer?.closeAllConnections?.();
    } catch { /* best effort */ }
    try {
      if (child.exitCode === null) child.kill("SIGTERM");
    } catch { /* best effort */ }
    setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill("SIGKILL");
      } catch { /* best effort */ }
      process.exit(code);
    }, 1500).unref();
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  child.on("exit", (code) => {
    if (!shuttingDown) shutdown(code ?? 0);
  });

  await waitForTcpPort("127.0.0.1", upstreamPort, 30000, child);

  proxyServer = createPdfProxyServer({
    upstreamHost: "127.0.0.1",
    upstreamPort,
    stageRoot: getPdfStageRoot(),
  });

  await new Promise((resolve, reject) => {
    proxyServer.once("error", reject);
    proxyServer.listen(opts.port, opts.hostname, resolve);
  });

  writePidRecord(opts.port, {
    pid: process.pid,
    upstreamPid: child.pid,
    upstreamPort,
    port: opts.port,
  });

  process.stdout.write(
    `[pi-web-pdf-proxy] Listening on http://${opts.hostname}:${opts.port} -> 127.0.0.1:${upstreamPort} (PDF stage: ${getPdfStageRoot()})\n`
  );
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`[pi-web-pdf-proxy] Fatal: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
