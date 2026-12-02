"""
ISMN QC Review - shared server (phase 2).

Serves the review page (../web) and stores every reviewer's annotations in one SQLite file.
The page detects the server through /api/health and switches from "local" to "shared" mode.

Python 3.9+ standard library only (no pip install). Without a container:
    cd review/server
    python3 app.py add-user HL --role admin          # prints the access token for HL
    python3 app.py add-user Elise                    # reviewer
    python3 app.py serve --port 8000                 # open http://<host>:8000
    python3 app.py export > decisions.csv            # every annotation, for run_after_review.sh
Or with a container:  podman-compose up -d   (or: docker compose up -d), see ../README.md

Settings (environment variables)
    QC_STATE  folder for annotations.sqlite and users.csv   (default ./state)
    QC_WEB    folder of the page and its data/              (default ../web)
    QC_PORT   port (default 8000)

API (all need "Authorization: Bearer <token>" except /api/health)
    GET    /api/health                    {"ok": true}
    GET    /api/me                        {"name", "role"}
    GET    /api/annotations[?station_id=] every annotation (not deleted)
    POST   /api/annotations               new annotation (reviewer = the signed-in user)
    PATCH  /api/annotations/{id}          edit (author or admin)
    DELETE /api/annotations/{id}          delete (author or admin; kept in the file as deleted)
    POST   /api/import                    {"rows": [...], "source": "..."} decisions.csv rows
    GET    /api/export/decisions.csv      every annotation as decisions.csv (for run_after_review.sh)
On first start, the earlier decisions in ../web/data/seed.js are imported once.
"""
import csv
import hmac
import io
import json
import os
import secrets
import sqlite3
import sys
import uuid
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.abspath(os.environ.get("QC_STATE", os.path.join(HERE, "state")))
WEB = os.path.abspath(os.environ.get("QC_WEB", os.path.join(HERE, "..", "web")))
DB = os.path.join(STATE, "annotations.sqlite")
USERS = os.path.join(STATE, "users.csv")
ACTIONS = ["EXCLUDE_STATION", "SET_PERIOD", "ADD_DEPTH", "DROP_DEPTH", "RESTORE", "DELETE", "ACCEPT", "NOTE"]
NO_DEPTH = {"SET_PERIOD", "EXCLUDE_STATION", "ACCEPT"}
NO_DATES = {"ADD_DEPTH", "DROP_DEPTH", "EXCLUDE_STATION", "ACCEPT"}
FIELDS = ["id", "station_id", "depth_cm", "start", "end", "action", "flag", "flag_other", "confidence",
          "note", "reviewer", "created_at", "updated_at", "source"]


def now():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def db():
    os.makedirs(STATE, exist_ok=True)
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    con.execute("""CREATE TABLE IF NOT EXISTS annotations (
        id TEXT PRIMARY KEY, station_id TEXT NOT NULL, depth_cm REAL, start TEXT, "end" TEXT,
        action TEXT NOT NULL, flag TEXT, flag_other TEXT, confidence TEXT, note TEXT,
        reviewer TEXT NOT NULL, created_at TEXT, updated_at TEXT, source TEXT, deleted_at TEXT)""")
    con.execute("CREATE INDEX IF NOT EXISTS ix_station ON annotations(station_id)")
    con.execute("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)")
    return con


def read_users():
    if not os.path.exists(USERS):
        return []
    with open(USERS, newline="") as fh:
        return list(csv.DictReader(fh))


def add_user(name, role="reviewer"):
    users = [u for u in read_users() if u["name"] != name]
    token = secrets.token_urlsafe(18)
    users.append({"name": name, "role": role, "token": token})
    os.makedirs(STATE, exist_ok=True)
    with open(USERS, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=["name", "role", "token"])
        w.writeheader()
        w.writerows(users)
    os.chmod(USERS, 0o600)
    return token


def clean(a, user, old=None):
    """validate one annotation coming from the page or from decisions.csv rows."""
    act = str(a.get("action", "")).upper()
    if act not in ACTIONS:
        raise ValueError(f"unknown action {act!r}")
    sid = str(a.get("station_id", "")).strip()
    if not sid:
        raise ValueError("station_id missing")
    dep = a.get("depth_cm")
    dep = None if dep in (None, "") or act in NO_DEPTH else float(dep)
    start, end = (a.get("start") or None), (a.get("end") or None)
    if act in NO_DATES:
        start = end = None
    for d in (start, end):
        if d:
            datetime.strptime(d, "%Y-%m-%d")
    if act == "SET_PERIOD" and not (start and end):
        raise ValueError("SET_PERIOD needs start and end")
    if act in ("ADD_DEPTH", "DROP_DEPTH") and dep is None:
        raise ValueError(f"{act} needs depth_cm")
    if start and end and start > end:
        raise ValueError("start after end")
    t = now()
    return {"id": old["id"] if old else (a.get("id") or str(uuid.uuid4())), "station_id": sid, "depth_cm": dep,
            "start": start, "end": end, "action": act, "flag": a.get("flag") or "",
            "flag_other": a.get("flag_other") or "", "confidence": a.get("confidence") or "",
            "note": a.get("note") or "", "reviewer": old["reviewer"] if old else user,
            "created_at": old["created_at"] if old else (a.get("created_at") or t), "updated_at": t,
            "source": old["source"] if old else (a.get("source") or "")} | \
        ({} if old or not a.get("source") or not a.get("created_at") else {"updated_at": a["created_at"]})


def insert(con, r):
    con.execute(f"INSERT OR REPLACE INTO annotations ({','.join(chr(34) + f + chr(34) for f in FIELDS)}) "
                f"VALUES ({','.join('?' * len(FIELDS))})", [r[f] for f in FIELDS])


def row(r):
    d = {f: r[f] for f in FIELDS}
    if d["depth_cm"] is not None and float(d["depth_cm"]).is_integer():
        d["depth_cm"] = int(d["depth_cm"])
    return d


def seed_once():
    con = db()
    if con.execute("SELECT v FROM meta WHERE k='seeded'").fetchone():
        return
    f = os.path.join(WEB, "data", "seed.js")
    n = 0
    if os.path.exists(f):
        txt = open(f).read().strip()
        rows = json.loads(txt[txt.index("["):txt.rindex("]") + 1])
        for a in rows:
            try:
                insert(con, clean(a, a.get("reviewer") or "earlier review"))
                n += 1
            except ValueError:
                pass
    con.execute("INSERT OR REPLACE INTO meta VALUES ('seeded', ?)", (f"{now()} ({n} rows)",))
    con.commit()
    print(f"seed: {n} earlier decisions imported from {f}")


def decisions_csv(rows):
    order = {a: i for i, a in enumerate(ACTIONS)}
    rows = sorted((r for r in rows if r["action"] != "NOTE"),
                  key=lambda r: (r["station_id"], order[r["action"]], r["start"] or ""))
    out = io.StringIO()
    w = csv.writer(out, lineterminator="\n")
    w.writerow(["station_id", "action", "depth_cm", "from", "to", "comment", "reviewer", "date_reviewed"])
    for r in rows:
        flag = r["flag_other"] if r["flag"] == "other" else r["flag"]
        comment = "; ".join(x for x in [flag, r["confidence"] and "confidence " + r["confidence"], r["note"]] if x)
        dep = "" if r["depth_cm"] is None else (int(r["depth_cm"]) if float(r["depth_cm"]).is_integer() else r["depth_cm"])
        w.writerow([r["station_id"], r["action"], dep, r["start"] or "", r["end"] or "", comment, r["reviewer"],
                    (r["updated_at"] or r["created_at"] or "")[:10]])
    return out.getvalue()


# ----------------------------------------------------------------------------- web server (standard library only)
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse


class ApiError(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code, self.msg = code, msg


def user_of(headers):
    tok = (headers.get("Authorization") or "").removeprefix("Bearer ").strip()
    for u in read_users():
        if tok and hmac.compare_digest(tok, u["token"]):
            return u
    raise ApiError(401, "Sign in with a valid access token")


def owned(con, aid, u):
    r = con.execute("SELECT * FROM annotations WHERE id=? AND deleted_at IS NULL", (aid,)).fetchone()
    if not r:
        raise ApiError(404, "annotation not found")
    if r["reviewer"] != u["name"] and u["role"] != "admin":
        raise ApiError(403, "only the author or an admin can change this annotation")
    return r


def api(method, path, query, headers, body):
    """returns (status, content_type, payload)"""
    if path == "/api/health":
        return 200, "json", {"ok": True}
    u = user_of(headers)
    con = db()
    if path == "/api/me" and method == "GET":
        return 200, "json", {"name": u["name"], "role": u["role"]}
    if path == "/api/annotations" and method == "GET":
        sid = query.get("station_id", [""])[0]
        q = "SELECT * FROM annotations WHERE deleted_at IS NULL" + (" AND station_id=?" if sid else "")
        return 200, "json", [row(r) for r in con.execute(q + " ORDER BY station_id, start", (sid,) if sid else ())]
    if path == "/api/annotations" and method == "POST":
        try:
            r = clean(body, u["name"])
        except (ValueError, TypeError) as e:
            raise ApiError(422, str(e))
        r["id"] = str(uuid.uuid4())
        insert(con, r)
        con.commit()
        return 200, "json", row(r)
    if path.startswith("/api/annotations/") and method in ("PATCH", "DELETE"):
        aid = unquote(path.rsplit("/", 1)[1])
        old = owned(con, aid, u)
        if method == "DELETE":
            con.execute("UPDATE annotations SET deleted_at=? WHERE id=?", (now(), aid))
            con.commit()
            return 200, "json", {"deleted": aid}
        try:
            r = clean(body, u["name"], old)
        except (ValueError, TypeError) as e:
            raise ApiError(422, str(e))
        insert(con, r)
        con.commit()
        return 200, "json", row(r)
    if path == "/api/import" and method == "POST":
        have = {(r["station_id"], r["action"], r["depth_cm"], r["start"], r["end"], r["reviewer"])
                for r in con.execute("SELECT * FROM annotations WHERE deleted_at IS NULL")}
        added = 0
        for a in body.get("rows", []):
            try:
                r = clean(dict(a, source=body.get("source", "import")), a.get("reviewer") or u["name"])
            except (ValueError, TypeError):
                continue
            k = (r["station_id"], r["action"], r["depth_cm"], r["start"], r["end"], r["reviewer"])
            if k in have:
                continue
            have.add(k)
            insert(con, r)
            added += 1
        con.commit()
        return 200, "json", {"added": added}
    if path == "/api/export/decisions.csv" and method == "GET":
        return 200, "csv", decisions_csv(con.execute("SELECT * FROM annotations WHERE deleted_at IS NULL").fetchall())
    raise ApiError(404, "no such API call")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=WEB, **kw)

    def log_message(self, fmt, *args):
        if "/api/" in (self.path or ""):
            sys.stderr.write("%s %s\n" % (now(), fmt % args))

    def end_headers(self):
        if not (self.path or "").startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _api(self, method):
        url = urlparse(self.path)
        body = {}
        n = int(self.headers.get("Content-Length") or 0)
        try:
            if n:
                body = json.loads(self.rfile.read(n) or b"{}")
            code, kind, out = api(method, url.path, parse_qs(url.query), self.headers, body)
        except ApiError as e:
            code, kind, out = e.code, "json", {"detail": e.msg}
        except json.JSONDecodeError:
            code, kind, out = 400, "json", {"detail": "body is not JSON"}
        data = out.encode() if kind == "csv" else json.dumps(out).encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/csv" if kind == "csv" else "application/json")
        if kind == "csv":
            self.send_header("Content-Disposition", "attachment; filename=decisions.csv")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/api/"):
            return self._api("GET")
        return super().do_GET()

    def do_POST(self):
        return self._api("POST") if self.path.startswith("/api/") else self.send_error(HTTPStatus.METHOD_NOT_ALLOWED)

    def do_PATCH(self):
        return self._api("PATCH") if self.path.startswith("/api/") else self.send_error(HTTPStatus.METHOD_NOT_ALLOWED)

    def do_DELETE(self):
        return self._api("DELETE") if self.path.startswith("/api/") else self.send_error(HTTPStatus.METHOD_NOT_ALLOWED)


def serve(host="0.0.0.0", port=8000):
    seed_once()
    if not read_users():
        print(f"No users yet: add one with  python3 app.py add-user <name> --role admin   (users file {USERS})")
    print(f"ISMN QC Review on http://{host}:{port}   page: {WEB}   annotations: {DB}")
    ThreadingHTTPServer((host, port), Handler).serve_forever()


# ----------------------------------------------------------------------------- command line
if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "add-user":
        role = sys.argv[sys.argv.index("--role") + 1] if "--role" in sys.argv else "reviewer"
        print(f"{sys.argv[2]} ({role}) token: {add_user(sys.argv[2], role)}")
        print(f"users file: {USERS}  (send each reviewer only their own token)")
    elif len(sys.argv) >= 2 and sys.argv[1] == "users":
        for u in read_users():
            print(u["name"], u["role"])
    elif len(sys.argv) >= 2 and sys.argv[1] == "export":
        sys.stdout.write(decisions_csv(db().execute("SELECT * FROM annotations WHERE deleted_at IS NULL").fetchall()))
    elif len(sys.argv) >= 2 and sys.argv[1] == "serve":
        port = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else int(os.environ.get("QC_PORT", 8000))
        host = sys.argv[sys.argv.index("--host") + 1] if "--host" in sys.argv else os.environ.get("QC_HOST", "0.0.0.0")
        serve(host, port)
    else:
        print(__doc__)
