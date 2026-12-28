// 调度器：每 30 秒醒一次，看有没有到点的每日时间点 / 到期的发送；
// 到点时先刷新相关账号的额度卡片，再决定「现在发」还是「等当前窗口结束」。
// 规则都在 rules.mjs，这里只管 IO、定时和状态。

import {
  PROVIDER,
  MODELS,
  newMarks,
  keyOf,
  stepKey,
  applyResult,
  reanchorMarks,
  matchWindow,
  latestSlot,
  nextSlot,
  parseTime,
  parseTimes,
  fmtHM,
  fmtHMS,
  iso,
} from "./rules.mjs";
import { fetchQuotas, refreshQuotaCard, sendWarmup } from "./gateway.mjs";
import { loadState, saveState } from "./store.mjs";

const REFRESH_MIN_MS = 30_000; // 网关对同一张卡片的刷新限频
const TICK_MS = 30_000;
const SEND_GAP_MS = 2000; // 同一轮多个账号之间隔 2 秒
const RUNS_KEEP = 100;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

export class Scheduler {
  constructor({ dir, base, now = () => Date.now(), log = (...a) => console.log("[workbuddy-warmup]", ...a), tickMs = TICK_MS }) {
    this.dir = dir;
    this.base = base;
    this.now = now;
    this.log = log;
    this.tickMs = tickMs;
    this.state = null;
    this.timer = null;
    this.running = false;
    this.busy = false;
    this.dirty = false;
    this.lastTickAt = null;
    this.lastPollAt = null; // 页面最后一次来拿 /api/state 的时间（server 记）
    this.lastError = null;
    this.quotas = { at: 0, entries: [] };
    this.lastRefresh = new Map(); // account -> ms
    this.manualRun = null; // 手动预热进行中（后台跑，HTTP 不等它）
    this.lastManual = null; // 最近一次手动预热的结果
    this.manualSeq = 0;
  }

  async load() {
    this.state = await loadState(this.dir);
  }

  async save() {
    await saveState(this.dir, this.state);
    this.dirty = false;
  }

  async saveIfDirty() {
    if (this.dirty) await this.save().catch((e) => this.log("保存状态失败", String(e?.message || e)));
  }

  start() {
    if (this.running) return;
    this.running = true;
    // 先读一次额度，页面刚打开时账号列表就有东西
    this.readQuotas().catch(() => {});
    this.arm(1000);
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  arm(ms) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.tick()
        .catch((e) => {
          this.lastError = String(e?.message || e);
          this.log("tick 出错", this.lastError);
        })
        .finally(() => this.arm(this.nextWakeIn(this.now())));
    }, Math.max(200, ms));
  }

  /**
   * 下一次醒来的间隔：平时 tickMs（30 秒）；有 dueAt 或下一个时间点更近时按它来，
   * 这样到点发送误差只有几百毫秒，窗口不会一天天往后漂。
   */
  nextWakeIn(now) {
    let wake = this.tickMs;
    const s = this.state?.settings;
    if (s && s.enabled !== false) {
      const next = nextSlot(s.times, now);
      if (next !== null) wake = Math.min(wake, next - now + 250);
      for (const k of this.keys()) {
        const t = parseTime(this.marksOf(k.key).dueAt);
        if (t !== null) wake = Math.min(wake, t - now + 250);
      }
    }
    return Math.max(200, wake);
  }

  /** 立即跑一次（不等定时器） */
  kick() {
    if (!this.running || this.busy) return;
    this.arm(300);
  }

  keys() {
    const s = this.state.settings;
    const out = [];
    for (const account of s.accounts) {
      for (const model of s.models) out.push({ account, model, key: keyOf(account, model) });
    }
    return out;
  }

  marksOf(key) {
    return { ...newMarks(), ...(this.state.marks[key] || {}) };
  }

  windowsOf(account) {
    const entry = this.quotas.entries.find((e) => e.provider === PROVIDER && e.user.toLowerCase() === account.toLowerCase());
    return entry ? entry.windows : [];
  }

  async readQuotas() {
    try {
      this.quotas = { at: this.now(), entries: await fetchQuotas(this.base) };
      this.lastError = null;
    } catch (e) {
      this.lastError = `读额度失败：${String(e?.message || e)}`;
    }
  }

  async tick() {
    if (!this.running || this.busy) return;
    if (this.manualRun) return; // 手动预热在跑：这一轮不掺和，免得同一账号连发两条
    this.busy = true;
    try {
      const now = this.now();
      this.lastTickAt = new Date(now).toISOString();
      const s = this.state.settings;
      if (s.enabled === false) {
        // 暂停：只读额度给页面看，不刷新、不发送
        await this.readQuotas();
        return;
      }
      const slot = latestSlot(s.times, now);
      const next = nextSlot(s.times, now);
      const keys = this.keys();

      // 1) 需要刷新卡片的账号：新时间点到了、或某个 key 的发送时间在 90 秒内
      const refresh = new Set();
      for (const k of keys) {
        const m = this.marksOf(k.key);
        if (slot && m.slot !== slot.id) refresh.add(k.account);
        else if (m.dueAt && parseTime(m.dueAt) - now <= 90_000) refresh.add(k.account);
      }
      for (const account of refresh) {
        if (now - (this.lastRefresh.get(account) ?? 0) < REFRESH_MIN_MS) continue;
        this.lastRefresh.set(account, now);
        await refreshQuotaCard(this.base, PROVIDER, account).catch((e) => {
          this.log(`刷新 ${account} 额度失败：${String(e?.message || e).slice(0, 120)}`);
        });
      }

      // 2) 读额度
      await this.readQuotas();

      // 3) 逐个账号+模型评估
      const sends = [];
      for (const k of keys) {
        const marks = this.marksOf(k.key);
        const step = stepKey({ model: k.model, marks, windows: this.windowsOf(k.account), now, slot, next, settings: s });
        if (JSON.stringify(step.marks) !== JSON.stringify(marks)) {
          this.state.marks[k.key] = step.marks;
          this.dirty = true;
        }
        if (step.send) sends.push(k);
      }

      // 4) 发送（同一轮隔 2 秒）
      for (let i = 0; i < sends.length; i++) {
        if (!this.running || this.manualRun) break;
        if (i > 0) await sleep(SEND_GAP_MS);
        await this.sendOne(sends[i]);
      }

      await this.saveIfDirty();
    } finally {
      this.busy = false;
    }
  }

  async sendOne(k) {
    const marks = this.marksOf(k.key);
    const result = await sendWarmup(this.base, { id: k.key, account: k.account, model: `${PROVIDER}/${k.model}` });
    const now = this.now();
    const next = applyResult({ marks, result, now, settings: this.state.settings });
    this.state.marks[k.key] = next;
    this.appendRun({
      at: iso(now),
      account: k.account,
      model: k.model,
      ok: !!result.ok,
      status: result.status ?? null,
      error: result.ok ? null : result.error,
      ms: result.ms ?? null,
    });
    this.dirty = true;
    await this.saveIfDirty();
    this.log(`预热 ${k.account} ${k.model} → ${result.ok ? "成功" : `失败 ${result.status ?? ""} ${result.error ?? ""}`}`);
    return result;
  }

  appendRun(entry) {
    this.state.runs.push(entry);
    if (this.state.runs.length > RUNS_KEEP) this.state.runs = this.state.runs.slice(-RUNS_KEEP);
    this.dirty = true;
  }

  // -------------------------------------------------------------------------
  // 对外操作（服务 API 用）
  // -------------------------------------------------------------------------

  updateSettings(patch) {
    const s = { ...this.state.settings };
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw new Error("enabled 应为布尔值");
      s.enabled = patch.enabled;
    }
    if (patch.times !== undefined) {
      const times = parseTimes(patch.times);
      if (JSON.stringify(times) !== JSON.stringify(s.times)) {
        // 改了时间：把已有的进度对齐到当前时间点，不补发（等下一个时间点）
        const now = this.now();
        for (const [key, m] of Object.entries(this.state.marks)) {
          this.state.marks[key] = reanchorMarks(m, times, now);
        }
      }
      s.times = times;
    }
    if (patch.models !== undefined) {
      if (!Array.isArray(patch.models)) throw new Error("models 应为数组");
      const ids = new Set(MODELS.map((m) => m.id));
      for (const m of patch.models) if (!ids.has(m)) throw new Error(`不支持的模型：${m}`);
      s.models = [...new Set(patch.models)];
    }
    if (patch.accounts !== undefined) {
      if (!Array.isArray(patch.accounts)) throw new Error("accounts 应为数组");
      s.accounts = [...new Set(patch.accounts.map((a) => String(a ?? "").trim()).filter(Boolean))];
      for (const a of s.accounts) if (a.length > 128) throw new Error("账号名太长");
    }
    const ints = {
      resetGraceSeconds: [0, 3600],
      refusedGraceSeconds: [0, 3600],
      maxTries: [1, 10],
      retrySeconds: [5, 86400],
    };
    for (const [k, [min, max]] of Object.entries(ints)) {
      if (patch[k] === undefined) continue;
      const n = Number(patch[k]);
      if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${k} 应在 ${min}–${max} 之间`);
      s[k] = Math.round(n);
    }
    this.state.settings = s;
    this.dirty = true;
    this.kick();
    return s;
  }

  /**
   * 立即预热：给指定账号（默认勾选的账号）× 勾选的模型各发一条。
   * 在后台跑：一条请求几秒，多个账号加起来几十秒，HTTP 请求不能一直等
   * （Bun.serve 默认 10 秒空闲就断，页面会卡在「发送中」）。
   * 这里立刻返回 id，页面轮询 /api/state 的 status.manual / status.lastManual 看进度和结果。
   * 窗口正在计时的账号只发、不改计划（免得把「等窗口结束再发」的那次取消掉）。
   * @param {object} [opts]
   * @param {string[]} [opts.accounts] 只给这些账号发（单个账号行上的「立即」按钮用）
   * @returns {{id: string, total: number}}
   */
  startManualRun({ accounts } = {}) {
    if (this.manualRun) throw new Error("正在预热中，请稍候");
    const s = this.state.settings;
    if (!s.models.length) throw new Error("还没有勾选模型");
    const accs = Array.isArray(accounts) && accounts.length ? [...new Set(accounts.map((a) => String(a ?? "").trim()).filter(Boolean))] : s.accounts;
    const keys = [];
    for (const account of accs) for (const model of s.models) keys.push({ account, model, key: keyOf(account, model) });
    if (!keys.length) throw new Error("还没有勾选账号");
    const job = { id: `${this.now()}-${++this.manualSeq}`, startedAt: iso(this.now()), finishedAt: null, total: keys.length, done: 0, results: [] };
    this.manualRun = job;
    this.manualJob(keys, job)
      .catch((e) => this.log("手动预热出错", String(e?.message || e)))
      .finally(() => {
        job.finishedAt = iso(this.now());
        this.lastManual = job;
        this.manualRun = null;
        this.saveIfDirty().catch(() => {});
      });
    return { id: job.id, total: job.total };
  }

  async manualJob(keys, job) {
    await this.readQuotas();
    const now = this.now();
    for (let i = 0; i < keys.length; i++) {
      if (!this.running) break;
      const k = keys[i];
      if (i > 0) await sleep(SEND_GAP_MS);
      const card = matchWindow(this.windowsOf(k.account), k.model);
      const running = !!(card && card.resetsAt !== null && card.resetsAt > now);
      let r;
      if (running) {
        const res = await sendWarmup(this.base, { id: k.key, account: k.account, model: `${PROVIDER}/${k.model}` });
        this.appendRun({
          at: iso(this.now()),
          account: k.account,
          model: k.model,
          ok: !!res.ok,
          status: res.status ?? null,
          error: res.ok ? null : res.error,
          ms: res.ms ?? null,
          note: "manual-running",
        });
        this.dirty = true;
        r = { account: k.account, model: k.model, ok: !!res.ok, status: res.status ?? null, error: res.ok ? null : res.error, note: "running" };
      } else {
        const res = await this.sendOne(k);
        r = { account: k.account, model: k.model, ok: !!res.ok, status: res.status ?? null, error: res.ok ? null : res.error };
      }
      job.results.push(r);
      job.done++;
    }
  }

  snapshot() {
    const now = this.now();
    const s = this.state.settings;
    const slot = latestSlot(s.times, now);
    const next = nextSlot(s.times, now);
    const quotaAccounts = this.quotas.entries.filter((e) => e.provider === PROVIDER).map((e) => e.user);
    const all = [...new Set([...quotaAccounts, ...s.accounts])].sort((a, b) => a.localeCompare(b));
    const accounts = all.map((user) => {
      const windows = this.windowsOf(user);
      const lines = s.models.map((model) => {
        const marks = this.marksOf(keyOf(user, model));
        const card = matchWindow(windows, model);
        const running = !!(card && card.resetsAt !== null && card.resetsAt > now);
        let text;
        if (running && card.refused) text = `已用尽 · ${fmtHM(card.resetsAt, now)} 重置`;
        else if (running) {
          text = `窗口进行中 · ${fmtHM(card.resetsAt, now)} 结束`;
          if (card.used !== null) text += ` · 已用 ${Math.round(card.used)}%`;
        } else text = "空闲";
        let plan = "";
        if (marks.dueAt) plan = `将在 ${fmtHMS(marks.dueAt, now)} 预热`;
        else if (marks.status === "done" && marks.doneAt) plan = `已预热 ${fmtHM(marks.doneAt, now)}`;
        else if (marks.status === "failed") plan = `上次失败：${marks.error || "未知错误"}`;
        else if (next) plan = `下次 ${fmtHM(next, now)}`;
        return {
          model,
          text,
          plan,
          running,
          refused: !!card?.refused,
          resetsAt: card?.resetsAt ?? null,
          dueAt: marks.dueAt,
          status: marks.status,
          // 结构化字段：页面按界面语言自己拼文字（text/plan 是中文，给 API 用）
          state: running ? (card.refused ? "refused" : "running") : "idle",
          used: running && card.used !== null ? Math.round(card.used) : null,
          doneAt: marks.doneAt ?? null,
          error: marks.error ?? null,
        };
      });
      return { user, checked: s.accounts.includes(user), lines };
    });
    return {
      now: new Date(now).toISOString(),
      settings: s,
      models: MODELS,
      accounts,
      runs: this.state.runs.slice(-40).reverse(),
      status: {
        running: this.running,
        busy: this.busy,
        // 手动预热：进行中的进度 / 最近一次的结果（页面按 id 对）
        manual: this.manualRun ? { id: this.manualRun.id, done: this.manualRun.done, total: this.manualRun.total } : null,
        lastManual: this.lastManual
          ? { id: this.lastManual.id, startedAt: this.lastManual.startedAt, finishedAt: this.lastManual.finishedAt, results: this.lastManual.results }
          : null,
        enabled: s.enabled !== false,
        lastTickAt: this.lastTickAt,
        lastPollAt: this.lastPollAt ? new Date(this.lastPollAt).toISOString() : null,
        lastError: this.lastError,
        nextSlotAt: next ? new Date(next).toISOString() : null,
        slot: slot ? slot.id : null,
        quotasAt: this.quotas.at ? new Date(this.quotas.at).toISOString() : null,
        gateway: this.base,
      },
    };
  }
}
