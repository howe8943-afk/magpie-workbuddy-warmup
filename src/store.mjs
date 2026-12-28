// 持久化：state.json（设置、每个账号+模型的 marks、发送记录）与本地服务 token。
// 目录默认 ~/.config/magpie/workbuddy-warmup，可用环境变量 WORKBUDDY_WARMUP_DIR 覆盖。

import { mkdir, readFile, writeFile, rename, unlink, chmod } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { DEFAULT_SETTINGS, MODELS, parseTimes } from "./rules.mjs";

const STATE_VERSION = 3;
const MAX_RUNS = 100;

export function dataDir(env = process.env) {
  const custom = env.WORKBUDDY_WARMUP_DIR?.trim();
  if (custom) return custom;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const root = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config");
  return join(root, "magpie", "workbuddy-warmup");
}

export function defaultState() {
  return {
    version: STATE_VERSION,
    settings: {
      ...DEFAULT_SETTINGS,
      times: [...DEFAULT_SETTINGS.times],
      models: [...DEFAULT_SETTINGS.models],
      accounts: [],
    },
    marks: {}, // "账号|模型" -> marks
    runs: [], // 最近的发送记录（最多 MAX_RUNS 条）
  };
}

function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== "object") return base;
  // v2 是上一版（没有 enabled 开关、默认宽限 30 秒）；v1 的任务式状态不再兼容
  if (raw.version !== 2 && raw.version !== STATE_VERSION) return base;
  const settings = { ...base.settings };
  const rs = raw.settings && typeof raw.settings === "object" ? raw.settings : {};
  if (typeof rs.enabled === "boolean") settings.enabled = rs.enabled;
  try {
    if (rs.times !== undefined) settings.times = parseTimes(rs.times);
  } catch {}
  if (Array.isArray(rs.models)) {
    const ids = new Set(MODELS.map((m) => m.id));
    settings.models = [...new Set(rs.models.filter((m) => ids.has(m)))];
  }
  if (Array.isArray(rs.accounts)) {
    settings.accounts = [...new Set(rs.accounts.filter((a) => typeof a === "string" && a.trim()).map((a) => a.trim()))];
  }
  for (const k of ["resetGraceSeconds", "refusedGraceSeconds", "maxTries", "retrySeconds"]) {
    if (Number.isFinite(rs[k])) settings[k] = rs[k];
  }
  if (raw.version === 2 && settings.resetGraceSeconds === 30) {
    // v2 → v3：30 秒是旧版默认宽限，改成新的 5 秒（窗口每天少往后漂一点）
    settings.resetGraceSeconds = 5;
  }
  const marks = raw.marks && typeof raw.marks === "object" && !Array.isArray(raw.marks) ? raw.marks : {};
  const runs = Array.isArray(raw.runs) ? raw.runs.slice(-MAX_RUNS) : [];
  return { version: STATE_VERSION, settings, marks, runs };
}

export async function loadState(dir) {
  try {
    const text = await readFile(join(dir, "state.json"), "utf8");
    return normalizeState(JSON.parse(text));
  } catch (e) {
    if (e?.code === "ENOENT") return defaultState();
    // 文件损坏：保留一份副本再从空状态开始，别让插件起不来
    try {
      const text = await readFile(join(dir, "state.json"), "utf8");
      await writeFile(join(dir, `state.broken-${Date.now()}.json`), text, "utf8");
    } catch {}
    return defaultState();
  }
}

export async function saveState(dir, state) {
  await mkdir(dir, { recursive: true });
  const target = join(dir, "state.json");
  const tmp = join(dir, `state.json.tmp-${process.pid}-${Date.now()}`);
  const text = JSON.stringify({ ...state, runs: state.runs.slice(-MAX_RUNS) }, null, 2);
  await writeFile(tmp, text, "utf8");
  try {
    await rename(tmp, target);
  } catch {
    // Windows 上 rename 偶尔被占用失败：退回直接覆盖写
    await writeFile(target, text, "utf8");
    await unlink(tmp).catch(() => {});
  }
}

export async function loadOrCreateToken(dir) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, "token");
  try {
    const t = (await readFile(file, "utf8")).trim();
    if (/^[0-9a-f]{32,}$/.test(t)) return t;
  } catch {}
  const token = randomBytes(24).toString("hex");
  await writeFile(file, token, { encoding: "utf8", mode: 0o600 });
  await chmod(file, 0o600).catch(() => {});
  return token;
}
