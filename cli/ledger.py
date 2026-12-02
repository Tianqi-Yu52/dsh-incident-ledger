#!/usr/bin/env python3
"""dsh-incident-ledger P0 CLI — 多地区生产排查台账（事件溯源，纯标准库）。

存储：$LEDGER_HOME（默认 ~/.dsh/storages/incident-ledger）
  cases/<ID>/events.jsonl   唯一事实源（append-only）
  cases/<ID>/case.json      由事件折叠出的快照
  cases/<ID>/report.md      自动生成，勿手改（手写放 notes.md）
  cases/<ID>/evidence/      大输出落文件（已脱敏）
  reports/INDEX.md          全局看板
  ledger.sqlite             查询索引（可 rebuild）
  current.json              当前绑定案件 + 每个会话的绑定
编号：<地区>-<YYYYMMDD>-<当日该地区序号两位>，如 HK-20261105-01
"""
import argparse, datetime as dt, fcntl, json, os, re, sqlite3, sys
from contextlib import contextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import envreg  # noqa: E402

HOME = Path(os.environ.get("LEDGER_HOME", Path.home() / ".dsh/storages/incident-ledger"))
CASES, REPORTS = HOME / "cases", HOME / "reports"
TZ = dt.timezone(dt.timedelta(hours=8))
ENGINE_VERSION = "0.3.0"   # 与 package.json / Git tag 保持一致（发版时一起改）
SCHEMA_VERSION = 1   # 事件流存储格式版本；改格式必须 +1 并写迁移说明

BASE_REGIONS = {"HK": "港区", "US": "美区", "SH": "上海", "BJ": "北京", "YX": "云袭", "MULTI": "多地区"}


def _regions():
    """内置地区 + 地区档案里登记的地区（档案名称优先）。"""
    out = dict(BASE_REGIONS)
    try:
        out.update(envreg.Registry(HOME).region_names())
    except Exception:
        pass
    return out


REGIONS = _regions()
SEVERITIES = ["S1", "S2", "S3"]
CATEGORIES = ["routing", "billing", "auth", "db", "perf", "deploy", "data", "upstream", "other"]
INVESTIGATION = ["new", "investigating", "root_caused", "inconclusive"]
RESOLUTION = ["unresolved", "fix_planned", "fix_applied", "verified", "closed",
              "mitigated", "wont_fix", "duplicate"]
TERMINAL = {"closed", "wont_fix", "duplicate"}
ACTION_STATUS = ["todo", "doing", "blocked", "done", "dropped"]
ACTION_DONE = {"done", "dropped"}
LOG_KINDS = ["evidence", "finding", "conclusion", "hypothesis", "rejected", "note", "checkpoint"]
LABEL = {
    "new": "新建", "investigating": "排查中", "root_caused": "根因已明", "inconclusive": "证据不足",
    "unresolved": "未处理", "fix_planned": "已定方案", "fix_applied": "已修复", "verified": "已验证",
    "closed": "关闭", "mitigated": "临时止血", "wont_fix": "不修复", "duplicate": "重复",
    "todo": "待办", "doing": "进行中", "blocked": "阻塞", "done": "完成", "dropped": "放弃",
}
STALE_DAYS = 7
INLINE_LIMIT = 4096

# ---------- 脱敏 ----------
REDACT = [
    (re.compile(r"(sshpass\s+-p\s*)('[^']*'|\"[^\"]*\"|\S+)"), r"\1'***'"),
    (re.compile(r"(PGPASSWORD=)('[^']*'|\"[^\"]*\"|\S+)"), r"\1***"),
    (re.compile(r"(redis-cli[^\n]*?\s-a\s+)('[^']*'|\"[^\"]*\"|\S+)"), r"\1'***'"),
    (re.compile(r"(\w+://[^:/\s@]+:)[^@\s]+@"), r"\1***@"),
    (re.compile(r"(?i)((?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*)('[^']*'|\"[^\"]*\"|[^\s,;]+)"), r"\1***"),
    (re.compile(r"\bak_[0-9a-f]{32}\b"), "ak_***"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"), "sk-***"),
    (re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._-]{16,}"), r"\1***"),
]


_SECRETS = None


def redact(text):
    global _SECRETS
    if not text:
        return text
    for pat, rep in REDACT:
        text = pat.sub(rep, text)
    if _SECRETS is None:
        try:
            _SECRETS = sorted(envreg.Registry(HOME).secrets(), key=len, reverse=True)
        except Exception:
            _SECRETS = []
    for sec in _SECRETS:  # 地区档案里登记过的密码，出现在证据里一律打码
        text = text.replace(sec, "***")
    return text


# ---------- 基础 ----------
def now():
    return dt.datetime.now(TZ).isoformat(timespec="seconds")


def norm_ts(s):
    """接受 'YYYY-MM-DD' / 'YYYY-MM-DD HH:MM[:SS]' / ISO，统一为 +08:00 ISO。"""
    if not s:
        return now()
    s = s.strip().replace("T", " ")
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return dt.datetime.strptime(s[:19] if len(s) > 10 else s, fmt).replace(tzinfo=TZ).isoformat(timespec="seconds")
        except ValueError:
            pass
    return dt.datetime.fromisoformat(s.replace(" ", "T")).astimezone(TZ).isoformat(timespec="seconds")


def parse_ts(s):
    return dt.datetime.fromisoformat(s)


def die(msg, code=2):
    print(f"错误：{msg}", file=sys.stderr)
    sys.exit(code)


@contextmanager
def locked():
    HOME.mkdir(parents=True, exist_ok=True)
    with open(HOME / ".lock", "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def case_dir(cid):
    return CASES / cid


SESSION_ENV = os.environ.get("LEDGER_SESSION") or None
ACTOR_ENV = os.environ.get("LEDGER_ACTOR") or "agent"


def session_case(session=None):
    """会话绑定优先，其次全局 current（CLI 兼容）。"""
    cur = load_current()
    session = session or SESSION_ENV
    if session:
        return cur.get("sessions", {}).get(session)
    return cur.get("current")


def resolve_id(cid):
    if not cid:
        cur = session_case()
        if not cur:
            die("未指定案件编号，且当前没有绑定案件（用 switch 绑定或显式传 ID）")
        return cur
    cid = cid.strip().upper()
    if not (case_dir(cid) / "events.jsonl").exists():
        die(f"案件不存在：{cid}")
    return cid


def append(cid, etype, data, at=None, actor=None):
    ev = {"v": SCHEMA_VERSION, "ts": norm_ts(at) if at else now(), "type": etype, "actor": actor or ACTOR_ENV, "data": data}
    d = case_dir(cid)
    d.mkdir(parents=True, exist_ok=True)
    with open(d / "events.jsonl", "a", encoding="utf-8") as fh:
        fh.write(json.dumps(ev, ensure_ascii=False) + "\n")
        fh.flush()
        os.fsync(fh.fileno())
    return ev


def event_schema_seen():
    """读出最近写入的事件流版本（只看最新 3 个案件的尾部，成本可忽略）。

    用于跨版本兼容自检：事件里 v 高于本引擎 SCHEMA_VERSION 时，说明数据比代码新。
    """
    top = 0
    try:
        dirs = sorted([p for p in CASES.iterdir() if p.is_dir()],
                      key=lambda p: p.stat().st_mtime, reverse=True)[:3]
    except OSError:
        return 0
    for d in dirs:
        try:
            with open(d / "events.jsonl", "rb") as fh:
                fh.seek(0, 2)
                size = fh.tell()
                fh.seek(max(0, size - 8192))
                lines = fh.read().decode("utf-8", "replace").strip().splitlines()
        except OSError:
            continue
        for line in reversed(lines):
            try:
                top = max(top, int(json.loads(line).get("v") or 0))
            except Exception:
                continue
            break
    return top


def schema_guard():
    """数据比代码新时给一条 stderr 警告（不阻断：老引擎仍尽量解析）。"""
    seen = event_schema_seen()
    if seen > SCHEMA_VERSION:
        print(f"⚠️ 台账数据 schema v{seen} 高于本引擎支持的 v{SCHEMA_VERSION}；"
              f"请升级 dsh-incident-ledger 后再写数据，避免丢字段", file=sys.stderr)


def read_events(cid):
    p = case_dir(cid) / "events.jsonl"
    with open(p, encoding="utf-8") as fh:
        return [json.loads(l) for l in fh if l.strip()]


# ---------- 折叠 ----------
def fold(events):
    c = {"actions": [], "evidence": [], "findings": [], "hypotheses": [], "rejected": [],
         "notes": [], "timeline": [], "links": [], "sessions": [], "checkpoint": None,
         "conclusion": "", "root_cause": "", "closed_at": None, "deliverables": [], "docs": []}
    for ev in events:
        t, d, ts = ev["type"], ev["data"], ev["ts"]
        c["updated_at"] = max(c.get("updated_at", ts), ts)
        if t == "case.opened":
            c.update({k: d[k] for k in d})
            c["opened_at"] = ts
            c.setdefault("investigation", "new")
            c.setdefault("resolution", "unresolved")
            c["timeline"].append({"at": ts, "type": "opened", "text": f"开案：{d.get('symptom') or d['title']}"})
        elif t == "case.updated":
            c.update(d)
        elif t == "status.changed":
            for axis in ("investigation", "resolution"):
                if d.get(axis):
                    old = c.get(axis)
                    c[axis] = d[axis]
                    c["timeline"].append({"at": ts, "type": "status",
                                          "text": f"{'排查' if axis == 'investigation' else '处置'}：{LABEL.get(old, old)} → {LABEL[d[axis]]}"
                                                  + (f"（{d['reason']}）" if d.get("reason") else "")})
            if d.get("root_cause"):
                c["root_cause"] = d["root_cause"]
            if c.get("resolution") in TERMINAL:
                c["closed_at"] = c["closed_at"] or ts
            else:
                c["closed_at"] = None
        elif t == "log.added":
            k = d["kind"]
            item = {"at": ts, **d}
            if k == "evidence":
                item["id"] = f"E{len(c['evidence']) + 1:02d}"
                c["evidence"].append(item)
            elif k in ("finding", "conclusion"):
                c["findings"].append(item)
                if k == "conclusion":
                    c["conclusion"] = d["text"]
            elif k == "hypothesis":
                c["hypotheses"].append(item)
            elif k == "rejected":
                c["rejected"].append(item)
            elif k == "checkpoint":
                c["checkpoint"] = {"text": d["text"], "at": ts}
            else:
                c["notes"].append(item)
            if k in ("conclusion", "rejected", "checkpoint", "finding"):
                c["timeline"].append({"at": ts, "type": k, "text": d["text"]})
        elif t == "timeline.added":
            c["timeline"].append({"at": ts, "type": "event", "text": d["text"]})
        elif t == "action.added":
            a = {"id": f"A{len(c['actions']) + 1}", "status": "todo", "owner": "我",
                 "created_at": ts, "done_at": None, **d}
            if a["status"] in ACTION_DONE:
                a["done_at"] = ts
            c["actions"].append(a)
        elif t == "action.updated":
            for a in c["actions"]:
                if a["id"] == d["id"]:
                    for k in ("status", "owner", "title", "note", "blocked_by", "due"):
                        if d.get(k) is not None:
                            a[k] = d[k]
                    if d.get("status"):
                        a["done_at"] = ts if d["status"] in ACTION_DONE else None
                        c["timeline"].append({"at": ts, "type": "action",
                                              "text": f"{a['id']} {a['title']} → {LABEL[d['status']]}"})
        elif t == "case.linked":
            c["links"].append({"to": d["to"], "rel": d["rel"], "at": ts})
        elif t == "session.attached":
            if d["session"] not in c["sessions"]:
                c["sessions"].append(d["session"])
        elif t == "deliverable.added":
            if d["path"] not in c["deliverables"]:
                c["deliverables"].append(d["path"])
        elif t == "doc.added":
            if d["path"] not in {x["path"] for x in c["docs"]}:
                c["docs"].append({"path": d["path"], "title": d.get("title", ""),
                                  "note": d.get("note", ""), "kind": d.get("kind", "other"), "at": ts})
        elif t == "doc.removed":
            rm_raw = d["path"]
            rm_exp = str(Path(rm_raw).expanduser())
            c["docs"] = [x for x in c["docs"] if x["path"] not in (rm_raw, rm_exp) and str(Path(x["path"]).expanduser()) != rm_exp]
            c["deliverables"] = [p for p in c["deliverables"]
                                 if (p.get("path") if isinstance(p, dict) else p) not in (rm_raw, rm_exp)
                                 and str(Path((p.get("path") if isinstance(p, dict) else p) or "").expanduser()) != rm_exp]
    c["timeline"].sort(key=lambda x: x["at"])
    c["open_actions"] = sum(1 for a in c["actions"] if a["status"] not in ACTION_DONE)
    c["is_open"] = c.get("resolution") not in TERMINAL
    return c


def load_case(cid, fresh=False):
    d = case_dir(cid)
    ev_p, snap_p = d / "events.jsonl", d / "case.json"
    if not fresh and snap_p.exists() and ev_p.exists():
        try:
            if snap_p.stat().st_mtime_ns >= ev_p.stat().st_mtime_ns:
                return json.loads(snap_p.read_text(encoding="utf-8"))
        except Exception:
            pass
    return fold(read_events(cid))


def save_snapshot(cid):
    c = load_case(cid, fresh=True)
    (case_dir(cid) / "case.json").write_text(json.dumps(c, ensure_ascii=False, indent=2), encoding="utf-8")
    index_case(c)
    write_case_report(c)
    return c


# ---------- 索引 ----------
def db():
    con = sqlite3.connect(HOME / "ledger.sqlite")
    con.execute("""CREATE TABLE IF NOT EXISTS cases(id TEXT PRIMARY KEY, region TEXT, title TEXT,
        severity TEXT, category TEXT, investigation TEXT, resolution TEXT, is_open INT,
        open_actions INT, opened_at TEXT, updated_at TEXT, closed_at TEXT, search TEXT)""")
    return con


def index_case(c):
    con = db()
    search = " ".join([c["id"], c.get("title", ""), c.get("symptom", ""), c.get("root_cause", ""),
                       c.get("conclusion", ""), " ".join(c.get("tags", [])), " ".join(c.get("signature", [])),
                       json.dumps(c.get("subjects", {}), ensure_ascii=False)]).lower()
    con.execute("INSERT OR REPLACE INTO cases VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (c["id"], c["region"], c["title"], c["severity"], c["category"], c["investigation"],
                 c["resolution"], int(c["is_open"]), c["open_actions"], c["opened_at"], c["updated_at"],
                 c["closed_at"], search))
    con.commit()
    con.close()


def all_case_ids():
    if not CASES.exists():
        return []
    return sorted(p.name for p in CASES.iterdir() if (p / "events.jsonl").exists())


def all_cases():
    return [load_case(i) for i in all_case_ids()]


# ---------- 编号 / 查重 ----------
def next_id(region, date):
    prefix = f"{region}-{date.strftime('%Y%m%d')}-"
    n = [int(i[len(prefix):]) for i in all_case_ids() if i.startswith(prefix) and i[len(prefix):].isdigit()]
    return f"{prefix}{(max(n) if n else 0) + 1:02d}"


def tokens(s):
    s = (s or "").lower()
    out = set(re.findall(r"[a-z0-9_.:-]{3,}", s))
    cjk = re.sub(r"[^\u4e00-\u9fff]", "", s)
    out |= {cjk[i:i + 2] for i in range(len(cjk) - 1)}
    return out


def similar(title, symptom, signature, subjects, exclude=None, limit=5):
    q = tokens(title) | tokens(symptom)
    sig = [s.lower() for s in signature or []]
    subj = {v for vs in (subjects or {}).values() for v in vs}
    hits = []
    for c in all_cases():
        if c["id"] == exclude:
            continue
        score, why = 0.0, []
        blob = " ".join([c.get("symptom", ""), c.get("root_cause", ""), c.get("conclusion", ""),
                         " ".join(c.get("signature", []))]).lower()
        for s in sig:
            if s and s in blob:
                score += 3; why.append(f"报错串「{s}」")
        csubj = {v for vs in c.get("subjects", {}).values() for v in vs}
        for v in subj & csubj:
            score += 2; why.append(f"对象 {v}")
        ct = tokens(c.get("title")) | tokens(c.get("symptom"))
        if q and ct:
            j = len(q & ct) / len(q | ct)
            if j >= 0.12:
                score += j * 5; why.append(f"标题/症状相似 {j:.0%}")
        if score >= 1.5:
            hits.append((score, c, why))
    hits.sort(key=lambda x: -x[0])
    return hits[:limit]


# ---------- current / 会话绑定 ----------
def load_current():
    p = HOME / "current.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {"current": None, "sessions": {}}


def save_current(cur):
    (HOME / "current.json").write_text(json.dumps(cur, ensure_ascii=False, indent=2), encoding="utf-8")


def bind(cid, session=None):
    cur = load_current()
    cur["current"] = cid
    if session:
        cur.setdefault("sessions", {})[session] = cid
        append(cid, "session.attached", {"session": session})
    save_current(cur)


# ---------- 渲染 ----------
def fmt_ts(s, with_time=True):
    if not s:
        return "—"
    t = parse_ts(s)
    return t.strftime("%Y-%m-%d %H:%M" if with_time else "%Y-%m-%d")


def stale_days(c, ref=None):
    ref = ref or dt.datetime.now(TZ)
    return (ref - parse_ts(c["updated_at"])).days


def write_case_report(c):
    L = [f"# {c['id']} {c['title']}", "",
         f"> 自动生成于 {fmt_ts(now())}，勿手改（手写内容放 notes.md）。",
         "",
         f"| 地区 | 严重度 | 类别 | 排查 | 处置 | 开案 | 最近更新 | 关闭 |",
         f"|---|---|---|---|---|---|---|---|",
         f"| {REGIONS.get(c['region'], c['region'])} | {c['severity']} | {c['category']} | {LABEL[c['investigation']]} | "
         f"{LABEL[c['resolution']]} | {fmt_ts(c['opened_at'])} | {fmt_ts(c['updated_at'])} | {fmt_ts(c['closed_at'])} |",
         ""]
    L += ["## TL;DR", "", c.get("conclusion") or "（尚无结论）", ""]
    if c.get("checkpoint"):
        L += ["## 检查点（下一步）", "", f"{c['checkpoint']['text']}  ", f"_{fmt_ts(c['checkpoint']['at'])}_", ""]
    L += ["## 现象", "", c.get("symptom") or "—", ""]
    L += ["## 根因", "", c.get("root_cause") or "（未明）", ""]
    L += ["## 修复建议与遗留项", ""]
    if c["actions"]:
        L += ["| # | 状态 | 事项 | 负责 | 完成时间 |", "|---|---|---|---|---|"]
        for a in c["actions"]:
            box = "✅" if a["status"] == "done" else ("➖" if a["status"] == "dropped" else "⬜")
            L.append(f"| {a['id']} | {box} {LABEL[a['status']]} | {a['title']} | {a.get('owner', '')} | {fmt_ts(a.get('done_at'))} |")
    else:
        L.append("（无）")
    L.append("")
    L += ["## 证据链", ""]
    for e in c["evidence"]:
        L.append(f"- **{e['id']}** `{e.get('source') or '—'}` — {e['text']}"
                 + (f"（原文：`evidence/{e['file']}`）" if e.get("file") else ""))
    if not c["evidence"]:
        L.append("（无）")
    L.append("")
    if c["findings"]:
        L += ["## 发现", ""] + [f"- {fmt_ts(f['at'])} {f['text']}" for f in c["findings"]] + [""]
    if c["rejected"]:
        L += ["## 已排除的假设", ""] + [f"- ~~{h['text']}~~ — {h.get('reason', '')}" for h in c["rejected"]] + [""]
    open_h = [h for h in c["hypotheses"] if h["text"] not in {r["text"] for r in c["rejected"]}]
    if open_h:
        L += ["## 待验证假设", ""] + [f"- {h['text']}" for h in open_h] + [""]
    L += ["## 时间线", ""] + [f"- {fmt_ts(t['at'])} {t['text']}" for t in c["timeline"]] + [""]
    if c["notes"]:
        L += ["## 备注", ""] + [f"- {fmt_ts(n['at'])} {n['text']}" for n in c["notes"]] + [""]
    L += ["## 备查", ""]
    subj = c.get("subjects") or {}
    for k, v in subj.items():
        if v:
            L.append(f"- {k}: {', '.join(v)}")
    if c.get("signature"):
        L.append(f"- 报错特征: {' / '.join('`' + s + '`' for s in c['signature'])}")
    if c.get("tags"):
        L.append(f"- 标签: {', '.join(c['tags'])}")
    for l in c["links"]:
        L.append(f"- 关联: {l['rel']} → {l['to']}")
    for s in c["sessions"]:
        L.append(f"- 会话: {s}")
    for d in docs_of(c):
        if d["kind"] == "legacy":
            L.append(f"- 交付物: {d['path']}")
        else:
            meta = d.get("title") or d.get("note") or ""
            L.append(f"- 文档: [{d.get('kind') or 'other'}] {d['path']}" + (f"（{meta}）" if meta else ""))
    (case_dir(c["id"]) / "report.md").write_text("\n".join(L) + "\n", encoding="utf-8")


def write_index():
    cases = all_cases()
    ref = dt.datetime.now(TZ)
    week_ago = ref - dt.timedelta(days=7)
    opened = [c for c in cases if c["is_open"]]
    stale = [c for c in opened if stale_days(c, ref) >= STALE_DAYS]
    L = ["# 排查台账总览", "", f"> 自动生成于 {fmt_ts(now())}", "",
         f"- 未结 **{len(opened)}** 个（其中停滞 ≥{STALE_DAYS} 天 **{len(stale)}** 个，临时止血 "
         f"**{sum(1 for c in opened if c['resolution'] == 'mitigated')}** 个）",
         f"- 近 7 天新开 {sum(1 for c in cases if parse_ts(c['opened_at']) >= week_ago)} 个，"
         f"关闭 {sum(1 for c in cases if c['closed_at'] and parse_ts(c['closed_at']) >= week_ago)} 个；累计 {len(cases)} 个",
         ""]
    if stale:
        L += [f"## ⚠️ 停滞 ≥{STALE_DAYS} 天", "", "| 编号 | 标题 | 处置 | 未完成项 | 停滞 |", "|---|---|---|---|---|"]
        for c in sorted(stale, key=lambda c: c["updated_at"]):
            L.append(f"| [{c['id']}](../cases/{c['id']}/report.md) | {c['title']} | {LABEL[c['resolution']]} | {c['open_actions']} | {stale_days(c, ref)} 天 |")
        L.append("")
    for r, rname in REGIONS.items():
        rc = [c for c in opened if c["region"] == r]
        if not rc:
            continue
        L += [f"## {rname}（未结 {len(rc)}）", "",
              "| 编号 | 严重度 | 标题 | 排查 | 处置 | 未完成项 | 最近更新 |", "|---|---|---|---|---|---|---|"]
        for c in sorted(rc, key=lambda c: (c["severity"], c["updated_at"])):
            L.append(f"| [{c['id']}](../cases/{c['id']}/report.md) | {c['severity']} | {c['title']} | "
                     f"{LABEL[c['investigation']]} | {LABEL[c['resolution']]} | {c['open_actions']} | {fmt_ts(c['updated_at'], False)} |")
        L.append("")
    closed = sorted([c for c in cases if not c["is_open"]], key=lambda c: c["closed_at"] or "", reverse=True)
    if closed:
        L += ["## 已结", "", "| 编号 | 标题 | 处置 | 关闭 |", "|---|---|---|---|"]
        for c in closed[:50]:
            L.append(f"| [{c['id']}](../cases/{c['id']}/report.md) | {c['title']} | {LABEL[c['resolution']]} | {fmt_ts(c['closed_at'], False)} |")
        L.append("")
    REPORTS.mkdir(parents=True, exist_ok=True)
    (REPORTS / "INDEX.md").write_text("\n".join(L) + "\n", encoding="utf-8")
    return REPORTS / "INDEX.md"


def brief(c, ref=None):
    sd = stale_days(c, ref)
    flag = f" ⚠停滞{sd}天" if c["is_open"] and sd >= STALE_DAYS else ""
    return (f"{c['id']:<17} {c['severity']} {REGIONS.get(c['region'], c['region'])} "
            f"[{LABEL[c['investigation']]}/{LABEL[c['resolution']]}] 未完成{c['open_actions']} "
            f"{c['title']}{flag}")


# ---------- 命令 ----------
def split_list(v):
    out = []
    for x in v or []:
        out += [s.strip() for s in re.split(r"[,，]", x) if s.strip()]
    return out


def cmd_open(a):
    a.session = a.session or SESSION_ENV
    region = a.region.upper()
    if region not in REGIONS:
        die(f"region 必须是 {'/'.join(REGIONS)}")
    subjects = {"account_id": split_list(a.account), "task_id": split_list(a.task), "model": split_list(a.model)}
    signature = split_list(a.signature)
    with locked():
        if not a.force:
            hits = similar(a.title, a.symptom, signature, subjects)
            if hits:
                print("发现疑似相关的历史案件（确认是新问题请加 --force；若是复发，开案后用 link --rel recurrence 关联）：")
                for s, c, why in hits:
                    print(f"  {brief(c)}\n    依据：{'；'.join(why)}\n    根因：{c.get('root_cause') or '未明'}")
                sys.exit(3)
        date = parse_ts(norm_ts(a.date)) if a.date else dt.datetime.now(TZ)
        cid = next_id(region, date)
        data = {"id": cid, "region": region, "title": redact(a.title), "symptom": redact(a.symptom or ""),
                "severity": a.severity, "category": a.category, "subjects": subjects, "signature": signature,
                "tags": split_list(a.tags), "investigation": "investigating" if not a.date else "new",
                "resolution": "unresolved"}
        append(cid, "case.opened", data, at=a.date)
        if a.deliverable:
            append(cid, "deliverable.added", {"path": a.deliverable}, at=a.date)
        if not a.no_bind:
            bind(cid, a.session)
        save_snapshot(cid)
        write_index()
    print(cid)


def cmd_log(a):
    cid = resolve_id(a.id)
    text = redact(a.text)
    data = {"kind": a.kind, "text": text}
    if a.source:
        data["source"] = redact(a.source)
    if a.reason:
        data["reason"] = redact(a.reason)
    if a.kind == "evidence" and not a.source:
        die("evidence 必须带 --source（主机:路径:行 / SQL / Redis 键 / 代码文件:行）")
    raw = None
    if a.file:
        raw = Path(a.file).read_text(encoding="utf-8", errors="replace")
    elif a.stdin:
        raw = sys.stdin.read()
    with locked():
        if raw is not None:
            raw = redact(raw)
            if len(raw) <= INLINE_LIMIT and not a.file:
                data["output"] = raw
            else:
                ed = case_dir(cid) / "evidence"
                ed.mkdir(exist_ok=True)
                n = len(list(ed.iterdir())) + 1
                slug = re.sub(r"[^\w.-]+", "-", (a.source or a.kind))[:40].strip("-")
                fn = f"{n:02d}-{slug}.txt"
                (ed / fn).write_text(raw, encoding="utf-8")
                data["file"] = fn
        append(cid, "log.added", data, at=a.at)
        if a.kind == "conclusion" and a.root_cause:
            append(cid, "status.changed", {"root_cause": redact(a.root_cause)}, at=a.at)
        c = save_snapshot(cid)
        write_index()
    print(f"{cid} +{a.kind}" + (f" {c['evidence'][-1]['id']}" if a.kind == "evidence" else ""))


def cmd_status(a):
    cid = resolve_id(a.id)
    if not (a.investigation or a.resolution or a.root_cause):
        die("至少给出 --investigation / --resolution / --root-cause 之一")
    with locked():
        c = load_case(cid)
        if a.resolution in TERMINAL and a.resolution != "duplicate" and c["open_actions"] and not a.force:
            pend = [f"{x['id']} {x['title']}" for x in c["actions"] if x["status"] not in ACTION_DONE]
            die("还有未完成的遗留项，不能关闭（处理完或标 dropped；确需强关加 --force）：\n  " + "\n  ".join(pend))
        if a.resolution == "duplicate" and not a.dup_of:
            die("标记重复需 --dup-of <案件号>")
        data = {k: v for k, v in {"investigation": a.investigation, "resolution": a.resolution,
                                  "root_cause": redact(a.root_cause) if a.root_cause else None,
                                  "reason": a.reason}.items() if v}
        append(cid, "status.changed", data, at=a.at)
        if a.dup_of:
            append(cid, "case.linked", {"to": a.dup_of.upper(), "rel": "duplicate_of"}, at=a.at)
        c = save_snapshot(cid)
        write_index()
    print(brief(c))


def cmd_action(a):
    cid = resolve_id(a.id)
    with locked():
        if a.op == "add":
            if not a.title:
                die("add 需要 --title")
            append(cid, "action.added", {"title": redact(a.title), "owner": a.owner or "我",
                                         "status": a.status or "todo", **({"due": a.due} if a.due else {})}, at=a.at)
        else:
            if not a.aid:
                die("set 需要 --aid A1")
            c = load_case(cid)
            if a.aid.upper() not in {x["id"] for x in c["actions"]}:
                die(f"{cid} 没有遗留项 {a.aid}")
            append(cid, "action.updated", {"id": a.aid.upper(), "status": a.status, "owner": a.owner,
                                           "title": a.title, "note": a.note, "blocked_by": a.blocked_by,
                                           "due": a.due}, at=a.at)
        c = save_snapshot(cid)
        write_index()
    for x in c["actions"]:
        print(f"  {x['id']} [{LABEL[x['status']]}] {x['title']} ({x.get('owner', '')})")


def cmd_update(a):
    cid = resolve_id(a.id)
    data = {}
    for k in ("title", "symptom", "severity", "category"):
        v = getattr(a, k)
        if v:
            data[k] = redact(v) if k in ("title", "symptom") else v
    with locked():
        c = load_case(cid)
        if a.tags:
            data["tags"] = sorted(set(c.get("tags", [])) | set(split_list(a.tags)))
        if a.signature:
            data["signature"] = list(dict.fromkeys(c.get("signature", []) + split_list(a.signature)))
        subj = dict(c.get("subjects", {}))
        for k, arg in (("account_id", a.account), ("task_id", a.task), ("model", a.model)):
            if arg:
                subj[k] = list(dict.fromkeys(subj.get(k, []) + split_list(arg)))
                data["subjects"] = subj
        if a.event:
            append(cid, "timeline.added", {"text": redact(a.event)}, at=a.at)
        if a.deliverable:
            append(cid, "deliverable.added", {"path": a.deliverable}, at=a.at)
        if data:
            append(cid, "case.updated", data, at=a.at)
        c = save_snapshot(cid)
        write_index()
    print(brief(c))


# ---------- 文档（案件可挂多份，带标题/类别/备注；界面可打开 / Finder 定位） ----------
DOC_KINDS = ["report", "evidence", "screenshot", "sql", "doc", "other"]


def _norm_doc_path(p):
    if not p:
        return ""
    try:
        return str(Path(p).expanduser())
    except Exception:
        return str(p)


def docs_of(c):
    """归一化文档列表：新 docs 对象 + 旧 deliverables 纯路径字符串（kind=legacy，自动展开 ~）。"""
    out, seen = [], set()
    for d in c.get("docs", []):
        p = _norm_doc_path(d.get("path"))
        if not p or p in seen:
            continue
        seen.add(p)
        out.append({"path": p, "title": d.get("title", ""), "note": d.get("note", ""),
                    "kind": d.get("kind", "other"), "at": d.get("at")})
    for p in c.get("deliverables", []):
        if isinstance(p, dict):
            p = p.get("path")
        p = _norm_doc_path(p)
        if not p or p in seen:
            continue
        seen.add(p)
        out.append({"path": p, "title": "", "note": "", "kind": "legacy", "at": None})
    return out


def doc_stat(d):
    """附带文件系统状态（存在/大小/mtime），供界面渲染按钮与灰显。"""
    try:
        s = Path(d["path"]).expanduser().stat()
        d.update(exists=True, size=s.st_size, mtime=s.st_mtime)
    except OSError:
        d.update(exists=False, size=None, mtime=None)
    return d


def cmd_doc(a):
    a.id = a.id or getattr(a, "id_pos", None)
    cid = resolve_id(a.id)
    with locked():
        if a.op == "add":
            if not a.path:
                die("add 需要 --path <文件路径>")
            p = str(Path(a.path).expanduser().resolve())
            if not a.force and not Path(p).exists():
                die(f"文件不存在：{p}（确认无误可加 --force）")
            append(cid, "doc.added", {"path": p, "title": redact(a.title or ""),
                                      "note": redact(a.note or ""), "kind": a.kind or "other"}, at=a.at)
        else:
            if not a.path:
                die("rm 需要 --path <文件路径>（只移除台账记录，不删文件本身）")
            raw_exp = str(Path(a.path).expanduser())
            res_exp = str(Path(a.path).expanduser().resolve())
            existing = {d["path"] for d in docs_of(load_case(cid))}
            existing_res = {str(Path(x).expanduser().resolve()) for x in existing}
            if raw_exp not in existing and res_exp not in existing and res_exp not in existing_res:
                die(f"{cid} 没有这份文档：{raw_exp}")
            append(cid, "doc.removed", {"path": res_exp if res_exp in existing else raw_exp}, at=a.at)
        c = save_snapshot(cid)
        write_index()
    for d in docs_of(c):
        head = f"  [{d.get('kind') or 'other'}] {d['path']}"
        if d.get("title"):
            head += f"（{d['title']}）"
        print(head)


def cmd_link(a):
    cid = resolve_id(a.id)
    other = resolve_id(a.to)
    with locked():
        append(cid, "case.linked", {"to": other, "rel": a.rel})
        if a.rel in ("related", "recurrence"):
            append(other, "case.linked", {"to": cid, "rel": "recurred_as" if a.rel == "recurrence" else "related"})
            save_snapshot(other)
        save_snapshot(cid)
        write_index()
    print(f"{cid} --{a.rel}--> {other}")


def cmd_switch(a):
    a.session = a.session or SESSION_ENV
    cur = load_current()
    prev = cur.get("sessions", {}).get(a.session) if a.session else cur.get("current")
    target = resolve_id(a.id) if a.id else None
    with locked():
        if prev and prev != target and (case_dir(prev) / "events.jsonl").exists():
            pc = load_case(prev)
            if pc["is_open"]:
                if not a.checkpoint and not a.no_checkpoint:
                    die(f"切走前请给 {prev} 留检查点：--checkpoint \"当前进度 + 下一步\"（确实无需可加 --no-checkpoint）")
                if a.checkpoint:
                    append(prev, "log.added", {"kind": "checkpoint", "text": redact(a.checkpoint)})
                    save_snapshot(prev)
        if target:
            bind(target, a.session)
            save_snapshot(target)
        else:
            if not a.session:
                cur["current"] = None
            else:
                cur.get("sessions", {}).pop(a.session, None)
            save_current(cur)
        write_index()
    if target:
        print(f"已绑定 {target}")
        cmd_show(argparse.Namespace(id=target, json=False, full=False))
    else:
        print("已解绑")


def cmd_current(a):
    a.session = a.session or SESSION_ENV
    cur = load_current()
    cid = cur.get("sessions", {}).get(a.session) if a.session else None
    if not a.session:
        cid = cur.get("current")
    opened = [c for c in all_cases() if c["is_open"]]
    if a.prompt:
        # 供每轮注入 / 新会话开场：≤ ~300 token
        lines = []
        if cid and (case_dir(cid) / "events.jsonl").exists():
            c = load_case(cid)
            lines.append(f"[排查台账] 当前绑定：{c['id']} {c['title']}（{LABEL[c['investigation']]} / {LABEL[c['resolution']]}）")
            if c.get("checkpoint"):
                lines.append(f"  下一步（检查点）：{c['checkpoint']['text']}")
            if not getattr(a, "no_env", False):
                regs = [c["region"]] if c["region"] != "MULTI" else []
                for rcode in regs:
                    lines.append(envreg.prompt_block(envreg.Registry(HOME), rcode))
        else:
            lines.append("[排查台账] 当前未绑定案件。开始排查新问题前先 open 或 switch。")
        others = [c for c in opened if c["id"] != cid]
        others.sort(key=lambda c: (c["severity"], c["updated_at"]))
        if others:
            parts = []
            for c in others[:6]:
                sd = stale_days(c)
                parts.append(f"{c['id']} {c['severity']} {LABEL[c['resolution']]}"
                             + (f" 未完成{c['open_actions']}" if c["open_actions"] else "")
                             + (f" 停滞{sd}天" if sd >= STALE_DAYS else ""))
            more = f" 等共 {len(others)} 个" if len(others) > 6 else ""
            lines.append(f"其他未结 {len(others)} 个：" + " · ".join(parts) + more)
        print("\n".join(lines))
        return
    print(f"当前绑定：{cid or '（无）'}")
    if cid:
        print(brief(load_case(cid)))


def cmd_list(a):
    cases = all_cases()
    if a.region:
        cases = [c for c in cases if c["region"] == a.region.upper()]
    if not a.all:
        cases = [c for c in cases if c["is_open"]]
    if a.resolution:
        cases = [c for c in cases if c["resolution"] == a.resolution]
    if a.keyword:
        kw = a.keyword.lower()
        cases = [c for c in cases if kw in json.dumps(c, ensure_ascii=False).lower()]
    if a.since:
        since = norm_ts(a.since)
        cases = [c for c in cases if c["updated_at"] >= since]
    if a.stale:
        cases = [c for c in cases if c["is_open"] and stale_days(c) >= STALE_DAYS]
    cases.sort(key=lambda c: c["id"], reverse=True)
    if a.json:
        print(json.dumps([{k: c[k] for k in ("id", "region", "title", "severity", "investigation",
                                              "resolution", "open_actions", "updated_at")} for c in cases],
                         ensure_ascii=False, indent=2))
        return
    if not cases:
        print("（无匹配案件）")
    for c in cases:
        print(brief(c))


def cmd_show(a):
    cid = resolve_id(a.id)
    c = load_case(cid)
    if a.json:
        print(json.dumps(c, ensure_ascii=False, indent=2))
        return
    print(brief(c))
    print(f"  现象：{c.get('symptom') or '—'}")
    print(f"  结论：{c.get('conclusion') or '—'}")
    print(f"  根因：{c.get('root_cause') or '未明'}")
    if c.get("checkpoint"):
        print(f"  检查点：{c['checkpoint']['text']}（{fmt_ts(c['checkpoint']['at'])}）")
    for x in c["actions"]:
        print(f"  {x['id']} [{LABEL[x['status']]}] {x['title']} ({x.get('owner', '')})")
    ev = c["evidence"] if a.full else c["evidence"][-5:]
    for e in ev:
        print(f"  {e['id']} {e.get('source', '')} — {e['text']}")
    if c["rejected"]:
        print("  已排除：" + "；".join(r["text"] for r in c["rejected"]))
    for l in c["links"]:
        print(f"  关联：{l['rel']} → {l['to']}")
    print(f"  报告：{case_dir(cid) / 'report.md'}")


def cmd_report(a):
    with locked():
        ids = all_case_ids() if a.all or not a.id else [resolve_id(a.id)]
        for i in ids:
            save_snapshot(i)
        p = write_index()
    if a.id and not a.all:
        print(case_dir(ids[0]) / "report.md")
    print(p)


def cmd_rebuild(a):
    with locked():
        p = HOME / "ledger.sqlite"
        if p.exists():
            p.unlink()
        for i in all_case_ids():
            save_snapshot(i)
        write_index()
    print(f"重建完成：{len(all_case_ids())} 个案件")


def cmd_dump(a):
    """插件用：完整快照 JSON（含会话绑定）。"""
    cases = all_cases()
    cur = load_current()
    reg = envreg.Registry(HOME)
    env = envreg.mask(reg.data)
    for code, r in env["regions"].items():
        r["verified_days"] = envreg.days_since(r.get("verified_at"))
    out = {"generated_at": now(), "stale_days": STALE_DAYS, "labels": LABEL, "regions": REGIONS,
           "engine": {"version": ENGINE_VERSION, "schema_version": SCHEMA_VERSION,
                      "schema_seen": event_schema_seen()},
           "env": env, "env_stale_days": envreg.ENV_STALE_DAYS,
           "bindings": cur.get("sessions", {}), "current": cur.get("current"), "cases": []}
    for c in cases:
        c = dict(c)
        c["stale_days"] = stale_days(c)
        c["report_path"] = str(case_dir(c["id"]) / "report.md")
        c["docs"] = [doc_stat(d) for d in docs_of(c)]
        out["cases"].append(c)
    print(json.dumps(out, ensure_ascii=False))


def cmd_version(a):
    """打印引擎版本、数据 schema 与台账目录（升级排查第一步）。"""
    cases = all_cases()
    seen = event_schema_seen()
    print(f"ledger.py {ENGINE_VERSION}（数据 schema v{SCHEMA_VERSION}，台账实测 v{seen or SCHEMA_VERSION}）")
    print(f"台账目录：{HOME}")
    print(f"案件：共 {len(cases)}，未结 {sum(1 for c in cases if c['is_open'])}")
    print(f"地区档案：{', '.join(sorted(_regions()))}")


def cmd_export_ui(a):
    cases = all_cases()
    out = {"generated_at": now(), "cases": []}
    for c in cases:
        out["cases"].append({
            "id": c["id"], "title": c["title"], "region": c["region"], "severity": c["severity"],
            "category": c["category"], "investigation": c["investigation"], "resolution": c["resolution"],
            "symptom": c.get("symptom", ""), "root_cause": c.get("root_cause", ""),
            "conclusion": c.get("conclusion", ""), "tags": c.get("tags", []),
            "opened_at": c["opened_at"], "updated_at": c["updated_at"], "closed_at": c["closed_at"],
            "checkpoint": c.get("checkpoint"),
            "actions": [{k: x.get(k) for k in ("id", "title", "status", "owner", "done_at")} for x in c["actions"]],
            "evidence": [{"id": e["id"], "source": e.get("source", ""), "summary": e["text"], "at": e["at"]} for e in c["evidence"]],
            "hypotheses_rejected": [{"text": r["text"], "reason": r.get("reason", ""), "at": r["at"]} for r in c["rejected"]],
            "timeline": c["timeline"], "sessions": c["sessions"],
            "report_path": str(case_dir(c["id"]) / "report.md"),
            "docs": [doc_stat(d) for d in docs_of(c)],
        })
    js = "window.LEDGER_DATA = " + json.dumps(out, ensure_ascii=False, indent=1) + ";\n"
    Path(a.out).expanduser().write_text(js, encoding="utf-8")
    print(f"{a.out}（{len(cases)} 个案件）")


def cmd_env(a):
    if a.env_cmd in ("list", "show", "prompt", "history", "export"):
        envreg.cmd_env(a, HOME, ACTOR_ENV)
    else:
        with locked():
            envreg.cmd_env(a, HOME, ACTOR_ENV)


def cmd_import(a):
    """导入结构化 JSON（回填历史报告用），每项格式见 SKILL.md。"""
    items = json.loads(Path(a.file).read_text(encoding="utf-8"))
    if isinstance(items, dict):
        items = [items]
    done = []
    with locked():
        for it in items:
            region = it["region"].upper()
            date_s = it["opened_date"]
            exist = [c for c in all_cases() if it.get("file") and it["file"] in " ".join(c.get("deliverables", []))]
            if exist:
                print(f"跳过（已导入）：{exist[0]['id']} {it['file']}")
                continue
            cid = next_id(region, parse_ts(norm_ts(date_s)))
            subj = it.get("subjects") or {}
            append(cid, "case.opened", {
                "id": cid, "region": region, "title": redact(it["title"]), "symptom": redact(it.get("symptom", "")),
                "severity": it.get("severity", "S2"), "category": it.get("category", "other"),
                "subjects": {k: subj.get(k, []) for k in ("account_id", "task_id", "model")},
                "signature": it.get("signature", []), "tags": it.get("tags", []) + ["回填"],
                "investigation": "investigating", "resolution": "unresolved"}, at=date_s, actor="backfill")
            if it.get("file"):
                base = a.deliverables_dir.rstrip("/") + "/" if a.deliverables_dir else ""
                append(cid, "deliverable.added", {"path": base + it["file"]}, at=date_s, actor="backfill")
            for t in it.get("timeline", []):
                append(cid, "timeline.added", {"text": redact(t["text"])}, at=t["at"] or date_s, actor="backfill")
            for e in it.get("evidence", []):
                append(cid, "log.added", {"kind": "evidence", "source": redact(e["source"]), "text": redact(e["summary"])},
                       at=date_s, actor="backfill")
            for h in it.get("hypotheses_rejected", []):
                append(cid, "log.added", {"kind": "rejected", "text": redact(h["text"]), "reason": redact(h["reason"])},
                       at=date_s, actor="backfill")
            if it.get("conclusion"):
                append(cid, "log.added", {"kind": "conclusion", "text": redact(it["conclusion"])}, at=date_s, actor="backfill")
            for x in it.get("actions", []):
                append(cid, "action.added", {"title": redact(x["title"]), "owner": x.get("owner", "我"),
                                             "status": x.get("status", "todo")}, at=date_s, actor="backfill")
            res = it.get("resolution", "fix_planned")
            n_open = sum(1 for x in it.get("actions", []) if x.get("status", "todo") not in ACTION_DONE)
            if res in TERMINAL and n_open:
                res = "fix_applied"
            append(cid, "status.changed", {"investigation": it.get("investigation", "root_caused"), "resolution": res,
                                           "root_cause": redact(it.get("root_cause", "")),
                                           "reason": "历史报告回填"}, at=date_s, actor="backfill")
            save_snapshot(cid)
            done.append(cid)
            print(f"导入 {cid} {it['title']}")
        write_index()
    print(f"共导入 {len(done)} 个")


def main():
    p = argparse.ArgumentParser(prog="ledger", description="多地区生产排查台账（P0 CLI）")
    sp = p.add_subparsers(dest="cmd", required=True)

    o = sp.add_parser("open", help="新建案件（默认先查重并绑定为当前）")
    o.add_argument("--region", required=True, help="/".join(REGIONS))
    o.add_argument("--title", required=True)
    o.add_argument("--symptom", default="")
    o.add_argument("--severity", default="S2", choices=SEVERITIES)
    o.add_argument("--category", default="other", choices=CATEGORIES)
    o.add_argument("--account", action="append"); o.add_argument("--task", action="append")
    o.add_argument("--model", action="append"); o.add_argument("--signature", action="append", help="报错原文串，可多次")
    o.add_argument("--tags", action="append"); o.add_argument("--date", help="开案日期（回填用）")
    o.add_argument("--session"); o.add_argument("--deliverable")
    o.add_argument("--force", action="store_true", help="跳过查重"); o.add_argument("--no-bind", action="store_true")
    o.set_defaults(fn=cmd_open)

    l = sp.add_parser("log", help="记录证据/发现/结论/假设/排除/备注/检查点")
    l.add_argument("kind", choices=LOG_KINDS); l.add_argument("text")
    l.add_argument("--id"); l.add_argument("--source"); l.add_argument("--reason")
    l.add_argument("--file", help="原始输出文件，落 evidence/ 目录"); l.add_argument("--stdin", action="store_true")
    l.add_argument("--root-cause", help="与 conclusion 一起写根因"); l.add_argument("--at")
    l.set_defaults(fn=cmd_log)

    s = sp.add_parser("status", help="推进排查/处置状态")
    s.add_argument("--id"); s.add_argument("--investigation", choices=INVESTIGATION)
    s.add_argument("--resolution", choices=RESOLUTION); s.add_argument("--root-cause")
    s.add_argument("--reason"); s.add_argument("--dup-of"); s.add_argument("--force", action="store_true")
    s.add_argument("--at")
    s.set_defaults(fn=cmd_status)

    ac = sp.add_parser("action", help="遗留项 add / set")
    ac.add_argument("op", choices=["add", "set"]); ac.add_argument("--id"); ac.add_argument("--aid")
    ac.add_argument("--title"); ac.add_argument("--owner"); ac.add_argument("--status", choices=ACTION_STATUS)
    ac.add_argument("--note"); ac.add_argument("--blocked-by"); ac.add_argument("--due"); ac.add_argument("--at")
    ac.set_defaults(fn=cmd_action)

    u = sp.add_parser("update", help="改标题/症状/严重度/类别，追加对象/标签/报错特征/时间线/交付物")
    u.add_argument("--id")
    for k in ("title", "symptom", "event", "deliverable", "at"):
        u.add_argument(f"--{k}")
    u.add_argument("--severity", choices=SEVERITIES); u.add_argument("--category", choices=CATEGORIES)
    for k in ("account", "task", "model", "signature", "tags"):
        u.add_argument(f"--{k}", action="append")
    u.set_defaults(fn=cmd_update)

    dc = sp.add_parser("doc", help="文档 add / rm（案件可挂多份文档，界面可打开 / Finder 定位）")
    dc.add_argument("op", choices=["add", "rm"]); dc.add_argument("id_pos", nargs="?")
    dc.add_argument("--id"); dc.add_argument("--path")
    dc.add_argument("--title"); dc.add_argument("--note"); dc.add_argument("--kind", choices=DOC_KINDS)
    dc.add_argument("--force", action="store_true", help="文件不存在时仍登记")
    dc.add_argument("--at")
    dc.set_defaults(fn=cmd_doc)

    lk = sp.add_parser("link", help="关联案件")
    lk.add_argument("--id"); lk.add_argument("--to", required=True)
    lk.add_argument("--rel", default="related", choices=["related", "recurrence", "duplicate_of", "caused_by"])
    lk.set_defaults(fn=cmd_link)

    sw = sp.add_parser("switch", help="切换当前绑定案件（切走前留检查点）；不带 ID 即解绑")
    sw.add_argument("id", nargs="?"); sw.add_argument("--checkpoint"); sw.add_argument("--no-checkpoint", action="store_true")
    sw.add_argument("--session")
    sw.set_defaults(fn=cmd_switch)

    cu = sp.add_parser("current", help="当前绑定；--prompt 输出会话开场注入块")
    cu.add_argument("--prompt", action="store_true"); cu.add_argument("--session")
    cu.add_argument("--no-env", action="store_true", help="--prompt 时不附地区档案")
    cu.set_defaults(fn=cmd_current)

    ls = sp.add_parser("list", help="列出案件（默认只看未结）")
    ls.add_argument("--region"); ls.add_argument("--all", action="store_true"); ls.add_argument("--keyword")
    ls.add_argument("--resolution", choices=RESOLUTION); ls.add_argument("--since")
    ls.add_argument("--stale", action="store_true"); ls.add_argument("--json", action="store_true")
    ls.set_defaults(fn=cmd_list)

    sh = sp.add_parser("show", help="案件详情")
    sh.add_argument("id", nargs="?"); sh.add_argument("--json", action="store_true"); sh.add_argument("--full", action="store_true")
    sh.set_defaults(fn=cmd_show)

    r = sp.add_parser("report", help="重新生成报告与 INDEX")
    r.add_argument("id", nargs="?"); r.add_argument("--all", action="store_true")
    r.set_defaults(fn=cmd_report)

    sp.add_parser("rebuild", help="从事件流重建快照/索引/报告").set_defaults(fn=cmd_rebuild)

    e = sp.add_parser("export-ui", help="导出界面数据 data.js")
    e.add_argument("--out", required=True)
    e.set_defaults(fn=cmd_export_ui)

    sp.add_parser("dump", help="完整 JSON 快照（插件用）").set_defaults(fn=cmd_dump)
    sp.add_parser("version", help="打印引擎版本 / 数据 schema / 台账目录").set_defaults(fn=cmd_version)

    envreg.add_parser(sp, cmd_env)

    im = sp.add_parser("import", help="导入结构化 JSON（回填）")
    im.add_argument("file"); im.add_argument("--deliverables-dir", default="~/Desktop/maas-2.0-prd/Deliverables")
    im.set_defaults(fn=cmd_import)

    a = p.parse_args()
    schema_guard()
    a.fn(a)


if __name__ == "__main__":
    main()
