// 宿主入口：magpie 加载本包后调用 server() 时启动本地服务与调度器。
// 只导出 default —— 宿主会把模块导出的每个函数都当成插件函数调用。

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Scheduler } from "./src/scheduler.mjs";
import { startService, alreadyServing } from "./src/server.mjs";
import { dataDir } from "./src/store.mjs";
import { gatewayBase } from "./src/gateway.mjs";

const DEFAULT_PORT = 3493;
const instances = new Map(); // port -> Promise<service>

function log(...args) {
  console.log("[workbuddy-warmup]", ...args);
}

async function start(listen, dir, base) {
  let p = instances.get(listen);
  if (!p) {
    p = (async () => {
      const scheduler = new Scheduler({ dir, base, log });
      await scheduler.load();
      const uiDir = join(dirname(fileURLToPath(import.meta.url)), "ui");
      const svc = await startService({ port: listen, dir, scheduler, uiDir });
      log(`本地服务已启动 http://127.0.0.1:${svc.port}（数据目录 ${dir}，网关 ${base}）`);
      return svc;
    })().catch((e) => {
      instances.delete(listen);
      throw e;
    });
    instances.set(listen, p);
  }
  return p;
}

/** 上一个宿主还占着端口：每秒试一次，等它松手再起 */
async function waitWhenFree(listen, dir, base) {
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await alreadyServing(listen)) continue;
    try {
      await start(listen, dir, base);
      return;
    } catch (e) {
      if (!/EADDRINUSE|address already in use/i.test(String(e?.message || e))) {
        log("启动失败", String(e?.message || e));
        return;
      }
    }
  }
}

export default {
  id: "magpie-workbuddy-warmup",
  /**
   * 宿主在启动插件时调用。opts.port 来自 magpie.options.port（可在设置里改）。
   * 返回 {} 即可；服务在后台运行。
   */
  server: async (_input, opts = {}) => {
    const port = Number(opts?.port);
    const listen = Number.isFinite(port) && port > 0 && port < 65536 ? Math.round(port) : DEFAULT_PORT;
    const dir = dataDir();
    const base = gatewayBase();

    if (instances.has(listen)) return {};
    if (await alreadyServing(listen)) {
      // 端口上是另一个宿主进程里的本插件：等它退出后再接管
      waitWhenFree(listen, dir, base).catch(() => {});
      return {};
    }
    try {
      await start(listen, dir, base);
    } catch (e) {
      const msg = String(e?.message || e);
      if (/EADDRINUSE|address already in use/i.test(msg)) {
        // 端口被别的程序占了：别硬抢，提示用户改端口
        log(`端口 ${listen} 被占用且不是本插件，请在插件设置里换一个端口（magpie.options.port）`);
        return {};
      }
      throw e;
    }
    return {};
  },
};
