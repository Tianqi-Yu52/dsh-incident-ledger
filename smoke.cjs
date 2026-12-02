// DOM-free smoke test for dsh-incident-ledger/lib/client.js
// 用自写的极简 hook 运行时 + 假 ctx/fetch 把组件树真跑一遍，抓 undefined 变量、错误的 h() 用法、渲染期异常。
// 只读：不改动 client.js，测试用的导出是通过源码文本注入（in-memory）实现的。
const fs = require("node:fs");
const path = require("node:path");

const DUMP = JSON.parse(fs.readFileSync("/tmp/il-dump.json", "utf8"));
// 宿主 /dump 路由会额外塞 plugin 块；直接跑引擎导出的夹具没有，这里补齐以覆盖界面版本徽标。
if (!DUMP.plugin) DUMP.plugin = { name: "dsh-incident-ledger", version: require("./package.json").version };

// ---- 极简 hook 运行时（单次渲染，state 取初值）----
let cur = null;
const hooks = { use(init) { if (cur.i >= cur.slots.length) cur.slots.push(init()); return cur.slots[cur.i++]; } };

const React = {
  createElement(type, props, ...children) {
    const p = Object.assign({}, props || {});
    const kids = children.length ? children : (p.children !== undefined ? [p.children] : []);
    p.children = kids.length === 1 ? kids[0] : kids;
    return { type, props: p };
  },
  useState(init) {
    const slot = hooks.use(() => ({ v: typeof init === "function" ? init() : init }));
    return [slot.v, (nv) => { slot.v = typeof nv === "function" ? nv(slot.v) : nv; }];
  },
  useEffect() { hooks.use(() => ({})); },
  useMemo(fn) { return hooks.use(() => ({ v: fn() })).v; },
  useCallback(fn) { return hooks.use(() => ({ v: fn })).v; },
  useRef(v) { return hooks.use(() => ({ current: v })); },
};

// ---- 假 window / fetch ----
let plugin = null;
global.window = { __ModuleLoader__: { load: (m) => { plugin = m.factory(fakeRequire); } } };
function fakeRequire(name) {
  if (name === "react") return React;
  throw new Error("unexpected require: " + name);
}
let fetchCount = 0;
const pending = [];
global.fetch = async (url, init) => {
  fetchCount++;
  pending.push({ url, body: init && init.body });
  return { status: 200, text: async () => JSON.stringify({ ok: true, value: DUMP }) };
};
global.navigator = { clipboard: null };

// ---- 载入 client.js（注入测试导出）----
let src = fs.readFileSync(path.join(__dirname, "lib/client.js"), "utf8");
const anchor = '  return {\n    name: "dsh-incident-ledger",';
if (!src.includes(anchor)) throw new Error("找不到 return { name: \"dsh-incident-ledger\" 锚点");
src = src.replace(anchor, "  globalThis.__IL_TEST = { Page, CasesView, EnvView, CaseDetail, CaseCard, HostForm, PortsEditor, FileViewer, mdToHtml, parseSecrets, api, PANEL_ID, VersionChip, UpdateBanner };\n" + anchor);
new Function("window", "fetch", "navigator", src)(global.window, global.fetch, global.navigator);
if (!plugin) throw new Error("plugin factory 没有被调用");
const T = globalThis.__IL_TEST;

// ---- 假 ctx ----
const registered = {};
const ctx = {
  get(name) {
    if (name === "layout") return { panelInfo: { getSnapshot: () => ({ activePanelId: "incident-ledger" }), subscribe: () => () => {} } };
    if (name === "sessions") return { list: { getSnapshot: () => ({ byId: { [Object.keys(DUMP.bindings)[0]]: { title: "GMI 洪峰排查", cwd: "/tmp" } } }) } };
    return undefined;
  },
  slots: { inject(owner, fn) { fn(); }, register(spec, comp) { (registered[spec.name] = registered[spec.name] || []).push({ spec, comp }); } },
  layout: { selectPanel() {}, panelInfo: { getSnapshot: () => ({ activePanelId: "incident-ledger" }), subscribe: () => () => {} } },
};
plugin.apply(ctx);

// ---- 渲染器 ----
function render(node) {
  if (node === null || node === undefined || node === false || node === true) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(render).join("");
  if (typeof node === "object" && typeof node.type === "function") {
    const inst = { i: 0, slots: [] };
    const prev = cur; cur = inst;
    let out;
    try { out = node.type(node.props || {}); } finally { cur = prev; }
    return render(out);
  }
  if (typeof node === "object" && node.props) return render(node.props.children);
  return "";
}
const text = (node) => render(node).replace(/\s+/g, " ").trim();
const types = (node, acc) => {
  acc = acc || new Set();
  if (node === null || node === undefined || typeof node !== "object") return acc;
  if (Array.isArray(node)) { node.forEach((n) => types(n, acc)); return acc; }
  acc.add(typeof node.type === "string" ? node.type : (node.type && node.type.name) || "?");
  if (node.props) types(node.props.children, acc);
  return acc;
};
const strip = (s) => s.replace(/\.[a-z-]+[^{}]*\{[^{}]*\}/g, " "); // 去掉 CSS，只看可见文案

const noop = () => {};
const fakeRun = async () => ({ exitCode: 0, stdout: "", stderr: "" });

const fails = [];
function expect(name, cond, extra) { if (!cond) { fails.push(name); console.log("FAIL:", name, extra === undefined ? "" : extra); } }

(async () => {
  // 1) 注册
  const mainReg = (registered.main || [])[0];
  const navReg = (registered["sidebar.panellist"] || [])[0];
  expect("main slot", !!mainReg);
  expect("nav slot", !!navReg);
  console.log("inject =", JSON.stringify(plugin.inject));
  console.log("main spec =", JSON.stringify(mainReg.spec));
  console.log("nav spec =", JSON.stringify(navReg.spec));
  expect("PANEL_ID 一致", mainReg.spec.key === navReg.spec.id && navReg.spec.id === T.PANEL_ID);

  // 2) 图标 { size }
  const iconTree = navReg.comp({ size: 18, active: true });
  const iconTypes = types(iconTree);
  expect("图标有 svg", iconTypes.has("svg"), [...iconTypes].join(","));
  expect("图标带 currentColor", JSON.stringify(iconTree).includes("currentColor"));
  expect("图标无写死尺寸", (iconTree.props && (iconTree.props.width === 18 && iconTree.props.height === 18)));

  // 3) Page 初次渲染（加载中）
  const page0 = text(mainReg.comp({}));
  expect("页面标题", page0.includes("排查台账"));
  expect("分段切换", page0.includes("案件") && page0.includes("地区档案"));
  // 版本徽标是独立组件：数据到达后才渲染（Page 首次渲染还在 loading）
  const chipTree = T.VersionChip({ version: DUMP.plugin.version, checking: false, onCheck: noop });
  expect("版本徽标文案", text(chipTree).includes("v" + DUMP.plugin.version), text(chipTree));
  expect("版本徽标可点（title 提示检查更新）", JSON.stringify(chipTree).includes("检查更新"));
  expect("版本徽标无版本时不渲染", T.VersionChip({ version: null, checking: false, onCheck: noop }) === null);
  expect("版本徽标检查中提示", JSON.stringify(text(chipTree)) !== null && JSON.stringify(T.VersionChip({ version: "1.0.0", checking: true, onCheck: noop })).includes("检查中"));

  // 升级横幅
  const updVal = {
    current: "0.2.2", latest: "0.3.0", hasUpdate: true,
    updateCmd: "dsh plugin --profile web add dsh-incident-ledger",
    updateCmdGit: "dsh plugin --profile web add git+https://github.com/Tianqi-Yu52/dsh-incident-ledger.git",
    sourceName: "npm-registry",
    repo: "https://github.com/Tianqi-Yu52/dsh-incident-ledger",
    changelogUrl: "https://github.com/Tianqi-Yu52/dsh-incident-ledger/blob/master/CHANGELOG.md",
    desktopHint: "桌面端：设置 → 插件市场 → 已安装 → 更新",
  };
  const bannerText = text(T.UpdateBanner({ upd: updVal, onCopy: noop, onChangelog: noop, onRepo: noop, onLater: noop }));
  expect("横幅-新旧版本", bannerText.includes("v0.3.0") && bannerText.includes("当前 v0.2.2"), bannerText);
  expect("横幅-升级命令(npm 优先)", bannerText.includes("add dsh-incident-ledger"));
  expect("横幅-git 兜底命令", bannerText.includes("git+https://github.com/Tianqi-Yu52/dsh-incident-ledger.git"));
  expect("横幅-显示来源", bannerText.includes("npm-registry"), bannerText);
  expect("横幅-四个操作", ["复制命令", "看更新日志", "打开仓库", "稍后"].every((k) => bannerText.includes(k)), bannerText);
  expect("横幅-桌面端提示", bannerText.includes("插件市场"));
  expect("横幅-无更新时不渲染", T.UpdateBanner({ upd: { hasUpdate: false }, onCopy: noop }) === null);
  expect("横幅-无数据时不渲染", T.UpdateBanner({ upd: null }) === null);

  // 4) api 层
  const d = await T.api.dump();
  expect("api.dump", d && Array.isArray(d.cases) && d.cases.length >= 12);
  const calls = pending.map((p) => String(p.url));
  expect("dump 路由", calls.some((u) => u.includes("api/incident-ledger/dump")), calls.join(","));
  await T.api.exec(["status", "--id", "x", "--investigation", "root_caused"], "pw");
  const ex = pending[pending.length - 1];
  expect("exec 路由", String(ex.url).includes("api/incident-ledger/exec"));
  expect("exec stdin 透传", JSON.parse(ex.body).stdin === "pw");
  await T.api.version(true);
  const verCall = pending[pending.length - 1];
  expect("version 路由", String(verCall.url).includes("api/incident-ledger/version"));
  expect("version force 透传", JSON.parse(verCall.body).force === true);
  await T.api.openUrl("https://github.com/Tianqi-Yu52/dsh-incident-ledger");
  expect("open-url 路由", String(pending[pending.length - 1].url).includes("api/incident-ledger/open-url"));
  await T.api.secret("HK", "jump");
  expect("secret 路由", String(pending[pending.length - 1].url).includes("api/incident-ledger/env-secret"));
  expect("no-store", src.includes('cache: "no-store"'));

  // 5) 案件视图（含详情）
  const casesHtml = strip(text({ type: T.CasesView, props: { dump: DUMP, run: fakeRun, say: noop, ctx } }));
  expect("stats 未结", casesHtml.includes("未结"));
  expect("stats 近7天", casesHtml.includes("近 7 天") || casesHtml.includes("近7天"));
  expect("首个案件", casesHtml.includes(DUMP.cases[0].id), DUMP.cases[0].id);
  expect("绑定会话", /已绑定\s*\d+\s*个会话/.test(casesHtml) || casesHtml.includes("已绑定"));
  // 详情直接渲染（列表默认不选中，CaseDetail 需要显式渲染）
  const rich = DUMP.cases.find((c) => c.checkpoint && c.evidence && c.evidence.length && c.open_actions) || DUMP.cases[0];
  const acts = {
    status: noop, setAction: noop, addAction: noop, regenReport: noop,
    checkpoint: noop, unbind: noop, openBound: noop, continueInNew: noop, copyReport: noop,
    openPath: noop, revealPath: noop, docAdd: noop, docRm: noop,
  };
  // 文档区：rich 案件若没有 docs，就换一个有 docs 的案件补测
  const docCase = DUMP.cases.find((c) => (c.docs || []).length) || null;
  const renderDetail = (c, bound) => strip(text({ type: T.CaseDetail, props: {
    c, labels: DUMP.labels, dumped: DUMP, boundSessions: bound || [], sessionLabel: () => "GMI 洪峰排查", actions: acts } }));
  const detailHtml = renderDetail(rich, [Object.keys(DUMP.bindings)[0]]);
  const detail2 = docCase && docCase !== rich ? renderDetail(docCase, []) : detailHtml;
  expect("详情-文档区", detail2.includes("文档（"), "missing 文档（N）");
  expect("详情-打开按钮", detail2.includes("打开"));
  expect("详情-Finder按钮", detail2.includes("Finder"));
  expect("详情-挂文档表单", detail2.includes("挂文档"));
  expect("详情-查看按钮（文档/报告）", detail2.includes("查看"));
  expect("详情-证据附件按钮", detail2.includes("打开附件") || !((rich.evidence || []).some((e) => e.file)));
  // 文件查看器：初始渲染（loading 态）不崩 + mdToHtml 基本形态 + 「post() 已解包」回归守卫
  expect("FileViewer 渲染", strip(text({ type: T.FileViewer, props: {
    path: "/tmp/x.md", title: "测试", onClose: noop, actions: acts } })).includes("读取中"));
  const mdHtml = T.mdToHtml("# 标题X\n\n- 条目Y\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```sql\nSELECT 1;\n```\n");
  expect("mdToHtml 标题/列表/表格/代码", ["<h1>标题X</h1>", "<li>条目Y</li>", "<th>A</th>", "il-mdcode"].every((k) => mdHtml.includes(k)));
  const xss = T.mdToHtml('# T\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n<img src=x onerror=alert(1)>');
  expect("mdToHtml 无 script/JS 链接注入", !/<script/i.test(xss) && !/href="javascript:/i.test(xss));
  const inlineCode = T.mdToHtml("行内 `**不加粗** [不转链接](https://a.com)` 与 ~~删除线~~");
  expect("mdToHtml 代码内不解析粗体/链接且支持删除线", inlineCode.includes("<code>**不加粗** [不转链接](https://a.com)</code>") && inlineCode.includes("<s>删除线</s>"));
  const secParsed = T.parseSecrets({ stdout: "  [redis-101] MaaS-Online-redis-101\n    账号: root / HostPw123\n    端口:\n      - 6379/tcp redis data (default/PortPw456 · 主实例)" });
  expect("parseSecrets 解析主机与端口密码", secParsed.password === "HostPw123" && secParsed.ports["6379"] === "PortPw456");
  expect("FileViewer 用解包值（防信封误判回归）", !src.includes("? r.value") && !src.includes(".ok ? r.value"));
  expect("详情-案件号", detailHtml.includes(rich.id), rich.id);
  expect("详情-排查状态", detailHtml.includes("排查"), "missing 排查");
  expect("详情-检查点", detailHtml.includes("检查点"));
  expect("详情-证据", detailHtml.includes("证据"));
  expect("详情-时间线", detailHtml.includes("时间线"));
  expect("详情-已绑定", detailHtml.includes("已绑定"), detailHtml.slice(0, 200));
  expect("详情-继续按钮", detailHtml.includes("新会话") || detailHtml.includes("继续"));

  // 6) 地区档案视图
  const envHtml = strip(text({ type: T.EnvView, props: { dump: DUMP, run: fakeRun, say: noop, refreshKey: 0 } }));
  const reg = DUMP.env.regions.HK;
  expect("地区 tab", envHtml.includes(reg.name), reg.name);
  expect("主机名", envHtml.includes(reg.hosts[0].name), reg.hosts[0].name);
  expect("密码打码", envHtml.includes("***"));
  expect("核实状态", /核实/.test(envHtml));
  expect("端口区", envHtml.includes("端口") || envHtml.includes(String((reg.hosts[0].ports[0] || {}).port || "")));
  expect("CLI 提示", envHtml.includes("ledger.py") || envHtml.includes("env host"));

  // 7) 主机表单 / 端口编辑器
  const hostForm = strip(text({ type: T.HostForm, props: { region: "HK", host: reg.hosts[0], isNew: false, run: fakeRun, say: noop, onClose: noop } }));
  expect("表单-名称", hostForm.includes("名称") || hostForm.includes("主机"));
  expect("表单-密码", /.{0,6}密码.{0,6}/.test(hostForm));
  const ports = strip(text({ type: T.PortsEditor, props: { region: "HK", host: reg.hosts[0], run: fakeRun, say: noop } }));
  expect("端口编辑器", ports.length > 0);

  // 8) 主机表单新增态
  const addForm = strip(text({ type: T.HostForm, props: { region: "HK", host: null, isNew: true, run: fakeRun, say: noop, onClose: noop } }));
  expect("新增表单-主机 ID", addForm.includes("ID") || addForm.includes("id"));

  if (process.env.IL_VERBOSE) {
    console.log("\n===== CaseDetail =====\n" + detailHtml);
    console.log("\n===== EnvView =====\n" + envHtml);
    console.log("\n===== HostForm =====\n" + hostForm);
  }
  console.log(fails.length ? `\n${fails.length} 项失败` : "SMOKE: 全部通过");
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error("SMOKE CRASH:", e); process.exit(1); });
