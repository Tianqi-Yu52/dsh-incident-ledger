/* dsh-incident-ledger — client half.
 *
 * 左侧导航「排查台账」+ 整页视图：
 *   - `main`（keyed 根槽，无 props，全局/不绑会话）→ 台账整页
 *   - `sidebar.panellist` → 左侧导航图标（{ size, active }）
 *   - 打开：ctx.layout.selectPanel(PANEL_ID)；返回对话：ctx.layout.selectPanel(null)
 *
 * 数据全部来自宿主半边的 HTTP 路由（lib/index.js）：
 *   POST api/incident-ledger/dump        → 台账全量（案件 + 地区档案，密码已打码）
 *   POST api/incident-ledger/exec        → 执行 ledger.py 命令（UI 白名单）
 *   POST api/incident-ledger/env-secret  → 单台主机明文密码
 */
window.__ModuleLoader__.load({ id: "dsh-incident-ledger", factory: (require) => {
  const React = require("react");
  const h = React.createElement;
  const { useState, useEffect, useMemo, useCallback, useRef } = React;

  const PANEL_ID = "incident-ledger";
  const POLL_MS = 5000; // 面板可见时
  const POLL_MS_FALLBACK = 10000; // 探测不到可见性时退化为 10s
  const WEEK = 7 * 864e5;

  const REGION_NAME = { HK: "港区", US: "美区", SH: "上海", BJ: "北京", YX: "云袭", MULTI: "多地" };
  const INV = ["new", "investigating", "root_caused", "inconclusive"];
  const RES = ["unresolved", "fix_planned", "fix_applied", "verified", "mitigated", "closed", "wont_fix", "duplicate"];
  const TERMINAL = new Set(["closed", "wont_fix", "duplicate"]);
  const ACT_NEXT = { todo: "done", doing: "done", blocked: "done", done: "todo", dropped: "todo" };
  // localStorage 安全壳：测试环境 / 隐私模式下没有 localStorage 也不崩
  const store = (() => {
    try { if (window.localStorage) return window.localStorage; } catch (e) { /* 忽略 */ }
    return { getItem: () => null, setItem: () => {} };
  })();
  // 地区档案主机表：列标题与默认列宽（可拖拽调整，store 记忆）
  const HOST_COLS = ["主机", "角色", "公网 IP", "私网 IP", "账号", "密码", "端口", "核实", "操作"];
  const HOST_COL_DEF = [150, 96, 132, 132, 110, 150, 150, 84, 110];

  // 案件文档：kind 标签 + 添加表单的类别选项；尺寸/时间的小格式化。
  const DOC_KIND_LABEL = { report: "报告", evidence: "证据", screenshot: "截图", sql: "SQL", doc: "文档", other: "其他", legacy: "交付物" };
  const DOC_KIND_ADD = { report: "报告", evidence: "证据", screenshot: "截图", sql: "SQL", doc: "文档", other: "其他" };
  const baseName = (p) => String(p || "").split("/").pop();
  const fmtSize = (n) => (typeof n === "number"
    ? (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : n >= 1024 ? (n / 1024).toFixed(1) + " KB" : n + " B") : "");
  const fmtStamp = (ms) => (typeof ms === "number" ? new Date(ms).toISOString().slice(5, 16).replace("T", " ") : "");

  // ---------------------------------------------------------------- styles
  // 只用 --dsw-alias-* 主题令牌（带兜底值）；字面色仅用于状态色块与代码块。
  const CSS = `
.il-root{position:relative;height:100%;min-height:0;flex:1 1 auto;display:flex;flex-direction:column;overflow:hidden;
  font-size:12.5px;line-height:1.45;color:var(--dsw-alias-label-primary,#1f2328);background:var(--dsw-alias-bg-layer-1,#f6f7f9)}
.il-top{flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:9px 14px;border-bottom:1px solid var(--dsw-alias-separator-primary,#e3e5ea);background:var(--dsw-alias-bg-layer-2,#fff)}
.il-title{font-weight:650;font-size:14px;letter-spacing:.2px}
.il-ver{font-size:11px;font-weight:600;line-height:1;padding:4px 8px;border-radius:20px;cursor:pointer;font-family:inherit;
  border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);background:transparent;color:var(--dsw-alias-label-secondary,#6b7280)}
.il-ver:hover{color:var(--dsw-alias-brand-primary,#6366f1);border-color:var(--dsw-alias-brand-primary,#6366f1)}
.il-upd{flex:0 0 auto;margin:8px 14px 0;padding:8px 10px;border-radius:8px;font-size:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;
  background:rgba(99,102,241,.08);border:1px solid rgba(99,102,241,.28);color:var(--dsw-alias-text-primary,#1f2328)}
.il-upd b{font-weight:650}
.il-upd code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;background:rgba(0,0,0,.06);padding:2px 6px;border-radius:5px;word-break:break-all}
.il-sub{color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:11px}
.il-grow{flex:1 1 auto;min-width:0}
.il-body{flex:1 1 auto;min-height:0;display:flex;overflow:hidden}
.il-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.il-col2{display:flex;flex-direction:column;gap:6px}
.il-btn{height:25px;padding:0 9px;border-radius:6px;border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);background:var(--dsw-alias-bg-layer-2,#fff);
  color:inherit;cursor:pointer;font-size:12px;font-family:inherit;white-space:nowrap;display:inline-flex;align-items:center;gap:4px}
.il-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-active,#eef0ff)}
.il-btn.pri{background:var(--dsw-alias-state-business-primary,#6366f1);border-color:transparent;color:#fff}
.il-btn.danger{color:var(--dsw-alias-state-error-primary,#b42318);border-color:var(--dsw-alias-state-error-primary,#b42318)}
.il-btn.sm{height:22px;padding:0 7px;font-size:11.5px}
.il-btn:disabled{opacity:.45;cursor:not-allowed}
.il-seg{display:inline-flex;border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);border-radius:7px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,#fff)}
.il-seg button{border:0;background:transparent;color:inherit;padding:0 10px;height:24px;cursor:pointer;font-size:12px;font-family:inherit}
.il-seg button.on{background:var(--dsw-alias-interactive-bg-active,#eef0ff);color:var(--dsw-alias-state-business-primary,#6366f1);font-weight:600}
.il-in,.il-sel{height:25px;padding:0 7px;border-radius:6px;border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);
  background:var(--dsw-alias-bg-layer-2,#fff);color:inherit;font-size:12px;font-family:inherit;min-width:0}
.il-in:focus,.il-sel:focus{outline:1px solid var(--dsw-alias-state-business-primary,#6366f1);outline-offset:-1px}
textarea.il-in{height:auto;padding:6px;resize:vertical;line-height:1.5}
.il-chk{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer}
.il-tag{display:inline-block;padding:0 6px;border-radius:4px;font-size:11px;line-height:17px;white-space:nowrap;
  background:var(--dsw-alias-bg-layer-3,#f0f1f4);color:var(--dsw-alias-label-secondary,#6b7280)}
.il-tag.S1{background:#fde2e2;color:#b42318}
.il-tag.S2{background:#fff1d6;color:#9a5b00}
.il-tag.S3{background:#e7ecf3;color:#475467}
.il-tag.ok{background:#dcfae6;color:#067647}
.il-tag.warn{background:#fff4c2;color:#8a6100}
.il-tag.bad{background:#fde2e2;color:#b42318}
.il-tag.pri{background:var(--dsw-alias-interactive-bg-active,#eef0ff);color:var(--dsw-alias-state-business-primary,#6366f1)}
.il-tag.muted{background:var(--dsw-alias-fill-secondary,#eff1f4);color:var(--dsw-alias-text-secondary,#667085)}
.il-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}
.il-muted{color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px}

/* ---- 案件：左列表 + 右详情 ---- */
.il-side{flex:0 0 372px;min-width:290px;display:flex;flex-direction:column;min-height:0;
  border-right:1px solid var(--dsw-alias-separator-primary,#e3e5ea);background:var(--dsw-alias-bg-layer-2,#fff)}
.il-side.wide{flex:1 1 auto}
.il-side-top{flex:0 0 auto;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-separator-primary,#e3e5ea);display:flex;flex-direction:column;gap:6px}
.il-scroll{flex:1 1 auto;min-height:0;overflow:auto;padding:8px 10px}
.il-detail{flex:1 1 auto;min-width:0;min-height:0;overflow:auto;padding:10px 16px 48px}
.il-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
.il-stat{background:var(--dsw-alias-bg-layer-1,#f6f7f9);border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);border-radius:8px;
  padding:5px 7px;cursor:pointer;text-align:left;font:inherit;color:inherit}
.il-stat:hover{border-color:var(--dsw-alias-state-business-primary,#6366f1)}
.il-stat b{display:block;font-size:17px;line-height:1.15;font-variant-numeric:tabular-nums}
.il-stat span{color:var(--dsw-alias-label-secondary,#6b7280);font-size:10.5px}
.il-stat.warn b{color:var(--dsw-alias-state-warn-primary,#d97706)}
.il-stat.on{border-color:var(--dsw-alias-state-business-primary,#6366f1);background:var(--dsw-alias-interactive-bg-active,#eef0ff)}
.il-card{background:var(--dsw-alias-bg-layer-2,#fff);border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);border-radius:8px;
  padding:7px 9px;margin-bottom:6px;cursor:pointer}
.il-card:hover{border-color:var(--dsw-alias-state-business-primary,#6366f1)}
.il-card.on{border-color:var(--dsw-alias-state-business-primary,#6366f1);box-shadow:inset 3px 0 0 var(--dsw-alias-state-business-primary,#6366f1)}
.il-card .t{font-weight:600;margin:3px 0;line-height:1.35;word-break:break-word}
.il-metarow{display:flex;gap:6px;flex-wrap:wrap;align-items:center;color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px}
.il-kan{display:flex;gap:8px;min-height:100%;align-items:flex-start}
.il-kcol{flex:0 0 216px;display:flex;flex-direction:column;gap:2px}
.il-kcol h4{margin:0 0 4px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);font-weight:600}
.il-sec{margin:14px 0 5px;font-weight:600;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);
  display:flex;align-items:center;gap:6px}
.il-box{background:var(--dsw-alias-bg-layer-2,#fff);border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);border-radius:8px;
  padding:7px 9px;white-space:pre-wrap;word-break:break-word;line-height:1.5}
.il-act{display:flex;gap:7px;align-items:flex-start;padding:5px 0;border-bottom:1px dashed var(--dsw-alias-separator-primary,#e3e5ea)}
.il-act:last-child{border-bottom:0}
.il-act.done .tt{text-decoration:line-through;color:var(--dsw-alias-label-secondary,#6b7280)}
.il-act input{margin-top:2px}
.il-ev{margin-bottom:5px;display:block}
.il-ev summary{cursor:pointer;padding:2px 0}
.il-ev pre{margin:4px 0 0;padding:7px;border-radius:6px;background:#1e1f24;color:#e6e6e6;font-size:11px;
  white-space:pre-wrap;word-break:break-all;max-height:260px;overflow:auto}
.il-tl{font-size:11.5px;padding:2px 0;color:var(--dsw-alias-label-secondary,#6b7280)}
.il-hint{color:var(--dsw-alias-state-warn-primary,#d97706);font-size:11.5px}
.il-empty{padding:28px 16px;text-align:center;color:var(--dsw-alias-label-secondary,#6b7280)}
.il-cli{display:block;margin-top:4px;padding:5px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-3,#f0f1f4);
  color:var(--dsw-alias-label-secondary,#6b7280);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:11px;white-space:pre-wrap;word-break:break-all}

/* ---- 地区档案 ---- */
.il-env{flex:1 1 auto;min-height:0;overflow:auto;padding:10px 14px 48px;display:flex;flex-direction:column;gap:10px;
  overscroll-behavior:contain}
.il-panel{background:var(--dsw-alias-bg-layer-2,#fff);border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);border-radius:10px;padding:10px 12px}
.il-rtabs{display:flex;gap:6px;flex-wrap:wrap}
.il-rtab{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;cursor:pointer;
  border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);background:var(--dsw-alias-bg-layer-2,#fff);color:inherit;font:inherit}
.il-rtab.on{border-color:var(--dsw-alias-state-business-primary,#6366f1);color:var(--dsw-alias-state-business-primary,#6366f1);
  background:var(--dsw-alias-interactive-bg-active,#eef0ff);font-weight:600}
.il-rhead{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap}
.il-rtitle{font-size:14px;font-weight:650}
.il-desc{white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-primary,#1f2328)}
.il-kv{display:flex;gap:6px;align-items:flex-start;margin-top:4px}
.il-kv .k{color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;flex:0 0 44px;padding-top:1px}
.il-tblwrap{border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);border-radius:8px;overflow:auto;background:var(--dsw-alias-bg-layer-2,#fff);
  max-height:calc(var(--il-fill,100vh) - 330px);overscroll-behavior:contain}
table.il-tbl{width:100%;border-collapse:collapse;font-size:12px;table-layout:fixed}
.il-tbl th{position:sticky;top:0;z-index:1;text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary,#6b7280);
  background:var(--dsw-alias-bg-layer-2,#fff);padding:6px 8px;border-bottom:1px solid var(--dsw-alias-separator-primary,#e3e5ea);white-space:nowrap}
.il-tbl td{padding:6px 8px;border-bottom:1px solid var(--dsw-alias-separator-primary,#e3e5ea);vertical-align:top;word-break:break-word}
.il-tbl tr:last-child td{border-bottom:0}
.il-tbl tr.hostrow:hover td{background:var(--dsw-alias-bg-layer-1,#f6f7f9)}
.il-hname{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.il-note{color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;max-width:300px;word-break:break-word}
.il-port{display:inline-block;margin:0 3px 3px 0;padding:0 5px;border-radius:4px;font-size:10.5px;line-height:16px;
  background:var(--dsw-alias-bg-layer-3,#f0f1f4);color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.il-pw{display:inline-flex;align-items:center;gap:4px}
.il-pw code{font-size:11px;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-3,#f0f1f4);word-break:break-all}
.il-form{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;padding:10px 4px 4px}
.il-field{display:flex;flex-direction:column;gap:3px;min-width:0}
.il-field.wide{grid-column:1/-1}
.il-flabel{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}
.il-form .il-in,.il-form .il-sel{width:100%;box-sizing:border-box}
.il-form-actions{grid-column:1/-1;display:flex;gap:6px;justify-content:flex-end;align-items:center;flex-wrap:wrap}

/* ---- 滚动条：显式画出（macOS overlay 滚动条平时不可见，看起来像"没装"） ---- */
.il-scroll,.il-detail,.il-env,.il-tblwrap,.il-ev pre{scrollbar-width:thin;scrollbar-color:#c3c7d1 transparent}
.il-scroll::-webkit-scrollbar,.il-detail::-webkit-scrollbar,.il-env::-webkit-scrollbar,
.il-tblwrap::-webkit-scrollbar,.il-ev pre::-webkit-scrollbar{width:10px;height:10px}
.il-scroll::-webkit-scrollbar-track,.il-detail::-webkit-scrollbar-track,.il-env::-webkit-scrollbar-track,
.il-tblwrap::-webkit-scrollbar-track,.il-ev pre::-webkit-scrollbar-track{background:transparent}
.il-scroll::-webkit-scrollbar-thumb,.il-detail::-webkit-scrollbar-thumb,.il-env::-webkit-scrollbar-thumb,
.il-tblwrap::-webkit-scrollbar-thumb,.il-ev pre::-webkit-scrollbar-thumb{background:#c3c7d1;border-radius:6px;border:2px solid transparent;background-clip:content-box}
.il-scroll::-webkit-scrollbar-thumb:hover,.il-detail::-webkit-scrollbar-thumb:hover,.il-env::-webkit-scrollbar-thumb:hover,
.il-tblwrap::-webkit-scrollbar-thumb:hover,.il-ev pre::-webkit-scrollbar-thumb:hover{background:#a7adba;background-clip:content-box;border:2px solid transparent}
.il-scroll,.il-detail{overscroll-behavior:contain}

/* ---- 可拖拽：分栏分隔条 / 表格列宽 ---- */
.il-split{flex:0 0 6px;cursor:col-resize;position:relative;z-index:2}
.il-split::after{content:"";position:absolute;left:2px;top:0;bottom:0;width:2px;border-radius:1px;background:transparent}
.il-split:hover::after{background:var(--dsw-alias-state-business-primary,#6366f1);opacity:.45}
.il-colrz{position:absolute;top:0;right:0;width:8px;height:100%;cursor:col-resize;user-select:none}
.il-colrz::after{content:"";position:absolute;top:22%;bottom:22%;right:3px;width:2px;border-radius:1px;background:transparent}
.il-tbl th:hover .il-colrz::after{background:var(--dsw-alias-state-business-primary,#6366f1);opacity:.4}
body.il-dragging,body.il-dragging *{cursor:col-resize !important;user-select:none !important}

/* ---- 浮层 / 提示 ---- */
.il-toast{position:absolute;left:50%;transform:translateX(-50%);bottom:14px;max-width:min(720px,86%);
  padding:7px 12px;border-radius:8px;background:#1f2328;color:#fff;font-size:12px;box-shadow:0 6px 20px rgba(0,0,0,.22);z-index:20}
.il-err{flex:0 0 auto;margin:8px 14px 0;padding:7px 10px;border-radius:8px;font-size:12px;
  background:#fde2e2;color:#b42318;border:1px solid #f6c9c9}
.il-modal{position:absolute;inset:0;background:rgba(0,0,0,.28);display:flex;align-items:flex-start;justify-content:center;
  padding-top:64px;z-index:30}
.il-dlg{background:var(--dsw-alias-bg-layer-2,#fff);border-radius:12px;padding:14px;width:min(560px,90%);
  box-shadow:0 10px 36px rgba(0,0,0,.24);display:flex;flex-direction:column;gap:8px}
.il-dlg h4{margin:0;font-size:13px}
.il-dlg textarea{width:100%;min-height:90px;box-sizing:border-box;border-radius:7px;border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);
  padding:7px;font:inherit;background:transparent;color:inherit}
.il-view{position:absolute;inset:0;background:rgba(15,17,22,.45);display:flex;align-items:center;justify-content:center;z-index:34;padding:28px}
.il-vdlg{width:min(980px,94%);max-height:88vh;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-2,#fff);
  border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.28);overflow:hidden}
.il-vhead{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:10px 14px;
  border-bottom:1px solid var(--dsw-alias-separator-primary,#e3e5ea);background:var(--dsw-alias-bg-layer-1,#f6f7f9)}
.il-vbody{flex:1 1 auto;min-height:0;overflow:auto;padding:14px 18px;background:var(--dsw-alias-bg-layer-2,#fff)}
.il-vbody>pre{white-space:pre-wrap;word-break:break-word;font-size:12px;background:#1e1f24;color:#e6e6e6;border-radius:8px;padding:12px;margin:0}
.il-md p{margin:.45em 0;line-height:1.65;font-size:13px}
.il-md h1,.il-md h2,.il-md h3,.il-md h4{margin:.7em 0 .35em;line-height:1.4}
.il-md h1{font-size:18px}.il-md h2{font-size:16px}.il-md h3{font-size:14.5px}.il-md h4{font-size:13.5px}
.il-md code{background:rgba(99,102,241,.08);border-radius:4px;padding:1px 5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.il-md pre.il-mdcode{margin:.5em 0}
.il-md ul,.il-md ol{margin:.4em 0 .4em 1.4em;padding:0}
.il-md li{margin:.2em 0;line-height:1.6}
.il-md blockquote{margin:.5em 0;padding:4px 12px;border-left:3px solid var(--dsw-alias-brand-primary,#6366f1);
  color:var(--dsw-alias-text-secondary,#555);background:rgba(99,102,241,.04)}
.il-md hr{border:none;border-top:1px solid var(--dsw-alias-separator-primary,#e3e5ea);margin:.8em 0}
.il-mdtbl{border-collapse:collapse;margin:.5em 0;font-size:12px;max-width:100%}
.il-mdtbl th,.il-mdtbl td{border:1px solid var(--dsw-alias-separator-primary,#e3e5ea);padding:4px 9px;text-align:left;vertical-align:top}
.il-mdtbl th{background:var(--dsw-alias-bg-layer-1,#f6f7f9)}
.il-vimg{display:flex;justify-content:center}
.il-vimg img{max-width:100%;max-height:70vh;border-radius:8px;border:1px solid var(--dsw-alias-separator-primary,#e3e5ea)}
`;

  // ---------------------------------------------------------------- api
  async function post(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body || {}),
      cache: "no-store",
      credentials: "same-origin",
    });
    const text = await res.text();
    let j = null;
    try { j = text ? JSON.parse(text) : null; } catch { throw new Error(`HTTP ${res.status}：响应不是 JSON（${text.slice(0, 80)}）`); }
    if (!j) throw new Error(`HTTP ${res.status}`);
    if (!j.ok) throw new Error((j.error && j.error.message) || `HTTP ${res.status}`);
    return j.value;
  }

  const api = {
    dump: (sessionId) => post("api/incident-ledger/dump", { sessionId }),
    exec: (args, stdin, sessionId) => post("api/incident-ledger/exec", { sessionId, args, stdin }),
    secret: (region, host) => post("api/incident-ledger/env-secret", { region, host }),
    fs: (path, reveal) => post("api/incident-ledger/fs", { path, reveal }),
    readFile: (path) => post("api/incident-ledger/file-read", { path }),
    version: (force) => post("api/incident-ledger/version", { force: force !== false }),
    openUrl: (url) => post("api/incident-ledger/open-url", { url }),
  };

  // ---------------------------------------------------------------- helpers
  const L = (labels, k) => (labels && labels[k]) || k;
  const msg = (e) => String((e && e.message) || e || "");
  const short = (iso) => (iso ? String(iso).slice(5, 16).replace("T", " ") : "");
  const ymd = (iso) => (iso ? String(iso).slice(0, 10) : "");
  const daysSince = (iso) => {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? Math.max(0, Math.floor((Date.now() - t) / 864e5)) : null;
  };
  const regionLabel = (dump, code) => (dump && dump.regions && dump.regions[code]) || REGION_NAME[code] || code;
  const openActions = (c) => (c.actions || []).filter((a) => a.status !== "done" && a.status !== "dropped");

  /** dump 里的 subjects 是对象 {model:[], task_id:[], account_id:[]}（旧数据可能是数组），统一成一行文本。 */
  const subjectText = (s) => {
    if (!s) return "";
    if (Array.isArray(s)) return s.join(", ");
    const out = [];
    (s.model || []).forEach((m) => out.push(String(m)));
    (s.task_id || []).forEach((t) => out.push("task " + t));
    (s.account_id || []).forEach((a) => out.push("account " + a));
    return out.join(", ");
  };

  /** 解析主机明文凭据（含主机密码与端口密码映射）：兼容宿主返回结构化字段或纯 CLI 文本两种实现。 */
  function parseSecrets(v) {
    const out = { password: "", ports: {} };
    if (!v) return out;
    if (typeof v.password === "string") out.password = v.password;
    if (v.host && typeof v.host.password === "string") out.password = v.host.password;
    if (typeof v.stdout === "string") {
      for (const ln of v.stdout.split("\n")) {
        if (!out.password && ln.includes("账号:") && ln.includes(" / ")) {
          out.password = ln.slice(ln.lastIndexOf(" / ") + 3).trim();
        }
        const pm = ln.match(/^\s*-\s*(\d+)\/(\w+)\s+([^(\n]*?)(?:\(([^)]*)\))?\s*$/);
        if (pm && pm[4] && pm[4].includes("/")) {
          const seg = pm[4].split("·")[0].trim();
          const slash = seg.indexOf("/");
          if (slash >= 0) out.ports[pm[1]] = seg.slice(slash + 1).trim();
        }
      }
    }
    return out;
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch { /* fall through */ }
    return false;
  }

  // ---------------------------------------------------------------- data hooks
  /** 面板是否可见：ctx.layout.panelInfo（keyed main 槽在切换时通常直接卸载，这里再兜一层）。 */
  function usePanelActive(ctx) {
    const info = (() => { try { return ctx.get("layout")?.panelInfo || null; } catch { return null; } })();
    const read = useCallback(() => {
      try { return info && info.getSnapshot ? info.getSnapshot().activePanelId === PANEL_ID : true; } catch { return true; }
    }, [info]);
    const [active, setActive] = useState(read);
    useEffect(() => {
      if (!info || !info.subscribe) return undefined;
      const sync = () => setActive(read());
      const off = info.subscribe(sync);
      sync();
      return typeof off === "function" ? off : undefined;
    }, [info, read]);
    return { active, pollable: !!(info && info.subscribe) };
  }

  function useLedger(active, pollable) {
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const seq = useRef(0);
    const inflight = useRef(false);
    const reload = useCallback(async (force) => {
      if (inflight.current && !force) return;
      inflight.current = true;
      const my = ++seq.current;
      try {
        const v = await api.dump();
        if (my === seq.current) { setData(v); setError(null); }
      } catch (e) {
        if (my === seq.current) setError(msg(e));
      } finally {
        if (my === seq.current) inflight.current = false;
      }
    }, []);
    useEffect(() => {
      if (pollable && !active) return undefined; // 不可见且能探测 → 完全停轮询
      reload();
      const t = setInterval(reload, pollable && active ? POLL_MS : POLL_MS_FALLBACK);
      return () => clearInterval(t);
    }, [active, pollable, reload]);
    return { data, error, reload };
  }

  // 把 .il-root 钉成有限高度。main 槽容器不保证给确定高度：height:100% 失效时整页被
  // 内容撑高、外层裁剪，内层 overflow:auto 拿不到约束 → 永远不出滚动条。
  // 做法：向上找第一个有实际高度的祖先，钉成像素高；同时把值写进 --il-fill 供
  // 表格 max-height 使用。祖先本身是 auto 高（跟着内容长）时会被窗口高钳住。
  function useFillHeight(ref) {
    useEffect(() => {
      const el = ref.current;
      if (!el || typeof ResizeObserver === "undefined") return undefined;
      const apply = () => {
        let px = 0, p = el.parentElement;
        while (p && p !== document.documentElement) {
          const r = p.getBoundingClientRect();
          if (r.height > 60) { px = r.height; break; }
          p = p.parentElement;
        }
        if (!px || px > window.innerHeight + 2) px = window.innerHeight;
        px = Math.round(px);
        el.style.height = px + "px";
        el.style.setProperty("--il-fill", px + "px");
      };
      apply();
      const ro = new ResizeObserver(apply);
      if (el.parentElement) ro.observe(el.parentElement);
      window.addEventListener("resize", apply);
      return () => { ro.disconnect(); window.removeEventListener("resize", apply); };
    }, [ref]);
  }

  // 通用横向拖拽：mousedown 起步（min..max 夹住），mousemove 实时回调宽度，mouseup 收尾落盘
  function startColDrag(e, startW, onMove, onEnd, min, max) {
    e.preventDefault();
    e.stopPropagation();
    const sx = e.clientX;
    const move = (ev) => onMove(Math.min(max, Math.max(min, startW + (ev.clientX - sx))));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("il-dragging");
      if (onEnd) onEnd();
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    document.body.classList.add("il-dragging");
  }

  // ---------------------------------------------------------------- small bits
  function Btn({ children, onClick, pri, danger, disabled, title, sm }) {
    return h("button", {
      type: "button",
      className: "il-btn" + (pri ? " pri" : "") + (danger ? " danger" : "") + (sm ? " sm" : ""),
      title: title || undefined,
      disabled: !!disabled,
      onClick: disabled ? undefined : onClick,
    }, children);
  }

  function Tag({ cls, children, title }) {
    return h("span", { className: "il-tag " + (cls || ""), title: title || undefined }, children);
  }

  function Seg({ value, options, onChange }) {
    return h("div", { className: "il-seg" }, options.map(([k, label]) =>
      h("button", { key: k, type: "button", className: value === k ? "on" : "", onClick: () => onChange(k) }, label)));
  }

  function Field({ label, children, wide }) {
    return h("label", { className: "il-field" + (wide ? " wide" : "") },
      h("span", { className: "il-flabel" }, label), children);
  }

  function Prompt({ title, hint, initial, okText, allowEmpty, extra, onOk, onCancel }) {
    const [v, setV] = useState(initial || "");
    return h("div", { className: "il-modal", onClick: onCancel },
      h("div", {
        className: "il-dlg",
        onClick: (e) => e.stopPropagation(),
        onKeyDown: (e) => { if (e.key === "Escape") onCancel(); },
      },
        h("h4", null, title),
        hint ? h("div", { className: "il-muted" }, hint) : null,
        extra || null,
        h("textarea", { value: v, autoFocus: true, placeholder: "查到哪了 + 下一步做什么…", onChange: (e) => setV(e.target.value) }),
        h("div", { className: "il-row", style: { justifyContent: "flex-end" } },
          h(Btn, { onClick: onCancel }, "取消"),
          h(Btn, { pri: true, disabled: !allowEmpty && !v.trim(), onClick: () => onOk(v.trim()) }, okText || "确定"))));
  }

  // ---------------------------------------------------------------- 案件：卡片
  function CaseCard({ c, labels, dumped, boundCount, selected, onOpen }) {
    return h("div", { className: "il-card" + (selected ? " on" : ""), onClick: () => onOpen(c.id) },
      h("div", { className: "il-metarow" },
        h(Tag, { cls: c.severity }, c.severity),
        h("span", { className: "il-mono" }, c.id),
        h("span", null, regionLabel(dumped, c.region)),
        boundCount ? h(Tag, { cls: "pri" }, `已绑定 ${boundCount}`) : null,
        c.is_open && c.stale_days >= 7 ? h(Tag, { cls: "bad" }, `停滞 ${c.stale_days} 天`) : null),
      h("div", { className: "t" }, c.title),
      h("div", { className: "il-metarow" },
        h(Tag, null, L(labels, c.investigation)),
        h(Tag, { cls: c.resolution === "mitigated" ? "warn" : (c.resolution === "verified" || TERMINAL.has(c.resolution)) ? "ok" : "" },
          L(labels, c.resolution)),
        c.open_actions ? h("span", null, `未完成 ${c.open_actions}`) : null,
        h("span", null, "更新 " + short(c.updated_at))));
  }

  // ---------------------------------------------------------------- 案件：详情
  // ---- 台账内文件查看器：md 渲染 / 图片预览 / 文本；二进制提示用系统应用打开 ----
  const escHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  function mdInline(s) {
    const codes = [];
    const masked = String(s).replace(/`([^`]+)`/g, (_, c) => {
      codes.push("<code>" + c + "</code>");
      return "\u0000C" + (codes.length - 1) + "\u0000";
    });
    return masked
      .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
      .replace(/~~([^~]+)~~/g, "<s>$1</s>")
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, txt, href) =>
        /^(https?:|mailto:)/i.test(href) ? `<a href="${href}" target="_blank" rel="noreferrer">${txt}</a>` : m)
      .replace(/\u0000C(\d+)\u0000/g, (_, i) => codes[Number(i)] || "");
  }
  function mdToHtml(src) {
    const lines = escHtml(String(src == null ? "" : src)).split("\n");
    const out = [];
    let code = null, list = null, listBuf = [], table = null, para = [];
    const endPara = () => { if (para.length) { out.push("<p>" + para.map(mdInline).join("<br>") + "</p>"); para = []; } };
    const endList = () => { if (list) { out.push("<" + list + ">" + listBuf.join("") + "</" + list + ">"); list = null; listBuf = []; } };
    const endTable = () => { if (table) {
      out.push("<table class='il-mdtbl'>" + table.map((row, ri) => "<tr>" + row.map((c) => (ri === 0 ? "<th>" : "<td>") + mdInline(c) + (ri === 0 ? "</th>" : "</td>")).join("") + "</tr>").join("") + "</table>");
      table = null; } };
    const endAll = () => { endPara(); endList(); endTable(); };
    for (const ln of lines) {
      if (/^```/.test(ln)) {
        if (code === null) { endAll(); code = []; }
        else { out.push("<pre class='il-mdcode'>" + code.join("\n") + "</pre>"); code = null; }
        continue;
      }
      if (code !== null) { code.push(ln); continue; }
      const t = ln.trim();
      if (/^\|.*\|$/.test(t)) {
        endPara(); endList();
        const cells = t.slice(1, -1).split("|").map((c) => c.trim());
        if (cells.every((c) => /^[-: ]*$/.test(c))) continue; // 分隔行
        (table = table || []).push(cells);
        continue;
      }
      if (/^#{1,6} /.test(t)) { endAll(); const lv = t.match(/^#+/)[0].length; out.push("<h" + lv + ">" + mdInline(t.slice(lv + 1)) + "</h" + lv + ">"); continue; }
      if (/^(-{3,}|\*{3,})$/.test(t)) { endAll(); out.push("<hr>"); continue; }
      if (/^&gt; /.test(t)) { endAll(); out.push("<blockquote>" + mdInline(t.slice(5)) + "</blockquote>"); continue; }
      if (/^[-*] /.test(t)) { endPara(); endTable(); if (list !== "ul") endList(); list = "ul"; listBuf.push("<li>" + mdInline(t.slice(2)) + "</li>"); continue; }
      if (/^\d+\. /.test(t)) { endPara(); endTable(); if (list !== "ol") endList(); list = "ol"; listBuf.push("<li>" + mdInline(t.replace(/^\d+\. /, "")) + "</li>"); continue; }
      if (!t) { endAll(); continue; }
      endList(); endTable();
      para.push(t);
    }
    if (code !== null) out.push("<pre class='il-mdcode'>" + code.join("\n") + "</pre>");
    endAll();
    return out.join("\n");
  }

  function FileViewer({ path, title, onClose, actions }) {
    const [st, setSt] = useState({ loading: true });
    useEffect(() => {
      const onKey = (e) => { if (e.key === "Escape") onClose(); };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [onClose]);
    useEffect(() => {
      let live = true;
      setSt({ loading: true });
      api.readFile(path)
        .then((v) => { if (live) setSt(v || { error: "读取失败：响应为空" }); }) // post() 已解包，直接就是 {kind,text|dataUrl,...}
        .catch((e) => { if (live) setSt({ error: String((e && e.message) || e) }); });
      return () => { live = false; };
    }, [path]);
    const isMd = /\.(md|markdown)$/i.test(path);
    const body = st.loading
      ? h("div", { className: "il-muted", style: { padding: 20 } }, "读取中…")
      : st.error ? h("div", { className: "il-err", style: { margin: 0 } }, st.error)
      : st.kind === "image" ? (st.tooBig
        ? h("div", { className: "il-muted", style: { padding: 20 } }, "图片过大（" + fmtSize(st.size) + "），请用「打开」在系统查看器中查看。")
        : h("div", { className: "il-vimg" }, h("img", { src: st.dataUrl, alt: baseName(path) })))
      : st.kind === "binary" ? h("div", { className: "il-muted", style: { padding: 20 } },
        "二进制文件（" + fmtSize(st.size) + "），台账内不预览，请用「打开」交给系统应用处理。")
      : isMd
        ? h("div", { className: "il-md", dangerouslySetInnerHTML: { __html: mdToHtml(st.text || "") } })
        : h("pre", null, (st.text || "") + (st.truncated ? "\n\n…（文件超过 2MB，此处已截断；完整内容请点「打开」查看）" : ""));
    return h("div", { className: "il-view", onClick: onClose },
      h("div", { className: "il-vdlg", onClick: (e) => e.stopPropagation(), onKeyDown: (e) => { if (e.key === "Escape") onClose(); } },
        h("div", { className: "il-vhead" },
          h("span", { style: { fontWeight: 700, fontSize: 13, flex: "0 0 auto" } }, title || baseName(path)),
          h("span", { className: "il-mono il-muted", style: { flex: "1 1 60px", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, path),
          st.size ? h("span", { className: "il-muted", style: { flex: "0 0 auto" } }, fmtSize(st.size)) : null,
          h(Btn, { sm: true, onClick: () => actions.openPath(path) }, "打开"),
          h(Btn, { sm: true, onClick: () => actions.revealPath(path) }, "Finder"),
          h(Btn, { sm: true, onClick: onClose }, "关闭")),
        h("div", { className: "il-vbody" }, body)));
  }

  function CaseDetail({ c, labels, dumped, boundSessions, sessionLabel, actions }) {
    const [newAct, setNewAct] = useState("");
    const [docPath, setDocPath] = useState("");
    const [docTitle, setDocTitle] = useState("");
    const [docKind, setDocKind] = useState("doc");
    const [viewing, setViewing] = useState(null); // {path,title} → FileViewer 浮层
    const view = (p, t) => { if (p) setViewing({ path: p, title: t }); };
    const openAct = openActions(c);
    const ev = c.evidence || [];
    const subj = subjectText(c.subjects);
    const closedByActions = (v) => TERMINAL.has(v) && openAct.length > 0;
    // dump 里的 c.docs 已归一化（含旧 deliverables 转成的 legacy 项）；老 dump 兜底转一次。
    const docs = (c.docs && c.docs.length) ? c.docs
      : (c.deliverables || []).map((p) => ({ path: typeof p === "string" ? p : p.path, kind: "legacy", exists: null }));
    // 证据附件 e.file 是相对案件目录 evidence/ 的文件名，用 report_path 反推案件目录拼绝对路径。
    const caseDir = c.report_path ? String(c.report_path).replace(/\/report\.md$/, "") : null;
    const evPath = (e) => (e.file && caseDir ? caseDir + "/evidence/" + e.file : null);

    const setStatus = (field, value) => {
      if (field === "resolution" && closedByActions(value)) return;
      actions.status(c.id, field, value);
    };
    const addAction = () => {
      const t = newAct.trim();
      if (!t) return;
      actions.addAction(c.id, t);
      setNewAct("");
    };

    return h("div", null,
      h("div", { className: "il-metarow" },
        h("span", { className: "il-mono" }, c.id),
        h("span", null, "·"),
        h("span", null, regionLabel(dumped, c.region)),
        h("span", null, "·"),
        h("span", null, c.category || "未分类"),
        subj ? h("span", null, "· " + subj) : null),
      h("div", { style: { fontWeight: 700, fontSize: 15, lineHeight: 1.35, margin: "3px 0 6px" } }, c.title),

      h("div", { className: "il-row" },
        h(Tag, { cls: c.severity }, c.severity),
        h("select", {
          className: "il-sel", value: c.investigation, title: "排查状态",
          onChange: (e) => setStatus("investigation", e.target.value),
        }, INV.map((k) => h("option", { key: k, value: k }, "排查：" + L(labels, k)))),
        h("select", {
          className: "il-sel", value: c.resolution, title: "处置状态",
          onChange: (e) => setStatus("resolution", e.target.value),
        }, RES.map((k) => h("option", { key: k, value: k, disabled: closedByActions(k) }, "处置：" + L(labels, k)))),
        c.is_open && c.stale_days >= 7 ? h(Tag, { cls: "bad" }, `停滞 ${c.stale_days} 天`) : null),

      openAct.length
        ? h("div", { className: "il-hint", style: { marginTop: 4 } },
          `还有 ${openAct.length} 个未完成项，关闭/不修复前需先处理（终态选项已禁用）`)
        : null,

      // ---- 会话绑定 ----
      h("div", { className: "il-sec" }, "会话绑定"),
      h("div", { className: "il-box", style: { whiteSpace: "normal" } },
        h("div", { className: "il-row", style: { marginBottom: boundSessions.length ? 6 : 0 } },
          h(Tag, { cls: boundSessions.length ? "pri" : "" }, `已绑定 ${boundSessions.length} 个会话`),
          h("span", { className: "il-grow" }),
          h(Btn, { sm: true, onClick: () => actions.continueInNew(c) }, "在新会话继续"),
          h(Btn, { sm: true, disabled: !boundSessions.length, onClick: () => actions.openBound(c, boundSessions) },
            boundSessions.length ? "打开已绑定会话" : "在新会话打开"),
          h(Btn, { sm: true, disabled: !boundSessions.length, onClick: () => actions.checkpoint(c, boundSessions) }, "留检查点"),
          h(Btn, { sm: true, disabled: !boundSessions.length, onClick: () => actions.unbind(c, boundSessions) }, "解绑")),
        boundSessions.map((sid) => h("div", { key: sid, className: "il-metarow", style: { padding: "2px 0" } },
          h("span", { className: "il-mono" }, sid.slice(-12)),
          h("span", null, sessionLabel(sid)))),
        h("div", { className: "il-muted", style: { marginTop: 4 } },
          "「在新会话继续」= 新建会话 → 绑定本案 → 打开会话并预填开场提示。"),
        h("code", { className: "il-cli" }, "ledger.py switch " + c.id + " --no-checkpoint --session <新会话 id>")),

      // ---- 报告 ----
      h("div", { className: "il-sec" }, "报告"),
      h("div", { className: "il-row" },
        h(Btn, { sm: true, pri: true, disabled: !c.report_path, title: "在台账内直接查看报告", onClick: () => view(c.report_path, "报告 · " + c.id) }, "查看"),
        h(Btn, { sm: true, onClick: () => actions.copyReport(c) }, "复制报告路径"),
        h(Btn, { sm: true, onClick: () => actions.regenReport(c) }, "重新生成报告"),
        h(Btn, { sm: true, disabled: !c.report_path, title: "在访达中显示报告文件",
          onClick: () => actions.revealPath(c.report_path) }, "Finder"),
        h("span", { className: "il-mono il-muted" }, c.report_path || "（尚未生成）")),

      c.checkpoint ? [h("div", { className: "il-sec", key: "cp-s" }, `检查点（${short(c.checkpoint.at)}）`),
        h("div", { className: "il-box", key: "cp-b" }, c.checkpoint.text)] : null,
      c.symptom ? [h("div", { className: "il-sec", key: "s-s" }, "现象"),
        h("div", { className: "il-box", key: "s-b" }, c.symptom)] : null,
      (c.root_cause || c.conclusion) ? [h("div", { className: "il-sec", key: "r-s" }, "根因 / 结论"),
        h("div", { className: "il-box", key: "r-b" }, [c.root_cause, c.conclusion].filter(Boolean).join("\n\n"))] : null,

      h("div", { className: "il-sec" }, `未完成项（${openAct.length} / 共 ${(c.actions || []).length}）`),
      h("div", { className: "il-box", style: { whiteSpace: "normal" } },
        (c.actions || []).map((a) => h("div", {
          key: a.id,
          className: "il-act" + (a.status === "done" || a.status === "dropped" ? " done" : ""),
        },
          h("input", {
            type: "checkbox", checked: a.status === "done",
            onChange: () => actions.setAction(c.id, a.id, ACT_NEXT[a.status] || "done"),
          }),
          h("div", { style: { flex: 1, minWidth: 0 } },
            h("div", { className: "tt" }, `${a.id} ${a.title}`),
            h("div", { className: "il-muted" },
              L(labels, a.status),
              a.owner ? " · " + a.owner : "",
              a.done_at ? " · 完成 " + short(a.done_at) : "")),
          a.status !== "done" && a.status !== "dropped"
            ? h(Btn, { sm: true, onClick: () => actions.setAction(c.id, a.id, "dropped") }, "放弃")
            : null)),
        h("div", { className: "il-row", style: { marginTop: 6 } },
          h("input", {
            className: "il-in", style: { flex: 1 }, placeholder: "新增未完成项…", value: newAct,
            onChange: (e) => setNewAct(e.target.value),
            onKeyDown: (e) => { if (e.key === "Enter") addAction(); },
          }),
          h(Btn, { sm: true, disabled: !newAct.trim(), onClick: addAction }, "添加"))),

      (c.findings || []).length ? [h("div", { className: "il-sec", key: "f-s" }, `发现（${c.findings.length}）`),
        h("div", { className: "il-box", key: "f-b" }, c.findings.map((f) => `· ${f.text}`).join("\n"))] : null,

      ev.length ? [h("div", { className: "il-sec", key: "e-s" }, `证据（${ev.length}）`),
        h("div", { key: "e-b" }, ev.map((e, i) => h("details", { key: i, className: "il-ev il-box" },
          h("summary", null, `E${String(i + 1).padStart(2, "0")} · ${short(e.at)} · ${String(e.text || "").split("\n")[0].slice(0, 90)}`),
          e.source ? h("div", { className: "il-muted" }, "来源：" + e.source) : null,
          e.file ? h("div", { className: "il-row", style: { margin: "4px 0", flexWrap: "wrap" } },
            h(Btn, { sm: true, onClick: () => view(evPath(e), "附件 · " + e.file) }, "查看"),
            h(Btn, { sm: true, onClick: () => actions.openPath(evPath(e)) }, "打开附件"),
            h(Btn, { sm: true, onClick: () => actions.revealPath(evPath(e)) }, "Finder"),
            h("span", { className: "il-mono il-muted" }, "evidence/" + e.file)) : null,
          h("pre", null, e.text || ""))))] : null,

      (c.rejected || []).length ? [h("div", { className: "il-sec", key: "x-s" }, "已排除假设"),
        h("div", { className: "il-box", key: "x-b" },
          c.rejected.map((r) => `✗ ${r.text}${r.reason ? "（" + r.reason + "）" : ""}`).join("\n"))] : null,

      // ---- 文档（可挂多份；打开 / Finder 定位 / 移除记录） ----
      h("div", { className: "il-sec" }, `文档（${docs.length}）`),
      h("div", { className: "il-box", style: { whiteSpace: "normal" } },
        docs.length ? docs.map((d, i) => h("div", { key: d.path || i, className: "il-row", style: { flexWrap: "wrap", padding: "3px 0", borderBottom: i < docs.length - 1 ? "1px dashed var(--dsw-alias-separator-primary,#e3e5ea)" : "none" } },
          h(Tag, { cls: "muted", title: d.kind }, DOC_KIND_LABEL[d.kind] || d.kind || "其他"),
          h("span", { className: "il-mono", style: { wordBreak: "break-all", flex: "1 1 260px", minWidth: 0 } },
            d.title ? d.title + " · " : "", baseName(d.path),
            h("span", { className: "il-muted" }, " — " + d.path)),
          d.exists === false ? h(Tag, { cls: "bad", title: "文件当前不在磁盘上" }, "缺失") : null,
          typeof d.size === "number" ? h("span", { className: "il-muted" }, fmtSize(d.size)) : null,
          d.mtime ? h("span", { className: "il-muted" }, fmtStamp(d.mtime * 1000)) : null,
          h(Btn, { sm: true, disabled: d.exists === false, title: "在台账内查看（md/文本/图片可直接预览）", onClick: () => view(d.path, (DOC_KIND_LABEL[d.kind] || "文档") + " · " + (d.title || baseName(d.path))) }, "查看"),
          h(Btn, { sm: true, disabled: d.exists === false, title: "用系统默认应用打开", onClick: () => actions.openPath(d.path) }, "打开"),
          h(Btn, { sm: true, disabled: d.exists === false, title: "在 Finder 中显示", onClick: () => actions.revealPath(d.path) }, "Finder"),
          h(Btn, { sm: true, danger: true, title: "仅移出台账记录，不删除文件", onClick: () => actions.docRm(c, d) }, "移除")))
          : h("div", { className: "il-muted" }, "还没有挂文档。可挂报告、截图、SQL 导出、抓包等任意本机文件。"),
        h("div", { className: "il-row", style: { marginTop: 8, flexWrap: "wrap" } },
          h("select", { className: "il-sel", value: docKind, onChange: (e) => setDocKind(e.target.value), title: "文档类别" },
            Object.keys(DOC_KIND_ADD).map((k) => h("option", { key: k, value: k }, DOC_KIND_ADD[k]))),
          h("input", { className: "il-in", style: { flex: "2 1 240px", minWidth: 0 }, placeholder: "路径（绝对路径，如 ~/Desktop/…）", value: docPath,
            onChange: (e) => setDocPath(e.target.value),
            onDragOver: (e) => e.preventDefault(),
            onDrop: (e) => { e.preventDefault(); const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f && f.path) setDocPath(f.path); } }),
          h("input", { className: "il-in", style: { flex: "1 1 140px", minWidth: 0 }, placeholder: "标题（可选）", value: docTitle,
            onChange: (e) => setDocTitle(e.target.value),
            onKeyDown: (e) => { if (e.key === "Enter" && docPath.trim()) { actions.docAdd(c, docPath, docTitle, docKind); setDocPath(""); setDocTitle(""); } } }),
          h(Btn, { sm: true, pri: true, disabled: !docPath.trim(), onClick: () => { actions.docAdd(c, docPath, docTitle, docKind); setDocPath(""); setDocTitle(""); } }, "挂文档")),
        h("div", { className: "il-muted", style: { marginTop: 4 } }, "macOS 上从访达把文件拖进「路径」框可自动填路径。"),
        h("code", { className: "il-cli" }, "ledger.py doc add <ID> --path <文件> [--title] [--kind report|evidence|screenshot|sql|doc|other] / doc rm --path")),

      h("div", { className: "il-sec" }, "时间线"),
      h("div", null, (c.timeline || []).slice().reverse().slice(0, 60).map((t, i) =>
        h("div", { key: i, className: "il-tl" }, `${short(t.at)} · ${t.text || t.type}`))),

      viewing ? h(FileViewer, { key: viewing.path, path: viewing.path, title: viewing.title,
        onClose: () => setViewing(null), actions }) : null,
    );
  }

  // ---------------------------------------------------------------- 案件视图
  function CasesView({ dump, run, say, ctx }) {
    const labels = dump.labels || {};
    const cases = dump.cases || [];
    const [sel, setSel] = useState(null);
    const [mode, setMode] = useState("list");
    const [f, setF] = useState({ region: "", sev: "", inv: "", res: "", kw: "", openOnly: true, stale: false, quick: "" });
    const [dialog, setDialog] = useState(null);

    const bindings = dump.bindings || {};
    const byCase = useMemo(() => {
      const m = {};
      Object.keys(bindings).forEach((sid) => {
        const id = bindings[sid];
        (m[id] = m[id] || []).push(sid);
      });
      return m;
    }, [bindings]);

    const sessionLabel = useCallback((sid) => {
      try {
        const s = ctx.get("sessions")?.list?.getSnapshot()?.byId?.[sid];
        if (!s) return "";
        return s.title || s.name || (s.cwd ? String(s.cwd).split("/").pop() : "") || "";
      } catch { return ""; }
    }, [ctx]);

    const stats = useMemo(() => {
      const t = Date.now() - WEEK;
      const open = cases.filter((c) => c.is_open);
      return {
        open: open.length,
        opened7: cases.filter((c) => Date.parse(c.opened_at) >= t).length,
        closed7: cases.filter((c) => c.closed_at && Date.parse(c.closed_at) >= t).length,
        stale: open.filter((c) => c.stale_days >= 7).length,
      };
    }, [cases]);

    const shown = useMemo(() => {
      const kw = f.kw.trim().toLowerCase();
      const t = Date.now() - WEEK;
      return cases.filter((c) =>
        (!f.openOnly || c.is_open)
        && (!f.region || c.region === f.region)
        && (!f.sev || c.severity === f.sev)
        && (!f.inv || c.investigation === f.inv)
        && (!f.res || c.resolution === f.res)
        && (!f.stale || (c.is_open && c.stale_days >= 7))
        && (!f.quick || (f.quick === "opened7"
          ? Date.parse(c.opened_at) >= t
          : c.closed_at && Date.parse(c.closed_at) >= t))
        && (!kw || JSON.stringify(c).toLowerCase().includes(kw)))
        .sort((a, b) => (a.severity || "").localeCompare(b.severity || "")
          || String(b.updated_at).localeCompare(String(a.updated_at)));
    }, [cases, f]);

    const selCase = sel ? cases.find((c) => c.id === sel) : null;

    // ------- 动作 -------
    const actions = {
      status: (id, field, value) => run(["status", "--id", id, `--${field}`, value], { ok: "状态已更新" }),
      setAction: (id, aid, status) => run(["action", "set", "--id", id, "--aid", aid, "--status", status], { ok: "遗留项已更新" }),
      addAction: (id, title) => run(["action", "add", "--id", id, "--title", title], { ok: "已新增遗留项" }),
      regenReport: (c) => run(["report", c.id], { ok: "报告已重新生成" }),
      copyReport: async (c) => {
        if (!c.report_path) return say("还没有报告，先点「重新生成报告」");
        const ok = await copyText(c.report_path);
        say(ok ? "报告路径已复制：" + c.report_path : "复制失败，路径：" + c.report_path);
      },
      openPath: async (p) => {
        if (!p) return say("路径为空");
        try { await api.fs(p, false); say("已用系统应用打开：" + p); }
        catch (e) { say("打开失败：" + msg(e)); }
      },
      revealPath: async (p) => {
        if (!p) return say("路径为空");
        try { await api.fs(p, true); say("已在 Finder 中显示：" + p); }
        catch (e) { say("定位失败：" + msg(e)); }
      },
      docAdd: (c, path, title, kind) => {
        const p = String(path || "").trim();
        if (!p) return say("请填文档路径（绝对路径，可拖入文件获得）");
        const args = ["doc", "add", c.id, "--path", p, "--kind", kind || "other"];
        if (title && title.trim()) args.push("--title", title.trim());
        return run(args, { ok: "已挂文档：" + p });
      },
      docRm: (c, d) => run(["doc", "rm", c.id, "--path", d.path], { ok: "已移除文档记录（文件本身未删除）" }),
      checkpoint: (c, sessions) => setDialog({ kind: "checkpoint", caseId: c.id, sessions }),
      unbind: (c, sessions) => setDialog({ kind: "unbind", caseId: c.id, sessions }),
      continueInNew: async (c) => {
        let sessions = null, nav = null;
        try { sessions = ctx.get("sessions"); nav = ctx.get("uiWorkspace"); } catch { /* ignore */ }
        if (!sessions || !nav) return say("当前宿主不支持新建会话，可直接在对话框里新建会话后让我 switch");
        let newId = null;
        try { newId = await sessions.create({}); }
        catch (e1) { try { newId = await sessions.create(); } catch (e2) { return say("新建会话失败：" + msg(e2 || e1)); } }
        if (!newId) return say("新建会话失败：未拿到会话 id");
        const r = await run(["switch", c.id, "--no-checkpoint", "--session", newId], {});
        if (!r || r.exitCode !== 0) return say(`已新建会话 ${String(newId).slice(-8)}，但绑定 ${c.id} 失败；可手动执行 switch`);
        try { nav.openSession(newId); } catch (e) { say("会话已绑定，但打开失败：" + msg(e)); }
        try { ctx.layout.selectPanel(null); } catch { /* 老宿主可能没有 layout */ }
        const text = `继续排查台账案件 ${c.id}「${c.title}」。请先加载 maas-incident-ledger 与 maas-log-investigation 技能，`
          + `用 incident_ledger 工具执行 ["show","${c.id}"] 回顾证据、结论、检查点与遗留项，然后按检查点的下一步继续。`;
        let tries = 0;
        const fill = () => {
          try {
            const actx = sessions.scope(newId);
            const conv = ctx.get("conversation");
            if (actx && conv) {
              conv.input.for(actx).setDraft(text);
              say(`已在新会话绑定 ${c.id}，开场提示已填入输入框`);
              return;
            }
          } catch { /* 会话尚未就绪，重试 */ }
          if (++tries < 20) setTimeout(fill, 250);
          else say(`已在新会话绑定 ${c.id}（未能自动填入提示）`);
        };
        setTimeout(fill, 300);
      },
      openBound: (c, sessions) => {
        try {
          const nav = ctx.get("uiWorkspace");
          if (!nav) return say("当前宿主不支持打开会话");
          const sid = sessions[0];
          nav.openSession(sid);
          try { ctx.layout.selectPanel(null); } catch { /* ignore */ }
          say("已打开会话 " + String(sid).slice(-12) + (sessionLabel(sid) ? "（" + sessionLabel(sid) + "）" : ""));
        } catch (e) { say("打开会话失败：" + msg(e)); }
      },
    };

    const quick = (kind) => {
      if (kind === "open") setF({ ...f, openOnly: true, stale: false, quick: "" });
      else if (kind === "opened7") setF({ ...f, openOnly: false, stale: false, quick: f.quick === "opened7" ? "" : "opened7" });
      else if (kind === "closed7") setF({ ...f, openOnly: false, stale: false, quick: f.quick === "closed7" ? "" : "closed7" });
      else if (kind === "stale") setF({ ...f, openOnly: true, stale: !f.stale, quick: "" });
      setSel(null);
    };

    // 首次拿到数据时自动选中最上面一条，右侧不留空白（之后保持用户的选择）
    const autoPicked = useRef(false);
    useEffect(() => {
      if (autoPicked.current || !shown.length) return;
      autoPicked.current = true;
      setSel(shown[0].id);
    }, [shown]);

    // 外部刷新（顶部「刷新」）时，重选同一条案件不会崩；数据没了就回列表
    useEffect(() => { if (sel && !cases.some((c) => c.id === sel)) setSel(null); }, [cases, sel]);

    const sideWide = mode === "board" && !selCase;
    // 左右分栏宽度：拖中间缝调整，localStorage 记忆
    const [sideW, setSideW] = useState(() => {
      const v = parseInt(store.getItem("il.sideW"), 10);
      return Number.isFinite(v) && v >= 290 && v <= 1200 ? v : 372;
    });
    const sideWRef = useRef(sideW);
    sideWRef.current = sideW;
    const onSplitDown = (e) => startColDrag(e, sideW, setSideW,
      () => store.setItem("il.sideW", String(sideWRef.current)), 290, Math.round(window.innerWidth * 0.72));

    const side = h("div", {
      className: "il-side" + (sideWide ? " wide" : ""),
      style: sideWide ? undefined : { flex: "0 0 " + sideW + "px" },
    },
      h("div", { className: "il-side-top" },
        h("div", { className: "il-stats" },
          h("button", { type: "button", className: "il-stat" + (f.openOnly && !f.stale && !f.quick ? " on" : ""), onClick: () => quick("open") },
            h("b", null, stats.open), h("span", null, "未结")),
          h("button", { type: "button", className: "il-stat" + (f.quick === "opened7" ? " on" : ""), onClick: () => quick("opened7") },
            h("b", null, stats.opened7), h("span", null, "近7天新开")),
          h("button", { type: "button", className: "il-stat" + (f.quick === "closed7" ? " on" : ""), onClick: () => quick("closed7") },
            h("b", null, stats.closed7), h("span", null, "近7天关闭")),
          h("button", { type: "button", className: "il-stat warn" + (f.stale ? " on" : ""), onClick: () => quick("stale") },
            h("b", null, stats.stale), h("span", null, "停滞≥7天"))),
        h("div", { className: "il-row" },
          h(Seg, { value: mode, options: [["list", "列表"], ["board", "看板"]], onChange: setMode }),
          h("span", { className: "il-muted" }, `${shown.length} / ${cases.length}`),
          h("span", { className: "il-grow" }),
          h(Btn, { sm: true, onClick: () => setF({ region: "", sev: "", inv: "", res: "", kw: "", openOnly: true, stale: false, quick: "" }) }, "重置")),
        h("div", { className: "il-row" },
          h("select", { className: "il-sel", value: f.region, onChange: (e) => setF({ ...f, region: e.target.value }) },
            h("option", { value: "" }, "全部地区"),
            Object.keys(dump.regions || REGION_NAME).map((k) => h("option", { key: k, value: k }, regionLabel(dump, k)))),
          h("select", { className: "il-sel", value: f.sev, onChange: (e) => setF({ ...f, sev: e.target.value }) },
            h("option", { value: "" }, "严重度"), ["S1", "S2", "S3"].map((k) => h("option", { key: k, value: k }, k))),
          h("label", { className: "il-chk" },
            h("input", { type: "checkbox", checked: f.openOnly, onChange: (e) => setF({ ...f, openOnly: e.target.checked }) }), "只看未结")),
        h("div", { className: "il-row" },
          h("select", { className: "il-sel", value: f.inv, onChange: (e) => setF({ ...f, inv: e.target.value }) },
            h("option", { value: "" }, "排查状态"), INV.map((k) => h("option", { key: k, value: k }, L(labels, k)))),
          h("select", { className: "il-sel", value: f.res, onChange: (e) => setF({ ...f, res: e.target.value }) },
            h("option", { value: "" }, "处置状态"), RES.map((k) => h("option", { key: k, value: k }, L(labels, k))))),
        h("input", {
          className: "il-in", placeholder: "关键词 / taskId / 报错片段", value: f.kw,
          onChange: (e) => setF({ ...f, kw: e.target.value }),
        })),
      h("div", { className: "il-scroll" },
        mode === "board"
          ? h("div", { className: "il-kan" }, [
            ["排查中", (c) => c.investigation === "new" || c.investigation === "investigating"],
            ["根因已明", (c) => (c.investigation === "root_caused" || c.investigation === "inconclusive")
              && (c.resolution === "unresolved" || c.resolution === "fix_planned")],
            ["临时止血", (c) => c.resolution === "mitigated"],
            ["已修复待收尾", (c) => c.resolution === "fix_applied" || c.resolution === "verified"],
            ["已结", (c) => TERMINAL.has(c.resolution)],
          ].map(([title, pred]) => {
            const items = shown.filter(pred);
            return h("div", { key: title, className: "il-kcol" },
              h("h4", null, `${title}（${items.length}）`),
              items.map((c) => h(CaseCard, {
                key: c.id, c, labels, dumped: dump, selected: c.id === sel,
                boundCount: (byCase[c.id] || []).length, onOpen: setSel,
              })));
          }))
          : shown.length
            ? shown.map((c) => h(CaseCard, {
              key: c.id, c, labels, dumped: dump, selected: c.id === sel,
              boundCount: (byCase[c.id] || []).length, onOpen: setSel,
            }))
            : h("div", { className: "il-empty" }, "没有符合条件的案件")),
    );

    const detail = h("div", { className: "il-detail" },
      selCase
        ? h(CaseDetail, {
          c: selCase, labels, dumped: dump, boundSessions: byCase[selCase.id] || [],
          sessionLabel, actions,
        })
        : h("div", { className: "il-empty" }, mode === "board" ? "点左侧看板卡片查看详情" : "← 选择左侧案件查看详情"));

    let modal = null;
    if (dialog) {
      const many = dialog.sessions.length > 1;
      const sid = dialog.pick || dialog.sessions[0]; // 默认取第一个绑定会话
      modal = h(Prompt, {
        title: dialog.kind === "checkpoint"
          ? `给 ${dialog.caseId} 留检查点`
          : `解绑 ${dialog.caseId} 前留检查点（可留空）`,
        hint: dialog.kind === "checkpoint"
          ? "写到哪个会话：" + String(sid).slice(-12) + "。内容写清楚：查到哪了 + 下一步。"
          : "留空则直接解绑（--no-checkpoint）。",
        okText: dialog.kind === "checkpoint" ? "保存检查点" : "留检查点并解绑",
        allowEmpty: dialog.kind !== "checkpoint",
        extra: many
          ? h("div", { className: "il-row" }, h("span", { className: "il-muted" }, "目标会话"),
            h("select", {
              className: "il-sel", value: sid,
              onChange: (e) => setDialog({ ...dialog, pick: e.target.value }),
            }, dialog.sessions.map((s) => h("option", { key: s, value: s }, s.slice(-12) + (sessionLabel(s) ? " · " + sessionLabel(s) : "")))))
          : null,
        onCancel: () => setDialog(null),
        onOk: async (text) => {
          const d = { ...dialog };
          setDialog(null);
          const use = d.pick || d.sessions[0];
          if (text) {
            const r = await run(["log", "checkpoint", text, "--id", d.caseId], {});
            if (!r || r.exitCode !== 0) return;
          }
          if (d.kind === "unbind") {
            await run(["switch", "--no-checkpoint", "--session", use], { ok: "已解绑 " + String(use).slice(-12) });
          } else {
            say("检查点已保存");
          }
        },
      });
    }

    return h("div", { style: { display: "flex", flex: "1 1 auto", minHeight: 0, minWidth: 0 } },
      side,
      !sideWide ? h("div", { className: "il-split", onMouseDown: onSplitDown, title: "拖动调整左右宽度" }) : null,
      detail, modal);
  }

  // ---------------------------------------------------------------- 地区档案
  function HostForm({ region, host, isNew, run, say, onClose }) {
    const [v, setV] = useState(() => ({
      name: host?.name || "",
      id: host?.id || "",
      roles: (host?.roles || []).join(","),
      public_ip: host?.public_ip || "",
      private_ip: host?.private_ip || "",
      user: host?.user || "",
      password: "",
      sudo: !!host?.sudo,
      via: host?.via || "",
      note: host?.note || "",
    }));
    const set = (k) => (e) => setV({ ...v, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });

    const save = async () => {
      if (!v.name.trim()) return say("主机名必填");
      // envreg 只在主机有账号时才在 env show --secrets 里输出密码，缺账号等于存了个取不回来的密码。
      if (v.password && !v.user.trim()) return say("填了密码就要填账号：env show --secrets 仅在主机有账号时输出密码");
      const args = isNew ? ["env", "host", "add", region] : ["env", "host", "set", region, host.id];
      args.push("--name", v.name.trim());
      if (isNew && v.id.trim()) args.push("--id", v.id.trim());
      args.push("--role", v.roles.trim());
      args.push("--public-ip", v.public_ip.trim());
      args.push("--private-ip", v.private_ip.trim());
      args.push("--user", v.user.trim());
      if (v.via.trim()) args.push("--via", v.via.trim());
      args.push("--sudo", v.sudo ? "yes" : "no");
      args.push("--note", v.note.trim());
      let stdin;
      if (v.password) { args.push("--password-stdin"); stdin = v.password; }
      const r = await run(args, { stdin, ok: isNew ? "主机已新增" : "主机已更新" });
      if (r && r.exitCode === 0) onClose();
    };

    return h("div", { className: "il-form" },
      h(Field, { label: "主机名 *" }, h("input", { className: "il-in", value: v.name, onChange: set("name"), placeholder: "MaaS-Online-backend-04" })),
      h(Field, { label: isNew ? "主机 id（留空自动生成）" : "主机 id（不可改）" },
        h("input", { className: "il-in", value: isNew ? v.id : host.id, disabled: !isNew, onChange: set("id"), placeholder: "backend-04" })),
      h(Field, { label: "角色（逗号分隔）" },
        h("input", { className: "il-in", value: v.roles, onChange: set("roles"), placeholder: "backend,admin" })),
      h(Field, { label: "公网 IP" }, h("input", { className: "il-in", value: v.public_ip, onChange: set("public_ip") })),
      h(Field, { label: "私网 IP" }, h("input", { className: "il-in", value: v.private_ip, onChange: set("private_ip") })),
      h(Field, { label: "账号" }, h("input", { className: "il-in", value: v.user, onChange: set("user"), placeholder: "root" })),
      h(Field, { label: isNew ? "密码（走 stdin）" : "密码（留空=不改）" },
        h("input", { className: "il-in", type: "password", value: v.password, onChange: set("password"), autoComplete: "new-password", placeholder: "••••••" })),
      h(Field, { label: "跳板机 / via" }, h("input", { className: "il-in", value: v.via, onChange: set("via"), placeholder: "jump" })),
      h(Field, { label: "sudo" }, h("label", { className: "il-chk", style: { height: 25 } },
        h("input", { type: "checkbox", checked: v.sudo, onChange: set("sudo") }), "免密/可 sudo")),
      h(Field, { label: "备注", wide: true }, h("input", { className: "il-in", value: v.note, onChange: set("note") })),
      h("div", { className: "il-form-actions" },
        h("span", { className: "il-muted", style: { marginRight: "auto" } },
          "保存 = 逐条 exec；密码用 --password-stdin 走管道，不进 argv"),
        h(Btn, { onClick: onClose }, "取消"),
        h(Btn, { pri: true, onClick: save }, isNew ? "新增主机" : "保存修改")));
  }

  function PortsEditor({ region, host, run, say }) {
    const ports = host.ports || [];
    const [p, setP] = useState({ port: "", service: "", user: "", password: "", note: "" });
    const add = async () => {
      const port = parseInt(p.port, 10);
      if (!port || port <= 0 || port > 65535) return say("端口需为 1–65535 的整数");
      const args = ["env", "port", "set", region, host.id, String(port)];
      if (p.service.trim()) args.push("--service", p.service.trim());
      if (p.user.trim()) args.push("--user", p.user.trim());
      if (p.note.trim()) args.push("--note", p.note.trim());
      let stdin;
      if (p.password) { args.push("--password-stdin"); stdin = p.password; }
      const r = await run(args, { stdin, ok: `端口 ${port} 已登记` });
      if (r && r.exitCode === 0) setP({ port: "", service: "", user: "", password: "", note: "" });
    };
    return h("div", { style: { gridColumn: "1/-1" } },
      h("div", { className: "il-flabel", style: { margin: "4px 0" } }, `开放端口（${ports.length}）`),
      h("div", { style: { marginBottom: 4 } },
        ports.length
          ? ports.map((x) => h("span", { key: x.port + (x.proto || "tcp"), className: "il-port", title: x.note || x.user || "" },
            `${x.port} ${x.service || ""}`,
            h("button", {
              type: "button", title: "删除该端口",
              style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", padding: "0 0 0 4px" },
              onClick: () => run(["env", "port", "rm", region, host.id, String(x.port)], { ok: `端口 ${x.port} 已删除` }),
            }, "×")))
          : h("span", { className: "il-muted" }, "（无）")),
      h("div", { className: "il-row" },
        h("input", { className: "il-in", style: { width: 78 }, placeholder: "端口", value: p.port, onChange: (e) => setP({ ...p, port: e.target.value }) }),
        h("input", { className: "il-in", style: { flex: 1, minWidth: 120 }, placeholder: "用途，如 maas-service java-apps", value: p.service, onChange: (e) => setP({ ...p, service: e.target.value }) }),
        h("input", { className: "il-in", style: { width: 92 }, placeholder: "账号", value: p.user, onChange: (e) => setP({ ...p, user: e.target.value }) }),
        h("input", { className: "il-in", style: { width: 110 }, type: "password", placeholder: "密码（可空）", value: p.password, onChange: (e) => setP({ ...p, password: e.target.value }) }),
        h(Btn, { sm: true, onClick: add }, "添加端口")),
      h("code", { className: "il-cli" }, `ledger.py env port set ${region} ${host.id} <PORT> --service "<用途>" [--user U --password-stdin]`));
  }

  function EnvView({ dump, run, say, refreshKey }) {
    const env = dump.env || { regions: {} };
    const regions = env.regions || {};
    const staleDays = dump.env_stale_days || 30;
    const codes = Object.keys(regions);
    const [picked, setPicked] = useState(null);
    const [secrets, setSecrets] = useState({});
    const [editId, setEditId] = useState(null);
    const [adding, setAdding] = useState(false);
    const [regionEdit, setRegionEdit] = useState(null);
    // 主机表列宽：拖表头右缘调整，localStorage 记忆
    const [colW, setColW] = useState(() => {
      try {
        const v = JSON.parse(store.getItem("il.hostColW") || "null");
        if (Array.isArray(v) && v.length === HOST_COL_DEF.length && v.every((n) => Number.isFinite(n) && n >= 44)) return v;
      } catch (e) { /* 忽略坏数据，回默认 */ }
      return HOST_COL_DEF;
    });
    const colWRef = useRef(colW);
    colWRef.current = colW;
    const onColDown = (e, i) => startColDrag(e, colW[i],
      (w) => setColW(colW.map((x, j) => (j === i ? w : x))),
      () => store.setItem("il.hostColW", JSON.stringify(colWRef.current)), 44, 640);

    const code = picked && regions[picked] ? picked
      : (codes.find((k) => (regions[k].hosts || []).length) || codes[0] || null);
    const region = code ? regions[code] : null;
    const hosts = (region && region.hosts) || [];

    // 明文密码只在显式请求后短暂存在：手动刷新 / 切地区 / 切主机 都清掉
    useEffect(() => { setSecrets({}); }, [refreshKey, code]);

    const reveal = async (hostId) => {
      const key = code + "/" + hostId;
      if (secrets[key] !== undefined) { setSecrets((s) => { const n = { ...s }; delete n[key]; return n; }); return; }
      try {
        const v = await api.secret(code, hostId);
        const parsed = parseSecrets(v);
        setSecrets((s) => ({ ...s, [key]: { password: parsed.password || "（空）", ports: parsed.ports } }));
      } catch (e) { say("取密码失败：" + msg(e)); }
    };

    const verifyRegion = () => run(["env", "verify", code], { ok: `已标记 ${code} 全地区已核实` });
    const verifyHost = (hostId) => run(["env", "verify", code, "--host", hostId], { ok: `已标记 ${hostId} 已核实` });
    const rmHost = (host) => {
      const ok = typeof window !== "undefined" && window.confirm
        ? window.confirm(`删除主机 ${code}/${host.id}（${host.name || ""}）？此操作不可撤销。`) : false;
      if (ok) run(["env", "host", "rm", code, host.id], { ok: `已删除 ${host.id}` });
    };

    if (!codes.length) {
      return h("div", { className: "il-env" },
        h("div", { className: "il-panel" },
          h("div", { className: "il-empty" }, "还没有地区档案。用 CLI 建一个地区，再回来刷新："),
          h("code", { className: "il-cli" }, 'ledger.py env region add HK --name 港区 --description "MaaS 港区生产"'),
          h("code", { className: "il-cli" }, "ledger.py env host add HK --name <主机名> --public-ip <IP> --user root --password-stdin")));
    }

    const vLabel = (() => {
      const d = region.verified_days;
      if (d === null || d === undefined) return { text: "未核实", cls: "bad" };
      if (d >= staleDays) return { text: `${d} 天前核实`, cls: "bad" };
      if (d === 0) return { text: "今天核实", cls: "ok" };
      return { text: `${d} 天前核实`, cls: "ok" };
    })();

    const head = h("div", { className: "il-panel" },
      h("div", { className: "il-rtabs" }, codes.map((k) => {
        const r = regions[k];
        const d = r.verified_days;
        const warn = d === null || d === undefined || d >= staleDays;
        return h("button", {
          key: k, type: "button", className: "il-rtab" + (k === code ? " on" : ""),
          onClick: () => { setPicked(k); setEditId(null); setAdding(false); setRegionEdit(null); },
        }, r.name || k,
          h("span", { className: "il-muted" }, `${(r.hosts || []).length} 台`),
          h(Tag, { cls: warn ? "bad" : "ok" }, d === null || d === undefined ? "未核实" : `${d}天`));
      })),
      h("div", { style: { height: 10 } }),
      regionEdit
        ? h("div", { className: "il-form" },
          h(Field, { label: "地区名称" }, h("input", {
            className: "il-in", value: regionEdit.name,
            onChange: (e) => setRegionEdit({ ...regionEdit, name: e.target.value }),
          })),
          h(Field, { label: "说明 / description", wide: true }, h("textarea", {
            className: "il-in", rows: 2, value: regionEdit.description,
            onChange: (e) => setRegionEdit({ ...regionEdit, description: e.target.value }),
          })),
          h(Field, { label: "访问方式 / access", wide: true }, h("textarea", {
            className: "il-in", rows: 2, value: regionEdit.access,
            onChange: (e) => setRegionEdit({ ...regionEdit, access: e.target.value }),
          })),
          h(Field, { label: "注意事项 / notes", wide: true }, h("textarea", {
            className: "il-in", rows: 2, value: regionEdit.notes,
            onChange: (e) => setRegionEdit({ ...regionEdit, notes: e.target.value }),
          })),
          h("div", { className: "il-form-actions" },
            h(Btn, { onClick: () => setRegionEdit(null) }, "取消"),
            h(Btn, {
              pri: true,
              onClick: async () => {
                const r = await run(["env", "region", "set", code,
                  "--name", regionEdit.name.trim(),
                  "--description", regionEdit.description.trim(),
                  "--access", regionEdit.access.trim(),
                  "--notes", regionEdit.notes.trim()], { ok: "地区档案已更新" });
                if (r && r.exitCode === 0) setRegionEdit(null);
              },
            }, "保存地区信息")))
        : h("div", null,
          h("div", { className: "il-rhead" },
            h("div", { className: "il-rtitle" }, `${code} · ${region.name || code}`),
            h(Tag, { cls: vLabel.cls }, vLabel.text),
            h("span", { className: "il-muted" }, `${hosts.length} 台`),
            h("span", { className: "il-grow" }),
            h(Btn, {
              sm: true, onClick: () => setRegionEdit({
                name: region.name || "", description: region.description || "",
                access: region.access || "", notes: region.notes || "",
              }),
            }, "编辑地区信息"),
            h(Btn, { sm: true, onClick: verifyRegion }, "标记整个地区已核实")),
          region.description ? h("div", { className: "il-kv" }, h("span", { className: "k" }, "说明"), h("div", { className: "il-desc" }, region.description)) : null,
          region.access ? h("div", { className: "il-kv" }, h("span", { className: "k" }, "访问"), h("div", { className: "il-desc" }, region.access)) : null,
          region.notes ? h("div", { className: "il-kv" }, h("span", { className: "k" }, "注意"), h("div", { className: "il-desc" }, region.notes)) : null,
          (region.checks || []).length
            ? h("div", { className: "il-kv" }, h("span", { className: "k" }, "核对"), h("div", null,
              region.checks.map((c, i) => h("div", { key: i, className: "il-muted" }, "• " + c))))
            : null,
          h("div", { className: "il-muted", style: { marginTop: 6 } },
            "核实时间：" + (region.verified_at ? String(region.verified_at).replace("T", " ").slice(0, 16) : "未核实")
            + (region.updated_at ? " · 档案更新：" + String(region.updated_at).replace("T", " ").slice(0, 16) : "")),
          h("code", { className: "il-cli" },
            `ledger.py env verify ${code}` + "   # 整区标记已核实（--host <id> 只标一台）")));

    const rows = [];
    if (adding) {
      rows.push(h("tr", { key: "__add" },
        h("td", { colSpan: 9 },
          h(HostForm, {
            region: code, host: null, isNew: true, run, say,
            onClose: () => setAdding(false),
          }))));
    }
    hosts.forEach((host) => {
      const key = code + "/" + host.id;
      const revealed = secrets[key];
      const vd = daysSince(host.verified_at);
      const hostWarn = host.verified_at ? (vd !== null && vd >= staleDays) : true;
      rows.push(h("tr", { key: host.id, className: "hostrow" },
        h("td", null,
          h("div", { className: "il-hname" }, host.name || host.id),
          h("div", { className: "il-mono il-muted" }, host.id,
            host.via ? " · 经 " + host.via : "",
            host.sudo ? " · sudo" : ""),
          host.note ? h("div", { className: "il-note" }, host.note) : null),
        h("td", null, (host.roles || []).length
          ? host.roles.map((r) => h(Tag, { key: r, cls: "pri" }, r))
          : h("span", { className: "il-muted" }, "—")),
        h("td", { className: "il-mono" }, host.public_ip || "—"),
        h("td", { className: "il-mono" }, host.private_ip || "—"),
        h("td", null, host.user || "—"),
        h("td", null, h("span", { className: "il-pw" },
          revealed !== undefined
            ? h("code", null, typeof revealed === "object" ? revealed.password : revealed)
            : h("span", { className: "il-mono" }, "***"),
          h("button", {
            type: "button", title: revealed !== undefined ? "隐藏" : "显示明文（走 env-secret 路由）",
            style: { border: 0, background: "transparent", cursor: "pointer", padding: 0, fontSize: 12 },
            onClick: () => reveal(host.id),
          }, revealed !== undefined ? "🙈" : "👁"))),
        h("td", null, (host.ports || []).length
          ? host.ports.map((p) => {
            const portPw = revealed && typeof revealed === "object" && revealed.ports ? revealed.ports[String(p.port)] : null;
            return h("span", { key: p.port + (p.proto || "tcp"), className: "il-port", title: [p.user ? "账号: " + p.user : "", p.note || ""].filter(Boolean).join(" · ") },
              `${p.port} ${p.service || ""}` + (portPw ? ` [${p.user ? p.user + "/" : ""}${portPw}]` : ""));
          })
          : h("span", { className: "il-muted" }, "—")),
        h("td", null, host.verified_at
          ? h(Tag, { cls: hostWarn ? "warn" : "ok" }, `${vd === 0 ? "今天" : vd + " 天前"}核实`)
          : h(Tag, { cls: "bad" }, "未核实")),
        h("td", null, h("div", { className: "il-row", style: { gap: 4 } },
          h(Btn, { sm: true, onClick: () => setEditId(editId === host.id ? null : host.id) }, editId === host.id ? "收起" : "编辑"),
          h(Btn, { sm: true, onClick: () => verifyHost(host.id) }, "标记已核实"),
          h(Btn, { sm: true, danger: true, onClick: () => rmHost(host) }, "删除")))));
      if (editId === host.id) {
        rows.push(h("tr", { key: host.id + "__edit" },
          h("td", { colSpan: 9 },
            h(HostForm, {
              key: host.id, region: code, host, isNew: false, run, say,
              onClose: () => setEditId(null),
            }),
            h("div", { style: { padding: "0 4px 8px" } },
              h(PortsEditor, { region: code, host, run, say })))));
      }
    });

    const table = h("div", { className: "il-panel", style: { padding: 0, overflow: "hidden" } },
      h("div", { className: "il-row", style: { padding: "8px 10px" } },
        h("span", { style: { fontWeight: 600 } }, `主机（${hosts.length}）`),
        h("span", { className: "il-grow" }),
        h(Btn, { sm: true, pri: true, onClick: () => { setAdding(!adding); setEditId(null); } }, adding ? "收起新增" : "+ 新增主机")),
      h("div", { className: "il-tblwrap" },
        h("table", { className: "il-tbl" },
          h("colgroup", null, colW.map((w, i) => h("col", { key: i, style: { width: w + "px" } }))),
          h("thead", null, h("tr", null,
            HOST_COLS.map((t, i) => h("th", { key: t },
              t, h("span", {
                className: "il-colrz", title: "拖动调整列宽",
                onMouseDown: (e) => onColDown(e, i),
              }))))),
          h("tbody", null, rows.length ? rows : h("tr", null,
            h("td", { colSpan: HOST_COLS.length }, h("div", { className: "il-empty" }, "该地区还没有主机，点「+ 新增主机」")))))),
      h("div", { style: { padding: "6px 10px" } },
        h("code", { className: "il-cli" },
          `ledger.py env host add ${code} --name <主机名> --role <角色> --public-ip <IP> --user root --password-stdin\n`
          + `ledger.py env host set ${code} <主机 id> [--user U --note "…"]\n`
          + `ledger.py env show ${code} --host <主机 id> --secrets   # 仅 CLI 可见明文`)));

    return h("div", { className: "il-env" }, head, table);
  }

  // ---------------------------------------------------------------- 页面
  /** 升级横幅：只在检查到新版本时出现，纯展示 + 回调。 */
  function UpdateBanner({ upd, onCopy, onChangelog, onRepo, onLater }) {
    if (!upd || !upd.hasUpdate) return null;
    return h("div", { className: "il-upd" },
      h("span", null, "有新版本 ", h("b", null, "v" + upd.latest), `（当前 v${upd.current}）`),
      h("code", null, upd.updateCmd),
      upd.updateCmdGit ? h("code", { title: "npm 不通时用 git 源" }, upd.updateCmdGit) : null,
      h(Btn, { sm: true, onClick: onCopy }, "复制命令"),
      h(Btn, { sm: true, onClick: onChangelog }, "看更新日志"),
      h(Btn, { sm: true, onClick: onRepo }, "打开仓库"),
      h(Btn, { sm: true, onClick: onLater }, "稍后"),
      upd.sourceName ? h("span", { className: "il-muted" }, `· 源 ${upd.sourceName}`) : null,
      upd.desktopHint ? h("span", { className: "il-muted" }, upd.desktopHint) : null);
  }

  /** 版本徽标：点击即检查更新。数据没到 / 老宿主没有 plugin 块时不渲染。 */
  function VersionChip({ version, checking, onCheck }) {
    if (!version) return null;
    return h("button", {
      className: "il-ver", type: "button", onClick: onCheck,
      title: `当前 v${version}，点击检查更新` + (checking ? "（检查中…）" : ""),
    }, `v${version}`);
  }

  function Page({ ctx }) {
    const { active, pollable } = usePanelActive(ctx);
    const { data, error, reload } = useLedger(active, pollable);
    const [view, setView] = useState("cases");
    const [toast, setToast] = useState(null);
    const [upd, setUpd] = useState(null);          // 检查更新结果（有新版本时才留横幅）
    const [checking, setChecking] = useState(false);
    const [refreshKey, setRefreshKey] = useState(0);
    const toastTimer = useRef(null);
    const rootRef = useRef(null);
    useFillHeight(rootRef);

    const say = useCallback((m) => {
      if (!m) return;
      setToast(m);
      clearTimeout(toastTimer.current);
      toastTimer.current = setTimeout(() => setToast(null), 4200);
    }, []);
    useEffect(() => () => clearTimeout(toastTimer.current), []);

    // run(args, { stdin, ok })：执行一条 ledger.py 命令，失败弹 toast，成功可选提示，随后重新拉 dump
    const run = useCallback(async (args, opts) => {
      const { stdin, ok: okMsg } = opts || {};
      try {
        const r = await api.exec(args, stdin);
        if (!r) throw new Error("空响应");
        if (r.exitCode !== 0) {
          say((r.stderr || r.stdout || `失败（exit ${r.exitCode}）`).trim().slice(0, 400));
        } else if (okMsg) {
          say(okMsg);
        }
        await reload(true);
        return r;
      } catch (e) {
        say(msg(e));
        return null;
      }
    }, [reload, say]);

    const manualRefresh = () => { setRefreshKey((k) => k + 1); reload(true); };

    // 检查更新：只做告知，不自动改动 profile。联网失败只弹 toast，不影响台账使用。
    const checkUpdate = useCallback(async () => {
      if (checking) return;
      setChecking(true);
      try {
        const v = await api.version(true);
        if (!v) throw new Error("空响应");
        if (v.source === "error") { say("检查更新失败：" + (v.error || "未知原因")); return; }
        if (v.hasUpdate) {
          setUpd(v);
          say(`发现新版本 v${v.latest}（当前 v${v.current}）`);
        } else {
          setUpd(null);
          say(`已是最新版本 v${v.current}`);
        }
      } catch (e) {
        say("检查更新失败：" + msg(e));
      } finally {
        setChecking(false);
      }
    }, [checking, say]);

    return h("div", { className: "il-root", ref: rootRef },
      h("style", { "data-dsh-incident-ledger": "" }, CSS),
      h("div", { className: "il-top" },
        h("span", { className: "il-title" }, "排查台账"),
        h(VersionChip, {
          version: data && data.plugin ? data.plugin.version : null,
          checking, onCheck: checkUpdate,
        }),
        h(Seg, {
          value: view, options: [["cases", "案件"], ["env", "地区档案"]],
          onChange: (v) => setView(v),
        }),
        h("span", { className: "il-muted" },
          data ? `更新 ${short(data.generated_at)}` : "加载中…"),
        h("span", { className: "il-grow" }),
        data && data.cases ? h("span", { className: "il-muted" },
          `未结 ${data.cases.filter((c) => c.is_open).length} / 共 ${data.cases.length}`) : null,
        h(Btn, { sm: true, onClick: manualRefresh, title: "重新拉取台账" }, "刷新"),
        h(Btn, { sm: true, onClick: () => { try { ctx.layout.selectPanel(null); } catch (e) { say("无法返回对话：" + msg(e)); } } }, "返回对话")),

      error ? h("div", { className: "il-err" }, (data ? "刷新失败：" : "加载失败：") + error) : null,

      h(UpdateBanner, {
        upd,
        onCopy: async () => { say(await copyText(upd.updateCmd) ? "升级命令已复制" : "复制失败，请手动选中命令"); },
        onChangelog: () => { api.openUrl(upd.changelogUrl || upd.repo).catch((e) => say(msg(e))); },
        onRepo: () => { api.openUrl(upd.repo).catch((e) => say(msg(e))); },
        onLater: () => setUpd(null),
      }),

      h("div", { className: "il-body" },
        !data
          ? h("div", { className: "il-empty", style: { flex: 1 } }, error ? "把台账读出来失败，稍后重试" : "加载中…")
          : view === "cases"
            ? h(CasesView, { dump: data, run, say, ctx })
            : h(EnvView, { dump: data, run, say, refreshKey })),

      toast ? h("div", { className: "il-toast" }, toast) : null);
  }

  // 左侧导航图标：{ size, active }，currentColor，16–18px 下保持可辨认
  function LedgerIcon({ size }) {
    const s = typeof size === "number" ? size : 16;
    return h("svg", {
      width: s, height: s, viewBox: "0 0 24 24", fill: "none",
      stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round",
      "aria-hidden": "true", focusable: "false",
    },
      h("path", { d: "M5.5 4.5H17A2.5 2.5 0 0 1 19.5 7v12.5H8A2.5 2.5 0 0 1 5.5 17V4.5Z" }),
      h("path", { d: "M5.5 17A2.5 2.5 0 0 1 8 14.5h11.5" }),
      h("path", { d: "M9 8.5h6.5M9 11.5h4.5" }));
  }

  return {
    name: "dsh-incident-ledger",
    inject: ["slots", "layout"],
    apply(ctx) {
      // 1) 整页：keyed `main` 根槽（无 props、全局、不绑会话）
      ctx.slots.inject("main", () => ctx.slots.register(
        { name: "main", key: PANEL_ID },
        function IncidentLedgerPage() { return h(Page, { ctx }); },
      ));
      // 2) 左侧导航条目：同一个 PANEL_ID
      ctx.slots.inject("sidebar.panellist", () => ctx.slots.register(
        { name: "sidebar.panellist", id: PANEL_ID, order: 55, label: "排查台账" },
        LedgerIcon,
      ));
    },
  };
} });
