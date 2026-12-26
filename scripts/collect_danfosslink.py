"""Leser rom og temperaturer fra en Danfoss Link CC via Danfoss' skytjeneste og skriver site/danfosslink.json.
Bare lesing: det sendes kun GET til sentralenheten.
Første gang finnes paringskoden fra CC-skjermen (DLINK_CODE). Da pares det, og sertifikat og nøkkel legges i
renew.json, som run_providers.py lagrer kryptert i stedet for koden.
Koden i dlink/ er hentet fra https://github.com/Ole-JH/ha-danfoss-link (MIT)."""
import json, os
import psycopg
from dlink import AppIdentity, DanfossLinkClient, pair_with_code

def identity():
    if os.environ.get("DLINK_KEY"):
        return AppIdentity.from_pem(os.environ["DLINK_CERT"], os.environ["DLINK_KEY"], os.environ["DLINK_PEER"])
    who = pair_with_code(os.environ["DLINK_CODE"], name="Smarthus")
    with open("renew.json", "w") as f:  # lagres straks: koden virker bare én gang
        json.dump({"DLINK_CERT": who.cert_pem, "DLINK_KEY": who.key_pem, "DLINK_PEER": who.peer_id}, f)
    return who

def devices(rooms):
    return [{"id": str(r["id"]), "name": r.get("name") or f"Rom {r['id']}", "connected": True,
             "temp": r.get("ambientTemperature"), "target": (r.get("setpoint") or {}).get("temperature")}
            for r in rooms if "id" in r]

def main():
    client = DanfossLinkClient(identity())
    try:
        found = devices(client.get("/api/rooms") or [])
    finally:
        client.close()
    with psycopg.connect(os.environ["NEON_DATABASE_URL"]) as con:
        con.execute("""create table if not exists danfosslink_readings (ts timestamptz not null default now(),
            device_id text not null, name text, temp numeric, target numeric)""")
        for d in found:
            con.execute("insert into danfosslink_readings (device_id,name,temp,target) values (%s,%s,%s,%s)",
                        [d[k] for k in ("id", "name", "temp", "target")])
    os.makedirs("site", exist_ok=True)
    with open("site/danfosslink.json", "w", encoding="utf-8") as f:
        json.dump({"error": None if found else "fant ingen rom på sentralenheten", "devices": found}, f, ensure_ascii=False)

if __name__ == "__main__":
    main()
