# smarthus

Privat smarthus-dashbord. Grunnoppsett: ingen enheter, database eller styring er satt opp ennå.

- **Innhenting:** `.github/workflows/collect.yml` (bare manuell start foreløpig) kjører `scripts/run_providers.py`, som henter pålogging fra Neon og kjører scriptene for tilkoblede leverandører.
- **Hjem:** opprettes på siden (tabellen `homes`); hver tilkobling hører til ett hjem. Datafiler får navnet `h<nr>-<kilde>.json`.
- **Tilkoblinger:** leverandører og felt står i `site/providers.json`. Pålogging lagres kryptert i tabellen `credentials` (nøkkel `CRED_KEY`, både GitHub-secret og i funksjonen `ctl`).
- **DEVIreg Smart:** `scripts/devireg/` er kopiert fra julienma/devireg-ha (GPL-3.0, se `scripts/devireg/LICENSE`). Paring: start «Koble DEVI», og lagre så engangskoden på siden.
- **Danfoss Link:** `scripts/dlink/` er kopiert fra Ole-JH/ha-danfoss-link (MIT, se `scripts/dlink/LICENSE` og `NOTICE.md`). Bare lesing. Paring: start «Koble Danfoss Link», og lagre så paringskoden fra CC-skjermen på siden.
- **Visning:** `site/index.html` på GitHub Pages, publiseres manuelt. Neon-adressene står i `site/config.js`.
- **Data og styring:** Neon-funksjonene `datafn/` og `ctl/`. Begge krever innlogging og e-post på tillatelseslisten. `ctl` styrer ingenting ennå.
- **Enheter:** legges i `config/`.

## Gjenstår
1. Legge inn `CRED_KEY` og `NEON_DATABASE_URL`, og teste lesing mot ekte leverandør.
2. DEVIreg Smart (engangskode fra DEVIsmart-appen).
3. Aqara og Miele (krever egen godkjenning; tokens skal krypteres med `scripts/credentials.py`).
4. Planlagt innsamling, deretter styring én leverandør om gangen.

## Ønsket av eieren (ikke bygget ennå)
- Oversikt per hjem, og styring.
- Drivhus er ikke en fast fane. Vil man ha det, legges det til under «Nytt hjem» og får egen fane.
