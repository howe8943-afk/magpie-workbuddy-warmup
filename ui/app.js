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

  const el = {
    status: $("status"), banner: $("banner"),
    timeChips: $("timeChips"), timeForm: $("timeForm"), timeInput: $("timeInput"),
    modelChecks: $("modelChecks"),
    accounts: $("accounts"), checkedCount: $("checkedCount"), allOn: $("allOn"), allOff: $("allOff"),
    runNow: $("runNow"), savedMsg: $("savedMsg"), runs: $("runs"), refresh: $("refresh"),
  };

  let state = null; // 最近一次 /api/state
  let confirmed = null; // 服务器确认过的 settings
  let loadError = "";
  let bannerText = "";
  let bannerIsError = true;
  let busy = false;
  let pending = 0; // 正在保存的请求数
  let saveChain = Promise.resolve();

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { "content-type": "application/json", "x-workbuddy-warmup-token": TOKEN, ...(opts.headers || {}) },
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
        else if (k === "checked" || k === "disabled" || k === "value" || k === "type") node[k] = v;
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
    const t = typeof msOrIso === "number" ? msOrIso : Date.parse(msOrIso);
    if (!Number.isFinite(t)) return "—";
    const d = new Date(t);
    let s = `${pad2(d.getHours())}:${pad2(d.getMinutes())}` + (seconds ? `:${pad2(d.getSeconds())}` : "");
    const n = nowIso ? new Date(nowIso) : new Date();
    const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
    return sameDay ? s : `${d.getMonth() + 1}/${d.getDate()} ${s}`;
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
    const text = loadError ? `连接本地服务失败：${loadError}` : bannerText;
    if (!text) { el.banner.hidden = true; return; }
    el.banner.hidden = false;
    el.banner.textContent = text;
    el.banner.className = "banner" + (bannerIsError || loadError ? "" : " ok");
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------

  function renderStatus() {
    if (!state) return;
    const st = state.status || {};
    const parts = [];
    if (st.nextSlotAt) parts.push(`下次预热 ${fmtTime(st.nextSlotAt, state.now)}`);
    else parts.push("还没设置预热时间");
    if (st.lastTickAt) parts.push(`上次检查 ${fmtTime(st.lastTickAt, state.now, true)}`);
    el.status.replaceChildren(...parts.flatMap((p, i) => (i ? [" · ", p] : [p])));
  }

  function renderTimes() {
    const times = state.settings.times || [];
    if (!times.length) {
      el.timeChips.replaceChildren(h("span", { class: "empty" }, "还没设置时间"));
      return;
    }
    el.timeChips.replaceChildren(...times.map((t) =>
      h("span", { class: "chip" }, t, h("button", { type: "button", class: "chip-x", title: "删除", "aria-label": `删除 ${t}`, onClick: () => removeTime(t) }, "×")),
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
    el.checkedCount.textContent = `已选 ${checked} / ${accounts.length}`;
    if (!accounts.length) {
      el.accounts.replaceChildren(h("div", { class: "empty" }, "没有找到 WorkBuddy AI 账号（magpie 还没读到额度？稍后刷新试试）"));
      return;
    }
    const rows = accounts.map((a) => {
      const lines = a.lines || [];
      const statusNodes = [];
      for (const line of lines) {
        const prefix = lines.length > 1 ? `${line.model}：` : "";
        const cls = line.running ? (line.refused ? "line refused" : "line running") : "line";
        statusNodes.push(h("div", { class: cls }, `${prefix}${line.text}`, line.plan ? h("span", { class: "plan" }, ` · ${line.plan}`) : null));
      }
      if (!statusNodes.length) statusNodes.push(h("div", { class: "line muted" }, "没选模型"));
      return h("div", { class: "acc" + (a.checked ? " on" : "") },
        h("label", { class: "acc-check" },
          h("input", { type: "checkbox", checked: a.checked, onChange: () => toggleAccount(a.user) }),
        ),
        h("div", { class: "acc-main" },
          h("div", { class: "acc-name" }, a.user),
          ...statusNodes,
        ),
      );
    });
    el.accounts.replaceChildren(...rows);
  }

  function renderRuns() {
    const runs = state.runs || [];
    if (!runs.length) {
      el.runs.replaceChildren(h("div", { class: "empty" }, "还没有发送记录"));
      return;
    }
    const rows = runs.slice(0, 40).map((r) => {
      const res = r.ok ? "成功" : `${r.status ? `HTTP ${r.status} ` : ""}${r.error || "失败"}`;
      return h("div", { class: "run" },
        h("span", { class: "t" }, fmtTime(r.at, state.now, true)),
        h("span", { class: "who" }, `${r.account} · ${r.model}${r.note ? `（${r.note}）` : ""}`),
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
    el.runNow.disabled = busy || (state.settings.accounts || []).length === 0 || (state.settings.models || []).length === 0;
    el.runNow.textContent = busy ? "发送中…" : "立即预热";
  }

  async function refresh() {
    if (pending > 0) return;
    try {
      const data = await api("/api/state");
      state = data;
      confirmed = data.settings;
      loadError = "";
    } catch (e) {
      loadError = String(e?.message || e);
    }
    render();
  }

  // 改动设置：先本地乐观更新（打勾立刻有反应），再按顺序存到服务端
  function update(patchFn) {
    if (!state) return;
    const base = confirmed || state.settings;
    state.settings = { ...state.settings, ...patchFn(base) };
    render();
    pending++;
    saveChain = saveChain.then(async () => {
      try {
        const patch = patchFn(confirmed || base);
        const res = await api("/api/settings", { method: "PUT", body: JSON.stringify(patch) });
        confirmed = res.settings;
        if (state) state.settings = res.settings;
        showSaved("已保存");
      } catch (e) {
        if (state) state.settings = confirmed || state.settings;
        showSaved(e.message, true);
      }
      pending--;
      if (pending === 0) await refresh();
      else render();
    });
  }

  const toggleAccount = (user) => update((s) => ({
    accounts: s.accounts.includes(user) ? s.accounts.filter((a) => a !== user) : [...s.accounts, user],
  }));
  const toggleModel = (id) => update((s) => ({
    models: s.models.includes(id) ? s.models.filter((m) => m !== id) : [...s.models, id],
  }));
  const addTime = (t) => update((s) => ({ times: [...new Set([...s.times, t])].sort() }));
  const removeTime = (t) => update((s) => ({ times: s.times.filter((x) => x !== t) }));
  const setAllAccounts = (flag) => update(() => ({
    accounts: flag ? (state.accounts || []).map((a) => a.user) : [],
  }));

  // ---------------------------------------------------------------------------
  // 事件
  // ---------------------------------------------------------------------------

  el.refresh.addEventListener("click", () => { refresh(); });

  el.timeForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const t = (el.timeInput.value || "").trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) { setBanner("时间格式应为 HH:MM", true); return; }
    setBanner("");
    addTime(t);
  });

  el.allOn.addEventListener("click", () => setAllAccounts(true));
  el.allOff.addEventListener("click", () => setAllAccounts(false));

  el.runNow.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    render();
    setBanner("");
    try {
      const res = await api("/api/run", { method: "POST" });
      const okCount = (res.results || []).filter((r) => r.ok).length;
      const fail = (res.results || []).filter((r) => !r.ok);
      if (!fail.length) setBanner(`已发送 ${okCount} 条预热请求`, false);
      else setBanner(`成功 ${okCount} 条，失败 ${fail.length} 条：${fail[0].account} ${fail[0].error || fail[0].status || ""}`, true);
    } catch (e) {
      setBanner(e.message, true);
    } finally {
      busy = false;
      await refresh();
    }
  });

  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 10000);
})();
