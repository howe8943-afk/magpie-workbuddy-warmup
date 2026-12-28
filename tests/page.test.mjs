// 带路页和状态页的静态检查：页面引用的文件都得在，magpie 的桥必须在。
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

// 页面上 <script src="..."> / <link href="..."> 引用的相对路径
const refs = (html) => [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^(?:[a-z]+:|\/\/|#)/i.test(u));

describe("带路页 page/index.html", () => {
  const html = read("page/index.html");

  test("加载 magpie 的桥，且在 boot.js 之前", () => {
    // magpie 的插件页面必须在 10 秒内通过 _magpie/bridge.js 向 magpie 说 hello，
    // 不然 magpie 会显示「页面没有响应 / 此页面已停止工作」把这一页换掉。
    const bridge = html.indexOf('src="_magpie/bridge.js"');
    const boot = html.indexOf('src="boot.js"');
    expect(bridge).toBeGreaterThan(-1);
    expect(boot).toBeGreaterThan(bridge);
  });

  test("引用的文件都在 page/ 里（_magpie/ 由 magpie 提供）", () => {
    const own = refs(html).filter((u) => !u.startsWith("_magpie/"));
    expect(own).toContain("boot.js");
    for (const u of own) expect(existsSync(join(ROOT, "page", u))).toBe(true);
  });
});

describe("状态页 ui/index.html", () => {
  const html = read("ui/index.html");

  test("引用的文件都在 ui/ 里", () => {
    const own = refs(html);
    expect(own).toContain("app.js");
    for (const u of own) expect(existsSync(join(ROOT, "ui", u))).toBe(true);
  });

  test("没有表单提交：magpie 的页面 iframe 是 sandbox=\"allow-scripts\"，没有 allow-forms，submit 会被拦掉", () => {
    const noComments = html.replace(/<!--[\s\S]*?-->/g, "");
    expect(noComments).not.toMatch(/<form[\s>]/i);
    expect(noComments).not.toMatch(/type\s*=\s*["']?submit/i);
  });
});
