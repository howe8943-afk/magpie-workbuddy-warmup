// 纯规则：按本机时间的每日预热时间点、窗口卡片匹配、到期/结果判定。
// 不依赖 node:* / bun:*，调度器与测试共用。
//
// 思路（简单版）：
//   每天到了你选的时间点（本机时间），给每个勾选的账号 × 勾选的模型发一条 hi，
//   把 WorkBuddy 免费模型的 token 窗口开起来。
//   - 第一次勾选账号：只记下当前时间点，不补发，等下一个时间点（想马上发用「立即预热」）；
//   - 如果到点时这个窗口还在计时（还没结束），就等它结束后再发，别浪费这次发送；
//   - 发出去被 429 拒绝（窗口其实还没结束）→ 等被拒卡片给出的厂商重置点再发；
//   - 发送失败 → 隔一会儿重试，最多几次。
//
// WorkBuddy 免费窗口：deepseek-v4.1-flash 约 50M / 24 小时，kimi-k3.2-flash 约 25M / 5 小时。
// 窗口从上一条被应答的请求开始计时，用满后被 429 拒绝，直到 resetsAt。
// 网关额度卡片两种名字：
//   `<model> tokens (est.)`  窗口计时中（resetsAt 是本地账本估算的结束点）
//   `<model> tokens`         被 429 拒绝后（resetsAt 是厂商给的精确重置点）
// 窗口结束后、下一条请求来之前，卡片会直接消失。

export const PROVIDER = "workbuddy-ai";
export const WARMUP_MESSAGE = "hi";
export const WARMUP_MAX_TOKENS = 16;

/** 可以勾选的模型 */
export const MODELS = [
  { id: "deepseek-v4.1-flash", spanHours: 24, quota: "约 50M / 24 小时" },
  { id: "kimi-k3.2-flash", spanHours: 5, quota: "约 25M / 5 小时" },
];

/** 模型别名：卡片上的窗口名用主模型名 */
export const MODEL_ALIASES = {
  "deepseek-v4.1-flash-sg": "deepseek-v4.1-flash",
};

export const DEFAULT_SETTINGS = {
  enabled: true, // 自动预热总开关；关掉后只读额度、不发送
  times: ["08:00"], // 本机时间的每日预热时间点，HH:MM
  models: ["deepseek-v4.1-flash"], // 勾选的模型
  accounts: [], // 勾选的账号（额度卡片里的 user）
  resetGraceSeconds: 5, // 估算卡片（est.）结束之后多等多久
  refusedGraceSeconds: 3, // 被拒卡片（厂商精确重置点）之后多等多久
  maxTries: 4, // 一个时间点最多尝试发几次
  retrySeconds: 60, // 发送失败后多久重试
};

export function newMarks() {
  return {
    slot: null, // 最近处理过的每日时间点 id，如 "2026-12-29 08:00"
    dueAt: null, // 下一次发送时间（ISO）；null = 这个时间点不用再发
    status: "idle", // idle | scheduled | due | waiting | done | failed
    tries: 0,
    error: null,
    lastSendAt: null,
    lastStatus: null,
    doneAt: null,
  };
}

export function keyOf(account, model) {
  return `${account}|${model}`;
}

export function parseTime(v) {
  if (v === null || v === undefined || v === "") return null;
  const t = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export function iso(ms) {
  return new Date(ms).toISOString();
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

// ---------------------------------------------------------------------------
// 卡片匹配
// ---------------------------------------------------------------------------

/** 卡片名 → 窗口对应的模型名；不是 token 窗口卡片返回 null */
export function windowBaseOf(name) {
  const m = /^(.+?) tokens( \(est\.\))?$/.exec(String(name ?? "").trim());
  return m ? m[1] : null;
}

/** 在某个账号的额度卡片里找 model 对应的窗口 */
export function matchWindow(windows, model) {
  const bare = String(model ?? "").trim().split("/").pop();
  const base = MODEL_ALIASES[bare] || bare;
  let best = null;
  for (const w of Array.isArray(windows) ? windows : []) {
    const name = typeof w?.name === "string" ? w.name : "";
    const wBase = windowBaseOf(name);
    if (!wBase || wBase !== base) continue;
    const resetsAt = parseTime(w.resetsAt);
    const cand = {
      name,
      refused: !name.endsWith(" (est.)") || w.refused === true,
      used: typeof w.used === "number" ? w.used : null,
      resetsAt,
    };
    if (!best || (cand.resetsAt ?? 0) > (best.resetsAt ?? 0)) best = cand;
  }
  return best;
}

// ---------------------------------------------------------------------------
// 每日时间点（本机时间）
// ---------------------------------------------------------------------------

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "08:00, 20:00" / ["08:00"] → 排序去重后的数组；非法输入抛错 */
export function parseTimes(input) {
  let parts = [];
  if (Array.isArray(input)) parts = input;
  else if (typeof input === "string") parts = input.split(/[\s,，、;；]+/);
  else if (input === null || input === undefined) parts = [];
  else throw new Error("时间格式不对，例如 08:00");
  const out = new Set();
  for (const raw of parts) {
    const s = String(raw ?? "").trim();
    if (!s) continue;
    const m = TIME_RE.exec(s);
    if (!m) throw new Error(`时间 "${s}" 格式不对，应为 HH:MM（24 小时制）`);
    out.add(`${m[1]}:${m[2]}`);
  }
  return [...out].sort();
}

/** 本机时区某一天某个时间的 Date 时间戳 */
function localAt(baseMs, dayOffset, hh, mm) {
  const d = new Date(baseMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, hh, mm, 0, 0).getTime();
}

/** 时间点 id，例如 "2026-12-29 08:00"（本机时间） */
export function slotIdAt(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 最近一个已经到点的每日时间点（本机时间）；没配返回 null */
export function latestSlot(times, nowMs) {
  if (!times?.length) return null;
  let best = null;
  for (const t of times) {
    const [hh, mm] = t.split(":").map(Number);
    let at = localAt(nowMs, 0, hh, mm);
    if (at > nowMs) at = localAt(nowMs, -1, hh, mm);
    if (!best || at > best.at) best = { at, id: slotIdAt(at), time: t };
  }
  return best;
}

/** 下一个每日时间点（本机时间）；没配返回 null */
export function nextSlot(times, nowMs) {
  if (!times?.length) return null;
  let next = null;
  for (const t of times) {
    const [hh, mm] = t.split(":").map(Number);
    let at = localAt(nowMs, 0, hh, mm);
    if (at <= nowMs) at = localAt(nowMs, 1, hh, mm);
    if (next === null || at < next) next = at;
  }
  return next;
}

/** 本机时间的 HH:MM（不是今天的话带上 M/D） */
export function fmtHM(msOrIso, nowMs) {
  const t = typeof msOrIso === "number" ? msOrIso : Date.parse(msOrIso);
  if (!Number.isFinite(t)) return "—";
  const d = new Date(t);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (!Number.isFinite(nowMs)) return hm;
  const n = new Date(nowMs);
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 本机时间的 HH:MM:SS（不是今天的话带上 M/D） */
export function fmtHMS(msOrIso, nowMs) {
  const t = typeof msOrIso === "number" ? msOrIso : Date.parse(msOrIso);
  if (!Number.isFinite(t)) return "—";
  const d = new Date(t);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  if (!Number.isFinite(nowMs)) return hm;
  const n = new Date(nowMs);
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------

/**
 * 评估一个「账号 + 模型」：
 *  - 到了新的每日时间点（slot.id 变了）→ 排一次发送：窗口还在计时就等它结束，否则现在发；
 *  - dueAt 到点：窗口还在计时（估算偏差）→ 继续等它结束；否则该发了。
 *
 * @param {object} args
 * @param {string} args.model           模型（裸 id 或带供应商前缀都行）
 * @param {object} args.marks           上次保存的 marks
 * @param {Array}  args.windows         该账号当前的额度卡片
 * @param {number} args.now             当前时间戳（毫秒）
 * @param {object|null} args.slot       latestSlot(...) 的结果
 * @param {number|null} [args.next]     下一个每日时间点（毫秒）；用来避免「马上就到下一个时间点还补发」
 * @param {object} args.settings        全局设置
 * @returns {{marks: object, send: boolean, running: boolean, card: object|null}}
 */
export function stepKey({ model, marks, windows, now, slot, next, settings }) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const m = { ...newMarks(), ...(marks || {}) };
  const card = matchWindow(windows, model);
  const cardResets = card ? card.resetsAt : null;
  const running = !!(card && cardResets !== null && cardResets > now);
  const graceMs = Math.max(0, Number(card?.refused ? s.refusedGraceSeconds : s.resetGraceSeconds) || 0) * 1000;

  const waitUntilEnd = () => {
    m.dueAt = iso(cardResets + graceMs);
    m.status = "scheduled";
  };

  // 没设任何时间点：不自动发送；把残留的到期/重试计划清掉
  if (!slot) {
    m.dueAt = null;
    if (m.status !== "done" && m.status !== "idle") m.status = "idle";
    return { marks: m, send: false, running, card };
  }

  // 第一次处理这个账号+模型（从没处理过任何时间点）：只记下当前时间点，不补发，
  // 等下一个时间点。不然刚勾上账号就会立刻发一条，和「选几点就几点发」的预期不符。
  if (slot && m.slot === null) {
    m.slot = slot.id;
    m.dueAt = null;
    m.status = "idle";
    return { marks: m, send: false, running, card };
  }

  // 新的每日时间点
  if (slot && m.slot !== slot.id) {
    m.slot = slot.id;
    m.tries = 0;
    m.error = null;
    if (Number.isFinite(next) && next - now < 10 * 60_000) {
      // 下一个时间点马上就到：不补发，等下一个
      m.dueAt = null;
      m.status = "idle";
    } else if (running) {
      waitUntilEnd();
    } else {
      m.dueAt = iso(now);
      m.status = "due";
    }
  }

  let send = false;
  if (m.dueAt && now >= parseTime(m.dueAt)) {
    if (running) waitUntilEnd();
    else {
      m.status = "due";
      send = true;
    }
  }
  return { marks: m, send, running, card };
}

/**
 * 改了预热时间之后：把 marks 对齐到当前时间点（不补发，等下一个时间点）。
 * 不这么做的话，把 08:00 改成 09:00 会被当成「昨天 09:00 那个时间点没处理」而立刻发一条。
 */
export function reanchorMarks(marks, times, nowMs) {
  const slot = latestSlot(times, nowMs);
  const m = { ...newMarks(), ...(marks || {}) };
  m.slot = slot ? slot.id : null;
  m.dueAt = null;
  m.status = "idle";
  m.tries = 0;
  m.error = null;
  return m;
}

/**
 * 一次发送的结果写进 marks。
 * @param {object} args { marks, result: { ok, status, error }, now, settings }
 */
export function applyResult({ marks, result, now, settings }) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const m = { ...newMarks(), ...(marks || {}) };
  m.lastSendAt = iso(now);
  m.lastStatus = result?.status ?? null;

  if (result?.ok) {
    m.dueAt = null;
    m.status = "done";
    m.tries = 0;
    m.error = null;
    m.doneAt = iso(now);
    return m;
  }

  m.tries = (m.tries || 0) + 1;
  m.error = result?.status === 429 ? "被 429 拒绝（窗口还没结束）" : String(result?.error || "发送失败");
  const maxTries = Math.max(1, Math.round(Number(s.maxTries) || DEFAULT_SETTINGS.maxTries));
  if (m.tries >= maxTries) {
    m.dueAt = null;
    m.status = "failed";
    return m;
  }
  m.status = "waiting";
  // 429：很快再看一次（刷新后按被拒卡片的厂商重置点等）；其他失败：retrySeconds 后重试
  const waitMs = result?.status === 429 ? 15_000 : Math.max(5, Number(s.retrySeconds) || DEFAULT_SETTINGS.retrySeconds) * 1000;
  m.dueAt = iso(now + waitMs);
  return m;
}
