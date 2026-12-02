"""地区档案（环境注册表）：每个地区的机器清单——用途、公网/私网 IP、账号、密码、开放端口及用途。

存储：$LEDGER_HOME/registry.json（chmod 600，含明文密码，唯一事实源）
      $LEDGER_HOME/registry.events.jsonl（变更审计，密码一律记为 ***）
由 ledger.py 的 `env` 子命令调用；也可单独 import。
"""
import datetime as dt, json, os, re, sys
from pathlib import Path

TZ = dt.timezone(dt.timedelta(hours=8))
ENV_STALE_DAYS = 30
SECRET_KEYS = {"password"}
HOST_FIELDS = ["name", "roles", "public_ip", "private_ip", "user", "password", "ssh_port", "sudo", "via",
               "paths", "note"]
PORT_FIELDS = ["port", "proto", "service", "user", "password", "note"]


def _now():
    return dt.datetime.now(TZ).isoformat(timespec="seconds")


def _die(msg, code=2):
    print(f"错误：{msg}", file=sys.stderr)
    sys.exit(code)


class Registry:
    def __init__(self, home):
        self.home = Path(home)
        self.path = self.home / "registry.json"
        self.audit = self.home / "registry.events.jsonl"
        self.data = self._load()

    # ---------- io ----------
    def _load(self):
        if self.path.exists():
            d = json.loads(self.path.read_text(encoding="utf-8"))
        else:
            d = {}
        d.setdefault("version", 1)
        d.setdefault("regions", {})
        return d

    def save(self):
        self.home.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)
        os.chmod(self.path, 0o600)

    def log(self, op, target, data=None, actor="agent"):
        ev = {"ts": _now(), "actor": actor, "op": op, "target": target, "data": mask(data or {})}
        with open(self.audit, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(ev, ensure_ascii=False) + "\n")
        os.chmod(self.audit, 0o600)

    # ---------- lookup ----------
    def region(self, code, create=False):
        code = code.strip().upper()
        r = self.data["regions"].get(code)
        if r is None:
            if not create:
                _die(f"地区档案不存在：{code}（先 env region add {code} --name ...）")
            r = self.data["regions"][code] = {"name": code, "description": "", "access": "", "checks": [],
                                              "notes": "", "hosts": [], "updated_at": _now(), "verified_at": None}
        return code, r

    def host(self, code, hid):
        code, r = self.region(code)
        key = hid.strip().lower()
        for h in r["hosts"]:
            if h["id"] == key or h.get("name", "").lower() == key or key in (h.get("public_ip"), h.get("private_ip")):
                return code, r, h
        _die(f"{code} 下没有主机：{hid}（env show {code} 查看 id）")

    def region_names(self):
        return {k: v.get("name") or k for k, v in self.data["regions"].items()}

    def secrets(self):
        """所有已登记的密码（供证据脱敏用）。"""
        out = set()
        for r in self.data["regions"].values():
            for h in r.get("hosts", []):
                if h.get("password"):
                    out.add(h["password"])
                for p in h.get("ports", []):
                    if p.get("password"):
                        out.add(p["password"])
        return {s for s in out if len(s) >= 6}


# ---------- helpers ----------
def mask(obj):
    if isinstance(obj, dict):
        return {k: ("***" if k in SECRET_KEYS and v else mask(v)) for k, v in obj.items()}
    if isinstance(obj, list):
        return [mask(x) for x in obj]
    return obj


def slug(s):
    s = re.sub(r"[^0-9a-zA-Z]+", "-", s.lower()).strip("-")
    return s[:40] or "host"


def days_since(iso):
    if not iso:
        return None
    return (dt.datetime.now(TZ) - dt.datetime.fromisoformat(iso)).days


def split_list(v):
    out = []
    for x in v or []:
        out += [s.strip() for s in re.split(r"[,，]", x) if s.strip()]
    return out


def read_secret(a):
    """--password 或 --password-stdin（推荐：不进命令行参数）。"""
    if getattr(a, "password_stdin", False):
        return sys.stdin.read().rstrip("\n")
    return a.password


# ---------- rendering ----------
def host_line(h, secrets=False):
    ips = "/".join(x for x in (h.get("public_ip"), h.get("private_ip")) if x) or "—"
    acct = h.get("user") or ""
    if acct:
        acct += (" / " + (h.get("password") if secrets else "***")) if h.get("password") else ""
        if h.get("sudo"):
            acct += " (sudo)"
    ports = ", ".join(f"{p['port']}{'/' + p['proto'] if p.get('proto') and p['proto'] != 'tcp' else ''}"
                      f"{' ' + p['service'] if p.get('service') else ''}"
                      + ((f" [{(p.get('user') or '密码') + '/'}{p['password'] if secrets else '***'}]" if p.get('password') else
                          (f" [{p['user']}]" if p.get('user') else "")))
                      for p in h.get("ports", []))
    roles = ",".join(h.get("roles", []))
    s = f"  {h['id']:<18} {roles:<22} {ips:<32} {acct}"
    if h.get("via"):
        s += f"  经 {h['via']}"
    if ports:
        s += f"\n  {'':<18} 端口：{ports}"
    if h.get("paths"):
        s += f"\n  {'':<18} 路径：{'；'.join(h['paths'])}"
    if h.get("note"):
        s += f"\n  {'':<18} 备注：{h['note']}"
    return s


def region_text(code, r, secrets=False):
    vd = days_since(r.get("verified_at"))
    ver = f"核实于 {r['verified_at'][:10]}" + (f" ⚠已 {vd} 天未核实" if vd is not None and vd >= ENV_STALE_DAYS else "") \
        if r.get("verified_at") else "⚠未核实"
    L = [f"[{code}] {r.get('name', code)} · {len(r['hosts'])} 台 · {ver}"]
    if r.get("description"):
        L.append(f"  说明：{r['description']}")
    if r.get("access"):
        L.append(f"  访问：{r['access']}")
    if r.get("notes"):
        L.append(f"  注意：{r['notes']}")
    for h in r["hosts"]:
        L.append(host_line(h, secrets))
    if r.get("checks"):
        L.append("  自检命令：")
        L += [f"    $ {c}" for c in r["checks"]]
    return "\n".join(L)


def prompt_block(reg, code, limit=30):
    """每轮注入用的精简版（不含密码）。"""
    r = reg.data["regions"].get(code)
    if not r:
        return f"[地区档案] {code} 尚无档案（env region add {code} 后录入机器），排查前先向用户确认机器信息。"
    vd = days_since(r.get("verified_at"))
    head = f"[地区档案] {code} {r.get('name', code)} · {len(r['hosts'])} 台"
    head += f" · 核实于 {r['verified_at'][:10]}" if r.get("verified_at") else " · 未核实"
    if vd is not None and vd >= ENV_STALE_DAYS:
        head += f"（已 {vd} 天，连接失败时先怀疑档案过期）"
    L = [head]
    if r.get("access"):
        L.append(f"访问：{r['access']}")
    for h in r["hosts"][:limit]:
        ips = "/".join(x for x in (h.get("public_ip"), h.get("private_ip")) if x)
        ports = ",".join(str(p["port"]) + (f"({p['service']})" if p.get("service") else "") for p in h.get("ports", []))
        L.append(f"- {h['id']} {','.join(h.get('roles', []))} {ips} {h.get('user', '')}"
                 + (" sudo" if h.get("sudo") else "") + (f" 经{h['via']}" if h.get("via") else "")
                 + (f" :{ports}" if ports else ""))
    if len(r["hosts"]) > limit:
        L.append(f"…另 {len(r['hosts']) - limit} 台见 env show {code}")
    L.append(f"密码/端口凭据：incident_ledger env show {code} --secrets（以档案为准，发现不符用 env host set 更新并 env verify）")
    return "\n".join(L)


# ---------- commands ----------
def cmd_env(a, home, actor="agent", locked=None):
    reg = Registry(home)
    op = a.env_cmd
    if op == "list":
        if not reg.data["regions"]:
            print("（尚无地区档案；env region add <CODE> --name <名称>）")
        for code, r in sorted(reg.data["regions"].items()):
            vd = days_since(r.get("verified_at"))
            flag = "未核实" if vd is None else (f"⚠{vd}天未核实" if vd >= ENV_STALE_DAYS else f"核实于{r['verified_at'][:10]}")
            print(f"{code:<6} {r.get('name', code):<10} {len(r['hosts']):>3} 台  {flag}  {r.get('description', '')}")
        return
    if op == "show":
        if a.json:
            codes = [reg.region(a.region)[0]] if a.region else sorted(reg.data["regions"])
            data = reg.data if not a.region else {"regions": {codes[0]: reg.region(a.region)[1]}}
            print(json.dumps(data if a.secrets else mask(data), ensure_ascii=False, indent=1))
            if a.secrets:
                reg.log("reveal", ",".join(codes) + (f"/{a.host}" if a.host else "") + " (json)", actor=actor)
            return
        if a.host:
            code, r, h = reg.host(a.region, a.host)
            print(host_line(h, a.secrets))
            if a.secrets:
                reg.log("reveal", f"{code}/{h['id']}", actor=actor)
            return
        codes = [reg.region(a.region)[0]] if a.region else sorted(reg.data["regions"])
        for c in codes:
            print(region_text(c, reg.data["regions"][c], a.secrets))
        if a.secrets:
            reg.log("reveal", ",".join(codes), actor=actor)
        return
    if op == "prompt":
        print(prompt_block(reg, a.region.upper()))
        return

    # ---- mutations ----
    if op == "region":
        if a.region_op == "rm":
            code, r = reg.region(a.code)
            if r["hosts"] and not a.force:
                _die(f"{code} 还有 {len(r['hosts'])} 台主机；确认删除请加 --force")
            del reg.data["regions"][code]
            reg.save(); reg.log("region.rm", code, actor=actor)
            print(f"已删除地区档案 {code}")
            return
        if a.region_op == "add" and a.code.strip().upper() in reg.data["regions"]:
            _die(f"地区档案已存在：{a.code.upper()}（改用 env region set）")
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9]{1,9}", a.code.strip()):
            _die("地区代码需为 2–10 位字母数字，字母开头（如 HK / US2 / YX）")
        code, r = reg.region(a.code, create=(a.region_op == "add"))
        changed = {}
        for k in ("name", "description", "access", "notes"):
            v = getattr(a, k)
            if v is not None:
                r[k] = v; changed[k] = v
        if a.check is not None:
            r["checks"] = [c for c in a.check if c.strip()]; changed["checks"] = r["checks"]
        r["updated_at"] = _now()
        reg.save(); reg.log(f"region.{a.region_op}", code, changed, actor=actor)
        print(f"{code} 地区档案已{'新建' if a.region_op == 'add' else '更新'}")
        return

    if op == "host":
        if a.host_op == "add":
            code, r = reg.region(a.region)
            if not a.name:
                _die("env host add 需要 --name")
            hid = slug(a.id or a.name)
            if any(h["id"] == hid for h in r["hosts"]):
                _die(f"{code} 下已存在主机 id={hid}（改用 env host set 或指定 --id）")
            h = {"id": hid, "roles": [], "ports": [], "paths": [], "created_at": _now()}
            r["hosts"].append(h)
        elif a.host_op == "rm":
            code, r, h = reg.host(a.region, a.host)
            r["hosts"].remove(h)
            r["updated_at"] = _now()
            reg.save(); reg.log("host.rm", f"{code}/{h['id']}", actor=actor)
            print(f"已删除 {code}/{h['id']}")
            return
        else:
            code, r, h = reg.host(a.region, a.host)
        changed = {}
        for k in ("name", "public_ip", "private_ip", "user", "via", "note"):
            v = getattr(a, k)
            if v is not None:
                h[k] = v.strip(); changed[k] = h[k]
        pw = read_secret(a)
        if pw is not None:
            h["password"] = pw; changed["password"] = pw
        if a.ssh_port is not None:
            h["ssh_port"] = a.ssh_port; changed["ssh_port"] = a.ssh_port
        if a.sudo is not None:
            h["sudo"] = a.sudo == "yes"; changed["sudo"] = h["sudo"]
        if a.role is not None:
            h["roles"] = split_list(a.role); changed["roles"] = h["roles"]
        if a.path is not None:
            h["paths"] = [p for p in a.path if p.strip()]; changed["paths"] = h["paths"]
        h["updated_at"] = _now()
        r["updated_at"] = _now()
        reg.save(); reg.log(f"host.{a.host_op}", f"{code}/{h['id']}", changed, actor=actor)
        print(f"{code}/{h['id']} 已{'登记' if a.host_op == 'add' else '更新'}")
        print(host_line(h))
        return

    if op == "port":
        code, r, h = reg.host(a.region, a.host)
        ports = h.setdefault("ports", [])
        proto = (a.proto or "tcp").lower()
        cur = next((p for p in ports if p["port"] == a.port and p.get("proto", "tcp") == proto), None)
        if a.port_op == "rm":
            if not cur:
                _die(f"{code}/{h['id']} 没有登记端口 {a.port}/{proto}")
            ports.remove(cur)
            changed = {"port": a.port, "proto": proto}
        else:
            if cur is None:
                cur = {"port": a.port, "proto": proto}
                ports.append(cur)
            changed = {"port": a.port, "proto": proto}
            for k in ("service", "user", "note"):
                v = getattr(a, k)
                if v is not None:
                    cur[k] = v; changed[k] = v
            pw = read_secret(a)
            if pw is not None:
                cur["password"] = pw; changed["password"] = pw
            ports.sort(key=lambda p: p["port"])
        h["updated_at"] = r["updated_at"] = _now()
        reg.save(); reg.log(f"port.{a.port_op}", f"{code}/{h['id']}:{a.port}", changed, actor=actor)
        print(f"{code}/{h['id']} 端口 {a.port}/{proto} 已{'删除' if a.port_op == 'rm' else '登记'}")
        return

    if op == "verify":
        code, r = reg.region(a.region)
        at = _now()
        if a.host:
            _, _, h = reg.host(code, a.host)
            h["verified_at"] = at
            target = f"{code}/{h['id']}"
        else:
            r["verified_at"] = at
            for h in r["hosts"]:
                h["verified_at"] = at
            target = code
        reg.save(); reg.log("verify", target, {"note": a.note or ""}, actor=actor)
        print(f"{target} 已标记核实（{at[:16]}）")
        return

    if op == "import":
        src = json.loads(Path(a.file).expanduser().read_text(encoding="utf-8"))
        regions = src.get("regions", src)
        n_r = n_h = 0
        for code, rv in regions.items():
            code = code.upper()
            if code in reg.data["regions"] and not a.replace:
                cur = reg.data["regions"][code]
                for k, v in rv.items():
                    if k != "hosts" and v not in (None, "", []):
                        cur[k] = v
                ids = {h["id"]: h for h in cur["hosts"]}
                for h in rv.get("hosts", []):
                    h = dict(h); h["id"] = slug(h.get("id") or h["name"])
                    if h["id"] in ids:
                        ids[h["id"]].update({k: v for k, v in h.items() if v not in (None, "")})
                    else:
                        cur["hosts"].append(h)
                    n_h += 1
            else:
                rv = dict(rv)
                rv.setdefault("name", code)
                rv.setdefault("checks", []); rv.setdefault("notes", ""); rv.setdefault("access", "")
                rv["hosts"] = [dict(h, id=slug(h.get("id") or h["name"])) for h in rv.get("hosts", [])]
                rv.setdefault("verified_at", None)
                reg.data["regions"][code] = rv
                n_h += len(rv["hosts"])
            reg.data["regions"][code]["updated_at"] = _now()
            n_r += 1
        reg.save(); reg.log("import", a.file, {"regions": n_r, "hosts": n_h}, actor=actor)
        print(f"导入完成：{n_r} 个地区，{n_h} 台主机")
        return

    if op == "export":
        data = reg.data if a.secrets else mask(reg.data)
        out = Path(a.out).expanduser()
        out.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        if a.secrets:
            os.chmod(out, 0o600)
        print(f"{out}（{'含明文密码，已 chmod 600' if a.secrets else '密码已打码'}）")
        return

    if op == "history":
        if not reg.audit.exists():
            print("（无变更记录）")
            return
        lines = reg.audit.read_text(encoding="utf-8").splitlines()[-a.limit:]
        for l in lines:
            e = json.loads(l)
            print(f"{e['ts'][:16]} {e['actor']:<5} {e['op']:<12} {e['target']} {json.dumps(e['data'], ensure_ascii=False) if e['data'] else ''}")
        return


def add_parser(sp, fn):
    e = sp.add_parser("env", help="地区档案：机器用途/IP/账号/密码/端口（registry.json）")
    es = e.add_subparsers(dest="env_cmd", required=True)
    es.add_parser("list", help="地区档案总览")
    s = es.add_parser("show", help="查看档案（默认密码打码；--secrets 显示明文）")
    s.add_argument("region", nargs="?"); s.add_argument("--host"); s.add_argument("--secrets", action="store_true")
    s.add_argument("--json", action="store_true")
    pr = es.add_parser("prompt", help="注入用精简档案（不含密码）"); pr.add_argument("region")

    r = es.add_parser("region", help="地区 add / set / rm")
    r.add_argument("region_op", choices=["add", "set", "rm"]); r.add_argument("code")
    r.add_argument("--name"); r.add_argument("--description"); r.add_argument("--access", help="怎么连进去（跳板机/网段/sudo 等）")
    r.add_argument("--notes"); r.add_argument("--check", action="append", help="开场自检命令，可多次（set 时整体替换）")
    r.add_argument("--force", action="store_true")

    h = es.add_parser("host", help="主机 add / set / rm")
    h.add_argument("host_op", choices=["add", "set", "rm"]); h.add_argument("region")
    h.add_argument("host", nargs="?", help="set/rm：主机 id / 名称 / IP")
    h.add_argument("--id", help="add 时自定义 id（默认由 --name 生成）")
    h.add_argument("--name"); h.add_argument("--role", action="append", help="部署用途，逗号分隔：backend,nginx,pg-primary,redis…")
    h.add_argument("--public-ip"); h.add_argument("--private-ip"); h.add_argument("--user")
    h.add_argument("--password"); h.add_argument("--password-stdin", action="store_true", help="从 stdin 读密码（推荐）")
    h.add_argument("--ssh-port", type=int); h.add_argument("--sudo", choices=["yes", "no"])
    h.add_argument("--via", help="经哪台跳板（主机 id）"); h.add_argument("--path", action="append", help="关键目录/日志路径，可多次（整体替换）")
    h.add_argument("--note")

    p = es.add_parser("port", help="端口 set / rm（端口用途、该服务的账号密码）")
    p.add_argument("port_op", choices=["set", "rm"]); p.add_argument("region"); p.add_argument("host")
    p.add_argument("port", type=int); p.add_argument("--proto", default="tcp")
    p.add_argument("--service", help="端口用途，如 maas-service java-apps / PG 主 / redis 哨兵")
    p.add_argument("--user"); p.add_argument("--password"); p.add_argument("--password-stdin", action="store_true")
    p.add_argument("--note")

    v = es.add_parser("verify", help="标记已核实（整个地区或单台）")
    v.add_argument("region"); v.add_argument("--host"); v.add_argument("--note")

    im = es.add_parser("import", help="从 JSON 合并导入（{regions:{CODE:{...,hosts:[...]}}}）")
    im.add_argument("file"); im.add_argument("--replace", action="store_true", help="整个地区覆盖而非合并")
    ex = es.add_parser("export", help="导出 JSON（默认打码）")
    ex.add_argument("--out", required=True); ex.add_argument("--secrets", action="store_true")
    hi = es.add_parser("history", help="档案变更记录"); hi.add_argument("--limit", type=int, default=30)
    e.set_defaults(fn=fn)
