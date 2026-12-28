(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  let boot = {};
  try { boot = JSON.parse($("boot")?.textContent || "{}"); } catch {}
  const TOKEN = boot.token || "";
  if (boot.theme === "dark" || boot.theme === "light") document.body.classList.toggle("dark", boot.theme === "dark");
  else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) document.body.classList.add("dark");
  if (boot.wall === true || boot.wall === "1") document.documentElement.dataset.magpieWall = "";
  if (boot.tokens && typeof boot.tokens === "object") {
    for (const [k, v] of Object.entries(boot.tokens)) if (k.startsWith("--")) document.documentElement.style.setProperty(k, String(v));
  }

  // ---------------------------------------------------------------------------
  // 界面语言（跟 magpie 走：zh* → 中文，其余 → English）
  // ---------------------------------------------------------------------------
  const LANG = String(boot.lang || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
  document.documentElement.lang = LANG === "zh" ? "zh" : "en";
  const STR = {
    zh: {
      title: "WorkBuddy 预热",
      refresh: "刷新",
      loading: "加载中…",
      label_times: "预热时间",
      add_time: "添加时间",
      time_aria: "添加预热时间",
      time_hint: "按这台电脑的本地时间。到点时如果窗口还在计时，会等它结束后立刻开下一个。",
      label_models: "模型",
      label_accounts: "账号",
      all_on: "全选",
      all_off: "全不选",
      auto_warmup: "自动预热",
      auto_hint: "取消勾选后暂停自动预热（保留勾选的账号和时间）",
      run_now: "立即预热",
      sending: "发送中…",
      run_hint: "给勾选的账号各发一条 hi（真实请求，AI 版倍率 x0.00 不扣积分）",
      label_runs: "发送记录",
      runs_empty: "还没有发送记录",
      no_accounts: "没有找到 WorkBuddy AI 账号（magpie 还没读到额度？稍后刷新试试）",
      no_models_line: "没选模型",
      no_times: "还没设置时间",
      remove_time: "删除 {t}",
      remove: "删除",
      checked: "已选 {n} / {total}",
      status_next: "下次预热 {t}",
      status_no_time: "还没设置预热时间",
      status_paused: "已暂停",
      status_last_check: "上次检查 {t}",
      saved: "已保存",
      banner_conn: "连接本地服务失败：{e}",
      banner_sent: "已发送 {n} 条预热请求",
      banner_partial: "成功 {ok} 条，失败 {fail} 条：{who} {err}",
      banner_run_lost: "没拿到预热结果（本地服务重启过？），请看下面的发送记录",
      banner_timeout: "等预热结果超时了，请看下面的发送记录",
      sending_progress: "发送中 {done}/{total}…",
      line_idle: "空闲",
      line_running: "窗口进行中 · {t} 结束",
      line_used: " · 已用 {n}%",
      line_refused: "已用尽 · {t} 重置",
      plan_at: "将在 {t} 预热",
      plan_done: "已预热 {t}",
      plan_failed: "上次失败：{e}",
      plan_next: "下次 {t}",
      run_ok: "成功",
      run_fail: "失败",
      run_note_running: "窗口进行中（手动）",
      per_account: "立即",
      per_account_title: "只给这个账号立即预热",
      error_time_fmt: "时间格式应为 HH:MM",
      unknown_error: "未知错误",
    },
    en: {
      title: "WorkBuddy Warmup",
      refresh: "Refresh",
      loading: "Loading…",
      label_times: "Warm times",
      add_time: "Add time",
      time_aria: "Add warm time",
      time_hint: "Uses this computer's local time. If a window is still open at that time, it waits for the window to end and starts the next one right after.",
      label_models: "Models",
      label_accounts: "Accounts",
      all_on: "Select all",
      all_off: "Clear",
      auto_warmup: "Auto warmup",
      auto_hint: "Uncheck to pause auto warmup (keeps the selected accounts and times)",
      run_now: "Warm now",
      sending: "Sending…",
      run_hint: "Sends one hi to each selected account (a real request; WorkBuddy AI is billed at x0.00, no credits used)",
      label_runs: "Recent sends",
      runs_empty: "No sends yet",
      no_accounts: "No WorkBuddy AI accounts found (has magpie read the quota yet? Try refreshing in a moment)",
      no_models_line: "No model selected",
      no_times: "No time set",
      remove_time: "Remove {t}",
      remove: "Remove",
      checked: "{n} / {total} selected",
      status_next: "Next warm {t}",
      status_no_time: "No warm time set",
      status_paused: "Paused",
      status_last_check: "Last check {t}",
      saved: "Saved",
      banner_conn: "Cannot reach the local service: {e}",
      banner_sent: "Sent {n} warmup request(s)",
      banner_partial: "{ok} ok, {fail} failed: {who} {err}",
      banner_run_lost: "No result came back (did the local service restart?); check the recent sends below",
      banner_timeout: "Timed out waiting for the result; check the recent sends below",
      sending_progress: "Sending {done}/{total}…",
      line_idle: "Idle",
      line_running: "Window open · ends {t}",
      line_used: " · {n}% used",
      line_refused: "Used up · resets {t}",
      plan_at: "Will warm at {t}",
      plan_done: "Warmed at {t}",
      plan_failed: "Last failed: {e}",
      plan_next: "Next {t}",
      run_ok: "ok",
      run_fail: "failed",
      run_note_running: "window running (manual)",
      per_account: "Warm",
      per_account_title: "Warm only this account now",
      error_time_fmt: "Time must be HH:MM",
      unknown_error: "unknown error",
    },
  };
  function t(key, vars) {
    let s = STR[LANG][key] ?? STR.zh[key] ?? key;
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, String(v));
    return s;
  }
  function applyI18n() {
    document.title = t("title");
    for (const node of document.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n);
    $("timeInput")?.setAttribute("aria-label", t("time_aria"));
    const en = $("enabledLabel");
    if (en) en.title = t("auto_hint");
  }
  applyI18n();

  const el = {
    status: $("status"), banner: $("banner"),
    timeChips: $("timeChips"), timeForm: $("timeForm"), timeInput: $("timeInput"), timeAdd: $("timeAdd"),
    modelChecks: $("modelChecks"),
    accounts: $("accounts"), checkedCount: $("checkedCount"), allOn: $("allOn"), allOff: $("allOff"),
    enabled: $("enabled"),
    runNow: $("runNow"), savedMsg: $("savedMsg"), runs: $("runs"), refresh: $("refresh"),
  };

  let state = null; // 最近一次 /api/state
  let confirmed = null; // 服务器确认过的 settings
  let loadError = "";
  let bannerText = "";
  let bannerIsError = true;
  let busy = false;
  let progress = null; // 手动预热进行中：{ done, total }
  let refreshing = false; // 防止轮询叠在一起
  let pending = 0; // 正在保存的请求数
  let saveChain = Promise.resolve();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function api(path, opts = {}) {
    const { timeoutMs = 15000, ...init } = opts;
    // 任何请求都带超时：服务没应答时页面不能永远卡在「加载中 / 发送中」
    const res = await fetch(path, {
      ...init,
      headers: { "content-type": "application/json", "x-workbuddy-warmup-token": TOKEN, ...(init.headers || {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function h(tag, props, ...kids) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") node.className = v;
        else if (k === "dataset") Object.assign(node.dataset, v);
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === "checked" || k === "disabled" || k === "value" || k === "type" || k === "title") node[k] = v;
        else node.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.appendChild(typeof kid === "string" || typeof kid === "number" ? document.createTextNode(String(kid)) : kid);
    }
    return node;
  }

  function pad2(n) { return String(n).padStart(2, "0"); }
  function fmtTime(msOrIso, nowIso, seconds) {
    const tt = typeof msOrIso === "number" ? msOrIso : Date.parse(msOrIso);
    if (!Number.isFinite(tt)) return "—";
    const d = new Date(tt);
    let s = `${pad2(d.getHours())}:${pad2(d.getMinutes())}` + (seconds ? `:${pad2(d.getSeconds())}` : "");
    const n = nowIso ? new Date(nowIso) : new Date();
    const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
    return sameDay ? s : `${d.getMonth() + 1}/${d.getDate()} ${s}`;
  }

  // 账号行文字（按界面语言拼）
  function lineText(line, nowIso) {
    if (line.state === "refused") return t("line_refused", { t: fmtTime(line.resetsAt, nowIso) });
    if (line.state === "running") {
      let s = t("line_running", { t: fmtTime(line.resetsAt, nowIso) });
      if (line.used !== null && line.used !== undefined) s += t("line_used", { n: line.used });
      return s;
    }
    return t("line_idle");
  }
  function planText(line, nextIso, nowIso) {
    if (line.dueAt) return t("plan_at", { t: fmtTime(line.dueAt, nowIso, true) });
    if (line.status === "done" && line.doneAt) return t("plan_done", { t: fmtTime(line.doneAt, nowIso) });
    if (line.status === "failed") return t("plan_failed", { e: line.error || t("unknown_error") });
    if (nextIso) return t("plan_next", { t: fmtTime(nextIso, nowIso) });
    return "";
  }

  function showSaved(text, isErr) {
    el.savedMsg.hidden = !text;
    el.savedMsg.textContent = text || "";
    el.savedMsg.className = "msg" + (isErr ? " err" : " ok");
    if (text && !isErr) {
      clearTimeout(showSaved._t);
      showSaved._t = setTimeout(() => { el.savedMsg.hidden = true; }, 2000);
    }
  }

  function setBanner(text, isError = true) {
    bannerText = text || "";
    bannerIsError = isError;
    renderBanner();
  }

  function renderBanner() {
    let text = loadError ? t("banner_conn", { e: loadError }) : bannerText;
    let isError = bannerIsError || !!loadError;
    if (!text && state?.status?.lastError) { text = state.status.lastError; isError = true; }
    if (!text) { el.banner.hidden = true; return; }
    el.banner.hidden = false;
    el.banner.textContent = text;
    el.banner.className = "banner" + (isError ? "" : " ok");
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------

  function renderStatus() {
    if (!state) return;
    const st = state.status || {};
    const parts = [];
    if (st.enabled === false) parts.push(t("status_paused"));
    if (st.nextSlotAt) parts.push(t("status_next", { t: fmtTime(st.nextSlotAt, state.now) }));
    else parts.push(t("status_no_time"));
    if (st.lastTickAt) parts.push(t("status_last_check", { t: fmtTime(st.lastTickAt, state.now, true) }));
    el.status.replaceChildren(...parts.flatMap((p, i) => (i ? [" · ", p] : [p])));
  }

  function renderTimes() {
    const times = state.settings.times || [];
    if (!times.length) {
      el.timeChips.replaceChildren(h("span", { class: "empty" }, t("no_times")));
      return;
    }
    el.timeChips.replaceChildren(...times.map((tm) =>
      h("span", { class: "chip" }, tm, h("button", { type: "button", class: "chip-x", title: t("remove"), "aria-label": t("remove_time", { t: tm }), onClick: () => removeTime(tm) }, "×")),
    ));
  }

  function renderModels() {
    const selected = state.settings.models || [];
    const models = state.models || [];
    el.modelChecks.replaceChildren(...models.map((m) => {
      const checked = selected.includes(m.id);
      return h("label", { class: "check" },
        h("input", { type: "checkbox", checked, onChange: () => toggleModel(m.id) }),
        h("span", { class: "check-label" }, m.id),
        h("span", { class: "hint" }, m.quota),
      );
    }));
  }

  function renderAccounts() {
    const accounts = state.accounts || [];
    const models = state.settings.models || [];
    const checked = (state.settings.accounts || []).length;
    el.checkedCount.textContent = t("checked", { n: checked, total: accounts.length });
    if (!accounts.length) {
      el.accounts.replaceChildren(h("div", { class: "empty" }, t("no_accounts")));
      return;
    }
    const nextIso = state.status?.nextSlotAt || null;
    const rows = accounts.map((a) => {
      const lines = a.lines || [];
      const statusNodes = [];
      for (const line of lines) {
        const prefix = lines.length > 1 ? `${line.model}：` : "";
        const cls = line.state === "running" ? "line running" : line.state === "refused" ? "line refused" : "line";
        const plan = planText(line, nextIso, state.now);
        statusNodes.push(h("div", { class: cls }, `${prefix}${lineText(line, state.now)}`, plan ? h("span", { class: "plan" }, ` · ${plan}`) : null));
      }
      if (!statusNodes.length) statusNodes.push(h("div", { class: "line muted" }, t("no_models_line")));
      return h("div", { class: "acc" + (a.checked ? " on" : "") },
        h("label", { class: "acc-check" },
          h("input", { type: "checkbox", checked: a.checked, onChange: () => toggleAccount(a.user) }),
        ),
        h("div", { class: "acc-main" },
          h("div", { class: "acc-name" }, a.user),
          ...statusNodes,
        ),
        h("div", { class: "acc-side" },
          h("button", { type: "button", class: "btn small", disabled: busy || !models.length, title: t("per_account_title"), onClick: () => runNow(a.user) }, t("per_account")),
        ),
      );
    });
    el.accounts.replaceChildren(...rows);
  }

  function renderRuns() {
    const runs = state.runs || [];
    if (!runs.length) {
      el.runs.replaceChildren(h("div", { class: "empty" }, t("runs_empty")));
      return;
    }
    const rows = runs.slice(0, 40).map((r) => {
      const res = r.ok ? t("run_ok") : `${r.status ? `HTTP ${r.status} ` : ""}${r.error || t("run_fail")}`;
      const note = r.note === "manual-running" ? t("run_note_running") : r.note;
      return h("div", { class: "run" },
        h("span", { class: "t" }, fmtTime(r.at, state.now, true)),
        h("span", { class: "who" }, `${r.account} · ${r.model}${note ? ` (${note})` : ""}`),
        h("span", { class: "res " + (r.ok ? "ok" : "fail") }, res),
      );
    });
    el.runs.replaceChildren(...rows);
  }

  function render() {
    renderBanner();
    if (!state) return;
    renderStatus();
    renderTimes();
    renderModels();
    renderAccounts();
    renderRuns();
    el.enabled.checked = state.settings.enabled !== false;
    el.runNow.disabled = busy || (state.settings.accounts || []).length === 0 || (state.settings.models || []).length === 0;
    el.runNow.textContent = busy ? (progress ? t("sending_progress", { done: progress.done, total: progress.total }) : t("sending")) : t("run_now");
  }

  async function refresh() {
    if (pending > 0 || refreshing) return;
    refreshing = true;
    try {
      const data = await api("/api/state");
      state = data;
      confirmed = data.settings;
      loadError = "";
    } catch (e) {
      loadError = String(e?.message || e);
    } finally {
      refreshing = false;
    }
    // 画的时候出错不能让轮询停掉：下一轮照常刷新
    try { render(); } catch { /* 保持上一帧 */ }
  }

  // 改动设置：先本地乐观更新（打勾立刻有反应），再按顺序存到服务端
  function update(patchFn) {
    if (!state) return;
    const base = confirmed || state.settings;
    state.settings = { ...state.settings, ...patchFn(base) };
    render();
    pending++;
    // 整段包在 try/finally 里：任何一步出错都不能让 saveChain 变成 rejected
    // （那样后面的保存和 pending-- 全被跳过，pending 永远大于 0，页面再也不刷新）
    saveChain = saveChain.then(async () => {
      try {
        const patch = patchFn(confirmed || base);
        const res = await api("/api/settings", { method: "PUT", body: JSON.stringify(patch) });
        confirmed = res.settings;
        if (state) state.settings = res.settings;
        showSaved(t("saved"));
      } catch (e) {
        if (state) state.settings = confirmed || state.settings;
        showSaved(e.message, true);
      } finally {
        pending--;
      }
      try {
        if (pending === 0) await refresh();
        else render();
      } catch { /* 忽略：下一轮轮询会补上 */ }
    });
  }

  const toggleAccount = (user) => update((s) => ({
    accounts: s.accounts.includes(user) ? s.accounts.filter((a) => a !== user) : [...s.accounts, user],
  }));
  const toggleModel = (id) => update((s) => ({
    models: s.models.includes(id) ? s.models.filter((m) => m !== id) : [...s.models, id],
  }));
  const addTime = (tm) => update((s) => ({ times: [...new Set([...s.times, tm])].sort() }));
  const removeTime = (tm) => update((s) => ({ times: s.times.filter((x) => x !== tm) }));
  const setAllAccounts = (flag) => update(() => ({
    accounts: flag ? (state.accounts || []).map((a) => a.user) : [],
  }));
  const setEnabled = (flag) => update(() => ({ enabled: !!flag }));

  async function runNow(account) {
    if (busy) return;
    busy = true;
    progress = null;
    render();
    setBanner("");
    try {
      // 服务端在后台发送，这里立刻拿到 id；之后轮询状态看进度，直到出结果
      const started = await api("/api/run", { method: "POST", body: JSON.stringify(account ? { account } : {}) });
      const id = started.id;
      const deadline = Date.now() + 10 * 60_000;
      let finished = null;
      while (Date.now() < deadline) {
        await sleep(800);
        const data = await api("/api/state");
        state = data;
        confirmed = data.settings;
        loadError = "";
        const st = data.status || {};
        if (st.manual && st.manual.id === id) {
          progress = { done: st.manual.done, total: st.manual.total };
          render();
          continue;
        }
        if (st.lastManual && st.lastManual.id === id) { finished = st.lastManual; break; }
        if (!st.manual) break; // 服务重启过，这次的结果丢了
      }
      if (finished) {
        const results = finished.results || [];
        const okCount = results.filter((r) => r.ok).length;
        const fail = results.filter((r) => !r.ok);
        if (!fail.length) setBanner(t("banner_sent", { n: okCount }), false);
        else setBanner(t("banner_partial", { ok: okCount, fail: fail.length, who: fail[0].account, err: fail[0].error || fail[0].status || "" }), true);
      } else {
        setBanner(t(Date.now() >= deadline ? "banner_timeout" : "banner_run_lost"), true);
      }
    } catch (e) {
      setBanner(String(e?.message || e), true);
    } finally {
      busy = false;
      progress = null;
      await refresh();
      render();
    }
  }

  // ---------------------------------------------------------------------------
  // 事件
  // ---------------------------------------------------------------------------

  el.refresh.addEventListener("click", () => { refresh(); });

  // 添加时间：按钮走 click、输入框里按回车也行。不用表单提交——magpie 的页面
  // iframe 是 sandbox="allow-scripts"，没有 allow-forms，submit 会被浏览器拦掉。
  const addTimeFromInput = () => {
    const tm = (el.timeInput.value || "").trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(tm)) { setBanner(t("error_time_fmt"), true); return; }
    setBanner("");
    addTime(tm);
  };
  el.timeAdd.addEventListener("click", addTimeFromInput);
  el.timeInput.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    addTimeFromInput();
  });

  el.allOn.addEventListener("click", () => setAllAccounts(true));
  el.allOff.addEventListener("click", () => setAllAccounts(false));
  el.enabled.addEventListener("change", () => setEnabled(el.enabled.checked));
  el.runNow.addEventListener("click", () => runNow(null));

  refresh();
  // 不按 document.hidden 停轮询：WebView2 把窗口藏起来再显示后，隐藏的页面
  // 里 visibilityState 有可能回不到 visible，按它停就再也不刷新了（页面看着
  // 像卡死）。藏起来时浏览器自己会把定时器降频，代价可以忽略。
  setInterval(() => { refresh(); }, 10000);
  // 回到这个页面 / 窗口重新拿到焦点时立刻刷一次，不等下一轮
  document.addEventListener("visibilitychange", () => { refresh(); });
  window.addEventListener("focus", () => { refresh(); });
  window.addEventListener("pageshow", () => { refresh(); });
})();
