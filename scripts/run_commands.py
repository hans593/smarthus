"""Utfører temperaturkommandoer til DEVIreg fra tabellen commands (lagt inn av ctl-funksjonen).
Sikringer: bare termostater i command_whitelist, 5–28 grader, kommandoer eldre enn 10 minutter utføres ikke,
hver kommando utføres høyst én gang, og resultatet logges i tabellen."""
import asyncio, json, os, time
import psycopg
from credentials import decrypt
from devireg.api import DeviRegHouse, Room

LOW, HIGH = 5, 28

async def send(key, peer, name, temp, servers=None, wait=45):
    """Setter ønsket temperatur og returnerer det termostaten melder tilbake."""
    house = DeviRegHouse(key, [Room(peer_id=peer, name=name)], servers)
    await house.start()
    try:
        t = house.thermostats[peer]
        end = time.monotonic() + wait
        while not (t.connected and t.control_state is not None):
            if time.monotonic() > end:
                raise RuntimeError("ingen kontakt med termostaten, ingenting ble sendt")
            await asyncio.sleep(0.5)
        await t.set_target_temperature(temp)
        end = time.monotonic() + 20
        while time.monotonic() < end:
            await asyncio.sleep(0.5)
            if t.target_temperature is not None and abs(t.target_temperature - temp) < 0.3:
                return t.target_temperature
        raise RuntimeError("sendt, men termostaten bekreftet ikke ny temperatur")
    finally:
        await house.stop()

def main():
    with psycopg.connect(os.environ["NEON_DATABASE_URL"], autocommit=True) as con:
        con.execute("update commands set status='utløpt', done_at=now() where status='venter' and created_at < now() - interval '10 minutes'")
        while True:
            row = con.execute("""update commands set status='sender' where id = (select id from commands
                where status='venter' order by id limit 1 for update skip locked) returning id, home_id, device_id, temp""").fetchone()
            if not row:
                break
            cid, home, device, temp = row
            try:
                temp = float(temp)
                if not LOW <= temp <= HIGH:
                    raise RuntimeError("temperaturen er utenfor tillatt område")
                if not con.execute("select 1 from command_whitelist where home_id=%s and device_id=%s", (home, device)).fetchone():
                    raise RuntimeError("termostaten er ikke godkjent for styring")
                cred = con.execute("select data from credentials where home_id=%s and provider='devireg'", (home,)).fetchone()
                if not cred:
                    raise RuntimeError("DEVIreg er ikke koblet til")
                fields = json.loads(decrypt(f"{home}/devireg", cred[0]))
                rooms = [r for r in json.loads(fields["DEVI_ROOMS"]) if r[0].startswith(device)]
                if len(device) != 12 or len(rooms) != 1:
                    raise RuntimeError("fant ikke termostaten")
                got = asyncio.run(send(fields["DEVI_KEY"], rooms[0][0], rooms[0][1], temp))
                status, message = "ok", f"termostaten melder {got:g} °C"
            except Exception as e:  # feilteksten lagres i databasen, aldri i den offentlige loggen
                status, message = "feil", str(e)[:200]
            con.execute("update commands set status=%s, message=%s, done_at=now() where id=%s", (status, message, cid))
            print(f"Kommando {cid}: {status}")

if __name__ == "__main__":
    main()
