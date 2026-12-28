// 本地服务：托管状态页面 + 给页面用的 JSON API。
// 只绑 127.0.0.1；API 要求 token（页面从注入的 boot JSON 里拿），并校验 Host/Origin，
// 防止别的本地网页或 DNS rebinding 页面调用。

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, normalize, sep } from "node:path";
import { loadOrCreateToken } from "./store.mjs";

export const MARKER_HEADER = "x-workbuddy-warmup";
export const TOKEN_HEADER = "x-workbuddy-warmup-token";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function escapeBootJSON(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c");
}

/** 端口上是不是已经在跑本插件（上一个宿主进程还没退干净） */
export async function alreadyServing(port, { timeoutMs = 1500 } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) });
    return res.headers.get(MARKER_HEADER) === "1";
  } catch {
    return false;
  }
}

/**
 * 启动本地服务并启动调度器。
 * @param {object} args
 * @param {number} args.port
 * @param {string} args.dir   数据目录（token 在这里）
 * @param {import("./scheduler.mjs").Scheduler} args.scheduler
 * @param {string} args.uiDir 页面静态文件目录
 */
export async function startService({ port, dir, scheduler, uiDir }) {
  const token = await loadOrCreateToken(dir);
  const tokenBuf = Buffer.from(token, "utf8");
  let server = null;
  const uiRoot = normalize(uiDir);

  const ownOrigins = () => [`http://127.0.0.1:${server.port}`, `http://localhost:${server.port}`];

  function headersFor(extra, origin, cors) {
    const h = { ...extra, [MARKER_HEADER]: "1", "cache-control": "no-store" };
    if (cors) {
      const allow = origin && ownOrigins().includes(origin) ? origin : "null";
      h["access-control-allow-origin"] = allow;
      h["access-control-allow-headers"] = `content-type, ${TOKEN_HEADER}`;
      h["access-control-allow-methods"] = "GET, POST, PUT, DELETE, OPTIONS";
      h["access-control-max-age"] = "600";
      h["access-control-expose-headers"] = MARKER_HEADER;
      h["vary"] = "Origin";
    }
    return h;
  }

  function json(data, status, origin, cors = true) {
    return new Response(JSON.stringify(data), {
      status: status || 200,
      headers: headersFor({ "content-type": "application/json; charset=utf-8" }, origin, cors),
    });
  }

  async function serveIndex(origin, url) {
    const html = await readFile(join(uiRoot, "index.html"), "utf8");
    const nonce = randomBytes(16).toString("base64");
    const boot = { token, theme: "auto", lang: "zh" };
    // 带路页会带上 magpie 窗口的主题、语言、设计令牌
    const theme = url.searchParams.get("theme");
    if (theme === "dark" || theme === "light") boot.theme = theme;
    const lang = url.searchParams.get("lang");
    if (lang && /^[a-zA-Z-]{2,10}$/.test(lang)) boot.lang = lang;
    if (url.searchParams.get("wall") === "1") boot.wall = true;
    const tokensB64 = url.searchParams.get("tokens");
    if (tokensB64) {
      try {
        const tokens = JSON.parse(Buffer.from(tokensB64, "base64").toString("utf8"));
        if (tokens && typeof tokens === "object" && !Array.isArray(tokens)) {
          const slim = {};
          for (const [k, v] of Object.entries(tokens)) {
            if (typeof k === "string" && k.startsWith("--") && typeof v === "string" && v.length < 200) slim[k] = v;
          }
          if (Object.keys(slim).length) boot.tokens = slim;
        }
      } catch { /* 令牌解不开就不带 */ }
    }
    const injected = html.replace(
      "</head>",
      `<script type="application/json" id="boot" nonce="${nonce}">${escapeBootJSON(boot)}</script>\n</head>`,
    );
    const p = server.port;
    const origins = `http://127.0.0.1:${p} http://localhost:${p}`;
    const csp = [
      `default-src 'self' ${origins}`,
      `script-src 'self' ${origins} 'nonce-${nonce}'`,
      `style-src 'self' ${origins} 'unsafe-inline'`,
      `connect-src 'self' ${origins}`,
      `img-src 'self' ${origins} data:`,
      "frame-ancestors * wails:",
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; ");
    return new Response(injected, {
      status: 200,
      headers: headersFor({ "content-type": "text/html; charset=utf-8", "content-security-policy": csp }, origin, false),
    });
  }

  async function serveStatic(pathname, origin) {
    let rel = pathname.replace(/^\/+/, "");
    if (!rel || rel.includes("..") || rel.includes("\\") || rel.includes("\0")) return null;
    const file = normalize(join(uiRoot, rel));
    if (file !== uiRoot && !file.startsWith(uiRoot + sep)) return null;
    try {
      const data = await readFile(file);
      const type = MIME[file.slice(file.lastIndexOf("."))] || "application/octet-stream";
      return new Response(data, { status: 200, headers: headersFor({ "content-type": type }, origin, true) });
    } catch {
      return null;
    }
  }

  async function readBody(req) {
    const text = await req.text();
    if (!text) return {};
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("请求体应为 JSON 对象");
    return data;
  }

  async function api(req, url, origin) {
    const got = req.headers.get(TOKEN_HEADER) || "";
    const gotBuf = Buffer.from(got, "utf8");
    if (gotBuf.length !== tokenBuf.length || !timingSafeEqual(gotBuf, tokenBuf)) {
      return json({ error: "未授权：缺少或错误的 token" }, 401, origin);
    }
    const path = url.pathname;
    const method = req.method;
    try {
      if (method === "GET" && path === "/api/state") {
        // 记下页面最后一次来拿状态的时间，方便判断页面是不是还在轮询
        scheduler.lastPollAt = Date.now();
        return json(scheduler.snapshot(), 200, origin);
      }
      if (method === "PUT" && path === "/api/settings") {
        const settings = scheduler.updateSettings(await readBody(req));
        return json({ ok: true, settings }, 200, origin);
      }
      if (method === "POST" && path === "/api/run") {
        const body = await readBody(req);
        const account = typeof body.account === "string" && body.account.trim() ? body.account.trim() : null;
        // 发送在后台跑，这里立刻返回 id；页面轮询 /api/state 看进度和结果
        const started = scheduler.startManualRun(account ? { accounts: [account] } : {});
        return json({ ok: true, started: true, ...started }, 200, origin);
      }
      return json({ error: "接口不存在" }, 404, origin);
    } catch (e) {
      const message = String(e?.message || e);
      return json({ error: message }, 400, origin);
    }
  }

  async function handler(req) {
    const url = new URL(req.url);
    const origin = req.headers.get("origin");
    const host = req.headers.get("host") || "";
    const port = server.port;

    // Host 必须是本机地址（防 DNS rebinding）
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      return new Response("forbidden host", { status: 403, headers: headersFor({ "content-type": "text/plain; charset=utf-8" }, origin, false) });
    }
    // Origin：没有（顶层导航）、null（沙箱 iframe）、或本站
    if (origin && origin !== "null" && !ownOrigins().includes(origin)) {
      return new Response("forbidden origin", { status: 403, headers: headersFor({ "content-type": "text/plain; charset=utf-8" }, origin, false) });
    }
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: headersFor({}, origin, true) });
    }
    if (url.pathname.startsWith("/api/")) {
      return api(req, url, origin);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("method not allowed", { status: 405, headers: headersFor({ "content-type": "text/plain; charset=utf-8" }, origin, false) });
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const res = await serveIndex(origin, url);
      if (req.method === "HEAD") return new Response(null, { status: res.status, headers: res.headers });
      return res;
    }
    const asset = await serveStatic(url.pathname, origin);
    if (asset) {
      if (req.method === "HEAD") return new Response(null, { status: asset.status, headers: asset.headers });
      return asset;
    }
    return new Response("not found", { status: 404, headers: headersFor({ "content-type": "text/plain; charset=utf-8" }, origin, false) });
  }

  server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    // Bun.serve 默认空闲 10 秒就断连接：任何慢一点的接口都会让页面 fetch 永远挂着。
    // 接口本身都很快（手动预热已改成后台跑），这里放大只是兜底。
    idleTimeout: 120,
    fetch: handler,
    error(e) {
      return new Response(`internal error: ${String(e?.message || e).slice(0, 200)}`, {
        status: 500,
        headers: { "content-type": "text/plain; charset=utf-8", [MARKER_HEADER]: "1" },
      });
    },
  });

  scheduler.start();

  return {
    server,
    port: server.port,
    stop() {
      scheduler.stop();
      server.stop(true);
    },
  };
}
