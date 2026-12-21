# smarthus

Privat smarthus-dashbord. Grunnoppsett: ingen enheter, database eller styring er satt opp ennå.

- **Innhenting:** `.github/workflows/collect.yml` (bare manuell start foreløpig) kjører `scripts/collect*.py` og lagrer i Neon.
- **Visning:** `site/index.html` på GitHub Pages, publiseres manuelt. Neon-adressene står i `site/config.js`.
- **Data og styring:** Neon-funksjonene `datafn/` og `ctl/`. Begge krever innlogging og e-post på tillatelseslisten. `ctl` styrer ingenting ennå.
- **Enheter:** legges i `config/`.

## Gjenstår
1. Neon-prosjekt (Frankfurt), Google-innlogging og deploy av funksjonene.
2. Siden «Tilkoblinger» med kryptert lagring av pålogging. Innsamlingen leser foreløpig miljøvariabler.
3. Leverandører én om gangen: først lesing, deretter styring.
