// state.json 的读写与版本迁移。
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadState, saveState } from "../src/store.mjs";

const DS = "deepseek-v4.1-flash";

describe("state.json 迁移", () => {
  test("v2 → v3：补 enabled、旧默认宽限 30 秒改成 5 秒，保留账号/进度/记录", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbw-store-"));
    try {
      await writeFile(join(dir, "state.json"), JSON.stringify({
        version: 2,
        settings: { times: [], models: [DS], accounts: ["acct-a"], resetGraceSeconds: 30, refusedGraceSeconds: 3, maxTries: 4, retrySeconds: 60 },
        marks: { [`acct-a|${DS}`]: { slot: "2026-12-28 08:00", dueAt: "2026-12-28T13:52:42.000Z", status: "scheduled", tries: 0 } },
        runs: [{ at: "2026-12-28T11:05:37.124Z", account: "acct-a", ok: true, status: 200 }],
      }), "utf8");
      const s = await loadState(dir);
      expect(s.version).toBe(3);
      expect(s.settings.enabled).toBe(true);
      expect(s.settings.resetGraceSeconds).toBe(5);
      expect(s.settings.refusedGraceSeconds).toBe(3);
      expect(s.settings.accounts).toEqual(["acct-a"]);
      expect(s.settings.times).toEqual([]);
      expect(s.marks[`acct-a|${DS}`].status).toBe("scheduled");
      expect(s.runs.length).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("v2 里不是 30 的宽限保留；存成 v3 后 enabled=false 保留", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbw-store-"));
    try {
      await writeFile(join(dir, "state.json"), JSON.stringify({ version: 2, settings: { times: ["08:00"], resetGraceSeconds: 12 }, marks: {}, runs: [] }), "utf8");
      let s = await loadState(dir);
      expect(s.settings.resetGraceSeconds).toBe(12);
      expect(s.settings.enabled).toBe(true);
      s.settings.enabled = false;
      await saveState(dir, s);
      s = await loadState(dir);
      expect(s.version).toBe(3);
      expect(s.settings.enabled).toBe(false);
      expect(s.settings.resetGraceSeconds).toBe(12);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("损坏的文件 / 不认识的版本 → 回到默认状态", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbw-store-"));
    try {
      await writeFile(join(dir, "state.json"), "{ not json", "utf8");
      let s = await loadState(dir);
      expect(s.version).toBe(3);
      expect(s.settings.enabled).toBe(true);
      expect(s.settings.times).toEqual(["08:00"]);
      expect(s.settings.accounts).toEqual([]);
      await writeFile(join(dir, "state.json"), JSON.stringify({ version: 1, tasks: [] }), "utf8");
      s = await loadState(dir);
      expect(s.version).toBe(3);
      expect(s.settings.accounts).toEqual([]);
      expect(s.marks).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
