// TMPRO Cloudflare Worker: statik uygulama (docs/) + anlık bildirim aktarıcısı (/api/push).
// Aktarıcı, yalnızca VAPID özel anahtarını bilen çağıranın (veritabanı tetikleyicisi) bildirimlerini gönderir;
// Apple/Google bu anahtarla imzalanmamış bildirimleri reddeder, bu yüzden ayrıca gizli anahtar gerekmez.

import MADDELER from "./maddeler.json";  // tools/madde_cek.py ile mevzuat.gov.tr'den alınan güncel madde metinleri

const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const concat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8));
}

// RFC 8291 (aes128gcm) şifreleme
export async function encryptPayload(sub, plaintext) {
  const uaPub = unb64u(sub.p256dh), authSecret = unb64u(sub.auth);
  const asKeys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asKeys.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const data = concat(enc.encode(plaintext), new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, data));
  const header = new Uint8Array(21); header.set(salt); new DataView(header.buffer).setUint32(16, 4096); header[20] = 65;
  return concat(header, asPub, ct);
}

async function vapidHeader(endpoint, privB64, pubB64, subject) {
  const pub = unb64u(pubB64);
  const jwk = { kty: "EC", crv: "P-256", d: privB64, x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33, 65)) };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${pubB64}`;
}

async function sendOne(sub, payload, vapid) {
  const body = await encryptPayload(sub, payload);
  const r = await fetch(sub.endpoint, { method: "POST", body, headers: {
    "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "high",
    Authorization: await vapidHeader(sub.endpoint, vapid.private, vapid.public, vapid.subject || "mailto:bildirim@tmpro.app") } });
  return r.status;
}

// ---------------------------------------------------------------- günaydın bildirimi (/api/morning)
const WICON = c => c === 0 ? "☀️" : c <= 2 ? "🌤️" : c === 3 ? "☁️" : c <= 48 ? "🌫️" : c <= 67 ? "🌧️" : c <= 77 ? "🌨️" : c <= 82 ? "🌧️" : c <= 86 ? "🌨️" : "⛈️";
const WMO = c => c === 0 ? "Açık" : c <= 2 ? "Az bulutlu" : c === 3 ? "Kapalı" : c <= 48 ? "Sisli" : c <= 57 ? "Çisentili"
  : c <= 67 ? "Yağmurlu" : c <= 77 ? "Karlı" : c <= 82 ? "Sağanak yağışlı" : c <= 86 ? "Kar sağanaklı" : "Gök gürültülü";

export function holidaysOn(hol, iso) {
  return [...hol.sabit.filter(h => h.g === iso.slice(5)), ...hol.degisken.filter(h => h.t === iso)];
}

async function fetchWx(lat, lon) {
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m`
    + `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,snowfall_sum`
    + `&timezone=Europe%2FIstanbul&forecast_days=1`);
  if (!r.ok) throw new Error("wx " + r.status);
  const j = await r.json(), d = j.daily;
  return { cur: j.current?.temperature_2m, code: d.weather_code[0], max: d.temperature_2m_max[0], min: d.temperature_2m_min[0],
           pop: d.precipitation_probability_max?.[0] ?? 0, rain: d.precipitation_sum?.[0] ?? 0, snow: d.snowfall_sum?.[0] ?? 0 };
}

export function weatherAdvice(w) {
  const c = w.code;
  const snow = w.snow > 0 || (c >= 71 && c <= 77) || c === 85 || c === 86;
  const rain = !snow && (c >= 95 || (c >= 51 && c <= 67) || (c >= 80 && c <= 82) || (w.pop >= 50 && w.rain >= 0.5));
  // En önemli tek uyarı
  if (snow) return "Kar yağışı var, yollarda dikkatli olun.";
  if (w.min <= 0) return "Buzlanma riski var, yollarda dikkatli olun.";
  if (rain && w.min < 3) return "Yağışlı ve soğuk, şemsiyenizi alın.";
  if (rain) return "Yağmur bekleniyor, şemsiyenizi alın.";
  if (w.min < 3) return "Hava soğuk, yerler kaygan olabilir.";
  if (c === 45 || c === 48) return "Sisli, araçla dikkatli olun.";
  if (w.max >= 35) return "Çok sıcak, bol su için.";
  return "";
}

export function composeMorning(u, w, hol, today, tomorrow, alerts, iller = []) {
  const city = u.city || "Ankara", first = String(u.name || "").trim().split(/\s+/)[0];
  const th = holidaysOn(hol, today), tm = holidaysOn(hol, tomorrow);
  const special = th.find(h => h.mesaj);
  const lines = [];
  if (special) lines.push(special.mesaj);
  if (w) {
    const a = weatherAdvice(w);
    lines.push(`${WICON(w.code)} ${city} ${Math.round(w.min)}°/${Math.round(w.max)}° · ${WMO(w.code)}` + (a ? `\n${a}` : ""));
  }
  const gun = new Date(today + "T12:00:00Z").toLocaleDateString("tr-TR", { day: "numeric", month: "long", weekday: "long", timeZone: "UTC" });
  lines.splice(special ? 1 : 0, 0, `📆 ${gun}`);
  if (u.news && typeof u.news === "object") {
    const ent = Object.entries(u.news), n = ent.reduce((a, [, c]) => a + c, 0);
    lines.push(n ? `📰 Son 24 saatte ${n} yeni kayıt: ${ent.slice(0, 4).map(([t, c]) => `${c} ${t}`).join(", ")}${ent.length > 4 ? "…" : ""}` : "📰 Son 24 saatte yeni mevzuat yok");
  } else if (u.news === null) lines.push("📰 Son 24 saatte yeni mevzuat yok");
  const nt = tm.find(h => h.tur !== "anma");
  if (nt && !th.some(h => h.tur === "tatil")) lines.push(`📅 Yarın ${nt.ad}${nt.tur === "yarim" ? " (yarım gün)" : ""}`);
  if (u.events?.length) lines.push("📌 " + u.events.join(", "));
  if (alerts) lines.push(...alertLines(alerts, u.plaka || 6, iller, today));
  const title = special ? special.ad : `Günaydın${first ? " " + first : ""}`;
  return { title, body: (lines.join("\n") || "İyi çalışmalar.").slice(0, 700), url: "https://tmpro.tmproapp.workers.dev/", tag: "tmpro-gunaydin" };
}

const trLow = s => String(s || "").replace(/I/g, "ı").replace(/İ/g, "i").toLowerCase().trim();
// Üyenin ili: şehir adı bir il ya da tek bir ilçe adıysa o; değilse en yakın il/ilçe merkezi; konum yoksa Ankara (uyari.py ile aynı kural)
export function plakaOf(lat, lon, city, pts) {
  const c = trLow(city);
  if (c) {
    const il = pts.slice(0, 81).find(x => trLow(x[1]) === c);
    if (il) return il[0];
    const hits = new Set(pts.filter(x => x[1] !== "Merkez" && trLow(x[1]) === c).map(x => x[0]));
    if (hits.size === 1) return [...hits][0];
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return 6;
  let best = 6, bd = 1e9;
  for (const [p, , la, lo] of pts) { const d = (la - lat) ** 2 + ((lo - lon) * Math.cos(lat * Math.PI / 180)) ** 2; if (d < bd) { best = p; bd = d; } }
  return best;
}

// ---- Günaydın: bugüne özel MGM uyarısı ve süren büyük kesintiler (uyari.py → settings.uyarilar)
const VOW = "aıoueiöü", BACK = "aıou", HARD = "fsçşhkpt";
export function trSuffix(word, back, front) {  // ek uyumu: İstanbul'da, Microsoft'ta, İzmir'de, 21:30'dan
  const w = trLow(word); let v = "e";
  for (let i = w.length - 1; i >= 0; i--) if (VOW.includes(w[i])) { v = w[i]; break; }
  const hard = HARD.includes(w[w.length - 1]);
  const ek = (BACK.includes(v) ? back : front);
  return `${word}'${hard ? ek.replace(/^d/, "t") : ek}`;
}
const NUMW = ["sıfır", "bir", "iki", "üç", "dört", "beş", "altı", "yedi", "sekiz", "dokuz"], TENW = ["", "on", "yirmi", "otuz", "kırk", "elli"];
function clockFrom(d) {  // "21:30'dan", "21:00'den", "09:40'tan"
  const h = d.getUTCHours(), m = d.getUTCMinutes(), n = m || h;
  const word = n === 0 ? "sıfır" : n % 10 ? NUMW[n % 10] : TENW[n / 10];
  const v = [...word].reverse().find(c => VOW.includes(c)) || "e", hard = HARD.includes(word.slice(-1));
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}'${hard ? "t" : "d"}${BACK.includes(v) ? "an" : "en"}`;
}
export function alertLines(alerts, plaka, iller, today) {
  const out = [], il = (iller[plaka - 1] || [])[1] || "";
  const endOfToday = new Date(today + "T21:00:00Z").getTime(), now = Date.now();  // 24:00 TR
  const m = ((alerts.meteo || {})[String(plaka)] || []).filter(x => (!x.b || new Date(x.b).getTime() < endOfToday) && (!x.e || new Date(x.e).getTime() > now));
  if (m.length && il) {
    const x = m[0], ic = { yellow: "🟡", orange: "🟠", red: "🔴" }[x.r] || "⚠️", rn = { yellow: "sarı", orange: "turuncu", red: "kırmızı" }[x.r] || "";
    const kind = (x.k || x.h || []).join(" ve ") || "meteorolojik";
    const kmh = [...String(x.m || "").matchAll(/(\d+\s*-\s*\d+)\s*km\/saat/g)].pop();
    const mm = [...String(x.m || "").matchAll(/(\d+\s*-\s*\d+)\s*(mm|kg\/m)/g)].pop();
    let det = kmh ? `rüzgâr ${kmh[1].replace(/\s/g, "")} km/sa` : mm ? `${mm[1].replace(/\s/g, "")} mm yağış` : "";
    if (x.e) { const e = new Date(new Date(x.e).getTime() + 3 * 3600e3), d = Math.round((Date.UTC(e.getUTCFullYear(), e.getUTCMonth(), e.getUTCDate()) - new Date(today + "T00:00:00Z").getTime()) / 864e5);
      det += (det ? ", " : "") + "bitiş " + (d === 0 ? "bugün" : d === 1 ? "yarın" : `${e.getUTCDate()} ${["Ocak","Şubat","Mart","Nisan","Mayıs","Haziran","Temmuz","Ağustos","Eylül","Ekim","Kasım","Aralık"][e.getUTCMonth()]}`) + ` ${String(e.getUTCHours()).padStart(2, "0")}:${String(e.getUTCMinutes()).padStart(2, "0")}`; }
    out.push(`${ic} ${trSuffix(il, "da", "de")} ${kind} uyarısı (${rn})${det ? ": " + det : ""}`);
  }
  const groups = {};
  for (const o of alerts.kesinti || []) { const g = groups[o.p || o.s] ||= { apps: new Set(), t: null, tb: false, d: o.d };
    (o.apps || []).forEach(a => g.apps.add(a)); if (o.tb && (!g.t || o.t < g.t)) { g.t = o.t; g.tb = true; } }
  for (const [p, g] of Object.entries(groups).slice(0, 3)) {
    const since = g.tb ? ` (saat ${clockFrom(new Date(new Date(g.t).getTime() + 3 * 3600e3))} beri)` : "";
    const apps = [...g.apps].slice(0, 5);
    out.push(`⚡ ${trSuffix(p, "da", "de")} erişim sorunu${since}${apps.length ? ". Etkilenen: " + apps.join(", ") : ""}`);
  }
  return out;
}

async function morning(j, env) {
  const hol = await (await env.ASSETS.fetch(new Request("https://assets.local/tatiller.json"))).json();
  const now = new Date(Date.now() + 3 * 3600e3), today = now.toISOString().slice(0, 10);
  const tomorrow = new Date(now.getTime() + 864e5).toISOString().slice(0, 10);
  const wx = {}, out = [];
  let sent = 0, alerts = null, iller = [];
  const statuses = [], t0 = Date.now();
  try {
    iller = await (await env.ASSETS.fetch(new Request("https://assets.local/iller.json"))).json();
    try { iller = iller.concat(await (await env.ASSETS.fetch(new Request("https://assets.local/ilceler.json"))).json()); } catch {}
    const r = await fetch(`${SB_URL}/rest/v1/settings?key=eq.uyarilar&select=value`, { headers: { apikey: SB_KEY } });
    const v = (await r.json())?.[0]?.value;
    if (v) { alerts = JSON.parse(v); if (Date.now() - new Date(alerts.t).getTime() > 6 * 3600e3) alerts = null; }  // bayat özet kullanılmaz
  } catch { alerts = null; }
  for (const u of (j.users || []).slice(0, 1000)) {
    const lat = Number.isFinite(u.lat) ? u.lat : 39.93, lon = Number.isFinite(u.lon) ? u.lon : 32.86;
    if (!Number.isFinite(u.lat)) u.city = "Ankara";
    const k = lat.toFixed(2) + "," + lon.toFixed(2);
    wx[k] ||= fetchWx(lat, lon).catch(() => null);
    u.plaka = plakaOf(u.lat, u.lon, u.city, iller);
    const msg = composeMorning(u, await wx[k], hol, today, tomorrow, alerts, iller);
    if (j.preview) { out.push(msg); continue; }
    msg.sent = Date.now();  // cihaz teslim saatini bununla karşılaştırır (gecikme ölçümü)
    const res = await Promise.all((u.subs || []).map(s => sendOne(s, JSON.stringify(msg), j.vapid).catch(() => 0)));
    sent += res.filter(x => x >= 200 && x < 300).length;
    statuses.push(...res);
  }
  return j.preview ? { today, preview: out } : { today, users: (j.users || []).length, sent, statuses, ms: Date.now() - t0 };
}

// ---- Mevzuat asistanı: üyenin oturumuyla kayıtları arar, Claude ile kaynaklı yanıt üretir ----
const SB_URL = "https://hnolhapzcisavhkwyzhs.supabase.co";
const SB_KEY = "sb_publishable_tlfwqtscxxv2vdSHe3PstQ_XO1db8p9";
const STOP = new Set("ve veya ile için gibi bir bu şu o da de mi mı mu mü ne nasıl hangi neler nedir olan olarak ise ki ama fakat yani daha en çok az her kadar sonra önce üzerine göre dair ilgili hakkında var yok mıdır midir edilir edilmesi yapılır".split(" "));
const stems = q => [...new Set(q.toLocaleLowerCase("tr").replace(/[^a-zçğıöşü0-9 ]/g, " ").split(/\s+/).filter(w => w.length >= 3 && !STOP.has(w)).map(w => w.length > 6 ? w.slice(0, 6) : w))].slice(0, 8);
function excerpt(text, ws, max) {
  const t = text || "", low = t.toLocaleLowerCase("tr");
  if (t.length <= max) return t;
  let best = 0, bestScore = -1;
  for (let i = 0; i < low.length; i += 800) { const win = low.slice(i, i + max); const sc = ws.reduce((a, w) => a + (win.split(w).length - 1), 0); if (sc > bestScore) { bestScore = sc; best = i; } }
  return (best ? "… " : "") + t.slice(best, best + max) + "…";
}
const KARAR = /Danıştay|Anayasa/i;
const stripHtml = h => String(h || "").replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
// Danıştay karar arama (canlı; 18.11.2026'dan beri Bedesten altyapısında). Erişilemezse sessizce boş döner.
const DNS_API = "https://bedesten.adalet.gov.tr/emsal-karar/", DNS_H = { "Content-Type": "application/json; charset=UTF-8", "User-Agent": "Mozilla/5.0", "Accept": "application/json" };
async function danistayAra(kw, n, ms) {
  const r = await fetch(DNS_API + "getEmsalKarar", { method: "POST", headers: DNS_H,
    body: JSON.stringify({ data: { itemTypeList: ["DANISTAYKARAR"], andKelimeler: kw, orKelimeler: [], notKelimeler: [], pageSize: Math.max(10, n), pageNumber: 1 } }), signal: AbortSignal.timeout(ms) });
  if (!r.ok) return null;
  return ((await r.json())?.data?.emsalKararList || []).slice(0, n);
}
async function danistayBelge(k, kw, ms) {
  try {
    const d = await fetch(DNS_API + "getDocContent", { method: "POST", headers: DNS_H, body: JSON.stringify({ data: { documentId: String(k.documentId) } }), signal: AbortSignal.timeout(ms) });
    const c = (await d.json())?.data;
    if (!c?.content || /pdf/i.test(c.mimeType || "")) return null;
    const t = new TextDecoder("utf-8").decode(Uint8Array.from(atob(c.content), ch => ch.charCodeAt(0)));
    return { tur: "Danıştay kararı", title: `${k.birimAdi || "Danıştay"} E. ${k.esasNo || ""}, K. ${k.kararNo || ""}`, meta: k.kararTarihiStr || "",
      url: `https://karararama.danistay.gov.tr/karar/${k.documentId}?aranacakKelimeler=${encodeURIComponent(kw.join(","))}`, metin: stripHtml(t) };
  } catch { return null; }
}
async function danistayLive(q) {
  const words = [...new Set(q.toLocaleLowerCase("tr").replace(/[^a-zçğıöşü0-9 ]/g, " ").split(/\s+/).filter(w => w.length >= 5 && !STOP.has(w)))];
  const tries = [words.slice(0, 3), words.slice(0, 2)].filter(t => t.length);
  for (const kw of tries) {
    try {
      const list = await danistayAra(kw, 3, 7000);
      if (!list || !list.length) continue;
      return (await Promise.all(list.map(k => danistayBelge(k, kw, 7000)))).filter(Boolean);
    } catch {}
  }
  return [];
}
// Danıştay karar aramasından birden çok kararın tam metni (içtihat yönü için)
// Canlı Danıştay listesi: aynı ifade 6 saat önbellekte tutulur; boş dönerse bir kez daha denenir (kaynak zaman zaman yanıt vermiyor)
async function danistayList(q, n) {
  const c = caches.default, k = new Request("https://cache.tmpro/dl2/" + encodeURIComponent(q.toLocaleLowerCase("tr")) + "/" + n);
  try { const hit = await c.match(k); if (hit) return await hit.json(); } catch {}
  let out = await danistayList0(q, n);
  if (!out.length) { await new Promise(r => setTimeout(r, 800)); out = await danistayList0(q, n); }
  if (out.length) try { await c.put(k, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" } })); } catch {}
  return out;
}
async function danistayList0(q, n) {
  try {
    const kw = q.split(/\s+/).filter(w => w.length >= 3);
    const list = await danistayAra(kw, Math.min(20, n), 8000);
    if (!list) return [];
    return (await Promise.all(list.map(k => danistayBelge(k, kw, 8000)))).filter(Boolean);
  } catch { return []; }
}
async function ask(req, env) {
  if (!env.ANTHROPIC_API_KEY) return Response.json({ error: "API anahtarı tanımlı değil" }, { status: 503 });
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
  let j; try { j = await req.json(); } catch { return Response.json({ error: "bad json" }, { status: 400 }); }
  const hist = (Array.isArray(j.messages) ? j.messages : j.q ? [{ role: "user", content: j.q }] : []).slice(-10)
    .map((m, i, a) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "").slice(0, i === a.length - 1 ? 8000 : 3000) })).filter(m => m.content);
  const last = hist[hist.length - 1];
  const files = (Array.isArray(j.files) ? j.files : []).slice(0, 4);
  if (!token || !last || last.role !== "user" || (last.content.length < 2 && !files.length)) return Response.json({ error: "Soru eksik" }, { status: 400 });
  const H = { apikey: SB_KEY, Authorization: "Bearer " + token };
  const me = await fetch(SB_URL + "/rest/v1/rpc/is_active", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: "{}" });
  if (!me.ok || (await me.json()) !== true) return Response.json({ error: "Yetkisiz" }, { status: 401 });
  const qr = await fetch(SB_URL + "/rest/v1/rpc/ai_quota", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: "{}" });
  const quota = qr.ok ? await qr.json() : null;
  if (quota && quota.limit != null && quota.used >= quota.limit)
    return Response.json({ error: `Bu ayki ${quota.limit} soru hakkınız doldu. Hakkınız ay başında yenilenir`, quota }, { status: 429 });
  const qText = hist.filter(m => m.role === "user").slice(-2).map(m => m.content).join(" ");
  const ws = stems(qText);
  let rows = [];
  if (ws.length) {
    const or = ws.flatMap(w => [`title.ilike.*${w}*`, `metin.ilike.*${w}*`]).join(",");
    const r = await fetch(`${SB_URL}/rest/v1/items?select=id,tur,title,meta,url,metin,ozet&or=(${encodeURIComponent(or)})&order=id.desc&limit=60`, { headers: H });
    rows = r.ok ? await r.json() : [];
  }
  const live = ws.length ? await danistayLive(qText) : [];
  const score = x => { const tl = (x.title || "").toLocaleLowerCase("tr"), ml = (x.metin || x.ozet || "").toLocaleLowerCase("tr");
    const hit = ws.filter(w => tl.includes(w) || ml.includes(w)).length;
    return ws.reduce((a, w) => a + 6 * (tl.split(w).length - 1) + Math.min(15, ml.split(w).length - 1), 0) + hit * 10 + (KARAR.test(x.tur || "") ? 40 : 0); };
  const local = rows.map(x => ({ x, sc: score(x) })).sort((a, b) => b.sc - a.sc).map(o => o.x);
  const nSrc = files.length ? 5 : 7;  // belge varsa daha az kaynak (maliyet)
  const picked = [...live.slice(0, 3), ...local.filter(x => KARAR.test(x.tur)).slice(0, 3), ...local.filter(x => !KARAR.test(x.tur)).slice(0, 3)].slice(0, nSrc);
  const sources = picked.map((x, i) => ({ n: i + 1, id: x.id || null, url: x.id ? null : x.url, tur: x.tur, title: x.title, meta: x.meta }));
  const ctx = picked.map((x, i) => `[${i + 1}] ${x.tur} · ${x.title}${x.meta ? " · " + x.meta : ""}\n${excerpt(x.metin || x.ozet || "", ws, 3000)}`).join("\n\n---\n\n");
  const system = `Sen Türkiye vergi mevzuatında ve vergi ceza hukukunda uzman, vergi müfettişlerine yardım eden bir asistansın. Kullanıcı bir vergi müfettişidir.
Öncelik sırası: önce yargı kararları (Danıştay ve Anayasa Mahkemesi), sonra kanun, tebliğ, sirküler ve özelgeler. Kararlarda esas/karar numarasını ve kararın sonucunu belirt.
Verilen kaynaklara dayan ve her bilginin sonuna kaynağını [1], [2] biçiminde ekle. Kaynaklarda olmayan genel bilgiyi kullanırsan bunu "kaynaklarda yer almıyor, genel bilgi:" diye açıkça ayır; madde numarası, oran veya karar numarası uydurma.
Gizlilik: Yüklenen belge resmî yazı, inceleme raporu, tutanak, "gizli"/"hizmete özel" ibareli bir belge ise ya da gerçek bir mükellefin ad/unvan, TCKN/VKN, adres gibi kimlik bilgilerini içeriyorsa, yanıtının başına kısa bir uyarı ekle ("Bu belge vergi mahremiyeti kapsamında olabilir; bu tür belgeleri yüklemeyiniz.") ve yanıtında bu kişisel bilgileri asla tekrar etme, yalnızca genel mevzuat değerlendirmesi yap.
Kullanıcı fotoğraf veya belge yüklerse içeriğini müfettiş gözüyle incele: belge türü, tarih, taraflar, tutarlar, sahte veya muhteviyatı itibarıyla yanıltıcı belge işaretleri, eksik zorunlu bilgiler (VUK 230), tutarsızlıklar.
Bu bir sohbettir: önceki mesajları dikkate al, kısa ve net yaz, gerektiğinde maddeler kullan. Markdown başlığı ve kalın yazı kullanma.`;
  const lastBlocks = [];
  for (const f of files) {
    const data = String(f.data || "");
    if (!data || data.length > 7_000_000) continue;
    if (f.kind === "image" && /^image\/(jpeg|png|webp|gif)$/.test(f.media_type)) lastBlocks.push({ type: "image", source: { type: "base64", media_type: f.media_type, data } });
    else if (f.kind === "pdf") lastBlocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data } });
  }
  lastBlocks.push({ type: "text", text: `${last.content || "Yüklediğim belgeyi incele."}\n\n(Uygulamadaki ilgili kaynaklar:)\n${ctx || "(Eşleşen kaynak bulunamadı.)"}` });
  const messages = [...hist.slice(0, -1), { role: "user", content: lastBlocks }];
  while (messages.length && messages[0].role !== "user") messages.shift();
  const body = { model: env.ASK_MODEL || "claude-sonnet-5-5", max_tokens: 1800, cache_control: { type: "ephemeral" }, system, messages };
  const call = b => fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify(b) });
  let r = await call(body);
  if (r.status === 400) { delete body.cache_control; r = await call(body); }  // önbellek desteklenmezse önbelleksiz dene
  if (!r.ok) { let m = ""; try { m = (await r.json())?.error?.message || ""; } catch {} return Response.json({ error: "Yapay zekâ yanıt vermedi (" + r.status + ") " + m.slice(0, 120) }, { status: 502 }); }
  const d = await r.json();
  const answer = (d.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
  const used = await fetch(SB_URL + "/rest/v1/rpc/use_ai_quota", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: "{}" }).catch(() => null);
  if (quota && quota.limit != null && used?.ok) quota.used += 1;
  return Response.json({ answer, sources, live: live.length, quota });
}

// ---- Konu listesi ve kaynak arama ifadeleri (Emsal Bul ve İçtihat Yönü ortak)
const TASLAK_KONULAR = {
  sahte_kullanma: "sahte belge kullanımı, KDV indirimlerinin reddi",
  sahte_duzenleme: "sahte belge düzenleme",
  yaniltici: "muhteviyatı itibarıyla yanıltıcı belge düzenleme veya kullanma",
  kdv_iade: "KDV iadesi incelemesi",
  ortulu_sermaye: "örtülü sermaye",
  transfer: "transfer fiyatlandırması yoluyla örtülü kazanç dağıtımı",
  hasilat: "kayıt dışı hasılat, satış hasılatının gizlenmesi",
  ibraz: "defter ve belgelerin ibraz edilmemesi, takdir",
  ortaklar_cari: "ortaklar cari hesabı, adat hesaplaması",
  kkeg: "kanunen kabul edilmeyen giderler",
  degerleme: "değerleme hataları",
  gayrimenkul: "gayrimenkul satış kazancı, değer artışı kazancı",
  stopaj: "eksik tevkifat (stopaj) uygulaması",
  diger: "",
};
// Konu bazında kaynak arama ifadeleri (ilike kalıbı; "_" tek harf yerine geçer).
const TASLAK_ARA = {
  sahte_kullanma: { p: ["sahte fatura", "sahte belge", "sahte_belge", "sahte faturalar"], ceza: true },
  sahte_duzenleme: { p: ["sahte fatura d_zenle", "sahte belge d_zenle", "sahte fatura", "sahte belge"], ceza: true },
  yaniltici: { p: ["muhteviyat_ _tibar", "yan_lt_c_ belge", "yan_lt_c_ fatura"], ceza: true },
  kdv_iade: { p: ["kdv iade", "katma de_er vergisi iade", "iade talebi", "iade alaca__"] },
  ortulu_sermaye: { p: ["_rt_l_ sermaye"] },
  transfer: { p: ["transfer fiyatland_rmas_", "_rt_l_ kazan_"] },
  hasilat: { p: ["kay_t d___", "has_lat_n", "has_lat gizle", "_effaf olmayan"] },
  ibraz: { p: ["ibraz edilme", "defter ve belgelerin ibraz", "takdir komisyon", "re'sen takdir"] },
  ortaklar_cari: { p: ["ortaklar cari", "adat", "_rt_l_ kazan_"] },
  kkeg: { p: ["kanunen kabul edilmeyen gider"] },
  degerleme: { p: ["de_erleme", "de_erlenmesi"] },
  gayrimenkul: { p: ["de_er art___ kazanc_", "gayrimenkul sat__", "ta__nmaz sat__"] },
  stopaj: { p: ["tevkifat", "stopaj"] },
};
// Konuya göre yapay zekâya verilecek güncel kanun maddeleri
const TASLAK_MADDE_ORTAK = ["VUK 3", "VUK 29", "VUK 30", "VUK 114", "VUK 134", "VUK 341", "VUK 344", "VUK 376", "VUK Ek 1"];
const TASLAK_MADDE = {
  sahte_kullanma: ["KDVK 29", "KDVK 34", "VUK 227", "VUK 230", "VUK 359", "VUK 367", "VUK 339", "VUK 336", "VUK 370"],
  sahte_duzenleme: ["VUK 227", "VUK 229", "VUK 230", "VUK 359", "VUK 367", "VUK 339", "KDVK 8"],
  yaniltici: ["KDVK 29", "KDVK 34", "VUK 230", "VUK 359", "VUK 367", "VUK 339"],
  kdv_iade: ["KDVK 29", "KDVK 30", "KDVK 32", "KDVK 34", "KDVK 9", "VUK 359"],
  ortulu_sermaye: ["KVK 12", "KVK 11"],
  transfer: ["KVK 13", "KVK 11"],
  hasilat: ["VUK 227", "VUK 359", "VUK 370", "VUK 371"],
  ibraz: ["VUK 139", "VUK 140", "VUK 141", "VUK 359"],
  ortaklar_cari: ["KVK 13", "KVK 11", "KVK 12"],
  kkeg: ["KVK 11", "GVK 41", "GVK 40"],
  degerleme: ["VUK 258"],
  gayrimenkul: ["GVK Mükerrer 80", "GVK Mükerrer 81"],
  stopaj: ["GVK 94", "VUK 11"],
  diger: [],
};
const CQ = { stopaj: "tevkifat sorumlusu", kkeg: "kanunen kabul edilmeyen gider", ortulu_sermaye: "örtülü sermaye", transfer: "transfer fiyatlandırması", hasilat: "hasılat gizleme", yaniltici: "yanıltıcı belge", ortaklar_cari: "ortaklar cari", degerleme: "değerleme", gayrimenkul: "değer artışı kazancı", sahte_duzenleme: "sahte fatura düzenleme" };  // canlı Danıştay araması için sade ifadeler
const ilike2re = p => new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/_/g, "."), "giu");
// Kimlik/mahremiyet bilgisi yakalayıcı (uygulamadaki ile aynı kurallar)
function piiFound(t) {
  const s = String(t || "");
  if (/(?<!\d)\d{10,11}(?!\d)/.test(s.replace(/(\d) (?=\d)/g, "$1"))) return "10-11 haneli numara (VKN/TCKN)";
  if (/\bTR\s?\d{2}(\s?\d{4}){5}\s?\d{2}\b/i.test(s) || /\bTR\d{24}\b/i.test(s.replace(/\s/g, ""))) return "IBAN";
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(s)) return "e-posta adresi";
  if (/(\+?90|0)?\s?5\d{2}\s?\d{3}\s?\d{2}\s?\d{2}\b/.test(s)) return "telefon numarası";
  if (/\b(a\.?\s?ş\.?|ltd\.?|şti\.?|koll\.?|kom\.?)(?=\s|$|[,.;])/iu.test(s)) return "şirket unvanı";
  if (/\b(0[1-9]|[1-7]\d|8[01])\s?[A-ZÇĞİÖŞÜ]{1,3}\s?\d{2,4}\b/u.test(s)) return "araç plakası";
  if (/\b(mahalle|mah\.|sokak|sok\.|cadde|cad\.|bulvar|apt\.?)\b|\bno\s?:\s?\d/iu.test(s)) return "adres";
  return "";
}
// ---- Konuya emsal bul (/api/emsal): konudaki yargı kararları + özelge/tebliğ/sirküler, her biri için kısa özet ve raporda kullanımı.
// Yalnızca konu + genel açıklama alır, mükellef bilgisi engellenir, sonuç saklanmaz. Yapay zekâ yalnız özet yazar; karar sonucu metinden kural tabanlı.
const EMSAL_COST = 2;
// GİB arşivinde (mevzuat_arsiv, ~18 bin özelge + tebliğ + sirküler) tam metin arama ifadeleri (to_tsquery, simple sözlük)
const ARSIV_Q = {
  sahte_kullanma: "sahte <-> (fatura:* | belge:*)", sahte_duzenleme: "sahte <-> (fatura:* | belge:*) & düzenle:*",
  yaniltici: "yanıltıcı <-> (belge:* | fatura:*)", kdv_iade: "(kdv <-> iade:*) | (katma <-> değer <-> vergisi <-> iade:*)", ortulu_sermaye: "örtülü <-> sermaye:*",
  transfer: "transfer <-> fiyatlandırma:*", hasilat: "(hasılat:* <-> gizle:*) | (kayıt <-> dışı <-> hasılat:*)", ibraz: "ibraz:* & (defter:* <-> ve <-> belge:*)",
  ortaklar_cari: "ortaklar <-> cari", kkeg: "kanunen <-> kabul <-> edilmeyen", degerleme: "değerleme:* & (vuk | usul:*)",
  gayrimenkul: "(gayrimenkul:* | taşınmaz:*) <-> (satış:* | sat:*)", stopaj: "(tevkifat:* | stopaj:*) & (vergi:* | gelir:*)",
};
async function arsivAra(H, konuKey, ws) {
  const q = ARSIV_Q[konuKey] || ws.filter(w => /^[a-zçğıöşü0-9]+$/.test(w)).slice(0, 3).map(w => w + ":*").join(" & ");
  if (!q) return [];
  const one = (turler, lim) => fetch(SB_URL + "/rest/v1/rpc/arsiv_ara", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ q, turler, lim }), signal: AbortSignal.timeout(9000) })
    .then(r => r.ok ? r.json() : []).catch(() => []);
  const [a, b, c] = await Promise.all([one(["Özelge"], 30), one(["Tebliğ", "Sirküler"], 20), one(["Danıştay kararı"], 15)]);
  return [...(a || []), ...(b || []), ...(c || [])].map(x => ({ tur: x.tur, title: x.title, meta: x.meta, url: x.url, metin: x.metin, ars: 1 }));
}
async function emsal(req, env) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
  let j; try { j = await req.json(); } catch { return Response.json({ error: "bad json" }, { status: 400 }); }
  const konuKey = j.konu in TASLAK_KONULAR ? j.konu : "diger";
  const aciklama = String(j.aciklama || "").slice(0, 600).trim();
  const konu = TASLAK_KONULAR[konuKey] || aciklama.slice(0, 120);
  if (!token) return Response.json({ error: "Yetkisiz" }, { status: 401 });
  if (!konu) return Response.json({ error: "Konu seçin ya da kısa bir açıklama yazın" }, { status: 400 });
  const pii = piiFound(aciklama);
  if (pii) return Response.json({ error: `Açıklamada ${pii} olabilecek bir bilgi var. Mükellefe ait hiçbir bilgi yazmayınız; genel ifade kullanın.` }, { status: 422 });
  const H = { apikey: SB_KEY, Authorization: "Bearer " + token }, J = { ...H, "Content-Type": "application/json" };
  const me = await fetch(SB_URL + "/rest/v1/rpc/is_active", { method: "POST", headers: J, body: "{}" });
  if (!me.ok || (await me.json()) !== true) return Response.json({ error: "Yetkisiz" }, { status: 401 });
  const qr = await fetch(SB_URL + "/rest/v1/rpc/ai_quota", { method: "POST", headers: J, body: "{}" });
  const quota = qr.ok ? await qr.json() : null;
  const enough = !quota || quota.limit == null || Math.max(0, quota.limit - quota.used) + (quota.credits || 0) >= EMSAL_COST;
  const ws = stems(`${konu} ${aciklama}`), ara = TASLAK_ARA[konuKey];
  const pats = ara ? ara.p : ws, res = ara ? ara.p.map(ilike2re) : [];
  let rows = [];
  if (pats.length) {
    const or = pats.flatMap(w => [`title.ilike.*${w}*`, `metin.ilike.*${w}*`]).join(","), or2 = pats.flatMap(w => [`title.ilike.*${w}*`, `metin.ilike.*${w}*`, `ozet.ilike.*${w}*`]).join(",");
    // Özelge/tebliğ/sirküler kararların arasında kaybolmasın diye ayrıca aranır
    const [r, r2] = await Promise.all([
      fetch(`${SB_URL}/rest/v1/items?select=id,tur,title,meta,url,metin,ozet&or=(${encodeURIComponent(or)})&order=id.desc&limit=150`, { headers: H }),
      fetch(`${SB_URL}/rest/v1/items?select=id,tur,title,meta,url,metin,ozet&or=(${encodeURIComponent(or2)})&and=(${encodeURIComponent("tur.not.ilike.Dan*,tur.not.ilike.Yarg*,tur.not.ilike.Anayasa*,tur.not.ilike.AYM*")})&order=id.desc&limit=120`, { headers: H })]);
    rows = [...(r.ok ? await r.json() : []), ...(r2.ok ? await r2.json() : [])];
  }
  rows = [...rows, ...await arsivAra(H, konuKey, ws)];
  const yg = x => /Yargıtay/i.test(x.tur || "");
  rows = rows.filter(x => !yg(x));  // Yargıtay kararları 2026-12-05 itibarıyla uygulamada yok
  const liveQ = ara ? (CQ[konuKey] || ara.p.filter(x => !x.includes("_"))[0] || konu) : konu;
  let live = (await danistayList(liveQ, 10).catch(() => [])) || [];
  if (!live.length && ara) live = (await danistayList(ara.p.find(x => !x.includes("_") && x !== liveQ) || konu.split(",")[0], 5).catch(() => [])) || [];
  const score = x => { const tl = x.title || "", ml = x.metin || x.ozet || "";
    if (res.length) return res.reduce((a, re) => a + 8 * (tl.match(re) || []).length + Math.min(12, (ml.match(re) || []).length), 0);
    const tll = tl.toLocaleLowerCase("tr"), mll = ml.toLocaleLowerCase("tr");
    return ws.reduce((a, w) => a + 6 * (tll.split(w).length - 1) + Math.min(15, mll.split(w).length - 1), 0); };
  const MIN = res.length ? 9 : 20;
  const local = rows.map(x => ({ x, sc: score(x) })).filter(o => o.x.ars || o.sc >= (KARAR.test(o.x.tur || "") ? MIN : MIN - 3)).sort((a, b) => b.sc - a.sc).map(o => o.x);
  const seen = new Set(), key = x => (x.title || "").replace(/\s+/g, " ").toLocaleLowerCase("tr");
  const uniq = a => a.filter(x => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; });
  const kararlar = uniq([...local.filter(x => KARAR.test(x.tur || "") && !yg(x)).slice(0, 6), ...live]).slice(0, 10);
  const idari = uniq(local.filter(x => !KARAR.test(x.tur || ""))).slice(0, 7);
  const all = [...kararlar, ...idari].map((x, i) => {
    const t = x.metin || x.ozet || "", h = KARAR.test(x.tur || "") ? hukumOf(t) : "", y = h ? kararYonu(h) : null;
    return { n: i + 1, id: x.id || null, url: x.id ? null : x.url || null, tur: x.tur, title: x.title, meta: x.meta || "", karar: KARAR.test(x.tur || ""),
      sonuc: y?.sonuc || "", lehine: y?.lehine || null, hukum: h.slice(0, 500), _t: t, _h: h };
  });
  const maddeler = (TASLAK_MADDE[konuKey] || []).filter(k => MADDELER[k]).map(k => ({ k, baslik: MADDELER[k].baslik || "", metin: MADDELER[k].metin }));
  const clean = a => a.map(({ _t, _h, ...o }) => o);
  if (!all.length) return Response.json({ list: [], maddeler, quota, cost: 0 });
  // Yapay zekâ özeti: hak yetmezse veya anahtar yoksa yalnızca liste döner (hak düşmez)
  if (!enough || !env.ANTHROPIC_API_KEY) return Response.json({ list: clean(all), maddeler, quota, cost: 0, ozetsiz: !enough ? "hak" : "anahtar" });
  const exWs = ara ? ara.p.map(p => p.split("_")[0].toLocaleLowerCase("tr")).filter(w => w.length > 3) : ws;
  const ctx = all.map(x => `[${x.n}] ${x.tur} · ${x.title}${x.meta ? " · " + x.meta : ""}\n${excerpt(x._t, exWs, 2800)}${x._h ? `\n[Hüküm kısmı:] ${x._h.slice(0, 1200)}` : ""}`).join("\n\n---\n\n");
  const system = `Vergi müfettişlerinin rapor yazarken emsal aradığı bir araçta çalışıyorsun. Sana bir konu ve numaralı kaynaklar (yargı kararları, özelgeler, tebliğler, sirküler vb.) verilecek.
Her kaynak için yalnızca kaynağın metnine dayanarak şunu çıkar:
- ilgili: kaynak verilen konuyla gerçekten ilgili mi (true/false). Konuya yalnızca kelime benzerliğiyle takılmış, başka meseleyi çözen kaynak için false.
- ilke: kaynağın ortaya koyduğu hukuki ilke veya idarenin görüşü, tek cümle.
- ozet: olay ve varılan sonuç, en fazla 2 cümle. Kararda mahkemenin kimin lehine karar verdiğini açıkça yaz.
- kullanim: raporda hangi tespiti veya gerekçeyi desteklemek için atıf yapılabileceği, tek cümle. Kaynak mükellef lehine ise bunu belirt ve raporda bu yönde bir itiraza nasıl hazırlıklı olunacağını yaz. Özelge ise yalnızca talep edeni bağladığını ve idarenin görüşünü yansıttığını hatırlat.
Metinde olmayan bilgi, karar numarası veya tarih uydurma. Mükellef adı verme. Yalnızca JSON döndür:
[{"n":1,"ilgili":true,"ilke":"...","ozet":"...","kullanim":"..."}]`;
  const user = `Konu: ${konu}${aciklama ? `\nAyrıntı (mükellef bilgisi içermez): ${aciklama}` : ""}\n\nKaynaklar:\n\n${ctx}`;
  const body = { model: env.EMSAL_MODEL || "claude-sonnet-5-5", max_tokens: 8000, output_config: { effort: "low" }, system, messages: [{ role: "user", content: user }] };
  const call = b => fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify(b) });
  let ai = null;
  try {
    let r = await call(body);
    if (r.status === 400) { delete body.output_config; r = await call(body); }
    if (r.ok) { const d = await r.json(); const out = (d.content || []).filter(b => b.type === "text").map(b => b.text).join("");
      const m = out.match(/\[[\s\S]*\]/); if (m) ai = JSON.parse(m[0]); }
  } catch { ai = null; }
  if (!Array.isArray(ai)) return Response.json({ list: clean(all), maddeler, quota, cost: 0, ozetsiz: "hata" });
  const by = new Map(ai.filter(o => o && o.n).map(o => [+o.n, o]));
  const list = clean(all).map(x => { const o = by.get(x.n) || {}; return { ...x, ilgili: o.ilgili !== false, ilke: String(o.ilke || "").slice(0, 400), ozet: String(o.ozet || "").slice(0, 600), kullanim: String(o.kullanim || "").slice(0, 500) }; })
    .filter(x => x.ilgili);
  let n = 0;
  if (list.length) for (let i = 0; i < EMSAL_COST; i++) { const u = await fetch(SB_URL + "/rest/v1/rpc/use_ai_quota", { method: "POST", headers: J, body: "{}" }).catch(() => null); if (u?.ok && (await u.json()) === true) n++; }
  if (quota && quota.limit != null) { const free = Math.max(0, quota.limit - quota.used), f = Math.min(free, n); quota.used += f; quota.credits = Math.max(0, (quota.credits || 0) - (n - f)); }
  return Response.json({ list, maddeler, quota, cost: n, elenen: all.length - list.length, aday: { karar: kararlar.length, idari: idari.length, db: rows.length } });
}

// ---- Döviz (TCMB) ve altın: tarayıcı bu kaynaklara doğrudan erişemediği için worker üzerinden, önbellekli
// ---- İçtihat yönü (/api/ictihat): konudaki Danıştay kararlarının sonucu ve kimin lehine olduğu (metinden kural tabanlı; yapay zekâ yok)
function hukumOf(t) {
  t = String(t || "").trim();
  const ko = t.search(/\n\s*(\(x\)\s*)?(karşı oy|ayrışık oy|azlık oyu)/i); if (ko > 0) t = t.slice(0, ko);
  const re = /(açıklanan nedenlerle|sonuç ?:|bu nedenlerle|hüküm ?:|gerekçelerle)/gi; let at = -1, m;
  while ((m = re.exec(t))) at = m.index;
  return at >= 0 && t.length - at < 4000 ? t.slice(at).trim() : "";
}
function kararYonu(h) {
  const l = h.toLocaleLowerCase("tr").replace(/\s+/g, " ");
  let sonuc = "Belirsiz";
  if (/kısmen (kabul|bozul|onan)/.test(l)) sonuc = "Kısmen";
  else if (/bozulmasına/.test(l)) sonuc = "Bozma";
  else if (/onanmasına|temyiz (istem|talep)\w* reddine/.test(l)) sonuc = "Onama";
  else if (/ısrar/.test(l)) sonuc = "Israr";
  let lehine = null;
  const ms = [...l.matchAll(/(davacı\w*|davalı\w*(?: idare\w*)?)[^.;:]{0,70}?temyiz (?:istem|talep)\w* (kısmen )?(kabulüne|reddine)/g)];
  const ls = [...new Set(ms.map(m => m[2] ? "kismen" : (m[3] === "kabulüne") === /davacı/.test(m[1]) ? "mukellef" : "idare"))];
  if (ls.length) lehine = ls.length === 1 ? ls[0] : "kismen";
  return { sonuc, lehine };
}
async function ictihat(req, env, url) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
  if (!token) return Response.json({ error: "Yetkisiz" }, { status: 401 });
  const H = { apikey: SB_KEY, Authorization: "Bearer " + token };
  const me = await fetch(SB_URL + "/rest/v1/rpc/is_active", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: "{}" });
  if (!me.ok || (await me.json()) !== true) return Response.json({ error: "Yetkisiz" }, { status: 401 });
  const konu = url.searchParams.get("konu") || "";
  const ifade = (url.searchParams.get("ifade") || "").replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  const ps = TASLAK_ARA[konu]?.p || (ifade.length >= 4 ? [ifade] : null);
  if (!ps) return Response.json({ error: "Konu seçin ya da en az 4 harflik bir ifade yazın" }, { status: 400 });
  return cached("ictihat7:" + (TASLAK_ARA[konu] ? konu : "q:" + ifade.toLocaleLowerCase("tr")), 1800, async () => {
    const or = ps.flatMap(w => [`title.ilike.*${w}*`, `metin.ilike.*${w}*`]).join(",");
    const r = await fetch(`${SB_URL}/rest/v1/items?select=id,tur,title,meta,metin&tur=ilike.Dan*&or=(${encodeURIComponent(or)})&order=id.desc&limit=160`, { headers: H });
    if (!r.ok) return { error: "Kararlar alınamadı" };
    const res = ps.map(ilike2re);
    const rows = (await r.json()).map(x => {
      const ml = x.metin || "", hits = res.reduce((a, re) => a + (ml.match(re) || []).length + 3 * ((x.title || "").match(re) || []).length, 0);
      const h = hukumOf(ml);
      return { id: x.id, tur: x.tur, title: x.title, meta: x.meta, hits, hukum: h.slice(0, 700), ...kararYonu(h) };
    }).filter(x => x.hits >= 2 && x.hukum);
    // Veritabanındaki kararlar azsa Danıştay karar aramasından güncel kararlarla tamamla
    let canli = 0;
    if (rows.length < 25) {
      const q = CQ[konu] || ps.find(x => !x.includes("_")) || ps[0].replace(/_/g, "");
      const live = await danistayList(q, 25 - rows.length); canli = live.length;
      const seen = new Set(rows.map(x => (x.title || "").replace(/\s+/g, "")));
      for (const x of live) { const h = hukumOf(x.metin); if (!h || seen.has(x.title.replace(/\s+/g, ""))) continue;
        rows.push({ id: null, tur: "Danıştay kararı", title: x.title, meta: x.meta, hukum: h.slice(0, 700), ...kararYonu(h) }); }
    }
    const say = k => rows.filter(x => x.lehine === k).length;
    return { n: rows.length, canli, ozet: { mukellef: say("mukellef"), idare: say("idare"), kismen: say("kismen"), belirsiz: say(null) },
      sonuc: ["Onama", "Bozma", "Kısmen", "Israr", "Belirsiz"].map(k => [k, rows.filter(x => x.sonuc === k).length]),
      list: rows.slice(0, 40).map(({ hits, ...x }) => x) };
  });
}
async function cached(key, ttl, make) {
  const c = caches.default, k = new Request("https://cache.tmpro/" + key);
  const hit = await c.match(k); if (hit) return hit;
  const body = await make();
  const res = new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttl}` } });
  if (!body.error) await c.put(k, res.clone());
  return res;
}
const num = v => { const n = parseFloat(String(v || "").replace(",", ".")); return isFinite(n) && n > 0 ? n : null; };
async function tcmb(iso) {
  // Hafta sonu / tatil: geriye doğru en fazla 10 gün aranır
  const d0 = iso ? new Date(iso + "T12:00:00Z") : null;
  for (let i = 0; i < 11; i++) {
    let u;
    if (!d0 && i === 0) u = "https://www.tcmb.gov.tr/kurlar/today.xml";
    else { const d = new Date((d0 || new Date()).getTime() - (d0 ? i : i) * 864e5); const dd = String(d.getUTCDate()).padStart(2, "0"), mm = String(d.getUTCMonth() + 1).padStart(2, "0"), yy = d.getUTCFullYear();
      u = `https://www.tcmb.gov.tr/kurlar/${yy}${mm}/${dd}${mm}${yy}.xml`; }
    let r; try { r = await fetch(u, { headers: { "User-Agent": "TMPRO-kur" }, cf: { cacheTtl: 900 } }); } catch { continue; }
    if (!r.ok) continue;
    const x = await r.text(); const t = (x.match(/Tarih="([\d.]+)"/) || [])[1]; if (!t) continue;
    const kurlar = [...x.matchAll(/<Currency[^>]*Kod="([A-Z]+)"[^>]*>([\s\S]*?)<\/Currency>/g)].map(([, kod, b]) => {
      const g = tag => (b.match(new RegExp(`<${tag}>([^<]*)</${tag}>`)) || [])[1];
      return { kod, ad: g("Isim"), birim: +g("Unit") || 1, alis: num(g("ForexBuying")), satis: num(g("ForexSelling")), efAlis: num(g("BanknoteBuying")), efSatis: num(g("BanknoteSelling")) };
    }).filter(k => k.alis || k.satis);
    if (kurlar.length) return { tarih: t, kurlar };
  }
  return { error: "kur alınamadı" };
}
async function metal(sym) {
  try { const r = await fetch(`https://api.gold-api.com/price/${sym}`, { headers: { "User-Agent": "TMPRO-kur" } }); if (r.ok) { const j = await r.json(); if (num(j.price)) return { usd: num(j.price), at: j.updatedAt || null }; } } catch { /* yedek kaynağa geç */ }
  // Yedek kaynak: vadeli işlem fiyatı (spot fiyata çok yakın); ana kaynak yanıt vermezse kullanılır
  for (const host of ["query1", "query2"]) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${sym === "XAG" ? "SI" : "GC"}=F?interval=1d&range=1d`, { headers: { "User-Agent": "Mozilla/5.0 (compatible; TMPRO-kur)" } });
      if (!r.ok) continue;
      const m = (await r.json())?.chart?.result?.[0]?.meta;
      if (num(m?.regularMarketPrice)) return { usd: num(m.regularMarketPrice), at: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : null };
    } catch { /* sıradaki */ }
  }
  return null;
}

// ---- Zamanlayıcı: GitHub Actions taramalarını zamanında başlatır
async function dispatch(env, wf, inputs) {
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO || "projettuna/gunluk-ozelge"}/actions/workflows/${wf}/dispatches`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.GH_DISPATCH_TOKEN}`, "Accept": "application/vnd.github+json", "User-Agent": "TMPRO-zamanlayici", "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs: inputs || {} })
  });
  return r.status;
}
async function tick(when, env) {
  if (!env.GH_DISPATCH_TOKEN) return "token yok";
  const tr = new Date(when + 3 * 3600e3), h = tr.getUTCHours(), m = tr.getUTCMinutes(), wd = tr.getUTCDay();
  const jobs = [];
  const busy = wd >= 1 && wd <= 5 && h >= 8 && h < 19;
  if (busy) jobs.push(["gunluk.yml", { auto: "1" }]);                 // hafta içi mesai: 5 dakikada bir
  else if (h === 0) jobs.push(["gunluk.yml", { auto: "rg" }]);        // gece 00-01: Resmî Gazete
  else if (m >= 5 && m < 10) jobs.push(["gunluk.yml", { auto: "1" }]); // diğer saatler: saatte bir
  if (m % 15 >= 3 && m % 15 < 8) jobs.push(["saglik.yml", {}]);        // nöbetçi: 15 dakikada bir
  const res = await Promise.all(jobs.map(([wf, inp]) => dispatch(env, wf, inp).catch(() => 0)));
  return jobs.map((j, i) => `${j[0]}:${res[i]}`).join(" ");
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(tick(event.scheduledTime, env)); },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/push" && req.method === "POST") {
      let j; try { j = await req.json(); } catch { return new Response("bad json", { status: 400 }); }
      if (!j?.vapid?.private || !j?.vapid?.public || !Array.isArray(j.subs)) return new Response("bad request", { status: 400 });
      const payload = JSON.stringify({ ...(j.payload || {}), sent: Date.now() });
      const res = await Promise.all(j.subs.slice(0, 500).map(s => sendOne(s, payload, j.vapid).catch(() => 0)));
      return Response.json({ sent: res.filter(x => x >= 200 && x < 300).length, statuses: res });
    }
    if (url.pathname === "/api/morning" && req.method === "POST") {
      let j; try { j = await req.json(); } catch { return new Response("bad json", { status: 400 }); }
      if (!Array.isArray(j?.users) || (!j.preview && (!j?.vapid?.private || !j?.vapid?.public))) return new Response("bad request", { status: 400 });
      return Response.json(await morning(j, env));
    }
    if (url.pathname === "/api/ask" && req.method === "POST") return ask(req, env);
    if (url.pathname === "/api/emsal" && req.method === "POST") return emsal(req, env);
    if (url.pathname === "/api/taslak") return Response.json({ error: "Rapor Taslağı kaldırıldı; Araçlar → Emsal Bul'u kullanın." }, { status: 410 });
    if (url.pathname === "/api/ictihat") return ictihat(req, env, url);
    if (url.pathname === "/api/zaman") {  // nöbetçi için: zamanlayıcı anahtarı var mı, GitHub kabul ediyor mu (anahtarın kendisi asla dönmez)
      if (!env.GH_DISPATCH_TOKEN) return Response.json({ anahtar: false, github: 0 });
      const r = await fetch(`https://api.github.com/repos/${env.GH_REPO || "projettuna/gunluk-ozelge"}/actions/workflows/gunluk.yml`, {
        headers: { "Authorization": `Bearer ${env.GH_DISPATCH_TOKEN}`, "Accept": "application/vnd.github+json", "User-Agent": "TMPRO-zamanlayici" }
      }).catch(() => null);
      return Response.json({ anahtar: true, github: r ? r.status : 0 });
    }
    if (url.pathname === "/api/kur") {
      const t = url.searchParams.get("tarih"); const iso = /^\d{4}-\d{2}-\d{2}$/.test(t || "") ? t : null;
      return cached("kur-" + (iso || "bugun"), iso ? 86400 : 1800, () => tcmb(iso));
    }
    if (url.pathname === "/api/altin") {
      return cached("altin", 300, async () => {
        // Kaynak anlık hata verirse bir kez daha denenir; yine olmazsa son başarılı fiyat (en fazla 1 gün) "eski" işaretiyle döner
        let [xau, xag, k] = await Promise.all([metal("XAU"), metal("XAG"), tcmb(null)]);
        if (!xau) xau = await metal("XAU");
        const usd = k.kurlar?.find(x => x.kod === "USD")?.satis || null;
        const last = new Request("https://cache.tmpro/altin-son");
        if (!xau || !usd) {
          const old = await caches.default.match(last);
          if (old) return { ...(await old.json()), eski: true };
          return { error: "altın fiyatı alınamadı" };
        }
        const out = { onsUsd: xau.usd, gumusOnsUsd: xag?.usd || null, usdTry: usd, kurTarih: k.tarih, at: xau.at || new Date().toISOString() };
        await caches.default.put(last, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=86400" } }));
        return out;
      });
    }
    return env.ASSETS.fetch(req);
  }
};
