// 集成测试：假网关 + 真服务，走一遍「每日时间点到点 → 发送 → 第二天等窗口结束 → 429 → 手动发送」。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Scheduler } from "../src/scheduler.mjs";
import { startService } from "../src/server.mjs";

const uiDir = fileURLToPath(new URL("../ui", import.meta.url));
// 本机时间的构造器：测试不依赖机器所在时区
const L = (y, mo, d, hh, mm, ss = 0) => new Date(y, mo - 1, d, hh, mm, ss, 0).getTime();
const iso = (ms) => new Date(ms).toISOString();
const DS = "deepseek-v4.1-flash";
const KIMI = "kimi-k3.2-flash";

const gw = {
  windows: { "acct-a": [], "acct-b": [] },
  requests: [],
  refreshes: [],
  mode: "ok",
  delayMs: 0, // 让 /v1/chat/completions 慢一点，模拟真实网络
  onRefresh: null,
};

const gatewayFetch = async (req) => {
  const url = new URL(req.url);
  if (url.pathname === "/v1/magpie/quotas") {
    return Response.json({
      data: [
        { provider: "workbuddy-ai", user: "acct-a", name: "acct-a", kind: "subscription", plan: "Free", windows: gw.windows["acct-a"], readAt: new Date().toISOString() },
        { provider: "workbuddy-ai", user: "acct-b", name: "acct-b", kind: "subscription", plan: "Free", windows: gw.windows["acct-b"], readAt: new Date().toISOString() },
        { provider: "workbuddy", user: "cn-acct", name: "cn-acct", kind: "subscription", windows: [] },
      ],
    });
  }
  if (url.pathname === "/v1/magpie/quotas/refresh") {
    const provider = url.searchParams.get("provider");
    const user = url.searchParams.get("user");
    gw.refreshes.push({ provider, user });
    gw.onRefresh?.(provider, user);
    return Response.json({ ok: true });
  }
  if (url.pathname === "/v1/chat/completions") {
    if (gw.delayMs) await Bun.sleep(gw.delayMs);
    const body = await req.json();
    gw.requests.push({
      account: req.headers.get("x-magpie-account"),
      session: req.headers.get("x-magpie-session"),
      model: body.model,
      max_tokens: body.max_tokens,
      message: body.messages?.[0]?.content,
    });
    if (gw.mode === "429") return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), { status: 429 });
    if (gw.mode === "500") return new Response("boom", { status: 500 });
    return Response.json({ id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] });
  }
  return new Response("not found", { status: 404 });
};

let gwServer;
let svc;
let scheduler;
let dir;
let clock;
let base;
let token;

async function api(path, opts = {}) {
  const res = await fetch(`${base}${path}`, {
    ...opts,
    headers: { "content-type": "application/json", "x-workbuddy-warmup-token": token, ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function lineOf(state, user, model = DS) {
  return state.accounts.find((a) => a.user === user)?.lines.find((l) => l.model === model);
}

/** 等后台的手动预热跑完，返回它的结果（scheduler.lastManual） */
async function waitManual(id, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (scheduler.lastManual && scheduler.lastManual.id === id) return scheduler.lastManual;
    await Bun.sleep(10);
  }
  throw new Error(`manual run ${id} did not finish in ${timeoutMs} ms`);
}

beforeAll(async () => {
  gwServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: gatewayFetch });
  const gwBase = `http://127.0.0.1:${gwServer.port}`;
  dir = await mkdtemp(join(tmpdir(), "wbw-test-"));
  clock = L(2026, 12, 29, 7, 59, 0);
  scheduler = new Scheduler({ dir, base: gwBase, now: () => clock, log: () => {} });
  await scheduler.load();
  svc = await startService({ port: 0, dir, scheduler, uiDir });
  // 不让真实定时器捣乱：停掉自动 arm，手动调用 tick()
  scheduler.stop();
  scheduler.running = true;
  scheduler.kick = () => {};
  await scheduler.readQuotas();
  base = `http://127.0.0.1:${svc.port}`;
  const html = await (await fetch(`${base}/`)).text();
  token = /id="boot"[^>]*>([\s\S]*?)<\/script>/.exec(html)[1];
  token = JSON.parse(token.replace(/\\u003c/g, "<")).token;
});

afterAll(async () => {
  scheduler.stop();
  svc?.stop();
  gwServer?.stop(true);
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("本地服务", () => {
  test("首页带 boot token、CSP、标记头", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-workbuddy-warmup")).toBe("1");
    const csp = res.headers.get("content-security-policy");
    expect(csp).toContain("frame-ancestors * wails:");
    expect(csp).toContain(`http://127.0.0.1:${svc.port}`);
    const html = await res.text();
    expect(html).toContain('id="boot"');
    expect(html).toContain(token);
  });

  test("静态资源可读", async () => {
    const res = await fetch(`${base}/app.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect((await fetch(`${base}/style.css`)).status).toBe(200);
    expect((await fetch(`${base}/nope.js`)).status).toBe(404);
  });

  test("API 需要 token；Origin 校验；OPTIONS 预检", async () => {
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    expect((await fetch(`${base}/api/state`, { headers: { "x-workbuddy-warmup-token": "wrong" } })).status).toBe(401);
    // 沙箱 iframe 的 Origin: null 放行
    const ok = await fetch(`${base}/api/state`, { headers: { "x-workbuddy-warmup-token": token, origin: "null" } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("null");
    // 别的网页来源拒绝
    const bad = await fetch(`${base}/api/state`, { headers: { "x-workbuddy-warmup-token": token, origin: "http://evil.example" } });
    expect(bad.status).toBe(403);
    const pre = await fetch(`${base}/api/state`, { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "GET" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-headers")).toContain("x-workbuddy-warmup-token");
  });

  test("state：账号列表来自 workbuddy-ai 额度卡片；默认设置", async () => {
    const { status, data } = await api("/api/state");
    expect(status).toBe(200);
    expect(data.accounts.map((a) => a.user)).toEqual(["acct-a", "acct-b"]);
    expect(data.accounts.every((a) => a.checked === false)).toBe(true);
    expect(data.models.map((m) => m.id)).toEqual([DS, KIMI]);
    expect(data.settings.times).toEqual(["08:00"]);
    expect(data.settings.models).toEqual([DS]);
    expect(data.settings.accounts).toEqual([]);
    // 没有卡片的账号显示「空闲」
    expect(lineOf(data, "acct-a").text).toBe("空闲");
    expect(lineOf(data, "acct-a").running).toBe(false);
    expect(data.status.running).toBe(true);
  });

  test("settings 校验：非法时间/模型/账号都 400；合法修改生效并保存", async () => {
    const badTime = await api("/api/settings", { method: "PUT", body: JSON.stringify({ times: ["8:00"] }) });
    expect(badTime.status).toBe(400);
    expect(badTime.data.error).toContain("HH:MM");
    const badModel = await api("/api/settings", { method: "PUT", body: JSON.stringify({ models: ["gpt-4"] }) });
    expect(badModel.status).toBe(400);
    const badAccounts = await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: "acct-a" }) });
    expect(badAccounts.status).toBe(400);
    const badInt = await api("/api/settings", { method: "PUT", body: JSON.stringify({ maxTries: 0 }) });
    expect(badInt.status).toBe(400);

    const good = await api("/api/settings", { method: "PUT", body: JSON.stringify({ times: ["20:00", "08:00"], accounts: ["acct-a", " acct-a ", "acct-b"], models: [DS] }) });
    expect(good.status).toBe(200);
    expect(good.data.settings.times).toEqual(["08:00", "20:00"]);
    expect(good.data.settings.accounts).toEqual(["acct-a", "acct-b"]);

    // 改回只有 08:00、只勾 acct-a
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ times: ["08:00"], accounts: ["acct-a"] }) });
    const { data } = await api("/api/state");
    expect(data.accounts.find((a) => a.user === "acct-a").checked).toBe(true);
    expect(data.accounts.find((a) => a.user === "acct-b").checked).toBe(false);
  });
});

describe("每日时间点流程", () => {
  const keyA = `acct-a|${DS}`;

  test("07:59：昨天的时间点不补发（下一个时间点 1 分钟后到）", async () => {
    await scheduler.tick();
    expect(gw.requests.length).toBe(0);
    const m = scheduler.state.marks[keyA];
    expect(m.slot).toBe("2026-12-28 08:00");
    expect(m.dueAt).toBeNull();
    expect(m.status).toBe("idle");
    const { data } = await api("/api/state");
    expect(lineOf(data, "acct-a").plan).toBe("下次 08:00");
  });

  test("08:00:05：到点、窗口空闲 → 发一条 hi", async () => {
    clock = L(2026, 12, 29, 8, 0, 5);
    await scheduler.tick();
    expect(gw.requests.length).toBe(1);
    expect(gw.requests[0]).toMatchObject({ account: "acct-a", model: `workbuddy-ai/${DS}`, max_tokens: 16, message: "hi" });
    expect(gw.requests[0].session.startsWith("workbuddy-warmup/")).toBe(true);
    const m = scheduler.state.marks[keyA];
    expect(m.slot).toBe("2026-12-29 08:00");
    expect(m.status).toBe("done");
    expect(m.dueAt).toBeNull();
    expect(m.doneAt).toBe(iso(clock));
    const { data } = await api("/api/state");
    expect(lineOf(data, "acct-a").plan).toContain("已预热");
    expect(data.runs[0]).toMatchObject({ ok: true, status: 200, account: "acct-a", model: DS });
    // 状态已落盘
    const saved = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
    expect(saved.version).toBe(3);
    expect(saved.settings.accounts).toEqual(["acct-a"]);
    expect(saved.marks[keyA].status).toBe("done");
  });

  test("同一时间点不重发", async () => {
    clock += 60_000;
    await scheduler.tick();
    expect(gw.requests.length).toBe(1);
  });

  test("第二天到点、窗口还在计时 → 等窗口结束后 5 秒再发", async () => {
    const R = L(2026, 12, 30, 10, 0, 0);
    gw.windows["acct-a"] = [{ name: `${DS} tokens (est.)`, used: 40, resetsAt: iso(R) }];
    gw.refreshes = [];
    clock = L(2026, 12, 30, 8, 0, 5);
    await scheduler.tick();
    expect(gw.requests.length).toBe(1);
    expect(gw.refreshes.some((r) => r.user === "acct-a" && r.provider === "workbuddy-ai")).toBe(true);
    const m = scheduler.state.marks[keyA];
    expect(m.status).toBe("scheduled");
    expect(m.dueAt).toBe(iso(R + 5_000));
    const { data } = await api("/api/state");
    const line = lineOf(data, "acct-a");
    expect(line.running).toBe(true);
    expect(line.text).toContain("窗口进行中");
    expect(line.text).toContain("已用 40%");
    expect(line.plan).toContain("将在");
    expect(line.state).toBe("running");
    expect(line.used).toBe(40);
  });

  test("窗口结束、卡片消失 → resetsAt + 5 秒发送", async () => {
    clock = L(2026, 12, 30, 10, 0, 0) + 5_000;
    gw.windows["acct-a"] = [];
    await scheduler.tick();
    expect(gw.requests.length).toBe(2);
    expect(scheduler.state.marks[keyA].status).toBe("done");
  });

  test("新勾选的账号：只记下当前时间点，不补发", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-a", "acct-b"] }) });
    const before = gw.requests.length;
    clock = L(2026, 12, 30, 12, 0, 0);
    await scheduler.tick();
    expect(gw.requests.length).toBe(before);
    const m = scheduler.state.marks[`acct-b|${DS}`];
    expect(m.slot).toBe("2026-12-30 08:00");
    expect(m.status).toBe("idle");
    expect(m.dueAt).toBeNull();
    const { data } = await api("/api/state");
    expect(lineOf(data, "acct-b").plan).toBe("下次 12/31 08:00");
    expect(scheduler.state.marks[keyA].status).toBe("done");
  });
});

describe("429 与重试", () => {
  const keyB = `acct-b|${DS}`;

  test("被 429 拒绝 → 15 秒后再看；被拒卡片出现后按厂商重置点 + 3 秒等", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-b"] }) });
    gw.mode = "429";
    clock = L(2026, 12, 31, 8, 0, 5);
    await scheduler.tick();
    expect(gw.requests.length).toBe(3);
    expect(gw.requests[2].account).toBe("acct-b");
    let m = scheduler.state.marks[keyB];
    expect(m.status).toBe("waiting");
    expect(m.tries).toBe(1);
    expect(m.dueAt).toBe(iso(clock + 15_000));
    expect(m.error).toContain("429");
    const { data } = await api("/api/state");
    expect(data.runs[0]).toMatchObject({ ok: false, status: 429, account: "acct-b" });

    // 刷新后出现被拒卡片（厂商给的精确重置点 R2）
    const R2 = clock + 3600_000;
    gw.onRefresh = (provider, user) => {
      if (user === "acct-b") gw.windows["acct-b"] = [{ name: `${DS} tokens`, used: 100, resetsAt: iso(R2), refused: true }];
    };
    clock += 30_000;
    await scheduler.tick();
    expect(gw.requests.length).toBe(3); // 没发
    m = scheduler.state.marks[keyB];
    expect(m.status).toBe("scheduled");
    expect(m.dueAt).toBe(iso(R2 + 3_000));
    const mid = await api("/api/state");
    const line = lineOf(mid.data, "acct-b");
    expect(line.running).toBe(true);
    expect(line.refused).toBe(true);
    expect(line.state).toBe("refused");
    expect(line.text).toContain("已用尽");

    // R2 + 3 秒、窗口结束 → 发送成功
    gw.onRefresh = null;
    gw.windows["acct-b"] = [];
    gw.mode = "ok";
    clock = R2 + 3_000;
    await scheduler.tick();
    expect(gw.requests.length).toBe(4);
    m = scheduler.state.marks[keyB];
    expect(m.status).toBe("done");
    expect(m.tries).toBe(0);
  });

  test("其他失败 → retrySeconds 后重试，到 maxTries 后 failed", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-b"], retrySeconds: 60, maxTries: 2 }) });
    gw.mode = "500";
    clock = L(2027, 1, 1, 8, 0, 5);
    const before = gw.requests.length;
    await scheduler.tick();
    expect(gw.requests.length).toBe(before + 1);
    let m = scheduler.state.marks[keyB];
    expect(m.status).toBe("waiting");
    expect(m.tries).toBe(1);
    expect(m.dueAt).toBe(iso(clock + 60_000));

    // 没到重试点不发
    clock += 30_000;
    await scheduler.tick();
    expect(gw.requests.length).toBe(before + 1);

    // 到重试点再发，还是 500 → 达到 maxTries=2 → failed
    clock += 30_000;
    await scheduler.tick();
    expect(gw.requests.length).toBe(before + 2);
    m = scheduler.state.marks[keyB];
    expect(m.status).toBe("failed");
    expect(m.dueAt).toBeNull();
    const { data } = await api("/api/state");
    expect(lineOf(data, "acct-b").plan).toContain("上次失败");

    // 失败后同一时间点不再发
    clock += 3600_000;
    await scheduler.tick();
    expect(gw.requests.length).toBe(before + 2);
    gw.mode = "ok";
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ retrySeconds: 60, maxTries: 4 }) });
  });
});

describe("手动预热与账号勾选", () => {
  test("没勾选账号或模型时 立即预热 返回 400", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: [] }) });
    const { data } = await api("/api/state");
    expect(data.accounts.every((a) => a.checked === false)).toBe(true);
    const res = await api("/api/run", { method: "POST", body: "{}" });
    expect(res.status).toBe(400);
    expect(res.data.error).toContain("还没有勾选");
  });

  test("立即预热：给勾选的账号 × 模型各发一条；空闲账号记录为已预热", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-a", "acct-b"], models: [DS] }) });
    gw.windows["acct-a"] = [];
    gw.windows["acct-b"] = [];
    const before = gw.requests.length;
    const res = await api("/api/run", { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);
    expect(res.data.started).toBe(true);
    expect(res.data.total).toBe(2);
    const done = await waitManual(res.data.id);
    expect(done.results.length).toBe(2);
    expect(done.results.every((r) => r.ok)).toBe(true);
    expect(gw.requests.length).toBe(before + 2);
    expect(gw.requests.slice(-2).map((r) => r.account)).toEqual(["acct-a", "acct-b"]);
    expect(scheduler.state.marks[`acct-a|${DS}`].status).toBe("done");
    expect(scheduler.state.marks[`acct-b|${DS}`].status).toBe("done");
  });

  test("立即预热：窗口正在计时 → 只发，不改计划", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-a"], models: [DS] }) });
    const R = clock + 3600_000;
    gw.windows["acct-a"] = [{ name: `${DS} tokens (est.)`, used: 10, resetsAt: iso(R) }];
    const key = `acct-a|${DS}`;
    const beforeMarks = JSON.parse(JSON.stringify(scheduler.state.marks[key]));
    const before = gw.requests.length;
    const res = await api("/api/run", { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    const done = await waitManual(res.data.id);
    expect(done.results[0].note).toBe("running");
    expect(gw.requests.length).toBe(before + 1);
    expect(scheduler.state.marks[key]).toEqual(beforeMarks);
    const { data } = await api("/api/state");
    expect(data.runs[0].note).toBe("manual-running");
  });

  test("立即预热在后台跑：HTTP 立刻返回进度可查，进行中再点返回 400", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-a", "acct-b"], models: [DS] }) });
    const savedA = gw.windows["acct-a"];
    gw.windows["acct-a"] = [];
    gw.windows["acct-b"] = [];
    gw.delayMs = 500;
    const before = gw.requests.length;
    try {
      const t0 = Date.now();
      const res = await api("/api/run", { method: "POST", body: "{}" });
      const elapsed = Date.now() - t0;
      expect(res.status).toBe(200);
      expect(res.data.started).toBe(true);
      expect(elapsed).toBeLessThan(400); // 不等发送完就返回
      const mid = await api("/api/state");
      expect(mid.data.status.manual?.id).toBe(res.data.id);
      expect(mid.data.status.manual?.total).toBe(2);
      const again = await api("/api/run", { method: "POST", body: "{}" });
      expect(again.status).toBe(400);
      expect(again.data.error).toContain("正在预热中");
      const done = await waitManual(res.data.id, 10000);
      expect(done.results.length).toBe(2);
      expect(gw.requests.length).toBe(before + 2);
      const after = await api("/api/state");
      expect(after.data.status.manual).toBe(null);
      expect(after.data.status.lastManual.id).toBe(res.data.id);
      expect(after.data.status.lastManual.results.length).toBe(2);
    } finally {
      gw.delayMs = 0;
      gw.windows["acct-a"] = savedA; // 后面的「多模型」测试要用这个正在计时的窗口
      await scheduler.readQuotas();
    }
  });

  test("多模型：勾选两个模型后每个账号各两行", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-a"], models: [DS, KIMI] }) });
    const { data } = await api("/api/state");
    const acc = data.accounts.find((a) => a.user === "acct-a");
    expect(acc.lines.map((l) => l.model)).toEqual([DS, KIMI]);
    // 只有 deepseek 窗口在计时，kimi 空闲
    expect(acc.lines[0].running).toBe(true);
    expect(acc.lines[1].text).toBe("空闲");
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ models: [DS] }) });
  });
});

describe("暂停、单账号与改时间", () => {
  const keyA = `acct-a|${DS}`;

  test("enabled 校验：非布尔值 400", async () => {
    const bad = await api("/api/settings", { method: "PUT", body: JSON.stringify({ enabled: "yes" }) });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toContain("enabled");
  });

  test("暂停：到点也不发；恢复后补发一次", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-a"], models: [DS], times: ["08:00"], enabled: true }) });
    gw.windows["acct-a"] = [];
    // 直接摆好「昨天 08:00 已处理」的状态
    scheduler.state.marks[keyA] = { ...scheduler.state.marks[keyA], slot: "2027-01-01 08:00", dueAt: null, status: "done" };
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ enabled: false }) });
    const before = gw.requests.length;
    clock = L(2027, 1, 2, 8, 0, 5);
    await scheduler.tick();
    expect(gw.requests.length).toBe(before);
    const paused = await api("/api/state");
    expect(paused.data.status.enabled).toBe(false);
    expect(paused.data.settings.enabled).toBe(false);
    expect(scheduler.state.marks[keyA].slot).toBe("2027-01-01 08:00"); // 暂停时没处理时间点
    // 恢复后补发（今天 08:00 已过、离下一个还远）
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ enabled: true }) });
    await scheduler.tick();
    expect(gw.requests.length).toBe(before + 1);
    expect(scheduler.state.marks[keyA].status).toBe("done");
  });

  test("单账号立即预热：只给这个账号发", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-a", "acct-b"], models: [DS] }) });
    gw.windows["acct-a"] = [];
    gw.windows["acct-b"] = [];
    const before = gw.requests.length;
    const res = await api("/api/run", { method: "POST", body: JSON.stringify({ account: "acct-b" }) });
    expect(res.status).toBe(200);
    const done = await waitManual(res.data.id);
    expect(done.results.length).toBe(1);
    expect(done.results[0].account).toBe("acct-b");
    expect(gw.requests.length).toBe(before + 1);
    expect(gw.requests[gw.requests.length - 1].account).toBe("acct-b");
  });

  test("改时间：对齐到当前时间点，不立即发送；到新时间点才发", async () => {
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-a"], models: [DS], times: ["08:00"] }) });
    gw.windows["acct-a"] = [];
    scheduler.state.marks[keyA] = { ...scheduler.state.marks[keyA], slot: "2027-01-02 08:00", dueAt: null, status: "done" };
    clock = L(2027, 1, 3, 8, 30, 0);
    const before = gw.requests.length;
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ times: ["09:00"] }) });
    await scheduler.tick();
    expect(gw.requests.length).toBe(before); // 不发
    const mid = await api("/api/state");
    expect(lineOf(mid.data, "acct-a").plan).toBe("下次 09:00");
    expect(lineOf(mid.data, "acct-a").status).toBe("idle");
    // 到 09:00 才发
    clock = L(2027, 1, 3, 9, 0, 1);
    await scheduler.tick();
    expect(gw.requests.length).toBe(before + 1);
    expect(scheduler.state.marks[keyA].status).toBe("done");
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ times: ["08:00"] }) });
  });

  test("nextWakeIn：有 dueAt 或下一个时间点更近时按它醒来；暂停时固定 30 秒", async () => {
    const now = L(2027, 1, 4, 7, 59, 50);
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ accounts: ["acct-a"], models: [DS], times: ["08:00"], enabled: true }) });
    scheduler.state.marks[keyA] = { ...scheduler.state.marks[keyA], dueAt: null };
    // 下一个时间点 10 秒后 → 醒来间隔 ≈ 10.25 秒
    const w1 = scheduler.nextWakeIn(now);
    expect(w1).toBeGreaterThan(10_000);
    expect(w1).toBeLessThan(11_000);
    // dueAt 3 秒后 → 醒来间隔 ≈ 3.25 秒
    scheduler.state.marks[keyA] = { ...scheduler.state.marks[keyA], dueAt: iso(now + 3000) };
    const w2 = scheduler.nextWakeIn(now);
    expect(w2).toBeGreaterThan(3000);
    expect(w2).toBeLessThan(4000);
    // 暂停时固定 30 秒
    scheduler.state.settings.enabled = false;
    expect(scheduler.nextWakeIn(now)).toBe(30_000);
    scheduler.state.settings.enabled = true;
  });
});
