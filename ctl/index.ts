// Tilkoblinger: lagrer pålogging til leverandører kryptert (AES-256-GCM, nøkkel CRED_KEY). Feltene kan skrives og
// slettes, men leses aldri tilbake til nettleseren. Styring: bare temperatur på DEVIreg-termostater og vanning med Gardena-ventiler, alt i command_whitelist,
// med bekreftelse og logg (tabellen commands). GitHub-nøkkelen legges inn på siden og lagres kryptert; uten den er styringen av. Låser skal bare kunne låses, aldri åpnes.
import providers from '../site/providers.json';
const allowed = (process.env.ALLOWED_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const origins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const issuer = process.env.NEON_AUTH_BASE_URL ? new URL(process.env.NEON_AUTH_BASE_URL).origin : '';
const b64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
let keys: any[] = []; let keysAt = 0;

async function getKeys(force = false) {
  if (!force && keys.length && Date.now() - keysAt < 600000) return keys;
  keys = ((await (await fetch(process.env.NEON_AUTH_JWKS_URL!)).json()) as any).keys || []; keysAt = Date.now(); return keys;
}
async function verify(token: string): Promise<any | null> {
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) return null;
  let head: any, payload: any;
  try { head = JSON.parse(new TextDecoder().decode(b64u(h))); payload = JSON.parse(new TextDecoder().decode(b64u(p))); } catch { return null; }
  if (head.alg !== 'EdDSA') return null;
  let k = (await getKeys()).find(x => x.kid === head.kid) || (await getKeys(true)).find(x => x.kid === head.kid);
  if (!k) return null;
  const key = await crypto.subtle.importKey('jwk', { kty: k.kty, crv: k.crv, x: k.x }, 'Ed25519', false, ['verify']);
  if (!(await crypto.subtle.verify('Ed25519', key, b64u(s), new TextEncoder().encode(h + '.' + p)))) return null;
  if (!payload.exp || payload.exp * 1000 < Date.now()) return null;
  if (payload.iss && new URL(payload.iss).origin !== issuer) return null;
  return payload;
}
export async function sql(query: string, params: unknown[] = []) {
  const u = new URL(process.env.DATABASE_URL!);
  const r = await fetch(`https://${u.host}/sql`, {
    method: 'POST', headers: { 'Neon-Connection-String': process.env.DATABASE_URL!, 'content-type': 'application/json' },
    body: JSON.stringify({ query, params }),
  });
  if (!r.ok) throw new Error('sql ' + r.status);
  return ((await r.json()) as any).rows as any[];
}

function cors(req: Request): Record<string, string> {
  const o = req.headers.get('origin') || '';
  const h: Record<string, string> = { 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Vary': 'Origin' };
  if (origins.includes(o)) h['Access-Control-Allow-Origin'] = o;
  return h;
}
const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'content-type': 'application/json', 'cache-control': 'no-store' } });

// Format: base64(iv 12 byte + chiffertekst + tag). Hjem og leverandør («1/tibber») bindes til innholdet (AAD).
// Samme format leses av scripts/credentials.py.
async function encrypt(context: string, fields: Record<string, string>) {
  const raw = Uint8Array.from(atob((process.env.CRED_KEY || '').trim()), c => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error('CRED_KEY');
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(context) }, key, new TextEncoder().encode(JSON.stringify(fields))));
  return btoa(String.fromCharCode(...iv, ...data));
}

// Kommandoen legges i kø og utføres av arbeidsflyten styr.yml (samme Python-kode som leser termostaten).
const REPO = 'hans593/smarthus';
const saved = async () => (await sql("select data from app_secrets where name = 'github'"))[0]?.data as string | undefined;
async function command(req: Request, body: any, email: string) {
  const stored = await saved();
  if (!stored) return json(req, { error: 'styring er ikke slått på ennå' }, 503);
  let token: string;
  try { token = (await decrypt('app/github', stored)).token; } catch { return json(req, { error: 'fikk ikke lest GitHub-nøkkelen, legg den inn på nytt' }, 503); }
  const home = Number(body.home_id) || 0, device = String(body.device_id || ''), temp = Number(body.temp);
  if (body.confirm !== true) return json(req, { error: 'kommandoen må bekreftes' }, 400);
  if (!(temp >= 5 && temp <= 28 && Number.isInteger(temp * 2))) return json(req, { error: 'velg 5–28 grader, i hele eller halve' }, 400);
  if (!(await sql('select 1 from command_whitelist where home_id = $1 and device_id = $2', [home, device])).length)
    return json(req, { error: 'termostaten er ikke godkjent for styring' }, 403);
  const rows = await sql(`insert into commands (home_id, device_id, temp, requested_by) select $1::int, $2::text, $3::numeric, $4::text
    where not exists (select 1 from commands where home_id = $1::int and device_id = $2::text and status in ('venter', 'sender') and created_at > now() - interval '10 minutes')
    returning id`, [home, device, temp, email]);
  if (!rows.length) return json(req, { error: 'forrige kommando er ikke ferdig ennå' }, 409);
  const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/styr.yml/dispatches`, {
    method: 'POST', body: JSON.stringify({ ref: 'main' }),
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'smarthus-ctl' },
  }).catch(() => null);
  if (!r?.ok) {
    await sql("update commands set status = 'feil', message = 'fikk ikke startet jobben', done_at = now() where id = $1", [rows[0].id]);
    return json(req, { error: 'fikk ikke startet jobben på GitHub' }, 502);
  }
  return json(req, { ok: true });
}

// Gardena: bare ventiler. Start vanning 1–30 min, eller stopp. Utføres direkte her og logges i commands
// (temp = antall minutter, 0 = stopp). Raden får status 'sender', så jobben styr.yml aldri tar den.
const GB = 'https://api.smart.gardena.dev/v1';
async function gardena(s: Record<string, string>, id: string, attributes: Record<string, unknown>) {
  const cid = s.GARDENA_CLIENT_ID;
  const get = async (url: string, init: any) => (await fetch(url, { ...init, signal: AbortSignal.timeout(8000) }));
  const t: any = await (await get('https://api.authentication.husqvarnagroup.dev/v1/oauth2/token', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cid, client_secret: s.GARDENA_CLIENT_SECRET }) })).json().catch(() => ({}));
  if (!t.access_token) throw new Error('Gardena godtok ikke nøklene');
  const h = { Authorization: 'Bearer ' + t.access_token, 'X-Api-Key': cid, 'Authorization-Provider': 'husqvarna', 'Content-Type': 'application/vnd.api+json' };
  const list: any = await (await get(GB + '/locations', { headers: h })).json().catch(() => ({}));
  for (const l of list.data || []) {
    const valve = async () => ((await (await get(`${GB}/locations/${l.id}`, { headers: h })).json().catch(() => ({}))) as any)
      .included?.find((x: any) => x.type === 'VALVE' && x.id === id);
    if (!(await valve())) continue;
    const r = await get(`${GB}/command/${encodeURIComponent(id)}`, { method: 'PUT', headers: h, body: JSON.stringify({ data: { id: 'ctl-' + Date.now(), type: 'VALVE_CONTROL', attributes } }) });
    if (!r.ok) throw new Error('Gardena svarte HTTP ' + r.status);
    await new Promise(done => setTimeout(done, 2500));
    return ((await valve().catch(() => null))?.attributes?.activity?.value ?? null) as string | null;
  }
  throw new Error('fant ikke ventilen');
}
async function water(req: Request, body: any, email: string) {
  const home = Number(body.home_id) || 0, device = String(body.device_id || ''), cmd = body.valve;
  const minutes = cmd === 'stop' ? 0 : Number(body.minutes);
  if (body.confirm !== true) return json(req, { error: 'kommandoen må bekreftes' }, 400);
  if (!['start', 'stop'].includes(cmd) || (cmd === 'start' && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 30)))
    return json(req, { error: 'vanningstid må være 1–30 minutter' }, 400);
  if (!(await sql('select 1 from command_whitelist where home_id = $1 and device_id = $2', [home, device])).length)
    return json(req, { error: 'ventilen er ikke godkjent for styring' }, 403);
  const stored = (await sql("select data from credentials where home_id = $1 and provider = 'gardena'", [home]))[0]?.data;
  if (!stored) return json(req, { error: 'Gardena er ikke koblet til' }, 503);
  // Stopp skal alltid slippe gjennom; ny start sperres mens en annen start pågår.
  const rows = await sql(`insert into commands (home_id, device_id, temp, requested_by, status) select $1::int, $2::text, $3::numeric, $4::text, 'sender'
    where $3::numeric = 0 or not exists (select 1 from commands where home_id = $1::int and device_id = $2::text and status = 'sender' and created_at > now() - interval '1 minute')
    returning id`, [home, device, minutes, email]);
  if (!rows.length) return json(req, { error: 'forrige kommando er ikke ferdig ennå' }, 409);
  let state: string | null = null, error = '';
  try {
    state = await gardena(await decrypt(`${home}/gardena`, stored), device,
      cmd === 'start' ? { command: 'START_SECONDS_TO_OVERRIDE', seconds: minutes * 60 } : { command: 'STOP_UNTIL_NEXT_TASK' });
  } catch (e) { error = String((e as Error).message).slice(0, 200); }
  await sql('update commands set status = $2, message = $3, done_at = now() where id = $1',
    [rows[0].id, error ? 'feil' : 'ok', error || (state ? 'ventilen melder ' + state : 'sendt, ikke bekreftet')]);
  return error ? json(req, { error }, 502) : json(req, { ok: true, state });
}

async function decrypt(context: string, stored: string): Promise<Record<string, string>> {
  const raw = Uint8Array.from(atob((process.env.CRED_KEY || '').trim()), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const all = Uint8Array.from(atob(stored), c => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12), additionalData: new TextEncoder().encode(context) }, key, all.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

// Hjem og tilkoblinger. Hver tilkobling hører til ett hjem; sletting av et hjem sletter tilkoblingene.
async function connections(req: Request, email: string) {
  const q = new URL(req.url).searchParams;
  if (req.method === 'GET') {
    return json(req, {
      homes: await sql('select id, name from homes order by id'),
      connections: await sql('select home_id, provider, updated_at, last_used, last_error from credentials'),
      controlKey: !!(await saved()),
      control: await sql('select home_id, device_id from command_whitelist'),
      commands: await sql('select home_id, device_id, temp, status, message, created_at from commands order by id desc limit 20'),
    });
  }
  if (req.method === 'DELETE') {
    if (q.has('github')) { await sql("delete from app_secrets where name = 'github'"); return json(req, { ok: true }); }
    const home = Number(q.get('home')) || 0;
    if (q.get('provider')) await sql('delete from credentials where home_id = $1 and provider = $2', [home, q.get('provider')]);
    else await sql('delete from homes where id = $1', [home]);
    return json(req, { ok: true });
  }
  if (req.method !== 'POST') return json(req, { error: 'metoden støttes ikke' }, 405);
  const body: any = await req.json().catch(() => null);
  if (body?.github !== undefined) {
    const token = String(body.github).trim();
    if (!/^github_pat_\w{20,}$/.test(token)) return json(req, { error: 'lim inn en «fine-grained» nøkkel som begynner med github_pat_' }, 400);
    let enc: string;
    try { enc = await encrypt('app/github', { token }); } catch { return json(req, { error: 'CRED_KEY mangler eller er ugyldig i Neon' }, 503); }
    await sql(`insert into app_secrets (name, data) values ('github', $1) on conflict (name) do update set data = excluded.data, updated_at = now()`, [enc]);
    return json(req, { ok: true });
  }
  if (body?.valve !== undefined) return water(req, body, email);
  if (body?.device_id !== undefined) return command(req, body, email);
  if (typeof body?.home === 'string') {
    const name = body.home.trim();
    if (!name || name.length > 60) return json(req, { error: 'skriv et navn på hjemmet' }, 400);
    const rows = await sql('insert into homes (name) values ($1) on conflict (name) do nothing returning id', [name]);
    return rows.length ? json(req, { ok: true }) : json(req, { error: 'du har allerede et hjem med det navnet' }, 409);
  }
  const home = Number(body?.home_id) || 0;
  if (!(await sql('select 1 from homes where id = $1', [home])).length) return json(req, { error: 'velg et hjem' }, 400);
  const id = String(body?.provider || '');
  if (!Object.hasOwn(providers, id)) return json(req, { error: 'ukjent leverandør' }, 400);
  const fields: Record<string, string> = {};
  for (const name of Object.keys((providers as any)[id].fields)) {
    const v = body.fields?.[name];
    if (typeof v !== 'string' || !v.trim() || v.length > 2000) return json(req, { error: 'alle feltene må fylles ut' }, 400);
    fields[name] = v.trim();
  }
  let data: string;
  try { data = await encrypt(`${home}/${id}`, fields); } catch { return json(req, { error: 'CRED_KEY mangler eller er ugyldig i Neon' }, 503); }
  await sql(`insert into credentials (home_id, provider, data) values ($1, $2, $3)
    on conflict (home_id, provider) do update set data = excluded.data, updated_at = now(), last_used = null, last_error = null`, [home, id, data]);
  return json(req, { ok: true });
}

export default {
  async fetch(req: Request) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    const h = req.headers.get('authorization') || '';
    if (!h.toLowerCase().startsWith('bearer ')) return json(req, { error: 'unauthorized' }, 401);
    let payload: any; try { payload = await verify(h.slice(7)); } catch { payload = null; }
    if (!payload) return json(req, { error: 'unauthorized' }, 401);
    let email: string | null = typeof payload.email === 'string' ? payload.email.toLowerCase() : null;
    if (!email && payload.sub) email = (await sql('select email from neon_auth."user" where id = $1', [payload.sub]))[0]?.email?.toLowerCase() ?? null;
    if (!email || !allowed.includes(email)) return json(req, { error: 'forbidden' }, 403);
    try { return await connections(req, email); } catch { return json(req, { error: 'databasefeil' }, 500); }
  },
};
