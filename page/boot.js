// 带路页：把 magpie 页面这个框架整页导航到插件的本地服务。
//
// 这里必须「直接跳」，不能先探测：页面的 CSP 是 connect-src 'none'，
// 一切脚本级联网动作都被禁止，只能整页跳转。
//
// 端口用插件选项里的 port（默认 3493），服务端读同一个值。
//
// 跳到哪：magpie web 时 127.0.0.1 是看页面那台电脑自己，不是跑服务的机器。
// 这时 bridge 会给出 window.magpie.service（magpie web 在自己地址上替本服务
// 转发的路径，由 package.json 的 magpie.page.service 声明），有就跳那里；
// 没有（桌面窗口，或旧版 magpie）就跳 127.0.0.1。
//
// 顺手把主题、界面语言和设计令牌带上，让页面配色跟 magpie 窗口一致。
//
// 跳不过去时不能一直停在「正在连接」：服务跑在插件宿主里，宿主换代的空档
// （插件更新、改选项、宿主反复重启）它就不在。跳成了这一页就没了；几秒后
// 还在，就是没跳成：说出来，给「重试」，并越隔越久地自己再跳一次。
(async () => {
  const DEFAULT_PORT = 3493;
  let port = DEFAULT_PORT;
  let theme = "";
  let tokens = null;
  let service = "";
  let lang = "";
  let wall = false;

  // 等 bridge 的答复最多等这么久：答复丢了（父页面没回消息、桥没起来）
  // 不能一直停在转圈上，到点就用默认值直接跳。
  const bridgeWait = (p, ms) => {
    if (!p || typeof p.then !== "function") return Promise.resolve(p);
    return Promise.race([p.catch(() => undefined), new Promise((r) => setTimeout(() => r(undefined), ms))]);
  };

  try {
    const t = await bridgeWait(window.magpie?.ready, 2500); // { dark, lang, tokens, wall }
    if (t) {
      if (typeof t.dark === "boolean") theme = t.dark ? "dark" : "light";
      if (t.tokens && typeof t.tokens === "object") tokens = t.tokens;
      if (typeof t.lang === "string" && t.lang) lang = t.lang;
      if (t.wall === true) wall = true;
    }
  } catch { /* 没有 bridge 就退回默认主题 */ }
  try {
    const said = document.getElementById("said");
    if (said) {
      const l = lang.toLowerCase();
      const p = said.querySelector("p");
      if (p) {
        if (l.startsWith("en")) p.textContent = "Connecting to the local WorkBuddy Warmup service…";
        else if (l === "zh-tw" || l === "zh-hk" || l === "zh-hant") p.textContent = "正在連線到本機 WorkBuddy 預熱服務…";
        else if (l.startsWith("ja")) p.textContent = "ローカルの WorkBuddy 予熱サービスに接続しています…";
      }
    }
  } catch { /* 保持中文默认 */ }
  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch { /* 旧版 magpie 没有 service */ }
  try {
    const o = await bridgeWait(window.magpie?.options?.get?.(), 2000);
    if (o && Number.isFinite(Number(o.port)) && Number(o.port) > 0) port = Number(o.port);
  } catch { /* 没有 options 就用默认端口 */ }

  const q = new URLSearchParams();
  if (theme) q.set("theme", theme);
  if (lang) q.set("lang", lang);
  if (wall) q.set("wall", "1");
  {
    // 只留非空的令牌，压成一个短串；令牌本身就是 magpie 自己的 CSS 变量值。
    const slim = {};
    for (const [k, v] of Object.entries(tokens || {})) {
      const s = String(v ?? "").trim();
      if (s) slim[k] = s;
    }
    if (Object.keys(slim).length) {
      try { q.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim))))); } catch { /* 编码不了就只带主题 */ }
    }
  }

  // magpie web 给了 service 就走它：远程也能用。
  if (service) {
    go(service + "?" + q.toString(), "", lang);
    return;
  }

  const target = "http://127.0.0.1:" + port + "/?" + q.toString();

  // 服务只听本机的 127.0.0.1，跳过去的是「打开这个页面的浏览器」所在的机器。
  // magpie web 部署在服务器上、从别的电脑打开时，那台电脑的 127.0.0.1 上没有服务。
  // 旧版 magpie 不给 service 时，先说明原因，给出 SSH 端口转发的做法，转好了再点「继续」。
  if (!isLoopback(location.hostname)) {
    showRemote(port, target);
    return;
  }
  go(target, "127.0.0.1:" + port, lang);
})();

/** 跳到服务；几秒后这一页还在 = 没跳成，就说清楚、给「重试」，并越隔越久地自己再跳 */
function go(target, where, lang) {
  location.replace(target);
  let wait = 3000;
  const again = () => {
    showDown(where, lang, () => location.replace(target));
    location.replace(target);
    wait = Math.min(wait * 2, 15000);
    setTimeout(again, wait);
  };
  setTimeout(again, wait);
}

function showDown(where, lang, retry) {
  const said = document.getElementById("said");
  if (!said || said.dataset?.down) return;
  if (said.dataset) said.dataset.down = "1";
  const l = String(lang || "").toLowerCase();
  const at = where ? "（" + where + "）" : "";
  let text = "WorkBuddy 预热服务" + at + "还没有应答，正在重试…";
  let button = "重试";
  if (l.startsWith("en")) {
    text = "The WorkBuddy Warmup service" + (where ? " (" + where + ")" : "") + " isn't answering yet. Trying again…";
    button = "Try again";
  } else if (l === "zh-tw" || l === "zh-hk" || l === "zh-hant") {
    text = "WorkBuddy 預熱服務" + at + "還沒有回應，正在重試…";
    button = "重試";
  } else if (l.startsWith("ja")) {
    text = "WorkBuddy 予熱サービス" + (where ? "（" + where + "）" : "") + "がまだ応答していません。再試行しています…";
    button = "再試行";
  }
  said.textContent = "";
  const p = document.createElement("p");
  p.textContent = text;
  said.appendChild(p);
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = button;
  b.addEventListener("click", retry);
  said.appendChild(b);
}

function isLoopback(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "" || h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
}

function showRemote(port, target) {
  const said = document.getElementById("said");
  if (!said) return;
  const host = location.hostname.replace(/^\[|\]$/g, "");
  said.textContent = "";
  const p = (text) => {
    const el = document.createElement("p");
    el.textContent = text;
    said.appendChild(el);
    return el;
  };
  p("WorkBuddy 预热页的服务只在运行 magpie 的那台机器上监听 127.0.0.1:" + port + "，从这台电脑的浏览器连不到它。");
  p("在这台电脑上开一个 SSH 端口转发，然后点「继续」：");
  const code = p("ssh -N -L " + port + ":127.0.0.1:" + port + " <用户名>@" + host);
  code.style.fontFamily = "ui-monospace, Menlo, Consolas, monospace";
  code.style.userSelect = "all";
  const go = document.createElement("button");
  go.type = "button";
  go.textContent = "继续";
  go.addEventListener("click", () => location.replace(target));
  said.appendChild(go);
}
