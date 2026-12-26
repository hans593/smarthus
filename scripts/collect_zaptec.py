"""Henter status fra Zaptec-laderen, lagrer i Neon og skriver site/zaptec.json."""
import sys as _s, os as _o; _s.path.insert(0, _o.path.dirname(__file__)); import incr
import json, os, sys
import requests, psycopg

U, P = os.environ.get("ZAPTEC_USERNAME"), os.environ.get("ZAPTEC_PASSWORD")
if not U or not P:
    print("ZAPTEC_USERNAME/ZAPTEC_PASSWORD mangler, hopper over Zaptec"); sys.exit(0)
SITE = os.environ.get("SITE") or "Hjem"
if incr.hourly_skip("site/zaptec.json", "Zaptec"): sys.exit(0)
B = "https://api.zaptec.com"
t = requests.post(B + "/oauth/token", data={"grant_type": "password", "username": U, "password": P}, timeout=30)
if t.status_code != 200:
    raise RuntimeError("Zaptec-innlogging feilet: HTTP %s" % t.status_code)
H = {"Authorization": "Bearer " + t.json()["access_token"]}
# Kun ladere i config/zaptec.json leses (en konto kan også se andres ladere). Tom liste = ingen.
OWN = set(json.load(open("config/zaptec.json"))["chargers"])
found = requests.get(B + "/api/chargers", headers=H, timeout=30).json().get("Data") or []
chs = [c for c in found if c.get("Id") in OWN]
def num(x):
    try: return float(x)
    except Exception: return None
rows = []
for c in chs:
    st = requests.get(f"{B}/api/chargers/{c['Id']}/state", headers=H, timeout=30).json()
    s = {x["StateId"]: x.get("ValueAsString") for x in st}
    rows.append((c["Id"], c.get("Name") or c.get("DeviceId"), num(s.get(-2)), num(s.get(710)), num(s.get(513)), num(s.get(553)),
                 num(s.get(501)), num(s.get(507)), num(s.get(508)), num(s.get(509))))
with psycopg.connect(os.environ["NEON_DATABASE_URL"]) as con:
    con.execute("""create table if not exists zaptec_readings (ts timestamptz not null default now(), charger_id text, name text,
        online numeric, mode numeric, power_w numeric, session_kwh numeric, v1 numeric, i1 numeric, i2 numeric, i3 numeric)""")
    con.execute("create index if not exists zaptec_ts on zaptec_readings (ts)")
    for r in rows:
        con.execute("insert into zaptec_readings (charger_id,name,online,mode,power_w,session_kwh,v1,i1,i2,i3) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)", r)
    out = {}
    PREV, SINCE = incr.prev_entities("site/zaptec.json", "chargers", lambda e: e.get("id"))
    PREV = {k: v for k, v in (PREV or {}).items() if k in OWN} if isinstance(PREV, dict) else PREV
    for cid, name, ts, on, mo, pw, se in con.execute("select charger_id,name,ts,online,mode,power_w,session_kwh from zaptec_readings where ts > %s and charger_id = any(%s) order by ts", (SINCE or incr.window(30), list(OWN))).fetchall():
        d = out.setdefault(cid, {"id": cid, "name": name, "site": SITE, "rows": []})
        f = lambda x: None if x is None else float(x)
        d["rows"].append({"t": ts.isoformat(), "on": f(on), "m": f(mo), "w": f(pw), "kwh": f(se)})
os.makedirs("site", exist_ok=True)
out = incr.merge(out, PREV, 30)
# «found» er bare navnene kontoen ser, så eieren kan velge hvilke ladere som skal leses.
json.dump({"chargers": list(out.values()), "found": [{"id": c.get("Id"), "name": c.get("Name") or c.get("DeviceId")} for c in found]},
          open("site/zaptec.json", "w"))
print("Zaptec: ladere", len(rows))
