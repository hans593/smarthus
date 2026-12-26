// Tilkoblinger: lagrer pålogging til leverandører kryptert (AES-256-GCM, nøkkel CRED_KEY). Feltene kan skrives og
// slettes, men leses aldri tilbake til nettleseren. Ingen styring er slått på: den legges til én leverandør om gangen,
// med hviteliste over enheter, bekreftelse og logg. Låser skal bare kunne låses, aldri åpnes.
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

// Format: base64(iv 12 byte + chiffertekst + tag). Leverandørnavnet bindes til innholdet (AAD).
// Samme format leses av scripts/credentials.py.
async function encrypt(provider: string, fields: Record<string, string>) {
  const raw = Uint8Array.from(atob((process.env.CRED_KEY || '').trim()), c => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error('CRED_KEY');
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(provider) }, key, new TextEncoder().encode(JSON.stringify(fields))));
  return btoa(String.fromCharCode(...iv, ...data));
}

async function connections(req: Request) {
  if (req.method === 'GET') {
    const rows = await sql('select provider, updated_at, last_used, last_error from credentials');
    return json(req, { connections: rows });
  }
  if (req.method === 'DELETE') {
    await sql('delete from credentials where provider = $1', [new URL(req.url).searchParams.get('provider')]);
    return json(req, { ok: true });
  }
  if (req.method !== 'POST') return json(req, { error: 'metoden støttes ikke' }, 405);
  const body: any = await req.json().catch(() => null);
  const id = String(body?.provider || '');
  if (!Object.hasOwn(providers, id)) return json(req, { error: 'ukjent leverandør' }, 400);
  const fields: Record<string, string> = {};
  for (const name of Object.keys((providers as any)[id].fields)) {
    const v = body.fields?.[name];
    if (typeof v !== 'string' || !v.trim() || v.length > 2000) return json(req, { error: 'alle feltene må fylles ut' }, 400);
    fields[name] = v.trim();
  }
  let data: string;
  try { data = await encrypt(id, fields); } catch { return json(req, { error: 'CRED_KEY mangler eller er ugyldig i Neon' }, 503); }
  await sql(`insert into credentials (provider, data) values ($1, $2)
    on conflict (provider) do update set data = excluded.data, updated_at = now(), last_used = null, last_error = null`, [id, data]);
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
    try { return await connections(req); } catch { return json(req, { error: 'databasefeil' }, 500); }
  },
};
