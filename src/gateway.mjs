// 调 magpie 本地网关：读额度、刷新卡片、列模型、发预热请求。
// 本机 loopback 调用由 magpie 插件宿主的预加载自动带上本地 key，不需要这里处理鉴权。

import { WARMUP_MESSAGE, WARMUP_MAX_TOKENS } from "./rules.mjs";

export const DEFAULT_GATEWAY = "http://127.0.0.1:3425";

export function gatewayBase(env = process.env) {
  const addr = env.MAGPIE_ADDR?.trim().replace(/\/+$/, "");
  if (!addr) return DEFAULT_GATEWAY;
  return /^https?:\/\//i.test(addr) ? addr : `http://${addr}`;
}

async function requestJSON(base, path, { method = "GET", body, timeoutMs = 15000 } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  if (!text) return null;
  return JSON.parse(text);
}

export function parseQuotas(data) {
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const provider = typeof e.provider === "string" ? e.provider : "";
    const user = typeof e.user === "string" ? e.user : "";
    if (!provider || !user) continue;
    const windows = Array.isArray(e.windows)
      ? e.windows
          .filter((w) => w && typeof w === "object" && typeof w.name === "string")
          .map((w) => ({
            name: w.name,
            used: typeof w.used === "number" ? w.used : null,
            resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
            refused: w.refused === true,
            aside: w.aside === true,
          }))
      : [];
    out.push({
      provider,
      user,
      name: typeof e.name === "string" ? e.name : "",
      kind: typeof e.kind === "string" ? e.kind : "",
      plan: typeof e.plan === "string" ? e.plan : "",
      windows,
      readAt: typeof e.readAt === "string" ? e.readAt : null,
    });
  }
  return out;
}

/** 读额度快照（kept=1：不触发厂商刷新，只用缓存/保留的卡片） */
export async function fetchQuotas(base, { timeoutMs = 10000 } = {}) {
  const data = await requestJSON(base, "/v1/magpie/quotas?kept=1", { timeoutMs });
  return parseQuotas(data);
}

/** 让 magpie 刷新某个账号的额度卡片（网关对同一张卡片 30 秒限一次） */
export async function refreshQuotaCard(base, provider, user, { timeoutMs = 20000 } = {}) {
  const q = new URLSearchParams({ provider, user });
  await requestJSON(base, `/v1/magpie/quotas/refresh?${q.toString()}`, { method: "POST", timeoutMs });
}

/** /v1/models → [{ id, owned_by }] */
export async function fetchModels(base, { timeoutMs = 10000 } = {}) {
  const data = await requestJSON(base, "/v1/models", { timeoutMs });
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  return list
    .filter((m) => m && typeof m.id === "string")
    .map((m) => ({ id: m.id, owned_by: typeof m.owned_by === "string" ? m.owned_by : "" }));
}

function accountHeader(account) {
  // HTTP 头是 latin1：非 ASCII 账号名按 UTF-8 字节塞进去，magpie 那边按同样方式解
  return /[^\x00-\x7F]/.test(account) ? Buffer.from(account, "utf8").toString("latin1") : account;
}

/**
 * 发一条最小预热请求。返回 { ok, status, error, ms }；不抛错。
 * 成功 = HTTP 2xx（网关返回 JSON）。
 */
export async function sendWarmup(base, task, { timeoutMs = 30000 } = {}) {
  const started = Date.now();
  const session = String(task.id || "manual").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  const headers = {
    "content-type": "application/json",
    "x-magpie-session": `workbuddy-warmup/${session}`,
    "x-magpie-account": accountHeader(task.account),
  };
  const body = {
    model: task.model,
    messages: [{ role: "user", content: WARMUP_MESSAGE }],
    max_tokens: WARMUP_MAX_TOKENS,
    stream: false,
  };
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text().catch(() => "");
    const ms = Date.now() - started;
    if (res.ok) return { ok: true, status: res.status, error: null, ms };
    let msg = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      msg = j?.error?.message || j?.message || msg;
    } catch {}
    return { ok: false, status: res.status, error: `HTTP ${res.status}: ${msg}`, ms };
  } catch (e) {
    const ms = Date.now() - started;
    const name = e?.name === "TimeoutError" ? "请求超时（结果未知）" : String(e?.message || e);
    return { ok: false, status: null, error: name, ms };
  }
}
