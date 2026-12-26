"""Kjører innsamlingen for hver tilkoblede leverandør. Pålogging hentes fra tabellen credentials og gis bare til
det aktuelle scriptet. Utskriften fra scriptene vises aldri i Actions-loggen (den er offentlig); en eventuell
feilmelding lagres i databasen, uten hemmeligheter, og vises på siden «Tilkoblinger»."""
import json, os, shutil, subprocess, sys, time
from pathlib import Path
import psycopg
from credentials import decrypt, encrypt

root = Path(__file__).resolve().parent.parent
providers = json.loads((root / "site/providers.json").read_text(encoding="utf-8"))
url = os.environ["NEON_DATABASE_URL"]
slow = os.environ.get("SLOW") == "true" or time.gmtime().tm_min < 20  # trege kilder: en gang i timen

def connections():
    with psycopg.connect(url, autocommit=True) as con:
        rows = con.execute("select c.home_id, h.name, c.provider, c.data, c.last_error from credentials c join homes h on h.id = c.home_id").fetchall()
    only = os.environ.get("ONLY") or os.environ.get("WAIT_FOR")
    return [r for r in rows if not only or r[2] == only]

def waiting_for_code(row):
    if row[4]:
        return False  # koden er allerede prøvd; vent på en ny
    try:
        return bool({"DEVI_OTP", "DLINK_CODE"} & json.loads(decrypt(f"{row[0]}/{row[2]}", row[3])).keys())
    except Exception:
        return True  # vis heller feilen under enn å vente

# Paring: en engangskode varer kort, så jobben startes først og venter til koden lagres på siden.
rows = connections()
if os.environ.get("WAIT_FOR"):
    print("Klar. Lag koden i appen og lagre den på siden nå (venter i 15 minutter).", flush=True)
    end = time.time() + 900
    while not any(map(waiting_for_code, rows)):
        if time.time() > end:
            raise SystemExit("Ingen kode ble lagret.")
        time.sleep(5)
        rows = connections()
    rows = [r for r in rows if waiting_for_code(r)]

def reported_error(work, since):
    """Flere scripts avslutter med 0 og skriver heller feilen i site/<kilde>.json."""
    for f in (work / "site").glob("*.json"):
        if f.stat().st_mtime < since:
            continue
        try:
            error = json.loads(f.read_text(encoding="utf-8")).get("error")
        except Exception:
            continue
        if error:
            return str(error)
    return None

def home_url(home):
    """Hvert hjem får sine egne måletabeller (skjema h<nr>), så eksporten aldri blander to hjem.
    Går utenom «-pooler», som ikke tar imot search_path."""
    return url.replace("-pooler.", ".", 1) + ("&" if "?" in url else "?") + f"options=-csearch_path%3Dh{int(home)}"

def run(script, work, env, secrets):
    cmd = ["node" if script.endswith(".cjs") else sys.executable, str(root / "scripts" / script)]
    since = time.time() - 1
    try:
        p = subprocess.run(cmd, cwd=work, env=env, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired:
        return "tidsavbrudd"
    if p.returncode == 0:
        text = reported_error(work, since)
        if not text:
            return None
    else:
        lines = (p.stderr or p.stdout).strip().splitlines()
        text = lines[-1] if lines else f"avsluttet med kode {p.returncode}"
    for s in sorted(secrets, key=len, reverse=True):
        text = text.replace(s, "***")
    return f"{script}: {text}"[:300]

for home, home_name, name, data, _ in rows:
    p = providers.get(name)
    if not p or (p.get("slow") and not slow):
        continue
    # Egen arbeidsmappe per hjem, så to hjem med samme leverandør ikke overskriver hverandres filer.
    work = root / "work" / f"h{home}"
    (work / "site").mkdir(parents=True, exist_ok=True)
    shutil.copytree(root / "config", work / "config", dirs_exist_ok=True)  # scriptene leser config/ relativt
    try:
        fields = json.loads(decrypt(f"{home}/{name}", data))
    except Exception:
        error = "kunne ikke dekryptere (er CRED_KEY lik i GitHub og Neon?)"
    else:
        # MODE=read: salus_cloud.cjs skal aldri skrive herfra
        env = {**os.environ, **fields, "SITE": home_name, "MODE": "read", "NEON_DATABASE_URL": home_url(home)}
        with psycopg.connect(url, autocommit=True) as con:
            con.execute(f"create schema if not exists h{int(home)}")
        secrets = [*fields.values(), url, env["NEON_DATABASE_URL"], os.environ["CRED_KEY"]]
        error = next(filter(None, [run(s, work, env, secrets) for s in p["scripts"]]), None)
        # Fornyet pålogging (f.eks. nøkkelen etter paring) lagres kryptert i stedet for den gamle.
        renew = work / "renew.json"
        if renew.exists():
            sealed = encrypt(f"{home}/{name}", renew.read_text(encoding="utf-8"))
            renew.unlink()
            with psycopg.connect(url, autocommit=True) as con:
                con.execute("update credentials set data = %s where home_id = %s and provider = %s", (sealed, home, name))
    with psycopg.connect(url, autocommit=True) as con:
        con.execute("update credentials set last_used = now(), last_error = %s where home_id = %s and provider = %s", (error, home, name))
    print(f"hjem {home}, {name}: {'feil (se Tilkoblinger)' if error else 'ok'}")

# Filene får hjemmets nummer foran navnet før opplasting.
for f in root.glob("work/h*/site/*.json"):
    shutil.copy(f, root / "site" / f"{f.parts[-3]}-{f.name}")
