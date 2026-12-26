"""Kjører innsamlingen for hver tilkoblede leverandør. Pålogging hentes fra tabellen credentials og gis bare til
det aktuelle scriptet. Utskriften fra scriptene vises aldri i Actions-loggen (den er offentlig); en eventuell
feilmelding lagres i databasen, uten hemmeligheter, og vises på siden «Tilkoblinger»."""
import json, os, subprocess, sys, time
from pathlib import Path
import psycopg
from credentials import decrypt

root = Path(__file__).resolve().parent.parent
providers = json.loads((root / "site/providers.json").read_text(encoding="utf-8"))
url = os.environ["NEON_DATABASE_URL"]
slow = os.environ.get("SLOW") == "true" or time.gmtime().tm_min < 20  # trege kilder: en gang i timen

with psycopg.connect(url, autocommit=True) as con:
    rows = con.execute("select provider, data from credentials").fetchall()

def reported_error(since):
    """Flere scripts avslutter med 0 og skriver heller feilen i site/<kilde>.json."""
    for f in (root / "site").glob("*.json"):
        if f.name == "providers.json" or f.stat().st_mtime < since:
            continue
        try:
            error = json.loads(f.read_text(encoding="utf-8")).get("error")
        except Exception:
            continue
        if error:
            return str(error)
    return None

def run(script, env, secrets):
    cmd = ["node" if script.endswith(".cjs") else sys.executable, f"scripts/{script}"]
    since = time.time() - 1
    try:
        p = subprocess.run(cmd, cwd=root, env=env, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired:
        return "tidsavbrudd"
    if p.returncode == 0:
        text = reported_error(since)
        if not text:
            return None
    else:
        lines = (p.stderr or p.stdout).strip().splitlines()
        text = lines[-1] if lines else f"avsluttet med kode {p.returncode}"
    for s in sorted(secrets, key=len, reverse=True):
        text = text.replace(s, "***")
    return f"{script}: {text}"[:300]

for name, data in rows:
    p = providers.get(name)
    if not p or (p.get("slow") and not slow):
        continue
    try:
        fields = json.loads(decrypt(name, data))
    except Exception:
        error = "kunne ikke dekryptere (er CRED_KEY lik i GitHub og Neon?)"
    else:
        env = {**os.environ, **fields, "MODE": "read"}  # MODE=read: salus_cloud.cjs skal aldri skrive herfra
        secrets = [*fields.values(), url, os.environ["CRED_KEY"]]
        error = next(filter(None, [run(s, env, secrets) for s in p["scripts"]]), None)
    with psycopg.connect(url, autocommit=True) as con:
        con.execute("update credentials set last_used = now(), last_error = %s where provider = %s", (error, name))
    print(f"{name}: {'feil (se Tilkoblinger)' if error else 'ok'}")
