/**
 * DSH 0.3.0 适配钉子。
 *
 * 0.3.0 和 0.2.x 的差异集中在四处，这里一处一处钉住：
 *  ① 插件兼容门禁：0.3.0 里 engines.dsh 一旦存在就是**唯一**判据，
 *     用 semver.satisfies(..., { includePrerelease: true })。范围里必须同时
 *     认 0.2.x 与 0.3.x（含 0.3.0-rc / 0.3.0），且不得把 0.4 放进来。
 *  ② 一次性 system 提示：0.3.0 起 GenerateOptions.system 是规范写法，
 *     messages 里只留 user 消息（content 为 ContentBlock[]）。
 *  ③ webserver 路由：0.3.0 默认 auth:"required"，三条精确路由要显式写明，
 *     且拿到非 owner peer 时 403；0.2.2 只传 (req,res)，peer === undefined 放行。
 *  ④ 刷新模型时宿主侧 fetch 不会自动带 Cookie：必须把前端请求的 Cookie
 *     原样转发给 provider 插件的 /models/refresh 路由。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) {
    pass += 1;
    console.log(`  PASS ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}${detail ? " — " + detail : ""}`);
  }
};

// ------------------------------------------------------------ semver 工具
async function loadSemver() {
  try {
    return await import("semver");
  } catch {}
  for (const candidate of [
    path.resolve(ROOT, "../_tmp/dsh030/node_modules/semver/index.js"),
    "D:/Programs/DeepSeek Harness/resources/app/dsh/node_modules/semver/index.js",
  ]) {
    if (fs.existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href);
      return mod.default ?? mod;
    }
  }
  return null;
}

/** 极简 range 判定（只在拿不到 semver 时兜底；只支持 >= > <= < = 和 ||） */
function parseVer(v) {
  const [core, ...pre] = String(v).trim().split("-");
  const nums = core.split(".").map((n) => Number(n));
  const preIds = pre.length ? pre.join("-").split(".") : [];
  return { nums, preIds };
}
function cmpVer(a, b) {
  const pa = parseVer(a);
  const pb = parseVer(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (!pa.preIds.length && !pb.preIds.length) return 0;
  if (!pa.preIds.length) return 1;
  if (!pb.preIds.length) return -1;
  const len = Math.max(pa.preIds.length, pb.preIds.length);
  for (let i = 0; i < len; i++) {
    const x = pa.preIds[i];
    const y = pb.preIds[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}
function fallbackSatisfies(version, range) {
  return String(range)
    .split("||")
    .some((arm) => {
      const tokens = arm.trim().split(/\s+/).filter(Boolean);
      return tokens.every((t) => {
        const m = /^(>=|<=|>|<|=)?(.+)$/.exec(t);
        const op = m[1] ?? "=";
        const c = cmpVer(version, m[2]);
        if (op === ">=") return c >= 0;
        if (op === ">") return c > 0;
        if (op === "<=") return c <= 0;
        if (op === "<") return c < 0;
        return c === 0;
      });
    });
}

const semver = await loadSemver();
const satisfies = (version, range) =>
  semver
    ? semver.satisfies(version, range, { includePrerelease: true })
    : fallbackSatisfies(version, range);

console.log("=== 1. 清单与兼容门禁 ===");
const range = pkg.engines?.dsh;
check("engines.dsh 存在", typeof range === "string" && range.length > 0);
check("兼容 0.2.2-rc.5", satisfies("0.2.2-rc.5", range), range);
check("兼容 0.3.0-rc.3", satisfies("0.3.0-rc.3", range), range);
check("兼容 0.3.0 正式版", satisfies("0.3.0", range), range);
check("不放进 0.4.0", !satisfies("0.4.0", range), range);
check("不放进 0.0.0", !satisfies("0.0.0", range), range);
check("dsh.manifestVersion === 1", pkg.dsh?.manifestVersion === 1);
check("dsh.client.platform 是字符串", typeof pkg.dsh?.client?.platform === "string");
check(
  "dsh.client.inject 为字符串数组",
  Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.every((x) => typeof x === "string"),
);
check(
  "dsh.bundle.patch 指向存在的文件",
  typeof pkg.dsh?.bundle?.patch === "string" && fs.existsSync(path.join(ROOT, pkg.dsh.bundle.patch)),
);

// 若本机有 0.3.0 的 app-boot 参考实现，直接拿它的大门禁再判一次（没有就跳过）
try {
  const bootPath = path.resolve(ROOT, "../_tmp/dsh030/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js");
  if (fs.existsSync(bootPath)) {
    const boot = await import(pathToFileURL(bootPath).href);
    for (const v of ["0.2.2-rc.5", "0.3.0-rc.3", "0.3.0"]) {
      const issue = boot.evaluatePluginCompatibility(pkg, {}, v);
      check(`0.3.0 实际门禁认 ${v}`, issue === undefined, JSON.stringify(issue));
    }
    const issue04 = boot.evaluatePluginCompatibility(pkg, {}, "0.4.0");
    check("0.3.0 实际门禁拒绝 0.4.0", issue04 !== undefined, JSON.stringify(issue04));
  } else {
    console.log("  SKIP 未找到 0.3.0 参考安装，跳过实际门禁复判");
  }
} catch (err) {
  check("0.3.0 实际门禁复判不抛错", false, String(err?.stack || err));
}

// ------------------------------------------------- 2. 摘要请求形状（system/user）
console.log("=== 2. 摘要 GenerateOptions 形状 ===");
const { summarizeOcr } = await import("../summarize.mjs");
const seen = [];
const fakeHost = {
  llm: {
    listProviders: () => [{ id: "p1" }],
    listModels: async () => [{ id: "m1" }],
    resolveModelInfo: async () => ({}),
    async *stream(options) {
      seen.push(options);
      yield { type: "text-delta", text: "一张改期通知截图，会议地点换到三楼。" };
    },
  },
  agentDefaultModel: { currentSelection: () => ({ provider: "p1", model: "m1" }) },
  logger: { warn: () => {}, info: () => {} },
};
const ocrText = "【通知】原定周五下午两点在二楼会议室的评审会，因故改到三楼 301 室，时间不变，请各位准时参加。";
const summ = await summarizeOcr({ summarizeMode: "host" }, ocrText, fakeHost);
check("host 模式成功", summ.via === "host", `${summ.via} ${summ.error ?? ""}`);
check("拿到模型摘要", summ.summary.includes("三楼"), summ.summary);
check("只发了一次 stream", seen.length === 1, String(seen.length));
const opts = seen[0] ?? {};
check("顶层有 system 字符串", typeof opts.system === "string" && opts.system.length > 0);
check("system 是摘要提示词", /摘要/.test(opts.system || ""), String(opts.system).slice(0, 40));
check("messages 是数组", Array.isArray(opts.messages));
check("messages 只有一条", opts.messages?.length === 1, String(opts.messages?.length));
check("那条是 user 角色", opts.messages?.[0]?.role === "user", opts.messages?.[0]?.role);
check("user content 是 ContentBlock[]", Array.isArray(opts.messages?.[0]?.content));
check(
  "text block 带 OCR 原文",
  opts.messages?.[0]?.content?.[0]?.type === "text" &&
    String(opts.messages[0].content[0].text).includes("改到三楼"),
  JSON.stringify(opts.messages?.[0]?.content?.[0]),
);
check("messages 里没有 system 角色", !(opts.messages || []).some((m) => m.role === "system"));
check("model/provider/maxTokens 照旧", opts.provider === "p1" && opts.model === "m1" && opts.maxTokens === 400);

// ------------------------------------------------- 3. 路由注册 + owner 守卫 + Cookie 转发
console.log("=== 3. webserver 路由（auth/owner/undefined peer）===");
// 隔离 userprofile，避免本机 config.json 影响
const fakeHome = await mkdtemp(path.join(tmpdir(), "dsh-scc-home-"));
const origHome = process.env.USERPROFILE;
const origHomeUnix = process.env.HOME;
process.env.USERPROFILE = fakeHome;
process.env.HOME = fakeHome;

const routes = [];
const toolDefs = [];
const effectDisposers = [];
const fakeLlm = {
  listProviders: () => [{ id: "p1", name: "Provider 1" }],
  listModels: async () => [{ id: "m1", name: "Model 1" }],
  resolveModelInfo: async () => ({ inputModalities: ["text"], reasoning: null }),
  async *stream() {
    yield { type: "text-delta", text: "在" };
    yield { type: "finish", reason: { kind: "stop" } };
  },
};
const webServer = {
  getOrigin: () => "http://127.0.0.1:12700",
  register: (route) => {
    routes.push(route);
    return () => {};
  },
};
const logger = { warn() {}, info() {}, error() {} };
const ctx = {
  logger,
  get: (key) => (key === "llm" ? fakeLlm : undefined),
  on() { return () => {}; },
  effect(fn) {
    const dispose = fn();
    if (typeof dispose === "function") effectDisposers.push(dispose);
    return () => {};
  },
  inject(deps, cb) {
    if (deps.includes("webServer")) cb({ ...ctx, webServer });
    if (deps.includes("settings")) {
      cb({ ...ctx, settings: { describe: () => [], on: () => () => {} } });
    }
    return () => {};
  },
  tools: { register: (tool) => toolDefs.push(tool) },
};

const indexMod = await import("../index.mjs");
indexMod.apply(ctx, { enabled: false, vaultPath: "" });

const EXACT = [
  "/plugins/dsh-screenshot-classify/models",
  "/plugins/dsh-screenshot-classify/probe",
  "/plugins/dsh-screenshot-classify/refresh",
];
check("注册了 3 条路由", routes.length === 3, String(routes.length));
for (const p of EXACT) {
  const route = routes.find((r) => r.path === p);
  check(`${p} 存在`, Boolean(route));
  check(`${p} 是 exact`, route?.kind === "exact", route?.kind);
  check(`${p} 显式 auth:"required"`, route?.auth === "required", route?.auth);
  check(`${p} handler 是函数`, typeof route?.handler === "function");
}

const makeRes = () => {
  const headers = {};
  let body = "";
  return {
    statusCode: 200,
    headers,
    setHeader: (k, v) => {
      headers[String(k).toLowerCase()] = v;
    },
    end: (chunk) => {
      body = String(chunk ?? "");
    },
    get body() {
      return body;
    },
    json() {
      return body ? JSON.parse(body) : null;
    },
  };
};

const modelsRoute = routes.find((r) => r.path === EXACT[0]);
const probeRoute = routes.find((r) => r.path === EXACT[1]);
const refreshRoute = routes.find((r) => r.path === EXACT[2]);

// owner peer → 200
{
  const res = makeRes();
  await modelsRoute.handler({ method: "GET", url: EXACT[0], headers: {} }, res, {
    principal: { kind: "owner" },
  });
  check("owner 访问 models → 200", res.statusCode === 200, String(res.statusCode));
  check("owner 拿到目录", res.json()?.providers?.[0]?.id === "p1", JSON.stringify(res.json()));
}
// 非 owner peer → 403
{
  const res = makeRes();
  await modelsRoute.handler({ method: "GET", url: EXACT[0], headers: {} }, res, {
    principal: { kind: "guest" },
  });
  check("非 owner 访问 models → 403", res.statusCode === 403, String(res.statusCode));
  check("403 带错误说明", Boolean(res.json()?.error), JSON.stringify(res.json()));
}
// 0.2.2：handler 只收 (req, res) → peer === undefined → 放行
{
  const res = makeRes();
  await modelsRoute.handler({ method: "GET", url: EXACT[0], headers: {} }, res);
  check("0.2.2 无 peer 放行 models", res.statusCode === 200, String(res.statusCode));
  const res2 = makeRes();
  await probeRoute.handler({ method: "GET", url: `${EXACT[1]}?provider=p1&model=m1`, headers: {} }, res2);
  check("0.2.2 无 peer 放行 probe", res2.statusCode === 200, String(res2.statusCode));
  check("probe 能拿到流结果", res2.json()?.ok === true, JSON.stringify(res2.json()));
}
// refresh：Cookie 必须转发，且请求是 POST
{
  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url: String(url), method: init.method, headers: init.headers || {} });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ models: [{ id: "m1" }, { id: "m2" }] });
      },
    };
  };
  try {
    const res = makeRes();
    await refreshRoute.handler(
      { method: "POST", url: EXACT[2], headers: { host: "127.0.0.1:12700", cookie: "dsh_session=abc123; other=1" } },
      res,
      { principal: { kind: "owner" } },
    );
    check("refresh owner → 200", res.statusCode === 200, String(res.statusCode));
    check("refresh 返回 4 个目标结果", fetchCalls.length === 4, String(fetchCalls.length));
    check(
      "refresh 每个请求都带 cookie",
      fetchCalls.length === 4 && fetchCalls.every((c) => c.headers.cookie === "dsh_session=abc123; other=1"),
      JSON.stringify(fetchCalls.map((c) => c.headers)),
    );
    check(
      "refresh 每个请求都是 POST + accept json",
      fetchCalls.every((c) => c.method === "POST" && c.headers.accept === "application/json"),
    );
    check(
      "refresh 用本站 origin 拼绝对 URL",
      fetchCalls.every((c) => c.url.startsWith("http://127.0.0.1:12700/plugins/")),
      fetchCalls[0]?.url,
    );
    check("refresh 汇总 4 个 ok", res.json()?.refresh?.summary?.ok === 4, JSON.stringify(res.json()?.refresh?.summary));
  } finally {
    globalThis.fetch = origFetch;
  }
}
// refresh 非 owner → 403，且不发起任何上游请求
{
  let touched = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    touched += 1;
    throw new Error("不应发起请求");
  };
  try {
    const res = makeRes();
    await refreshRoute.handler(
      { method: "POST", url: EXACT[2], headers: { host: "127.0.0.1:12700", cookie: "x=y" } },
      res,
      { principal: { kind: "guest" } },
    );
    check("非 owner 访问 refresh → 403", res.statusCode === 403, String(res.statusCode));
    check("非 owner 不会触发上游刷新", touched === 0, String(touched));
  } finally {
    globalThis.fetch = origFetch;
  }
}
// 静态兜底：三条路由都带 auth 字面量
{
  const src = fs.readFileSync(path.join(ROOT, "index.mjs"), "utf8");
  const codeOnly = src
    .split("\n")
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .join("\n");
  const authCount = (codeOnly.match(/auth:\s*"required"/g) || []).length;
  check("index.mjs 代码里 auth:\"required\" 出现 3 次", authCount === 3, String(authCount));
  check("refresh handler 读取 cookieOf(req)", /cookieOf\(req\)/.test(src));
  check("refreshOne 写入 headers.cookie", /headers\.cookie\s*=\s*cookie/.test(src));
}

// ------------------------------------------------- 4. 用 0.3.0 真实实现复判清单与工具形状
console.log("=== 4. 用 0.3.0 真实实现复判 ===");
const REF = path.resolve(ROOT, "../_tmp/dsh030/node_modules/@deepseek-ai");
if (fs.existsSync(REF)) {
  // 4.1 parseDshClient：client.js 是浏览器包，用假 window.__ModuleLoader__ 捕获 factory
  {
    const clientPath = path.join(REF, "dsh-client-modules/lib/client.js");
    const prevWindow = globalThis.window;
    let captured = null;
    globalThis.window = {
      __ModuleLoader__: {
        load(entry) {
          captured = entry;
        },
      },
    };
    try {
      const { createRequire } = await import("node:module");
      const require = createRequire(import.meta.url);
      const realRequire = createRequire(clientPath);
      delete require.cache?.[clientPath];
      // client.js 是 CJS，自身会调用 window.__ModuleLoader__.load
      realRequire(clientPath);
      const mod = captured?.factory ? captured.factory((id) => realRequire(id)) : null;
      check("0.3.0 parseDshClient 可用", typeof mod?.parseDshClient === "function");
      const parsed = mod?.parseDshClient(pkg.name, pkg.dsh?.client);
      check(
        "0.3.0 真实 parseDshClient 接受本插件清单",
        parsed?.platform === pkg.dsh.client.platform &&
          parsed?.inject?.length === pkg.dsh.client.inject.length,
        JSON.stringify(parsed),
      );
    } catch (err) {
      check("0.3.0 parseDshClient 复判不抛错", false, String(err?.stack || err));
    } finally {
      globalThis.window = prevWindow;
    }
  }

  // 4.2 用 0.3.0 真实 defineTool 编译插件注册的三个工具
  {
    try {
      const toolsMod = await import(pathToFileURL(path.join(REF, "dsh-tools/lib/index.js")).href);
      check("注册到 ctx.tools 的工具是 3 个", toolDefs.length === 3, String(toolDefs.length));
      for (const def of toolDefs) {
        const compiled = toolsMod.defineTool({
          name: def.name,
          description: def.description,
          parameters: def.parameters,
          output: def.output,
          execute: def.execute,
          presentCall: def.presentCall,
        });
        check(
          `0.3.0 defineTool 编译 ${def.name}`,
          compiled?.name === def.name && compiled?.parameters?.type === "object",
          JSON.stringify(compiled?.parameters),
        );
        const view = compiled.presentCall({ date: "2026-01-01" });
        check(
          `${def.name} presentCall 形状合法`,
          view?.card === "generic" && view?.kind === "read" && typeof view?.title === "string",
          JSON.stringify(view),
        );
      }
    } catch (err) {
      check("0.3.0 defineTool 复判不抛错", false, String(err?.stack || err));
    }
  }
} else {
  console.log("  SKIP 未找到 0.3.0 参考安装，跳过硬复判");
}

for (const dispose of effectDisposers) {
  try {
    dispose();
  } catch {}
}
process.env.USERPROFILE = origHome;
process.env.HOME = origHomeUnix;
await rm(fakeHome, { recursive: true, force: true });

console.log(`\n===== ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail === 0 ? 0 : 1);
