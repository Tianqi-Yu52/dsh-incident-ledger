// dsh-incident-ledger — host half.
// Zero runtime dependencies: shells out to the P0 CLI (ledger.py) so the plugin and the
// CLI share one storage (~/.dsh/storages/incident-ledger) with no migration.
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

export const name = "dsh-incident-ledger";
export const inject = ["tools"];

// <plugin>/lib/index.js → <plugin>
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** 本插件的 package.json（读不到也不致命：版本只是展示用）。 */
const PKG = (() => {
  try { return JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8")); } catch { return {}; }
})();
export const PLUGIN_VERSION = typeof PKG.version === "string" && PKG.version ? PKG.version : "0.0.0";

/** 仓库地址：优先取 package.json 的 repository，缺失时用发布仓库常量。 */
const REPO_HTTPS = (() => {
  const raw = typeof PKG.repository === "object" && PKG.repository ? PKG.repository.url : PKG.repository;
  const cleaned = String(raw || "").replace(/^git\+/, "").replace(/\.git$/, "");
  return /^https:\/\//.test(cleaned) ? cleaned : "https://github.com/Tianqi-Yu52/dsh-incident-ledger";
})();
// GitHub API / jsDelivr / raw 都要用 "owner/repo"，不能用带 host 的整串。
const REPO_SLUG = (() => {
  const m = REPO_HTTPS.match(/^https:\/\/(?:www\.)?[^/]+\/([^/]+\/[^/]+?)(?:\.git)?\/?$/);
  return m ? m[1] : "Tianqi-Yu52/dsh-incident-ledger";
})();

/**
 * 更新源：**并行**询问，取所有可达源里最高的版本号（不是"第一个成功的"）。
 * 因为每个源都可能滞后：npm 需要人工 npm publish、jsDelivr 分支文件缓存 ~12h、
 * raw.githubusercontent.com 在部分网络（国内直连）完全不可达，GitHub API 未认证有 60/h 限流。
 * 并行 + 取最大值 = 只要有一个源新就报更新，且不因单源故障误报"已是最新"。
 */
const VERSION_SOURCES = process.env.INCIDENT_LEDGER_UPDATE_URL
  ? [{ name: "custom", pick: (j) => (j && j.version) || "", url: process.env.INCIDENT_LEDGER_UPDATE_URL }]
  : [
    {
      // npm 公共 registry：发版后立即生效、无缓存、国内可达（实测 ~1.5s）
      name: "npm-registry",
      url: `https://registry.npmjs.org/${PKG.name}/latest`,
      pick: (j) => (j && typeof j.version === "string" ? j.version : ""),
    },
    {
      name: "github-api-tags",
      url: `https://api.github.com/repos/${REPO_SLUG}/tags`,
      pick: (j) => (Array.isArray(j) ? j.map((t) => String((t && t.name) || "").replace(/^v/i, "")).filter(Boolean)
        .sort((a, b) => -cmpVersion(a, b))[0] || "" : ""),
    },
    {
      // jsDelivr 的元数据 API：给出该仓库所有语义化版本，不受分支缓存影响
      name: "jsdelivr-data",
      url: `https://data.jsdelivr.com/v1/packages/gh/${REPO_SLUG}`,
      pick: (j) => ((j && Array.isArray(j.versions) ? j.versions.map((v) => String((v && v.version) || "")) : [])
        .filter(Boolean).sort((a, b) => -cmpVersion(a, b))[0] || ""),
    },
    {
      // 分支文件（jsDelivr 对分支有 ~12h 缓存，所以排在元数据 API 之后）
      name: "jsdelivr-gh",
      url: `https://cdn.jsdelivr.net/gh/${REPO_SLUG}@master/package.json`,
      pick: (j) => (j && typeof j.version === "string" ? j.version : ""),
    },
    {
      name: "raw-github",
      url: `https://raw.githubusercontent.com/${REPO_SLUG}/HEAD/package.json`,
      pick: (j) => (j && typeof j.version === "string" ? j.version : ""),
    },
  ];
const UPDATE_URL = VERSION_SOURCES[0].url; // npm registry 优先

/** 台账引擎：环境变量 → 插件自带 cli/ → 本机技能目录（老用户升级路径）。 */
function resolveLedger() {
  const candidates = [
    process.env.INCIDENT_LEDGER_PY,
    join(PLUGIN_ROOT, "cli/ledger.py"),
    join(homedir(), ".dsh/skills/maas-incident-ledger/ledger.py"),
  ].filter((x) => typeof x === "string" && x);
  return candidates.find((p) => { try { return existsSync(p); } catch { return false; } }) || candidates[candidates.length - 1];
}

const LEDGER = resolveLedger();
const PYTHON = process.env.INCIDENT_LEDGER_PYTHON || (existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3");
const TIMEOUT = 30000;
const MAX_OUT = 60000;

/** 版本信息块（dump 里带给界面，离线也能显示当前版本）。 */
const pluginInfo = () => ({ name, version: PLUGIN_VERSION, engine: LEDGER, repo: REPO_HTTPS });

/** 语义化版本比较：只比前三段数字，预发布后缀视为更低。返回 -1 / 0 / 1。 */
function cmpVersion(a, b) {
  const parse = (v) => {
    const str = String(v || "").trim().replace(/^v/i, "");
    const [core, pre] = str.split("-", 2);
    const nums = core.split(".").slice(0, 3).map((n) => parseInt(n, 10) || 0);
    while (nums.length < 3) nums.push(0);
    return { nums, pre: pre || "" };
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (x.nums[i] !== y.nums[i]) return x.nums[i] > y.nums[i] ? 1 : -1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;   // 有预发布后缀的那版更低
  if (!y.pre) return -1;
  return x.pre > y.pre ? 1 : -1;
}

/** Run ledger.py; never throws. */
function runLedger(args, { session, actor = "agent", stdin } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, PYTHONIOENCODING: "utf-8", LEDGER_ACTOR: actor };
    if (session) env.LEDGER_SESSION = session;
    else delete env.LEDGER_SESSION;
    const child = execFile(PYTHON, [LEDGER, ...args], { env, timeout: TIMEOUT, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout || ""), stderr: String(stderr || (err && !stdout ? err.message : "")) });
      });
    if (stdin !== undefined) child.stdin?.end(stdin);
    else child.stdin?.end();
  });
}

/** Same as dsh-llm createUserMessage: identified, frozen user message. */
function userMessage(input) {
  const deepFreeze = (o) => { if (o && typeof o === "object") { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
  return deepFreeze(structuredClone({ ...input, id: randomUUID(), role: "user" }));
}

const clip = (s) => (s.length > MAX_OUT ? s.slice(0, MAX_OUT) + `\n…(截断，共 ${s.length} 字符)` : s);

const TOOL_DESCRIPTION = `多地区生产排查台账（maas-incident-ledger）。把每个生产问题记成案件并跟踪"排查状态 + 处置状态 + 遗留项"。
参数 args = ledger.py 的命令行参数数组（不含 python/脚本路径）；本会话 id 自动作为绑定会话，无需 --session。
常用：
- ["current","--prompt"] 看本会话绑定案件与其他未结
- ["list"] / ["list","--all"] / ["list","--stale"] / ["show","<ID>"]
- ["open","--region","HK","--title","...","--symptom","...","--severity","S2","--category","billing","--task","<id>"]（自动查重：退出码 3 表示有相似案件，先确认是否同一问题；确认不同再加 --force）
- ["log","evidence","<要点>","--source","<命令/文件>"]、["log","finding","..."]、["log","conclusion","...","--root-cause","..."]、["log","rejected","<假设>","--reason","..."]、["log","checkpoint","<进度+下一步>"]
- ["status","--investigation","root_caused","--resolution","fix_planned"]（关闭需全部遗留项完成，否则退出码 2）
- ["action","add","--title","..."]、["action","set","--aid","A1","--status","done"]
- ["doc","add","<ID>","--path","/abs/path","--kind","report|evidence|screenshot|sql|doc|other","--title","..."]、["doc","rm","<ID>","--path","/abs/path"]（挂/卸案件相关文档，不删磁盘文件）
- ["env","show","HK"]、["env","show","HK","--host","<id>","--secrets"]、["env","verify","HK"]、["env","host","set","HK","<id>","--public-ip","..."]（查/改多地区服务器档案与核实时间）
- ["switch","<ID>","--checkpoint","<旧案进度+下一步>"]（换题必须先留检查点）
长文本（日志片段）用 stdin 参数并在 args 里加 "--stdin"。密码/密钥会被自动脱敏，但仍不要主动写入。`;


function registerTool(ctx) {
  // Raw tool object (same shape defineTool produces) so the plugin needs no @deepseek-ai imports.
  const parameters = {
    type: "object", additionalProperties: false, required: ["args"],
    properties: {
      args: { type: "array", items: { type: "string" }, description: "ledger.py arguments, e.g. [\"list\",\"--stale\"]" },
      stdin: { type: "string", description: "Optional text piped to stdin (use with --stdin)." },
    },
  };
  const valid = (a) => a && Array.isArray(a.args) && a.args.length > 0 && a.args.every((x) => typeof x === "string")
    && (a.stdin === undefined || typeof a.stdin === "string");
  ctx.tools.register({
    name: "incident_ledger",
    description: TOOL_DESCRIPTION,
    parameters,
    output: {
      schema: { type: "object", additionalProperties: false, required: ["exitCode", "stdout", "stderr"],
        properties: { exitCode: { type: "integer" }, stdout: { type: "string" }, stderr: { type: "string" } } },
      render: (_args, v) => [{ type: "text", text: (v.stdout || "(无输出)") + (v.stderr ? `\n[stderr] ${v.stderr}` : "") + (v.exitCode ? `\n[exit code: ${v.exitCode}]` : "") }],
    },
    timeoutMs: TIMEOUT + 5000,
    async execute(args, exec) {
      if (!valid(args)) throw new Error("incident_ledger: args must be a non-empty string array");
      const session = exec?.agent?.session?.id;
      const r = await runLedger(args.args, { session, actor: "agent", stdin: args.stdin });
      return { exitCode: r.code, stdout: clip(r.stdout), stderr: clip(r.stderr) };
    },
    presentCall: (args) => valid(args)
      ? { card: "generic", title: `台账 ${args.args.slice(0, 2).join(" ")}`, kind: "other", rawInput: args.args }
      : undefined,
  });
}

function registerInjection(ctx) {
  ctx.inject(["agents"], (c) => {
    c.on("agent/pre-step", async ({ agent, step, signal }, next) => {
      const decision = await next();
      if (decision.kind === "reject" || signal.aborted || step !== 1) return decision;
      const session = agent?.session?.id;
      if (!session) return decision;
      const r = await runLedger(["current", "--prompt"], { session });
      if (r.code !== 0 || !r.stdout.trim() || r.stdout.includes("当前未绑定案件")) return decision; // only bound sessions
      const text = r.stdout.trim() + "\n（台账提示：用 incident_ledger 工具记录证据/结论/检查点；用户换问题时先留检查点再 switch 或 open。）";
      const msg = { content: [{ type: "text", text }], source: { kind: name, form: "snapshot", sections: [{ name, text }] } };
      return {
        ...decision,
        messages: [...decision.messages, userMessage(msg)],
      };
    }, { prepend: true });
  });
}

// ---- HTTP routes for the sidebar tab ----
const UI_COMMANDS = new Set(["status", "action", "log", "switch", "report", "update", "show", "open", "env", "doc"]);
// 界面上放行 env 的“日常档案维护”，但批量导出/导入/变更历史仍只走 CLI。
const ENV_CLI_ONLY = new Set(["export", "import", "history"]);
// 传给 env-secret 的 region/host 直接进 argv，先挡掉 flag 注射（"--secrets" 之类）。
const SAFE_REGION = /^[A-Za-z][A-Za-z0-9]{1,9}$/; // 与 envreg 的 region code 规则一致
const SAFE_HOST = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/; // 主机 id / 名称 / IP

// argparse 默认 allow_abbrev，把 --secret / --secr / --sec / --se / --s 都当成 --secrets，
// 所以这里必须按“前缀”判定；只比 args.includes("--secrets") 会被缩写绕过。
const SECRETS_FLAG = "--secrets";
const isSecretFlag = (a) => {
  if (typeof a !== "string" || !a.startsWith("--")) return false;
  const head = a.split("=", 1)[0];
  return head.length > 2 && SECRETS_FLAG.startsWith(head);
};

const json = (v) => Response.json(v, { headers: { "cache-control": "no-store" } });
const fail = (message) => json({ ok: false, error: { message } });

/** UI allowlist for /exec: returns an error message, or null when the call is allowed. */
function checkExec(args) {
  if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === "string")) return "args must be a non-empty string array";
  const cmd = args[0];
  if (!UI_COMMANDS.has(cmd)) return `command not allowed from UI: ${cmd}`;
  if (cmd === "env") {
    if (args.some(isSecretFlag)) return "env --secrets 会输出明文密码，仅限 CLI；界面请用 POST /api/incident-ledger/env-secret {region, host}";
    // 界面只放行 stdin 传密码；--password 会把明文放进 argv（ps 可见）。缩写 --passw* 与 --password-stdin 歧义，argparse 会自行报错。
    if (args.some((a) => a === "--password" || a.startsWith("--password="))) return "env --password 会把明文写进 argv；界面请用 --password-stdin + stdin";
    if (ENV_CLI_ONLY.has(args[1])) return `env ${args[1]} 仅限 CLI 使用（界面不放行导入/导出/变更历史）`;
  }
  return null;
}

function registerRoutes(ctx) {
  ctx.inject(["connection"], (c) => {
    const conn = c.get("connection");
    const reg = conn?.fetch?.register?.bind(conn.fetch);
    if (!reg) return;
    const route = (path, handler, label) => c.effect(() => reg({
      path, methods: ["POST"], requestBody: "buffered",
      fetch: async (req) => {
        let body = {};
        try { body = (await req.json()) || {}; } catch { /* empty body */ }
        try { return await handler(body); } catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
      },
    }), label);

    route("/api/incident-ledger/dump", async ({ sessionId }) => {
      const r = await runLedger(["dump"]);
      if (r.code !== 0) return fail(r.stderr || r.stdout || `exit ${r.code}`);
      const data = JSON.parse(r.stdout);
      const bound = sessionId ? (data.bindings?.[sessionId] ?? null) : null;
      // 整份 dump 原样透传（含 env 地区档案块，密码已由 ledger.py 打码），额外补 bound 与版本信息。
      return json({ ok: true, value: { ...data, plugin: pluginInfo(), bound } });
    }, "incident-ledger: dump route");

    route("/api/incident-ledger/exec", async ({ sessionId, args, stdin }) => {
      const bad = checkExec(args);
      if (bad) return fail(bad);
      if (stdin !== undefined && typeof stdin !== "string") return fail("stdin must be a string");
      if (typeof stdin === "string" && stdin.length > 1024 * 1024) return fail("stdin too large (1MB max)");
      // stdin 用于 --password-stdin：密码走管道而不是 argv，避免进 ps/日志。
      const r = await runLedger(args, { session: sessionId || undefined, actor: "user", stdin });
      return json({ ok: true, value: { exitCode: r.code, stdout: clip(r.stdout), stderr: clip(r.stderr) } });
    }, "incident-ledger: exec route");

    // 单台主机的明文凭据：仅此路由放行 --secrets，且不回传给日志/错误信息。
    route("/api/incident-ledger/env-secret", async ({ sessionId, region, host }) => {
      if (typeof region !== "string" || !SAFE_REGION.test(region)) return fail("region is required: 2–10 位地区代码，如 HK");
      if (typeof host !== "string" || !SAFE_HOST.test(host)) return fail("host is required: 主机 id / 名称 / IP（不能以 - 开头）");
      const r = await runLedger(["env", "show", region, "--host", host, "--secrets"],
        { session: sessionId || undefined, actor: "user" });
      // 失败时不回显 stdout，避免把半截凭据带进客户端错误提示。
      if (r.code !== 0) return fail(r.stderr || `exit ${r.code}`);
      return json({ ok: true, value: { stdout: clip(r.stdout), code: r.code } });
    }, "incident-ledger: env-secret route");

    route("/api/incident-ledger/report", async ({ id }) => {
      if (typeof id !== "string" || !/^[A-Z]+-\d{8}-\d{2}$/.test(id)) return fail("bad id");
      const r = await runLedger(["report", id]);
      if (r.code !== 0) return fail(r.stderr || r.stdout || `exit ${r.code}`);
      return json({ ok: true, value: { exitCode: r.code, stdout: clip(r.stdout), stderr: clip(r.stderr) } });
    }, "incident-ledger: report route");

    // 版本检查：读仓库默认分支的 package.json 与本地版本比较。成功结果缓存 10 分钟，失败不缓存。
    const VERSION_TTL = 10 * 60 * 1000;
    let versionCache = { at: 0, value: null };

    /** 单个更新源：成功返回 { name, version }，失败返回 { name, error }（永不抛）。 */
    async function fetchOneSource(src) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(src.url, {
          signal: controller.signal, cache: "no-store",
          headers: { "user-agent": `${name}/${PLUGIN_VERSION}`, accept: "application/json" },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        const version = src.pick(body);
        if (!version) {
          const brief = (() => { try { return JSON.stringify(body).slice(0, 120); } catch { return ""; } })();
          throw new Error("响应里没有版本号" + (brief ? `：${brief}` : ""));
        }
        return { name: src.name, version };
      } catch (e) {
        return { name: src.name, error: e && e.name === "AbortError" ? "超时 8s" : (e instanceof Error ? e.message : String(e)) };
      } finally {
        clearTimeout(timer);
      }
    }

    /** 并行问所有源，取最高版本；全部失败才抛错（错误里带每个源的原因）。 */
    async function fetchLatestVersion() {
      if (typeof fetch !== "function") throw new Error("当前运行环境不支持联网请求（fetch 不可用）");
      const results = await Promise.all(VERSION_SOURCES.map(fetchOneSource));
      const ok = results.filter((r) => r.version).sort((a, b) => -cmpVersion(a.version, b.version));
      if (!ok.length) {
        throw new Error("所有更新源都不可达（" + results.map((r) => `${r.name}: ${r.error}`).join("；") + "）");
      }
      return {
        version: ok[0].version,
        source: ok[0].name,
        sources: results.map((r) => ({ name: r.name, version: r.version || null, error: r.error || null })),
      };
    }

    route("/api/incident-ledger/version", async ({ force }) => {
      if (!force && versionCache.value && Date.now() - versionCache.at < VERSION_TTL) {
        return json({ ok: true, value: versionCache.value });
      }
      const base = {
        current: PLUGIN_VERSION,
        repo: REPO_HTTPS,
        updateUrl: UPDATE_URL,
        changelogUrl: `${REPO_HTTPS}/blob/master/CHANGELOG.md`,
        updateCmd: `dsh plugin --profile <profile> add ${PKG.name}`,
        updateCmdGit: `dsh plugin --profile <profile> add git+${REPO_HTTPS}.git`,
        desktopHint: "桌面端：设置 → 插件市场 → 已安装 → 更新（索引刷新后可见）",
        checkedAt: new Date().toISOString(),
      };
      let value;
      try {
        const { version: latest, source, sources } = await fetchLatestVersion();
        value = {
          ...base, latest, hasUpdate: cmpVersion(latest, PLUGIN_VERSION) > 0,
          source: "remote", sourceName: source, sources,
        };
        versionCache = { at: Date.now(), value };
      } catch (e) {
        value = { ...base, latest: null, hasUpdate: false, source: "error", error: e instanceof Error ? e.message : String(e) };
      }
      return json({ ok: true, value });
    }, "incident-ledger: version route");

    // 打开仓库/更新日志链接：只放行本仓库的 GitHub 地址（避免界面变成任意 URL 启动器）。
    const escSlug = REPO_SLUG.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const SAFE_URL = new RegExp(`^https://(github\\.com|raw\\.githubusercontent\\.com|cdn\\.jsdelivr\\.net/gh)/${escSlug}(/|$)`, "i");
    route("/api/incident-ledger/open-url", async ({ url: rawUrl }) => {
      const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
      if (!SAFE_URL.test(url)) return fail("只允许打开本插件的 GitHub 链接");
      const bin = process.platform === "darwin" ? "open" : "xdg-open";
      const err = await new Promise((resolve) => {
        const child = execFile(bin, [url], { timeout: 10000 }, (e) => resolve(e ? String(e.message || e) : null));
        child.on("error", (e) => resolve(String(e.message || e)));
      });
      if (err) return fail(err);
      return json({ ok: true, value: { opened: true } });
    }, "incident-ledger: open-url route");

    const expandHome = (p) => (typeof p === "string" && (p === "~" || p.startsWith("~/")) ? join(homedir(), p.slice(1)) : p);
    const readHead = (p, maxBytes) => {
      const fd = openSync(p, "r");
      try {
        const buf = Buffer.allocUnsafe(Math.max(0, maxBytes));
        const n = readSync(fd, buf, 0, buf.length, 0);
        return buf.subarray(0, n);
      } finally {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    };

    // 用系统默认应用打开文件 / 在 Finder（文件管理器）中显示。仅限本机绝对路径（支持 ~/ 展开）、必须存在。
    route("/api/incident-ledger/fs", async ({ path: rawPath, reveal }) => {
      const path = expandHome(typeof rawPath === "string" ? rawPath.trim() : "");
      if (typeof path !== "string" || !path || !isAbsolute(path)) return fail("需要本机绝对路径");
      if (/[\u0000-\u001f]/.test(path)) return fail("路径含非法控制字符");
      if (!existsSync(path)) return fail("文件不存在（可能已被移动或删除）：" + path);
      const bin = process.platform === "darwin" ? "open" : "xdg-open";
      const args = reveal === true && process.platform === "darwin" ? ["-R", path] : [path];
      const err = await new Promise((resolve) => {
        const child = execFile(bin, args, { timeout: 10000 }, (e) => resolve(e ? String(e.message || e) : null));
        child.on("error", (e) => resolve(String(e.message || e)));
      });
      if (err) return fail(err);
      return json({ ok: true, value: { opened: true } });
    }, "incident-ledger: fs open/reveal route");

    // 在 DSH 内查看文件内容：文本（定长读取最多 2MB）/ 图片（base64 dataURL，≤3MB）/ 二进制只报类型。
    route("/api/incident-ledger/file-read", async ({ path: rawPath }) => {
      const path = expandHome(typeof rawPath === "string" ? rawPath.trim() : "");
      if (typeof path !== "string" || !path || !isAbsolute(path)) return fail("需要本机绝对路径");
      if (/[\u0000-\u001f]/.test(path)) return fail("路径含非法控制字符");
      if (!existsSync(path)) return fail("文件不存在（可能已被移动或删除）：" + path);
      let st;
      try { st = statSync(path); } catch { return fail("无法读取文件状态：" + path); }
      if (!st.isFile()) return fail("不是常规文件：" + path);
      const IMG = /\.(png|jpe?g|gif|webp|bmp)$/i;
      const TEXT = /\.(md|markdown|txt|log|json|sql|csv|tsv|ya?ml|xml|html?|conf|ini|properties|py|js|mjs|cjs|ts|java|sh|diff|patch)$/i;
      const isImg = IMG.test(path);
      if (!isImg && !TEXT.test(path) && st.size > 0) {
        // 无扩展名/未知扩展名：仅定长嗅探首 8KB，有 \0 视为二进制（不整文件读入内存）
        const head = readHead(path, Math.min(st.size, 8192));
        if (head.includes(0)) {
          return json({ ok: true, value: { kind: "binary", size: st.size, mtime: st.mtimeMs } });
        }
      }
      if (isImg) {
        if (st.size > 3 * 1024 * 1024) return json({ ok: true, value: { kind: "image", tooBig: true, size: st.size, mtime: st.mtimeMs } });
        const ext = (path.match(IMG)[1] || "png").toLowerCase().replace("jpeg", "jpg").replace("jpg", "jpeg");
        const mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
        const data = "data:" + mime + ";base64," + readFileSync(path).toString("base64");
        return json({ ok: true, value: { kind: "image", dataUrl: data, size: st.size, mtime: st.mtimeMs } });
      }
      const LIMIT = 2 * 1024 * 1024;
      const buf = readHead(path, Math.min(st.size, LIMIT));
      const truncated = st.size > LIMIT;
      return json({ ok: true, value: {
        kind: "text", text: buf.toString("utf8"),
        truncated, size: st.size, mtime: st.mtimeMs,
      } });
    }, "incident-ledger: file-read route");
  });
}

export function apply(ctx) {
  registerTool(ctx);
  registerInjection(ctx);
  registerRoutes(ctx);
}

// exported for tests
export { runLedger, checkExec, cmpVersion, pluginInfo };
