// 宿主半边（lib/index.js）回归：路由注册、/exec 白名单、版本检查、版本比较、open-url 白名单。
// 不联网：版本检查用假 fetch；台账用临时 LEDGER_HOME（真跑 cli/ledger.py）。
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const fails = [];
const expect = (name, cond, extra) => {
  if (!cond) { fails.push(name); console.log("FAIL:", name, extra === undefined ? "" : extra); }
};

(async () => {
  // 临时台账目录 + 用仓库自带 cli 引擎（顺带验证 cli/ledger.py 可用）
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "il-host-"));
  process.env.LEDGER_HOME = home;
  process.env.INCIDENT_LEDGER_PY = path.join(__dirname, "cli/ledger.py");
  delete process.env.INCIDENT_LEDGER_PYTHON;

  const mod = await import(pathToFileURL(path.join(__dirname, "lib/index.js")).href);

  // 1) 版本常量与包元数据一致
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
  expect("PLUGIN_VERSION 与 package.json 一致", mod.PLUGIN_VERSION === pkg.version, `${mod.PLUGIN_VERSION} vs ${pkg.version}`);
  expect("name 正确", mod.name === "dsh-incident-ledger");

  // 2) 版本比较
  const C = mod.cmpVersion;
  expect("cmp 相同", C("0.3.0", "0.3.0") === 0);
  expect("cmp 补丁位", C("0.3.1", "0.3.0") === 1);
  expect("cmp 次版本", C("0.4.0", "0.3.9") === 1);
  expect("cmp 旧版", C("0.2.9", "0.3.0") === -1);
  expect("cmp 前缀 v", C("v0.3.0", "0.3.0") === 0);
  expect("cmp 预发布更低", C("0.3.0-rc.1", "0.3.0") === -1);
  expect("cmp 位数不同", C("1.0", "0.9.9") === 1);

  // 3) /exec 白名单
  const ok = mod.checkExec;
  expect("允许 status", ok(["status", "--investigation", "root_caused"]) === null);
  expect("允许 doc", ok(["doc", "add", "HK-1", "--path", "/a"]) === null);
  expect("允许 env", ok(["env", "show", "HK"]) === null);
  expect("拒绝 rebuild", typeof ok(["rebuild"]) === "string");
  expect("拒绝 env --secrets", typeof ok(["env", "show", "HK", "--secrets"]) === "string");
  expect("拒绝 --secrets 缩写", typeof ok(["env", "show", "HK", "--s"]) === "string");
  expect("拒绝 --password", typeof ok(["env", "host", "add", "HK", "--password", "x"]) === "string");
  expect("允许 --password-stdin", ok(["env", "host", "add", "HK", "--password-stdin"]) === null);
  expect("拒绝 env export", typeof ok(["env", "export", "--out", "/tmp/x"]) === "string");
  expect("拒绝空参数", typeof ok([]) === "string");

  // 4) 路由注册
  const routes = {};
  const tools = [];
  const ctx = {
    tools: { register: (t) => tools.push(t) },
    on() {},
    effect(fn) { fn(); },
    inject(names, cb) {
      if (names.includes("agents")) return cb({ on() {} });
      if (names.includes("connection")) {
        return cb({
          get: () => ({ fetch: { register: (r) => { routes[r.path] = r.fetch; } } }),
          effect: (fn) => fn(),
        });
      }
      return undefined;
    },
  };
  mod.apply(ctx);
  expect("注册了 incident_ledger 工具", tools.length === 1 && tools[0].name === "incident_ledger");
  for (const p of ["dump", "exec", "env-secret", "report", "version", "open-url", "fs", "file-read"]) {
    expect("路由 /" + p, typeof routes["/api/incident-ledger/" + p] === "function");
  }

  const req = (body) => ({ json: async () => body });
  const call = async (name, body) => {
    const res = await routes["/api/incident-ledger/" + name](req(body || {}));
    return { status: res.status, body: await res.json() };
  };

  // 5) /dump 带 plugin 块（真实跑一遍引擎）
  const dump = await call("dump", { sessionId: "s1" });
  expect("dump ok", dump.body.ok === true, JSON.stringify(dump.body).slice(0, 200));
  expect("dump 有 plugin.version", dump.body.value && dump.body.value.plugin && dump.body.value.plugin.version === pkg.version);
  expect("dump 的 engine 指向自带 cli", String(dump.body.value.plugin.engine).includes("/cli/ledger.py"), dump.body.value.plugin.engine);
  expect("dump 有 engine schema 版本", dump.body.value.engine && dump.body.value.engine.schema_version >= 1);

  // 6) /exec 走真引擎并落库
  const ex = await call("exec", { args: ["open", "--region", "HK", "--title", "宿主路由测试", "--severity", "S3", "--session", "s1"] });
  expect("exec open exit 0", ex.body.value && ex.body.value.exitCode === 0, JSON.stringify(ex.body).slice(0, 300));
  const exBad = await call("exec", { args: ["rebuild"] });
  expect("exec rebuild 被拒", exBad.body.ok === false && /not allowed/.test(exBad.body.error.message));
  const exInj = await call("exec", { args: ["env", "show", "HK", "--secrets"] });
  expect("exec env --secrets 被拒", exInj.body.ok === false);

  // 7) /version：联网失败不缓存、有新版本、缓存命中
  const realFetch = globalThis.fetch;
  let calls = 0;
  const seenUrls = [];
  globalThis.fetch = async (url) => {
    calls += 1; seenUrls.push(String(url));
    const u = String(url);
    // 每个源给出不同版本，验证"取最大"而不是"取第一个/最后一个"
    const j = u.includes("registry.npmjs.org") ? { version: "9.9.10" }
      : u.includes("/tags") ? [{ name: "v9.9.9" }, { name: "v9.9.8" }]
        : { version: "9.9.7" };
    return { ok: true, status: 200, json: async () => j };
  };
  const v1 = await call("version", { force: true });
  expect("version 新版本 hasUpdate", v1.body.value.hasUpdate === true, JSON.stringify(v1.body.value));
  expect("version 取所有源里最大版本", v1.body.value.latest === "9.9.10", v1.body.value.latest);
  expect("version 记录来源（同版本取 npm 优先）", v1.body.value.sourceName === "npm-registry", v1.body.value.sourceName);
  expect("version 并行问了全部源", calls === 5, "calls=" + calls);
  expect("version 带每个源的结果", Array.isArray(v1.body.value.sources) && v1.body.value.sources.length === 5,
    JSON.stringify(v1.body.value.sources));
  expect("version 源含 npm registry", seenUrls.some((u) => u.includes("registry.npmjs.org/dsh-incident-ledger")), seenUrls.join(","));
  expect("version 给 npm 升级命令", v1.body.value.updateCmd === "dsh plugin --profile <profile> add dsh-incident-ledger", v1.body.value.updateCmd);
  expect("version 给 git 兜底命令", /add git\+https:\/\/github\.com\//.test(v1.body.value.updateCmdGit || ""), v1.body.value.updateCmdGit);
  const v2 = await call("version", {});
  expect("version 缓存命中不重复请求", calls === 5, "calls=" + calls);
  expect("version 缓存返回同结果", v2.body.value.latest === "9.9.10");

  // 首个源 403（限流）→ 自动落到 jsdelivr
  calls = 0; seenUrls.length = 0;
  globalThis.fetch = async (url) => {
    calls += 1; seenUrls.push(String(url));
    const u = String(url);
    if (u.includes("api.github.com")) return { ok: false, status: 403, json: async () => ({}) };      // 限流
    if (u.includes("data.jsdelivr.com")) return { ok: true, status: 200, json: async () => ({ versions: [{ version: "9.9.11" }, { version: "9.9.2" }] }) };
    return { ok: true, status: 200, json: async () => ({ version: "0.0.1" }) };
  };
  const vFallback = await call("version", { force: true });
  expect("version 部分源失败仍取到最高版本", vFallback.body.value.latest === "9.9.11" && vFallback.body.value.sourceName === "jsdelivr-data",
    JSON.stringify(vFallback.body.value));
  expect("version 失败的源进 sources.error", (vFallback.body.value.sources || []).some((x) => x.error && x.name === "github-api-tags"),
    JSON.stringify(vFallback.body.value.sources));
  expect("version 并行走到了 npm 源", seenUrls.some((u) => u.includes("registry.npmjs.org")), seenUrls.join(","));

  globalThis.fetch = async () => { throw new Error("模拟断网"); };
  const v3 = await call("version", { force: true });
  expect("version 断网仍 ok", v3.body.ok === true);
  expect("version 断网 source=error", v3.body.value.source === "error" && v3.body.value.hasUpdate === false);
  expect("version 断网带错误说明", typeof v3.body.value.error === "string" && v3.body.value.error.length > 0);
  expect("version 断网不覆盖缓存", v3.body.value.latest === null);
  const v4 = await call("version", {});
  expect("version 断网后仍读旧缓存", v4.body.value.latest === "9.9.11", v4.body.value.latest);
  globalThis.fetch = realFetch;

  // 8) /open-url 白名单（不真的打开）
  const u1 = await call("open-url", { url: "https://evil.example.com/x" });
  expect("open-url 拒绝站外", u1.body.ok === false);
  const u2 = await call("open-url", { url: "file:///etc/passwd" });
  expect("open-url 拒绝 file 协议", u2.body.ok === false);

  // 9) /fs 与 /file-read 的路径校验（不真的打开文件）
  const f1 = await call("fs", { path: "relative/path" });
  expect("fs 拒绝相对路径", f1.body.ok === false);
  const f2 = await call("file-read", { path: "/definitely/not/here.txt" });
  expect("file-read 拒绝不存在", f2.body.ok === false);
  const tmpFile = path.join(home, "note.md");
  fs.writeFileSync(tmpFile, "# 标题\n\n正文\n");
  const f3 = await call("file-read", { path: "~/" + path.relative(os.homedir(), tmpFile) });
  expect("file-read 支持 ~/ 展开", f3.body.ok === true && f3.body.value.kind === "text", JSON.stringify(f3.body).slice(0, 200));

  console.log(fails.length ? `\n${fails.length} 项失败` : "HOST SMOKE: 全部通过");
  fs.rmSync(home, { recursive: true, force: true });
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error("HOST SMOKE CRASH:", e); process.exit(1); });
