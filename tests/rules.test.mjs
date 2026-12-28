import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SETTINGS,
  MODELS,
  applyResult,
  fmtHM,
  fmtHMS,
  keyOf,
  latestSlot,
  matchWindow,
  newMarks,
  nextSlot,
  parseTimes,
  reanchorMarks,
  slotIdAt,
  stepKey,
  windowBaseOf,
} from "../src/rules.mjs";

// 本机时间的构造器：测试不依赖机器所在时区
const L = (y, mo, d, hh, mm, ss = 0, ms = 0) => new Date(y, mo - 1, d, hh, mm, ss, ms).getTime();
const iso = (ms) => new Date(ms).toISOString();
const S = { ...DEFAULT_SETTINGS };
const DS = "deepseek-v4.1-flash";
const KIMI = "kimi-k3.2-flash";
const estCard = (resetsAt, used = 48) => ({ name: `${DS} tokens (est.)`, used, resetsAt: iso(resetsAt) });
const refusedCard = (resetsAt) => ({ name: `${DS} tokens`, used: 100, resetsAt: iso(resetsAt), refused: true });
const kimiCard = (resetsAt, used = 30) => ({ name: `${KIMI} tokens (est.)`, used, resetsAt: iso(resetsAt) });
// 已经处理过昨天 08:00 时间点的 marks（模拟一直在跑的账号）
const before = () => ({ ...newMarks(), slot: "2026-12-28 08:00" });

describe("时间解析", () => {
  test("parseTimes", () => {
    expect(parseTimes("08:00, 20:00")).toEqual(["08:00", "20:00"]);
    expect(parseTimes(["20:00", "08:00", "08:00"])).toEqual(["08:00", "20:00"]);
    expect(parseTimes("")).toEqual([]);
    expect(parseTimes(null)).toEqual([]);
    expect(() => parseTimes("8:00")).toThrow();
    expect(() => parseTimes("24:00")).toThrow();
    expect(() => parseTimes("abc")).toThrow();
  });

  test("模型列表与默认设置", () => {
    expect(MODELS.map((m) => m.id)).toEqual([DS, KIMI]);
    expect(MODELS[0].spanHours).toBe(24);
    expect(MODELS[1].spanHours).toBe(5);
    expect(DEFAULT_SETTINGS.enabled).toBe(true);
    expect(DEFAULT_SETTINGS.resetGraceSeconds).toBe(5);
    expect(DEFAULT_SETTINGS.refusedGraceSeconds).toBe(3);
  });
});

describe("窗口卡片匹配", () => {
  test("卡片名解析", () => {
    expect(windowBaseOf(`${DS} tokens (est.)`)).toBe(DS);
    expect(windowBaseOf(`${DS} tokens`)).toBe(DS);
    expect(windowBaseOf(`${KIMI} tokens (est.)`)).toBe(KIMI);
    expect(windowBaseOf("Credits")).toBeNull();
    expect(windowBaseOf("")).toBeNull();
  });

  test("est. 和被拒卡片都能匹配，取 resetsAt 较晚的那张", () => {
    const windows = [
      estCard(L(2026, 12, 29, 8, 0)),
      refusedCard(L(2026, 12, 29, 11, 0)),
      { name: "Credits", used: 10, resetsAt: iso(L(2026, 12, 31, 0, 0)) },
    ];
    const w = matchWindow(windows, DS);
    expect(w.name).toBe(`${DS} tokens`);
    expect(w.refused).toBe(true);
    expect(w.resetsAt).toBe(L(2026, 12, 29, 11, 0));
  });

  test("est. 卡片不算 refused；不同模型互不匹配；别名映射", () => {
    const windows = [estCard(L(2026, 12, 29, 8, 0)), kimiCard(L(2026, 12, 28, 13, 0))];
    expect(matchWindow(windows, DS).refused).toBe(false);
    expect(matchWindow(windows, `workbuddy-ai/${KIMI}`).name).toBe(`${KIMI} tokens (est.)`);
    expect(matchWindow(windows, `${DS}-sg`).name).toBe(`${DS} tokens (est.)`);
    expect(matchWindow(windows, "hy4.1-flash")).toBeNull();
    expect(matchWindow([], DS)).toBeNull();
  });
});

describe("每日时间点（本机时间）", () => {
  test("latestSlot：最近一个已经到点的", () => {
    const now = L(2026, 12, 29, 7, 30);
    expect(latestSlot(["08:00"], now)).toEqual({ at: L(2026, 12, 28, 8, 0), id: "2026-12-28 08:00", time: "08:00" });
    expect(latestSlot(["08:00", "20:00"], now).id).toBe("2026-12-28 20:00");
    const at = L(2026, 12, 29, 8, 0);
    expect(latestSlot(["08:00"], at)).toEqual({ at, id: "2026-12-29 08:00", time: "08:00" });
    expect(latestSlot([], now)).toBeNull();
  });

  test("nextSlot：下一个", () => {
    const now = L(2026, 12, 29, 7, 30);
    expect(nextSlot(["08:00"], now)).toBe(L(2026, 12, 29, 8, 0));
    expect(nextSlot(["08:00", "20:00"], now)).toBe(L(2026, 12, 29, 8, 0));
    expect(nextSlot(["08:00", "20:00"], L(2026, 12, 29, 12, 0))).toBe(L(2026, 12, 29, 20, 0));
    expect(nextSlot(["08:00"], L(2026, 12, 29, 8, 0))).toBe(L(2026, 12, 30, 8, 0));
    expect(nextSlot([], now)).toBeNull();
  });

  test("slotIdAt 与 fmtHM/fmtHMS", () => {
    const t = L(2026, 12, 29, 8, 5, 9);
    expect(slotIdAt(t)).toBe("2026-12-29 08:05");
    expect(fmtHM(t, L(2026, 12, 29, 12, 0))).toBe("08:05");
    expect(fmtHM(t, L(2026, 12, 30, 12, 0))).toBe("12/29 08:05");
    expect(fmtHMS(t, L(2026, 12, 29, 12, 0))).toBe("08:05:09");
    expect(fmtHM(iso(t), L(2026, 12, 29, 12, 0))).toBe("08:05");
  });
});

describe("stepKey：到点发送", () => {
  const now = L(2026, 12, 29, 8, 0, 0);
  const slot = latestSlot(["08:00"], now);
  const next = nextSlot(["08:00"], now);

  test("到点、窗口空闲 → 现在发", () => {
    const step = stepKey({ model: DS, marks: before(), windows: [], now, slot, next, settings: S });
    expect(step.send).toBe(true);
    expect(step.marks.slot).toBe("2026-12-29 08:00");
    expect(step.marks.status).toBe("due");
    expect(step.marks.dueAt).toBe(iso(now));
  });

  test("到点、窗口还在计时（est.）→ 等窗口结束后 5 秒再发", () => {
    const R = L(2026, 12, 29, 20, 47, 13);
    const step = stepKey({ model: DS, marks: before(), windows: [estCard(R, 67)], now, slot, next, settings: S });
    expect(step.send).toBe(false);
    expect(step.running).toBe(true);
    expect(step.marks.status).toBe("scheduled");
    expect(step.marks.dueAt).toBe(iso(R + 5_000));
  });

  test("到点、窗口已被 429 拒绝（厂商精确重置点）→ 重置后 3 秒发", () => {
    const R = L(2026, 12, 29, 21, 52, 39);
    const step = stepKey({ model: DS, marks: before(), windows: [refusedCard(R)], now, slot, next, settings: S });
    expect(step.send).toBe(false);
    expect(step.marks.status).toBe("scheduled");
    expect(step.marks.dueAt).toBe(iso(R + 3_000));
  });

  test("同一个时间点只处理一次", () => {
    const marks = { ...newMarks(), slot: "2026-12-29 08:00", dueAt: null, status: "done" };
    const step = stepKey({ model: DS, marks, windows: [], now: now + 60_000, slot, next, settings: S });
    expect(step.send).toBe(false);
    expect(step.marks.status).toBe("done");
  });

  test("第一次处理时间点（刚勾选账号）：只记下时间点，不补发", () => {
    const step = stepKey({ model: DS, marks: newMarks(), windows: [], now, slot, next, settings: S });
    expect(step.send).toBe(false);
    expect(step.marks.slot).toBe("2026-12-29 08:00");
    expect(step.marks.dueAt).toBeNull();
    expect(step.marks.status).toBe("idle");
    // 窗口在计时也一样：不排发送
    const step2 = stepKey({ model: DS, marks: newMarks(), windows: [estCard(now + 3600_000)], now, slot, next, settings: S });
    expect(step2.send).toBe(false);
    expect(step2.marks.dueAt).toBeNull();
  });

  test("下一个时间点不到 10 分钟：不补发，等下一个", () => {
    const t = L(2026, 12, 29, 7, 59);
    const s1 = latestSlot(["08:00"], t); // 昨天 08:00
    const n1 = nextSlot(["08:00"], t); // 今天 08:00，1 分钟后
    const step = stepKey({ model: DS, marks: before(), windows: [], now: t, slot: s1, next: n1, settings: S });
    expect(step.send).toBe(false);
    expect(step.marks.slot).toBe("2026-12-28 08:00");
    expect(step.marks.dueAt).toBeNull();
    // 到了 08:00 新时间点再发
    const at = L(2026, 12, 29, 8, 0, 3);
    const s2 = latestSlot(["08:00"], at);
    const n2 = nextSlot(["08:00"], at);
    const step2 = stepKey({ model: DS, marks: step.marks, windows: [], now: at, slot: s2, next: n2, settings: S });
    expect(step2.send).toBe(true);
    expect(step2.marks.slot).toBe("2026-12-29 08:00");
  });

  test("magpie 关着错过了时间点（补发）：今天的时间点已过且离下一个还远 → 立刻发", () => {
    const t = L(2026, 12, 29, 19, 0);
    const s1 = latestSlot(["08:00"], t); // 今天 08:00
    const n1 = nextSlot(["08:00"], t); // 明天 08:00
    const step = stepKey({ model: DS, marks: before(), windows: [], now: t, slot: s1, next: n1, settings: S });
    expect(step.send).toBe(true);
  });

  test("没有设置时间 → 什么都不做", () => {
    const step = stepKey({ model: DS, marks: newMarks(), windows: [], now, slot: null, next: null, settings: S });
    expect(step.send).toBe(false);
    expect(step.marks.dueAt).toBeNull();
    expect(step.marks.slot).toBeNull();
  });

  test("没设时间点：残留的到期/重试计划会被清掉，不发；done 保持", () => {
    const marks = { ...newMarks(), slot: "2026-12-28 08:00", dueAt: iso(now - 1000), status: "scheduled" };
    const step = stepKey({ model: DS, marks, windows: [], now, slot: null, next: null, settings: S });
    expect(step.send).toBe(false);
    expect(step.marks.dueAt).toBeNull();
    expect(step.marks.status).toBe("idle");
    const done = { ...newMarks(), slot: "2026-12-28 08:00", status: "done", doneAt: iso(now - 5000) };
    const step2 = stepKey({ model: DS, marks: done, windows: [], now, slot: null, next: null, settings: S });
    expect(step2.send).toBe(false);
    expect(step2.marks.status).toBe("done");
  });

  test("dueAt 到点、窗口空闲 → 发", () => {
    const R = L(2026, 12, 29, 20, 47, 13);
    const marks = { ...newMarks(), slot: "2026-12-29 08:00", dueAt: iso(R + 5_000), status: "scheduled" };
    const step = stepKey({ model: DS, marks, windows: [], now: R + 5_000, slot, next, settings: S });
    expect(step.send).toBe(true);
  });

  test("dueAt 到点但窗口还在计时（估算偏早）→ 推到新 resetsAt 之后", () => {
    const R2 = L(2026, 12, 29, 21, 0, 0);
    const now2 = L(2026, 12, 29, 20, 47, 43);
    const slot2 = latestSlot(["08:00"], now2);
    const next2 = nextSlot(["08:00"], now2);
    const marks = { ...newMarks(), slot: "2026-12-29 08:00", dueAt: iso(now2 - 1000), status: "scheduled" };
    const step = stepKey({ model: DS, marks, windows: [estCard(R2, 50)], now: now2, slot: slot2, next: next2, settings: S });
    expect(step.send).toBe(false);
    expect(step.marks.status).toBe("scheduled");
    expect(step.marks.dueAt).toBe(iso(R2 + 5_000));
  });

  test("kimi 窗口也走同一套", () => {
    const R = L(2026, 12, 29, 13, 0, 0);
    const step = stepKey({ model: KIMI, marks: before(), windows: [kimiCard(R)], now, slot, next, settings: S });
    expect(step.running).toBe(true);
    expect(step.marks.dueAt).toBe(iso(R + 5_000));
  });
});

describe("reanchorMarks：改时间后对齐", () => {
  const t0830 = L(2026, 12, 29, 8, 30);

  test("08:00 改成 09:00：不补发，等 09:00", () => {
    const old = { ...newMarks(), slot: "2026-12-29 08:00", status: "done", doneAt: iso(L(2026, 12, 29, 8, 0, 5)) };
    const m = reanchorMarks(old, ["09:00"], t0830);
    expect(m.slot).toBe("2026-12-28 09:00"); // 当前最近的时间点是昨天 09:00
    expect(m.dueAt).toBeNull();
    expect(m.status).toBe("idle");
    expect(m.doneAt).toBe(old.doneAt);

    // 下一次 tick 不会发
    const slot = latestSlot(["09:00"], t0830);
    const step = stepKey({ model: DS, marks: m, windows: [], now: t0830, slot, next: nextSlot(["09:00"], t0830), settings: S });
    expect(step.send).toBe(false);

    // 到 09:00 才发
    const t0900 = L(2026, 12, 29, 9, 0, 1);
    const step2 = stepKey({ model: DS, marks: step.marks, windows: [], now: t0900, slot: latestSlot(["09:00"], t0900), next: nextSlot(["09:00"], t0900), settings: S });
    expect(step2.send).toBe(true);
  });

  test("清空时间：slot 置空，什么都不做；之后重新加时间也不立即发", () => {
    const old = { ...newMarks(), slot: "2026-12-29 08:00", status: "done", doneAt: iso(t0830) };
    const cleared = reanchorMarks(old, [], t0830);
    expect(cleared.slot).toBeNull();
    const t0900 = L(2026, 12, 29, 9, 0, 1);
    const step = stepKey({ model: DS, marks: cleared, windows: [], now: t0900, slot: null, next: null, settings: S });
    expect(step.send).toBe(false);
    // 重新加了 08:00（今天 08:00 已过）：第一次处理 → 只记下时间点
    const added = latestSlot(["08:00"], t0900);
    const step2 = stepKey({ model: DS, marks: step.marks, windows: [], now: t0900, slot: added, next: nextSlot(["08:00"], t0900), settings: S });
    expect(step2.send).toBe(false);
    expect(step2.marks.slot).toBe("2026-12-29 08:00");
  });
});

describe("applyResult：发送结果", () => {
  const now = L(2026, 12, 29, 8, 0, 0);
  const due = { ...newMarks(), slot: "2026-12-29 08:00", dueAt: iso(now), status: "due" };

  test("成功 → done，这个时间点不再发", () => {
    const m = applyResult({ marks: due, result: { ok: true, status: 200 }, now, settings: S });
    expect(m.status).toBe("done");
    expect(m.dueAt).toBeNull();
    expect(m.doneAt).toBe(iso(now));
    expect(m.lastStatus).toBe(200);
    expect(m.error).toBeNull();
    const slot = latestSlot(["08:00"], now + 60_000);
    const step = stepKey({ model: DS, marks: m, windows: [], now: now + 60_000, slot, next: nextSlot(["08:00"], now), settings: S });
    expect(step.send).toBe(false);
  });

  test("失败 → waiting，retrySeconds 后重试；到 maxTries 后 failed", () => {
    let m = due;
    let t = now;
    for (let i = 1; i <= S.maxTries; i++) {
      m = applyResult({ marks: m, result: { ok: false, status: 500, error: "HTTP 500: boom" }, now: t, settings: S });
      expect(m.tries).toBe(i);
      if (i < S.maxTries) {
        expect(m.status).toBe("waiting");
        expect(m.dueAt).toBe(iso(t + S.retrySeconds * 1000));
        // 没到重试点不发
        const slot = latestSlot(["08:00"], t + 1000);
        const step = stepKey({ model: DS, marks: m, windows: [], now: t + 1000, slot, next: nextSlot(["08:00"], t), settings: S });
        expect(step.send).toBe(false);
        // 到重试点发
        t = t + S.retrySeconds * 1000;
        const slot2 = latestSlot(["08:00"], t);
        const step2 = stepKey({ model: DS, marks: m, windows: [], now: t, slot: slot2, next: nextSlot(["08:00"], t), settings: S });
        expect(step2.send).toBe(true);
        m = step2.marks;
      }
    }
    expect(m.status).toBe("failed");
    expect(m.dueAt).toBeNull();
    const slot = latestSlot(["08:00"], t + 60_000);
    const step = stepKey({ model: DS, marks: m, windows: [], now: t + 60_000, slot, next: nextSlot(["08:00"], t), settings: S });
    expect(step.send).toBe(false);
  });

  test("429 → 15 秒后再看；被拒卡片出现后按厂商重置点 + 3 秒等", () => {
    const slot = latestSlot(["08:00"], now);
    const next = nextSlot(["08:00"], now);
    let m = applyResult({ marks: due, result: { ok: false, status: 429, error: "HTTP 429: too many requests" }, now, settings: S });
    expect(m.status).toBe("waiting");
    expect(m.tries).toBe(1);
    expect(m.dueAt).toBe(iso(now + 15_000));
    expect(m.error).toContain("429");

    // 15 秒后：卡片还没刷新出来（没有窗口）→ 再发一次
    const t1 = now + 15_000;
    let step = stepKey({ model: DS, marks: m, windows: [], now: t1, slot, next, settings: S });
    expect(step.send).toBe(true);

    // 如果刷新后被拒卡片出现了：等厂商 resetsAt + 3 秒
    const R2 = now + 3600_000;
    step = stepKey({ model: DS, marks: m, windows: [refusedCard(R2)], now: t1, slot, next, settings: S });
    expect(step.send).toBe(false);
    expect(step.marks.status).toBe("scheduled");
    expect(step.marks.dueAt).toBe(iso(R2 + 3_000));

    // 到点、窗口结束 → 发
    const t2 = R2 + 3_000;
    const slot2 = latestSlot(["08:00"], t2);
    const step2 = stepKey({ model: DS, marks: step.marks, windows: [], now: t2, slot: slot2, next: nextSlot(["08:00"], t2), settings: S });
    expect(step2.send).toBe(true);
  });

  test("keyOf", () => {
    expect(keyOf("acct-a", DS)).toBe(`acct-a|${DS}`);
  });
});
