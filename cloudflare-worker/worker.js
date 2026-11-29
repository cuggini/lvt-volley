const JSON_PATH = "data/risultati.json";

export default {
  // eseguito da Cloudflare a orari fissi (Cron Trigger, ogni 30 minuti): promemoria automatici delle partite
  async scheduled(event, env, ctx) {
    ctx.waitUntil(giroPromemoria(env).catch(e => console.log("promemoria:", e.message)));
  },
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const allowed = env.ALLOWED_ORIGIN || "";
    const cors = {
      "Access-Control-Allow-Origin": allowed && origin === allowed ? origin : allowed,
      "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin"
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (url.pathname === "/evento") return registraVisita(request, env, cors);
    if (url.pathname === "/stats") return statistiche(request, env, cors);
    if (url.pathname.startsWith("/push/")) return gestisciPush(request, env, cors, url.pathname);
    if (url.pathname.startsWith("/live")) return gestisciLive(request, env, cors, url.pathname);
    if (url.pathname === "/calendario.ics") return calendarioIcs(url);
    if (url.pathname === "/promemoria") return impostaPromemoria(request, env, cors);
    if (url.pathname === "/auth") {
      if (request.method !== "POST") return json({ error: "Metodo non consentito" }, 405, cors);
      let authBody;
      try { authBody = await request.json(); } catch { return json({ error: "JSON non valido" }, 400, cors); }
      const supplied = String(authBody.password || "").trim();
      const configured = String(env.ADMIN_PASSWORD || "").trim();
      const admin = !!configured && supplied === configured;
      const notifiche = !admin && passwordNotifiche(env, supplied);   // utenza che gestisce solo le notifiche
      const tipo = (authBody.tipo === "ripristino" ? "ripristino" : "login") + (notifiche ? " · solo notifiche" : "");
      await registraAccessoAdmin(request, env, admin || notifiche, tipo);
      if (!admin && !notifiche) return json({ error: "Password errata" }, 401, cors);
      return json({ ok: true, ruolo: admin ? "admin" : "notifiche" }, 200, cors);
    }
    if (url.pathname !== "/results") return json({ error: "Endpoint non trovato" }, 404, cors);
    if (request.method === "GET") {
      try {
        const file = await githubFile(env);
        const dati = JSON.parse(decodeURIComponent(escape(atob(file.content.replace(/\n/g, "")))));
        if (file._scadenza) dati._tokenScadenza = file._scadenza;   // scadenza della chiave GitHub (avviso in admin)
        return json(dati, 200, cors);
      } catch (e) {
        if (/^401/.test(e.message)) return json({ error: "La chiave di accesso a GitHub (GH_TOKEN) è scaduta o non valida.", token: true }, 502, cors);
        return json({ error: "Impossibile leggere risultati.json: " + e.message }, 502, cors);
      }
    }
    if (request.method !== "PUT") return json({ error: "Metodo non consentito" }, 405, cors);
    let body;
    try { body = await request.json(); } catch { return json({ error: "JSON non valido" }, 400, cors); }
    if (!env.ADMIN_PASSWORD || String(body.password || "").trim() !== String(env.ADMIN_PASSWORD).trim()) {
      return json({ error: "Password errata" }, 401, cors);
    }
    if (!Array.isArray(body.partite)) return json({ error: "Il campo partite deve essere un array" }, 400, cors);
    const clean = body.partite.map((m, i) => ({
      id: Number(m.id ?? i + 1),
      data: String(m.data || ""),
      ora: String(m.ora || ""),
      gara: String(m.gara || ""),
      competizione: String(m.competizione || ""),
      squadraCasa: String(m.squadraCasa || ""),
      squadraOspite: String(m.squadraOspite || ""),
      setCasa: Number(m.setCasa || 0),
      setOspite: Number(m.setOspite || 0),
      punteggiSet: Array.isArray(m.punteggiSet) ? m.punteggiSet.map(String) : [],
      campo: String(m.campo || ""),
      ...extraPartita(m)
    }));
    try {
      let current = null;
      try { current = await githubFile(env); } catch (e) {
        if (!String(e.message).includes("404")) throw e;
      }
      // Allenamenti: se l'admin li manda li salvo, altrimenti tengo quelli già presenti nel file
      let allenamenti;
      if (body.allenamenti !== undefined) allenamenti = pulisciAllenamenti(body.allenamenti);
      else if (current) {
        try { allenamenti = JSON.parse(decodeURIComponent(escape(atob(current.content.replace(/\n/g, ""))))).allenamenti; } catch {}
      }
      // Tornei (piazzamento finale): come per gli allenamenti, se l'admin non li manda tengo quelli presenti
      let tornei;
      if (body.tornei !== undefined) tornei = pulisciTornei(body.tornei);
      else if (current) {
        try { tornei = JSON.parse(decodeURIComponent(escape(atob(current.content.replace(/\n/g, ""))))).tornei; } catch {}
      }
      const dati = { partite: clean, ...(allenamenti ? { allenamenti } : {}), ...(tornei && tornei.length ? { tornei } : {}) };
      const content = btoa(unescape(encodeURIComponent(JSON.stringify(dati, null, 2) + "\n")));
      const api = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${JSON_PATH}`;
      const resp = await fetch(api, {
        method: "PUT",
        headers: ghHeaders(env),
        body: JSON.stringify({
          message: "Aggiorna risultati volley",
          content,
          branch: env.GH_BRANCH || "main",
          ...(current?.sha ? { sha: current.sha } : {})
        })
      });
      if (!resp.ok) throw new Error(`${resp.status} ${await resp.text()}`);
      return json({ ok: true, partite: clean, ...(allenamenti ? { allenamenti } : {}), ...(tornei ? { tornei } : {}) }, 200, cors);
    } catch (e) {
      return json({ error: "Scrittura su GitHub fallita: " + e.message }, 502, cors);
    }
  }
};

// ================= STATISTICHE ANONIME =================
// Archivio: database Cloudflare D1 collegato al Worker con il nome "DB".
// Si salva solo: giorno, ora, un codice casuale del telefono (non riconducibile a una persona),
// tipo di dispositivo e quali sezioni/funzioni sono state usate. Nessun cookie, nessun indirizzo IP.
let tabellePronte = false;
async function preparaTabelle(env) {
  if (tabellePronte || !env.DB) return !!env.DB;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS visite (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, giorno TEXT, ora INTEGER,
      vid TEXT, nuovo INTEGER, seguito INTEGER, interno INTEGER, modalita TEXT, dispositivo TEXT, durata INTEGER,
      viste TEXT, funzioni TEXT, errori TEXT)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS visite_giorno ON visite(giorno)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS iscrizioni (endpoint TEXT PRIMARY KEY, dati TEXT, ts INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS notifiche (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, titolo TEXT, testo TEXT, url TEXT)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS impostazioni (nome TEXT PRIMARY KEY, valore TEXT)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS promemoria_inviati (chiave TEXT PRIMARY KEY, ts INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS live (id INTEGER PRIMARY KEY, dati TEXT, ts INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS accessi_admin (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, esito TEXT,
      tipo TEXT, dispositivo TEXT, browser TEXT, luogo TEXT)`),
  ]);
  try { await env.DB.prepare(`ALTER TABLE notifiche ADD COLUMN tipo TEXT`).run(); } catch (e) {}   // già presente
  tabellePronte = true;
  return true;
}
function oraRoma(ts = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return { giorno: `${p.year}-${p.month}-${p.day}`, ora: Number(p.hour) };
}
function contatori(o, ammessi) {   // {nome: numero} con nomi semplici e numeri piccoli
  const out = {};
  if (o && typeof o === "object") for (const [k, v] of Object.entries(o).slice(0, 40))
    if (/^[a-z0-9_-]{1,30}$/.test(k) && Number.isFinite(+v) && +v > 0) out[k] = Math.min(+v, 50);
  return JSON.stringify(out);
}
async function registraVisita(request, env, cors) {
  if (request.method !== "POST") return new Response(null, { status: 204, headers: cors });
  try {
    if (!(await preparaTabelle(env))) return new Response(null, { status: 204, headers: cors });
    const testo = await request.text();
    if (testo.length > 4000) return new Response(null, { status: 204, headers: cors });
    const b = JSON.parse(testo), { giorno, ora } = oraRoma();
    await env.DB.prepare(`INSERT INTO visite (ts, giorno, ora, vid, nuovo, seguito, interno, modalita, dispositivo, durata, viste, funzioni, errori)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
      Date.now(), giorno, ora, /^[a-f0-9]{8,32}$/.test(b.vid || "") ? b.vid : "anonimo", b.nuovo ? 1 : 0, b.seguito ? 1 : 0,
      b.interno ? 1 : 0, b.modalita === "app" ? "app" : "browser",
      ["telefono", "tablet", "computer"].includes(b.dispositivo) ? b.dispositivo : "altro",
      Math.max(0, Math.min(Number(b.durata) || 0, 7200)), contatori(b.viste), contatori(b.funzioni), contatori(b.errori)).run();
    if (Math.random() < 0.02)   // ogni tanto cancello i dati più vecchi di 13 mesi
      await env.DB.prepare(`DELETE FROM visite WHERE ts < ?`).bind(Date.now() - 400 * 864e5).run();
  } catch (e) { /* le statistiche non devono mai disturbare il sito */ }
  return new Response(null, { status: 204, headers: cors });
}
function leggiDispositivo(ua) {
  const dispositivo = /iPad|Tablet/i.test(ua) ? "tablet" : /Mobi|Android|iPhone/i.test(ua) ? "telefono" : "computer";
  const sistema = /Android/i.test(ua) ? "Android" : /iPhone|iPad|iOS/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows" : /Mac OS/i.test(ua) ? "Mac" : /Linux/i.test(ua) ? "Linux" : "";
  const browser = /SamsungBrowser/i.test(ua) ? "Samsung Internet" : /Edg\//i.test(ua) ? "Edge" : /Firefox|FxiOS/i.test(ua) ? "Firefox"
    : /Chrome|CriOS/i.test(ua) ? "Chrome" : /Safari/i.test(ua) ? "Safari" : "altro";
  return { dispositivo, browser: [browser, sistema].filter(Boolean).join(" su ") };
}
async function registraAccessoAdmin(request, env, ok, tipo) {
  try {
    if (!(await preparaTabelle(env))) return;
    const { dispositivo, browser } = leggiDispositivo(request.headers.get("User-Agent") || "");
    const cf = request.cf || {};
    const luogo = [cf.city, cf.country].filter(Boolean).join(", ");
    await env.DB.prepare(`INSERT INTO accessi_admin (ts, esito, tipo, dispositivo, browser, luogo) VALUES (?,?,?,?,?,?)`)
      .bind(Date.now(), ok ? "ok" : "password errata", tipo, dispositivo, browser, luogo).run();
  } catch (e) {}
}
async function statistiche(request, env, cors) {
  if (request.method !== "POST") return json({ error: "Metodo non consentito" }, 405, cors);
  let b; try { b = await request.json(); } catch { return json({ error: "JSON non valido" }, 400, cors); }
  if (!env.ADMIN_PASSWORD || String(b.password || "").trim() !== String(env.ADMIN_PASSWORD).trim())
    return json({ error: "Password errata" }, 401, cors);
  if (!(await preparaTabelle(env))) return json({ error: "archivio non configurato: collega al Worker un database D1 con il nome DB" }, 501, cors);
  const giorni = Math.max(1, Math.min(Number(b.giorni) || 30, 365));
  const dal = oraRoma(Date.now() - (giorni - 1) * 864e5).giorno;
  const righe = (await env.DB.prepare(`SELECT giorno, ora, vid, nuovo, seguito, modalita, dispositivo, durata, viste, funzioni, errori
    FROM visite WHERE interno = 0 AND giorno >= ? ORDER BY ts`).bind(dal).all()).results || [];
  // per la fedeltà mi serve anche lo storico precedente dei codici
  const storico = (await env.DB.prepare(`SELECT vid, MIN(giorno) AS primo, GROUP_CONCAT(DISTINCT giorno) AS giorni
    FROM visite WHERE interno = 0 AND seguito = 0 GROUP BY vid`).all()).results || [];
  const interne = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM visite WHERE interno = 1 AND seguito = 0 AND giorno >= ?`).bind(dal).first()) || { n: 0 };
  const accessi = (await env.DB.prepare(`SELECT ts, esito, tipo, dispositivo, browser, luogo FROM accessi_admin ORDER BY ts DESC LIMIT 40`).all()).results || [];
  return json({ giorni, dal, righe, storico, visiteInterne: interne.n, accessi }, 200, cors);
}

// ================= NOTIFICHE SUI TELEFONI (Web Push) =================
// Le chiavi di firma (VAPID) vengono create da sole la prima volta e salvate nel database.
// La notifica parte "vuota": il telefono, ricevuta la spinta, chiede a /push/ultima il testo da mostrare.
const SITO = "https://cuggini.github.io/lvt-volley/";
const LOTTO = 40;   // telefoni avvisati per ogni chiamata (limite di richieste del piano gratuito Cloudflare)
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const testoB64u = t => b64u(new TextEncoder().encode(t));
async function chiaviVapid(env) {
  const r = await env.DB.prepare(`SELECT valore FROM impostazioni WHERE nome = 'vapid'`).first();
  if (r) return JSON.parse(r.valore);
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const chiavi = { privata: await crypto.subtle.exportKey("jwk", k.privateKey), pubblica: b64u(await crypto.subtle.exportKey("raw", k.publicKey)) };
  await env.DB.prepare(`INSERT OR IGNORE INTO impostazioni (nome, valore) VALUES ('vapid', ?)`).bind(JSON.stringify(chiavi)).run();
  const salvata = await env.DB.prepare(`SELECT valore FROM impostazioni WHERE nome = 'vapid'`).first();
  return JSON.parse(salvata.valore);
}
async function firmaVapid(chiavi, endpoint) {
  const aud = new URL(endpoint).origin;
  const intest = testoB64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const corpo = testoB64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITO }));
  const chiave = await crypto.subtle.importKey("jwk", chiavi.privata, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const firma = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, chiave, new TextEncoder().encode(`${intest}.${corpo}`));
  return `vapid t=${intest}.${corpo}.${b64u(firma)}, k=${chiavi.pubblica}`;
}
const passwordNotifiche = (env, pw) => !!(env.NEWS_PASSWORD && String(pw || "").trim() && String(pw).trim() === String(env.NEWS_PASSWORD).trim());
const passwordOk = (env, pw, anchePapa) => {
  const p = String(pw || "").trim();
  if (!p) return false;
  if (env.ADMIN_PASSWORD && p === String(env.ADMIN_PASSWORD).trim()) return true;
  return !!(anchePapa && env.LIVE_PASSWORD && p === String(env.LIVE_PASSWORD).trim());
};
async function creaNotifica(env, titolo, testo, tipo = "news", url = SITO) {
  titolo = String(titolo || "LVT Volley").slice(0, 80); testo = String(testo || "").slice(0, 300);
  const r = await env.DB.prepare(`INSERT INTO notifiche (ts, titolo, testo, url, tipo) VALUES (?,?,?,?,?)`).bind(Date.now(), titolo, testo, url, tipo).run();
  return r.meta.last_row_id;
}
const SOLO_NEWS = `COALESCE(tipo, 'news') = 'news'`;   // i promemoria automatici non entrano nell'archivio news
async function inviaLotto(env, da) {   // avvisa i telefoni da "da" in poi, LOTTO alla volta
  const chiavi = await chiaviVapid(env);
  const subs = (await env.DB.prepare(`SELECT endpoint FROM iscrizioni ORDER BY ts LIMIT ? OFFSET ?`).bind(LOTTO, da).all()).results || [];
  let inviate = 0, scadute = [];
  await Promise.all(subs.map(async ({ endpoint }) => {
    try {
      const r = await fetch(endpoint, { method: "POST", headers: { Authorization: await firmaVapid(chiavi, endpoint), TTL: "86400", Urgency: "high", "Content-Length": "0" } });
      if (r.status === 404 || r.status === 410) scadute.push(endpoint); else if (r.ok) inviate++;
    } catch (e) {}
  }));
  for (const e of scadute) await env.DB.prepare(`DELETE FROM iscrizioni WHERE endpoint = ?`).bind(e).run();
  const totale = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM iscrizioni`).first()).n;
  const prossimo = da - scadute.length + subs.length;
  return { inviate, rimosse: scadute.length, prossimo: subs.length === LOTTO && prossimo < totale ? prossimo : null, totale };
}
function tipoDispositivo(ua) {
  ua = String(ua || "");
  if (/iPhone|iPod/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android" : "Tablet Android";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "PC Windows";
  if (/Linux|CrOS/.test(ua)) return "Computer";
  return "Sconosciuto";
}
async function gestisciPush(request, env, cors, path) {
  if (!(await preparaTabelle(env))) return json({ error: "archivio non configurato: collega al Worker un database D1 con il nome DB" }, 501, cors);
  try {
    if (path === "/push/chiave") return json({ chiave: (await chiaviVapid(env)).pubblica }, 200, cors);
    if (path === "/push/ultima") {   // l'ultima news inviata (o rimandata): il clic apre il sito su quella news
      const n = await env.DB.prepare(`SELECT id, ts, titolo, testo, url, tipo FROM notifiche ORDER BY ts DESC, id DESC LIMIT 1`).first();
      if (!n) return json({ titolo: "LVT Volley", testo: "Nuova comunicazione della squadra", url: SITO }, 200, cors);
      return json({ id: n.id, ts: n.ts, titolo: n.titolo, testo: n.testo, url: n.tipo === "promemoria" ? (n.url || SITO) : `${SITO}?news=${n.id}` }, 200, cors);
    }
    if (path === "/push/news") {   // archivio pubblico delle news
      const r = await env.DB.prepare(`SELECT id, ts, titolo, testo FROM notifiche WHERE ${SOLO_NEWS} ORDER BY ts DESC, id DESC LIMIT 50`).all();
      return json({ news: r.results || [] }, 200, cors);
    }
    if (request.method !== "POST") return json({ error: "Metodo non consentito" }, 405, cors);
    const b = await request.json().catch(() => ({}));
    if (path === "/push/iscrivi") {
      const s = b.iscrizione || {};
      if (!/^https:\/\//.test(s.endpoint || "") || String(s.endpoint).length > 800) return json({ error: "iscrizione non valida" }, 400, cors);
      // solo dati tecnici: tipo di dispositivo (dal browser) e data della prima iscrizione
      const prima = await env.DB.prepare(`SELECT dati, ts FROM iscrizioni WHERE endpoint = ?`).bind(s.endpoint).first();
      let vecchi = {}; try { vecchi = JSON.parse(prima && prima.dati || "{}"); } catch (e) {}
      const dati = { disp: tipoDispositivo(request.headers.get("User-Agent")), dal: vecchi.dal || (prima ? prima.ts : Date.now()) };
      await env.DB.prepare(`INSERT INTO iscrizioni (endpoint, dati, ts) VALUES (?,?,?) ON CONFLICT(endpoint) DO UPDATE SET dati = excluded.dati, ts = excluded.ts`)
        .bind(s.endpoint, JSON.stringify(dati), Date.now()).run();
      return json({ ok: true }, 200, cors);
    }
    if (path === "/push/annulla") {
      await env.DB.prepare(`DELETE FROM iscrizioni WHERE endpoint = ?`).bind(String(b.endpoint || "")).run();
      return json({ ok: true }, 200, cors);
    }
    // con la password della diretta si può solo completare l'invio (a lotti) della notifica di fine partita appena creata
    let ammesso = passwordOk(env, b.password) || passwordNotifiche(env, b.password);
    if (!ammesso && path === "/push/invia" && Number(b.da) > 0 && passwordOk(env, b.password, true)) {
      const ult = await env.DB.prepare(`SELECT ts FROM notifiche ORDER BY ts DESC LIMIT 1`).first();
      ammesso = !!ult && Date.now() - ult.ts < 10 * 60000;
    }
    if (!ammesso) return json({ error: "Password errata" }, 401, cors);
    if (path === "/push/stato") {
      const righe = (await env.DB.prepare(`SELECT dati, ts FROM iscrizioni ORDER BY ts DESC`).all()).results || [];
      const elenco = righe.map(r => { let d = {}; try { d = JSON.parse(r.dati || "{}"); } catch (e) {} return { disp: d.disp || "Sconosciuto", dal: d.dal || r.ts, ultimo: r.ts }; })
        .sort((a, b) => b.dal - a.dal);
      const ultime = (await env.DB.prepare(`SELECT id, ts, titolo, testo FROM notifiche WHERE ${SOLO_NEWS} ORDER BY ts DESC, id DESC LIMIT 30`).all()).results || [];
      const promemoria = (await env.DB.prepare(`SELECT ts, testo FROM notifiche WHERE tipo = 'promemoria' ORDER BY ts DESC LIMIT 5`).all()).results || [];
      const imp = await env.DB.prepare(`SELECT valore FROM impostazioni WHERE nome = 'promemoria'`).first();
      return json({ iscritti: elenco.length, elenco, ultime, promemoria, promemoriaAttivi: !imp || imp.valore !== "off" }, 200, cors);
    }
    if (["/push/cancella", "/push/rimanda", "/push/modifica"].includes(path)) {
      const id = Number(b.id);
      const n = await env.DB.prepare(`SELECT id FROM notifiche WHERE id = ?`).bind(id).first();
      if (!n) return json({ error: "News non trovata" }, 404, cors);
      if (path === "/push/cancella") {
        await env.DB.prepare(`DELETE FROM notifiche WHERE id = ?`).bind(id).run();
        return json({ ok: true }, 200, cors);
      }
      if (path === "/push/modifica") {
        if (!String(b.testo || "").trim()) return json({ error: "Scrivi il testo della notifica" }, 400, cors);
        await env.DB.prepare(`UPDATE notifiche SET titolo = ?, testo = ? WHERE id = ?`)
          .bind(String(b.titolo || "LVT Volley").slice(0, 80), String(b.testo).slice(0, 300), id).run();
        if (!b.invia) return json({ ok: true }, 200, cors);
      }
      // rimanda: la news torna in cima (è quella che i telefoni mostreranno) e parte di nuovo
      await env.DB.prepare(`UPDATE notifiche SET ts = ? WHERE id = ?`).bind(Date.now(), id).run();
      return json({ ok: true, ...(await inviaLotto(env, 0)) }, 200, cors);
    }
    if (path === "/push/invia") {
      const da = Math.max(0, Number(b.da) || 0);
      if (!da) { if (!String(b.testo || "").trim()) return json({ error: "Scrivi il testo della notifica" }, 400, cors); await creaNotifica(env, b.titolo, b.testo); }
      return json({ ok: true, ...(await inviaLotto(env, da)) }, 200, cors);
    }
    return json({ error: "Endpoint non trovato" }, 404, cors);
  } catch (e) { return json({ error: "Errore notifiche: " + e.message }, 500, cors); }
}

// ================= PUNTEGGIO IN DIRETTA =================
// Il punteggio viene aggiornato dal campo con la password della diretta (variabile LIVE_PASSWORD);
// il sito legge /live ogni 20 secondi quando c'è una partita LVT in giornata.
const DURATA_LIVE = 5 * 3600 * 1000;        // una diretta in corso senza aggiornamenti da 5 ore sparisce
const DURATA_FINALE = 14 * 24 * 3600 * 1000; // un risultato finale resta visibile (finché il sito ufficiale non lo pubblica) al massimo 14 giorni
function pulisciLive(b) {
  const set = (Array.isArray(b.set) ? b.set : []).slice(0, 5)
    .map(x => [Math.max(0, Math.min(99, Number(x && x[0]) || 0)), Math.max(0, Math.min(99, Number(x && x[1]) || 0))]);
  return { id: Number(b.id), set };
}
async function gestisciLive(request, env, cors, path) {
  if (!(await preparaTabelle(env))) return json({ error: "archivio non configurato: collega al Worker un database D1 con il nome DB" }, 501, cors);
  try {
    if (path === "/live" && request.method === "GET") {
      const r = await env.DB.prepare(`SELECT dati, ts FROM live WHERE ts > ? ORDER BY ts DESC`).bind(Date.now() - DURATA_FINALE).all();
      const dirette = (r.results || []).map(x => ({ ...JSON.parse(x.dati), ts: x.ts }))
        .filter(x => x.finita || x.ts > Date.now() - DURATA_LIVE);
      return json({ dirette }, 200, cors);
    }
    if (request.method !== "POST") return json({ error: "Metodo non consentito" }, 405, cors);
    const b = await request.json().catch(() => ({}));
    if (!passwordOk(env, b.password, true)) return json({ error: "Password errata" }, 401, cors);
    if (path === "/live/auth") return json({ ok: true }, 200, cors);
    const d = pulisciLive(b);
    if (!Number.isFinite(d.id)) return json({ error: "Partita non indicata" }, 400, cors);
    if (path === "/live") {
      await env.DB.prepare(`INSERT INTO live (id, dati, ts) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET dati = excluded.dati, ts = excluded.ts`)
        .bind(d.id, JSON.stringify(d), Date.now()).run();
      return json({ ok: true }, 200, cors);
    }
    if (path === "/live/annulla") {
      await env.DB.prepare(`DELETE FROM live WHERE id = ?`).bind(d.id).run();
      return json({ ok: true }, 200, cors);
    }
    if (path === "/live/fine") {   // salva il risultato finale nel file del sito e chiude la diretta
      let partita, chiusi = [], setCasa = 0, setOspite = 0;
      await modificaFile(env, dati => {
        partita = (dati.partite || []).find(m => Number(m.id) === d.id);
        if (!partita) throw new Error("partita non trovata");
        // campionati: valgono i set chiusi secondo la formula; amichevoli e tornei: tutti i set giocati, partita conclusa
        const f = formulaDi(partita), extra = !UFFICIALI.includes(compDi(partita.competizione));
        chiusi = d.set.filter((s, i) => extra ? s[0] !== s[1] : setChiuso(f, s, i));
        setCasa = chiusi.filter(([x, y]) => x > y).length; setOspite = chiusi.length - setCasa;
        if (extra) partita.conclusa = true;
        partita.setCasa = setCasa; partita.setOspite = setOspite;
        partita.punteggiSet = chiusi.map(([x, y]) => `${x}-${y}`);
        return "Risultato finale dal campo";
      });
      // la diretta resta come "risultato finale provvisorio" finché il sito ufficiale non pubblica il risultato
      await env.DB.prepare(`INSERT INTO live (id, dati, ts) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET dati = excluded.dati, ts = excluded.ts`)
        .bind(d.id, JSON.stringify({ id: d.id, set: chiusi, finita: true }), Date.now()).run();
      let notifica = null;
      if (b.notifica) {
        await creaNotifica(env, `LVT · Risultato finale ${nomeComp(partita)}`.trim(),
          `${partita.squadraCasa} ${setCasa}-${setOspite} ${partita.squadraOspite} (${partita.punteggiSet.join(", ")})`);
        notifica = await inviaLotto(env, 0);
      }
      return json({ ok: true, setCasa, setOspite, notifica }, 200, cors);
    }
    return json({ error: "Endpoint non trovato" }, 404, cors);
  } catch (e) { return json({ error: "Errore diretta: " + e.message }, 500, cors); }
}
async function modificaFile(env, cambia) {   // legge risultati.json da GitHub, lo modifica e lo riscrive
  const current = await githubFile(env);
  const dati = JSON.parse(decodeURIComponent(escape(atob(current.content.replace(/\n/g, "")))));
  const messaggio = cambia(dati) || "Aggiorna risultati volley";
  const content = btoa(unescape(encodeURIComponent(JSON.stringify(dati, null, 2) + "\n")));
  const resp = await fetch(`https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${JSON_PATH}`, {
    method: "PUT", headers: ghHeaders(env),
    body: JSON.stringify({ message: messaggio, content, branch: env.GH_BRANCH || "main", sha: current.sha })
  });
  if (!resp.ok) throw new Error(`${resp.status} ${await resp.text()}`);
}

// ================= COMPETIZIONI, AMICHEVOLI E TORNEI =================
// Campionati PGS e FIPAV: al meglio dei 5 set (a 25, quinto a 15). Amichevoli e tornei: formula impostata nell'admin.
const UFFICIALI = ["PGS", "FIPAV"];
const compDi = c => { const n = String(c || "").trim().toUpperCase(); return n === "PGS" ? "PGS" : /^AMICHEVOL/.test(n) ? "AMICHEVOLE" : /^TORNE/.test(n) ? "TORNEO" : "FIPAV"; };
const nomeComp = m => { const c = compDi(m.competizione); return c === "AMICHEVOLE" ? "Amichevole" : c === "TORNEO" ? `Torneo${m.torneo ? " " + m.torneo : ""}` : c; };
function formulaDi(m) {
  const x = m && m.formula && typeof m.formula === "object" ? m.formula : {};
  const set = Math.max(1, Math.min(5, Number(x.set) || 5)), punti = Math.max(5, Math.min(99, Number(x.punti) || 25));
  return { tipo: x.tipo === "fissi" ? "fissi" : "meglio", set, punti, ultimo: Math.max(5, Math.min(99, Number(x.ultimo) || (x.punti ? punti : 15))) };
}
const setChiuso = (f, [a, b], i) => Math.max(a, b) >= (i === f.set - 1 ? f.ultimo : f.punti) && Math.abs(a - b) >= 2;
function extraPartita(m) {   // campi facoltativi: fase (anche per i campionati), torneo, formula e partita conclusa
  const out = {}, c = compDi(m.competizione), extra = !UFFICIALI.includes(c);
  if (m.fase) out.fase = String(m.fase).slice(0, 60);
  if (extra && c === "TORNEO" && m.torneo) out.torneo = String(m.torneo).slice(0, 80);
  if (extra && m.formula) out.formula = formulaDi(m);
  if (extra && m.conclusa) out.conclusa = true;
  return out;
}
function pulisciTornei(t) {
  return (Array.isArray(t) ? t : []).filter(x => x && x.nome)
    .map(x => ({ nome: String(x.nome).slice(0, 80), piazzamento: String(x.piazzamento || "").slice(0, 40) }))
    .filter(x => x.piazzamento);
}

function pulisciAllenamenti(a) {
  if (!a || typeof a !== "object") return undefined;
  const giorno = /^\d{4}-\d{2}-\d{2}$/, ora = /^\d{1,2}:\d{2}$/;
  const serie = (Array.isArray(a.serie) ? a.serie : []).map(s => ({
    id: String(s.id || ""), giorno: Number(s.giorno),
    inizio: String(s.inizio || ""), fine: String(s.fine || ""), palestra: String(s.palestra || ""),
    dal: String(s.dal || ""), al: String(s.al || "")
  })).filter(s => s.id && s.giorno >= 0 && s.giorno <= 6 && ora.test(s.inizio) && ora.test(s.fine)
             && (!s.dal || giorno.test(s.dal)) && (!s.al || giorno.test(s.al)));
  const eccezioni = (Array.isArray(a.eccezioni) ? a.eccezioni : []).map(e => e.annullato
    ? { data: String(e.data || ""), serie: String(e.serie || ""), annullato: true }
    : { data: String(e.data || ""), serie: String(e.serie || ""), inizio: String(e.inizio || ""), fine: String(e.fine || ""), palestra: String(e.palestra || "") }
  ).filter(e => giorno.test(e.data) && e.serie);
  return { serie, eccezioni };
}

function ghHeaders(env) {
  return {
    "Authorization": `Bearer ${env.GH_TOKEN}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "lvt-volley-admin"
  };
}
// ================= PROMEMORIA AUTOMATICI DELLE PARTITE =================
// Ogni 30 minuti (Cron Trigger): circa un'ora e mezza prima di ogni partita LVT senza risultato parte una notifica
// (inviata dal controllo che cade tra 90 e 60 minuti prima dell'inizio). Ogni promemoria viene inviato una sola volta; i telefoni oltre il primo gruppo
// vengono avvisati nei giri successivi.
const GIORNI_IT = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"];
function adessoRoma(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map(x => [x.type, x.value]));
  return { data: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
const giorniTra = (a, b) => Math.round((Date.UTC(...b.split("-").map((n, i) => i === 1 ? n - 1 : +n)) - Date.UTC(...a.split("-").map((n, i) => i === 1 ? n - 1 : +n))) / 864e5);
const minutiOra = o => { const m = String(o || "").match(/(\d{1,2})[.:](\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
async function datiSito() {
  const r = await fetch(`${SITO}data/risultati.json?t=${Date.now()}`, { cf: { cacheTtl: 0 } });
  if (!r.ok) throw new Error("risultati.json " + r.status);
  return r.json();
}
async function giroPromemoria(env) {
  if (!(await preparaTabelle(env))) return;
  // 1) completo un invio rimasto a metà
  const coda = await env.DB.prepare(`SELECT valore FROM impostazioni WHERE nome = 'coda_invio'`).first();
  if (coda) {
    const r = await inviaLotto(env, Number(JSON.parse(coda.valore).da) || 0);
    if (r.prossimo === null) await env.DB.prepare(`DELETE FROM impostazioni WHERE nome = 'coda_invio'`).run();
    else await env.DB.prepare(`UPDATE impostazioni SET valore = ? WHERE nome = 'coda_invio'`).bind(JSON.stringify({ da: r.prossimo })).run();
    return;
  }
  const imp = await env.DB.prepare(`SELECT valore FROM impostazioni WHERE nome = 'promemoria'`).first();
  if (imp && imp.valore === "off") return;
  // 2) cerco la prossima partita che ha bisogno di un promemoria
  const ora = adessoRoma(), dati = await datiSito();
  for (const m of dati.partite || []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(m.data || "") || Number(m.setCasa) || Number(m.setOspite)) continue;
    const gg = giorniTra(ora.data, m.data), inizio = minutiOra(m.ora);
    const mancano = inizio === null ? null : gg * 1440 + inizio - ora.min;
    if (mancano === null || mancano <= 60 || mancano > 90) continue;
    const tipo = "prima";
    const chiave = `${m.id}-${m.data}-${m.ora}-${tipo}`;
    if (await env.DB.prepare(`SELECT 1 FROM promemoria_inviati WHERE chiave = ?`).bind(chiave).first()) continue;
    const quando = `Oggi alle ore ${String(m.ora).replace(":", ".")}`;
    const testo = `${quando}: ${m.squadraCasa} – ${m.squadraOspite} (${nomeComp(m)}).${m.campo ? ` Palestra: ${m.campo}.` : ""}`;
    await env.DB.prepare(`INSERT INTO promemoria_inviati (chiave, ts) VALUES (?, ?)`).bind(chiave, Date.now()).run();
    await creaNotifica(env, "LVT · Promemoria partita", testo, "promemoria", `${SITO}?partita=${m.id}`);
    const r = await inviaLotto(env, 0);
    if (r.prossimo !== null) await env.DB.prepare(`INSERT OR REPLACE INTO impostazioni (nome, valore) VALUES ('coda_invio', ?)`).bind(JSON.stringify({ da: r.prossimo })).run();
    return;   // un promemoria per giro
  }
}
async function impostaPromemoria(request, env, cors) {
  if (!(await preparaTabelle(env))) return json({ error: "archivio non configurato" }, 501, cors);
  if (request.method !== "POST") return json({ error: "Metodo non consentito" }, 405, cors);
  const b = await request.json().catch(() => ({}));
  if (!passwordOk(env, b.password) && !passwordNotifiche(env, b.password)) return json({ error: "Password errata" }, 401, cors);
  await env.DB.prepare(`INSERT OR REPLACE INTO impostazioni (nome, valore) VALUES ('promemoria', ?)`).bind(b.attivi ? "on" : "off").run();
  return json({ ok: true, attivi: !!b.attivi }, 200, cors);
}

// ================= CALENDARIO PER IL TELEFONO (iCalendar) =================
// webcal://lvt.cicciodesimone.workers.dev/calendario.ics  (?allenamenti=0 per le sole partite)
const icsTesto = t => String(t || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
function icsPiega(riga) {   // righe al massimo di 75 byte
  const out = []; let cur = "", len = 0;
  for (const ch of riga) {
    const b = new TextEncoder().encode(ch).length;
    if (len + b > (out.length ? 74 : 75)) { out.push(cur); cur = ""; len = 0; }
    cur += ch; len += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}
const icsData = (iso, min) => {   // "2026-11-21", 1020 -> 20261121T170000 (ora locale di Roma)
  const d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10), 0, min));
  const z = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${z(d.getUTCMonth() + 1)}${z(d.getUTCDate())}T${z(d.getUTCHours())}${z(d.getUTCMinutes())}00`;
};
function espandiAllenamenti(cfg, da, a) {
  const out = [], ecc = {};
  (cfg.eccezioni || []).forEach(e => { ecc[`${e.data}|${e.serie}`] = e; });
  for (let t = Date.UTC(...da.split("-").map((n, i) => i === 1 ? n - 1 : +n)); ; t += 864e5) {
    const d = new Date(t), iso = d.toISOString().slice(0, 10);
    if (iso > a) break;
    (cfg.serie || []).forEach(s => {
      if (Number(s.giorno) !== d.getUTCDay() || (s.dal && iso < s.dal) || (s.al && iso > s.al)) return;
      const e = ecc[`${iso}|${s.id}`];
      if (e && e.annullato) return;
      out.push({ data: iso, serie: s.id, inizio: (e && e.inizio) || s.inizio, fine: (e && e.fine) || s.fine,
        palestra: (e && e.palestra) || s.palestra, variato: !!e });
    });
  }
  return out;
}
async function calendarioIcs(url) {
  let dati;
  try { dati = await datiSito(); } catch (e) { return new Response("Calendario non disponibile", { status: 502 }); }
  const conAllen = url.searchParams.get("allenamenti") !== "0";
  const adesso = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const righe = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//LVT Lissone Volley Team//Calendario U15F//IT", "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH", `X-WR-CALNAME:${conAllen ? "LVT U15F" : "LVT U15F · Partite"}`, "X-WR-TIMEZONE:Europe/Rome",
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H",
    "BEGIN:VTIMEZONE", "TZID:Europe/Rome",
    "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "TZNAME:CEST", "DTSTART:19700329T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "TZNAME:CET", "DTSTART:19701025T030000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
    "END:VTIMEZONE"];
  for (const m of dati.partite || []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(m.data || "")) continue;
    const inizio = minutiOra(m.ora), giocata = Number(m.setCasa) || Number(m.setOspite);
    const titolo = giocata ? `${m.squadraCasa} ${m.setCasa}-${m.setOspite} ${m.squadraOspite}` : `${m.squadraCasa} – ${m.squadraOspite}`;
    const c = compDi(m.competizione);
    const desc = [`${UFFICIALI.includes(c) ? `Campionato ${c}` : nomeComp(m)} U15F${m.fase ? ` · ${m.fase}` : ""}${m.gara ? ` · Gara n. ${m.gara}` : ""}`,
      giocata && (m.punteggiSet || []).length ? `Parziali: ${m.punteggiSet.join(", ")}` : "", `Dettagli: ${SITO}`].filter(Boolean).join("\n");
    righe.push("BEGIN:VEVENT", `UID:partita-${m.id}@lvt-volley`, `DTSTAMP:${adesso}`,
      ...(inizio === null ? [`DTSTART;VALUE=DATE:${m.data.replace(/-/g, "")}`]
        : [`DTSTART;TZID=Europe/Rome:${icsData(m.data, inizio)}`, `DTEND;TZID=Europe/Rome:${icsData(m.data, inizio + 120)}`]),
      `SUMMARY:${icsTesto(`🏐 ${titolo} (${nomeComp(m)})`)}`,
      ...(m.campo ? [`LOCATION:${icsTesto(m.campo)}`] : []), `DESCRIPTION:${icsTesto(desc)}`, `URL:${SITO}`);
    if (!giocata && inizio !== null) righe.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${icsTesto(`Partita: ${titolo}`)}`, "TRIGGER:-PT90M", "END:VALARM");
    righe.push("END:VEVENT");
  }
  if (conAllen && dati.allenamenti && Array.isArray(dati.allenamenti.serie)) {
    const oggi = adessoRoma().data, d0 = new Date(oggi + "T00:00:00Z");
    const da = new Date(d0 - 30 * 864e5).toISOString().slice(0, 10), a = new Date(+d0 + 150 * 864e5).toISOString().slice(0, 10);
    for (const x of espandiAllenamenti(dati.allenamenti, da, a)) {
      const i = minutiOra(x.inizio), f = minutiOra(x.fine);
      if (i === null) continue;
      righe.push("BEGIN:VEVENT", `UID:allenamento-${x.serie}-${x.data}@lvt-volley`, `DTSTAMP:${adesso}`,
        `DTSTART;TZID=Europe/Rome:${icsData(x.data, i)}`, `DTEND;TZID=Europe/Rome:${icsData(x.data, f === null ? i + 120 : f)}`,
        `SUMMARY:${icsTesto(`Allenamento LVT${x.variato ? " (variato)" : ""}`)}`, `LOCATION:${icsTesto(x.palestra)}`, "END:VEVENT");
    }
  }
  righe.push("END:VCALENDAR");
  return new Response(righe.map(icsPiega).join("\r\n") + "\r\n", { headers: {
    "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'inline; filename="lvt.ics"',
    "Cache-Control": "public, max-age=900", "Access-Control-Allow-Origin": "*" } });
}

async function githubFile(env) {
  const api = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${JSON_PATH}?ref=${env.GH_BRANCH || "main"}`;
  const resp = await fetch(api, { headers: ghHeaders(env) });
  if (!resp.ok) throw new Error(`${resp.status} ${await resp.text()}`);
  const file = await resp.json();
  file._scadenza = resp.headers.get("github-authentication-token-expiration") || "";
  return file;
}
function json(data, status, cors) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0", "CDN-Cache-Control": "no-store", "Pragma": "no-cache", "Expires": "0", ...cors } });
}
