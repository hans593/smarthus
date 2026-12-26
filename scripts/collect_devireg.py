"""Leser DEVIreg Smart-termostater via Danfoss' skytjeneste, lagrer i Neon og skriver site/devireg.json.
Bare lesing: ingen av metodene som endrer noe på termostaten kalles.
Første gang finnes en engangskode (DEVI_OTP). Da pares det, og nøkkelen legges i renew.json, som
run_providers.py lagrer kryptert i stedet for koden."""
import asyncio, json, os, sys, time
import psycopg
from devireg.api import DeviRegHouse, Room, pair
from devireg.dominion import Code

async def paired():
    if os.environ.get("DEVI_KEY"):
        return os.environ["DEVI_KEY"], json.loads(os.environ["DEVI_ROOMS"])
    result = await pair(os.environ["DEVI_OTP"].strip(), "Smarthus")
    rooms = [[r.peer_id, r.name] for r in result.rooms]
    with open("renew.json", "w") as f:  # lagres straks: koden virker bare én gang
        json.dump({"DEVI_KEY": result.private_key, "DEVI_ROOMS": json.dumps(rooms)}, f)
    return result.private_key, rooms

async def read(key, rooms, wait=45):
    house = DeviRegHouse(key, [Room(peer_id=p, name=n) for p, n in rooms])
    await house.start()
    try:
        end = time.monotonic() + wait
        while time.monotonic() < end:
            await asyncio.sleep(1)
            if all(t.connected and t.control_state is not None and t.regulated_temperature is not None
                   for t in house.thermostats.values()):
                await asyncio.sleep(3)  # litt ekstra for resten av verdiene
                break
        return [{"id": t_id[:12], "name": t.name, "connected": t.connected,
                 "temp": t.regulated_temperature, "floor": t.measured(Code.HEATING_TEMPERATURE_FLOOR),
                 "room": t.measured(Code.HEATING_TEMPERATURE_ROOM), "target": t.target_temperature,
                 "mode": t.mode, "power": t.heater_power} for t_id, t in house.thermostats.items()]
    finally:
        await house.stop()

async def main():
    key, rooms = await paired()
    devices = await read(key, rooms)
    with psycopg.connect(os.environ["NEON_DATABASE_URL"]) as con:
        con.execute("""create table if not exists devireg_readings (ts timestamptz not null default now(),
            device_id text not null, name text, temp numeric, floor numeric, room numeric, target numeric, mode text, power int)""")
        for d in devices:
            if d["connected"]:
                con.execute("insert into devireg_readings (device_id,name,temp,floor,room,target,mode,power) values (%s,%s,%s,%s,%s,%s,%s,%s)",
                            [d[k] for k in ("id", "name", "temp", "floor", "room", "target", "mode", "power")])
    os.makedirs("site", exist_ok=True)
    missing = [d["name"] for d in devices if not d["connected"]]
    with open("site/devireg.json", "w", encoding="utf-8") as f:
        json.dump({"error": "ingen kontakt med " + ", ".join(missing) if missing else None, "devices": devices}, f, ensure_ascii=False)

if __name__ == "__main__":
    asyncio.run(main())
