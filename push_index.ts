// =====================================================================
//  Grafik OSK – funkcja „push” (Supabase Edge Function)
//  Co minutę (z harmonogramu w bazie) wysyła powiadomienia push:
//  przypomnienia przed jazdą i informacje o zmianach w grafiku.
//  Klucze powiadomień (VAPID) tworzy sama przy pierwszym uruchomieniu i trzyma w bazie.
//  Telefony z aplikacją Android (Firebase) mają endpoint „fcm:<token>” – do nich
//  wysyłka idzie przez Firebase Cloud Messaging; potrzebny sekret FCM_KONTO
//  (JSON konta usługi Firebase, wklejony w Supabase → Edge Functions → Secrets).
// =====================================================================
const SB_URL = 'https://scvajsnahrydtxgqrhas.supabase.co';
const SB_KEY = 'sb_publishable_sbZz3s5OJujSJ75VQqc5UQ_nfwqToxx';   // klucz publiczny (ten sam co w index.html)
const KONTAKT = 'mailto:sleschgsm@wp.pl';

// ---- Web Push (RFC 8291 aes128gcm + VAPID RFC 8292), tylko WebCrypto – bez bibliotek ----
const enc = new TextEncoder();
const b64u = buf => { let s = ''; new Uint8Array(buf).forEach(b => s += String.fromCharCode(b)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const ub64u = str => { const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4)); return Uint8Array.from(s, c => c.charCodeAt(0)); };
const laczB = (...cz) => { const n = cz.reduce((a, c) => a + c.length, 0), w = new Uint8Array(n); let o = 0; for (const c of cz) { w.set(c, o); o += c.length; } return w; };
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
async function noweKluczeVapid() {
  const p = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return { pub: b64u(await crypto.subtle.exportKey('raw', p.publicKey)), priv: await crypto.subtle.exportKey('jwk', p.privateKey) };
}
async function naglowekVapid(endpoint, klucze, kontakt) {
  const aud = new URL(endpoint).origin;
  const h = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const c = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: kontakt })));
  const k = await crypto.subtle.importKey('jwk', { ...klucze.priv, key_ops: ['sign'] }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, enc.encode(h + '.' + c));
  return `vapid t=${h}.${c}.${b64u(sig)}, k=${klucze.pub}`;
}
async function szyfruj(tekst, p256dh, authB64) {
  const uaPub = ub64u(p256dh), auth = ub64u(authB64);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const wsp = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, wsp, laczB(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const kk = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const szyfr = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, kk, laczB(enc.encode(tekst), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);   // 4096
  return laczB(salt, rs, new Uint8Array([asPub.length]), asPub, szyfr);
}
async function wyslijPush(sub, dane, klucze, kontakt) {
  const body = await szyfruj(JSON.stringify(dane), sub.p256dh, sub.auth);
  const r = await fetch(sub.endpoint, { method: 'POST', body, headers: {
    'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '1800', Urgency: 'high',
    Authorization: await naglowekVapid(sub.endpoint, klucze, kontakt) } });
  return r.status;
}

// ---- Firebase Cloud Messaging (HTTP v1) – token OAuth2 z konta usługi, podpis RS256 przez WebCrypto ----
let fcmKonto = null, fcmToken = null, fcmWaznyDo = 0;
function kontoFcm() {
  if (fcmKonto) return fcmKonto;
  const t = Deno.env.get('FCM_KONTO');
  if (!t) throw new Error('Brak sekretu FCM_KONTO');
  fcmKonto = JSON.parse(t);
  return fcmKonto;
}
async function tokenFcm() {
  if (fcmToken && Date.now() < fcmWaznyDo) return fcmToken;
  const k = kontoFcm(), teraz = Math.floor(Date.now() / 1000);
  const h = b64u(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const c = b64u(enc.encode(JSON.stringify({ iss: k.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: teraz, exp: teraz + 3600 })));
  const pem = k.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), z => z.charCodeAt(0));
  const klucz = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', klucz, enc.encode(h + '.' + c));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${h}.${c}.${b64u(sig)}` }) });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('FCM OAuth: ' + r.status + ' ' + JSON.stringify(j));
  fcmToken = j.access_token; fcmWaznyDo = Date.now() + (Math.max(60, (j.expires_in || 3600) - 300)) * 1000;
  return fcmToken;
}
// zwraca { status, usun } – usun=true, gdy token telefonu jest już nieważny
async function wyslijFcm(token, dane) {
  const k = kontoFcm();
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${k.project_id}/messages:send`, { method: 'POST',
    headers: { Authorization: 'Bearer ' + await tokenFcm(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token, android: { priority: 'high', ttl: '1800s' },
      data: { t: String(dane.t || ''), b: String(dane.b || ''), tag: String(dane.tag || '') } } }) });
  const t = await r.text();
  return { status: r.status, usun: r.status === 404 || /UNREGISTERED|registration token is not a valid/i.test(t) };
}

async function rpc(fn, args) {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, { method: 'POST',
    headers: { apikey: SB_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  const t = await r.text();
  if (!r.ok) throw new Error(`${fn}: ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
}

Deno.serve(async req => {
  const sekret = req.headers.get('x-sekret') || '';
  try {
    let klucze = await rpc('push_klucze', { p_sekret: sekret });
    if (!klucze || !klucze.pub) {
      const nowe = await noweKluczeVapid();
      await rpc('push_zapisz_klucze', { p_sekret: sekret, p_pub: nowe.pub, p_priv: nowe.priv });
      klucze = await rpc('push_klucze', { p_sekret: sekret });
    }
    const lista = await rpc('push_kolejka', { p_sekret: sekret }) || [];
    let ok = 0;
    for (const p of lista) {
      const dane = { t: p.tytul, b: p.tresc, tag: p.tag };
      let status = 0, usun = false;
      if (p.endpoint.startsWith('fcm:')) {
        try { const w = await wyslijFcm(p.endpoint.slice(4), dane); status = w.status; usun = w.usun; } catch (_) { status = 0; }
      } else {
        try { status = await wyslijPush(p, dane, klucze, KONTAKT); } catch (_) { status = 0; }
        usun = status === 404 || status === 410;
      }
      const udane = status >= 200 && status < 300;
      if (udane) ok++;
      await rpc('push_wynik', { p_sekret: sekret, p_sub: p.sub_id, p_ok: udane, p_usun: usun }).catch(() => {});
    }
    return new Response(JSON.stringify({ do_wyslania: lista.length, wyslano: ok }), { headers: { 'Content-Type': 'application/json' } });
  } catch (e) {
    return new Response(JSON.stringify({ blad: String(e && e.message || e) }), { status: /BRAK_UPRAWNIEN/.test(String(e)) ? 403 : 500, headers: { 'Content-Type': 'application/json' } });
  }
});
