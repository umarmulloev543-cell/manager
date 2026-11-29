"use strict";
// Мессенджер без внешних библиотек (нужен только Node.js 18+).
// Вход по номеру телефона и коду из SMS, личные чаты, доставка сообщений в реальном времени (SSE).
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Уведомления: библиотека web-push ставится командой npm install. Без неё всё остальное работает.
let webpush = null;
try { webpush = require("web-push"); } catch (e) { /* уведомления отключены */ }

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const PUBLIC_DIR = __dirname;
const SESSION_DAYS = 30;
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_MSG_LEN = 2000;
const MAX_MSGS_PER_CHAT = 2000;

// SMS через Twilio. Без этих переменных SMS не отправляются (см. тестовый режим ниже).
const SMS_ENABLED = !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM);
// Тестовый режим: код показывается на экране вместо SMS. Включается сам при локальном запуске
// (когда хостинг не задал PORT) или вручную через DEV_MODE=1. НЕ включай его на публичном сайте.
const DEV_MODE = !SMS_ENABLED && (process.env.DEV_MODE === "1" || !process.env.PORT);

// ---------- Хранилище ----------
// Если задана переменная DATABASE_URL, всё хранится в базе PostgreSQL и переживает перезапуски.
// Иначе используется файл (на бесплатном хостинге он стирается при перезапуске).
let db = { users: {}, sessions: {}, chats: {} };

let pool = null;
if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require("pg");
    const local = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false }, max: 3 });
    pool.on("error", (e) => console.error("База данных:", e.message));
  } catch (e) {
    console.error("DATABASE_URL задана, но библиотека pg не установлена. Нужно выполнить npm install.");
    process.exit(1);
  }
}

async function loadDb() {
  if (pool) {
    await pool.query("CREATE TABLE IF NOT EXISTS app_state (id integer PRIMARY KEY, data jsonb NOT NULL)");
    const r = await pool.query("SELECT data FROM app_state WHERE id = 1");
    if (r.rows[0]) db = Object.assign(db, r.rows[0].data);
    console.log("Данные загружены из базы данных.");
  } else {
    try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, "utf8"))); } catch (e) { /* первый запуск */ }
  }
}

function persist() {
  const json = JSON.stringify(db);
  if (pool) {
    return pool.query(
      "INSERT INTO app_state (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data",
      [json]
    ).catch((e) => console.error("Не удалось сохранить в базу:", e.message));
  }
  const tmp = DATA_FILE + ".tmp";
  fs.writeFile(tmp, json, (err) => { if (!err) fs.rename(tmp, DATA_FILE, () => {}); });
  return Promise.resolve();
}

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; persist(); }, 500);
}
function shutdown() {
  if (pool) {
    // успеваем дописать последние изменения перед остановкой
    setTimeout(() => process.exit(0), 3000).unref();
    persist().then(() => process.exit(0));
  } else {
    try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch (e) { /* ничего */ }
    process.exit(0);
  }
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// ---------- Уведомления (Web Push) ----------
let PUSH_READY = false;
function initPush() {
  if (!db.push) db.push = { vapid: null, subs: {} };
  if (!db.push.subs) db.push.subs = {};
  if (!webpush) return;
  try {
    if (!db.push.vapid) { db.push.vapid = webpush.generateVAPIDKeys(); save(); }
    const subject = process.env.VAPID_SUBJECT || process.env.RENDER_EXTERNAL_URL || "mailto:admin@example.com";
    webpush.setVapidDetails(subject, db.push.vapid.publicKey, db.push.vapid.privateKey);
    PUSH_READY = true;
  } catch (e) { console.error("Уведомления отключены:", e.message); }
}
const lastVisible = new Map(); // userId -> когда приложение было открыто на экране

function notifyPeer(from, peerId, chat, text) {
  if (!PUSH_READY) return;
  const subs = db.push.subs[peerId];
  if (!subs || !subs.length) return;
  if (Date.now() - (lastVisible.get(peerId) || 0) < 35000) return; // человек сейчас в приложении
  const payload = JSON.stringify({
    title: from.name || from.phone,
    body: text.replace(/\s+/g, " ").slice(0, 140),
    chatId: chat.id
  });
  subs.slice().forEach((sub) => {
    webpush.sendNotification(sub, payload, { TTL: 3600, urgency: "high" }).catch((err) => {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        db.push.subs[peerId] = (db.push.subs[peerId] || []).filter((x) => x.endpoint !== sub.endpoint);
        save();
      } else {
        console.error("Push не отправлен:", err && (err.statusCode || err.message));
      }
    });
  });
}

// ---------- Вспомогательное ----------
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

// Номер: только цифры, российский 8... превращаем в 7..., обязательно с кодом страны (11–15 цифр).
function normalizePhone(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 11 && d[0] === "8") d = "7" + d.slice(1);
  if (d.length < 11 || d.length > 15) return null;
  return "+" + d;
}
function cleanText(raw) {
  // Убираем невидимые символы, пустые «строки-пробелы» и длинные серии переносов.
  return String(raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200B-\u200F\u2060\uFEFF\u3164\u2800\u115F\u1160]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
function cleanName(raw) {
  return String(raw || "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 30);
}
function publicUser(u) { return u ? { id: u.id, name: u.name, phone: u.phone } : null; }
function findByPhone(phone) { return Object.values(db.users).find((u) => u.phone === phone) || null; }
function clientIp(req) {
  const xf = req.headers["x-forwarded-for"];
  return (xf ? String(xf).split(",")[0].trim() : req.socket.remoteAddress) || "?";
}

// Защита от перебора: коды и лимиты хранятся в памяти.
const pending = new Map();   // телефон -> { hash, exp, attempts, sentAt }
const ipHits = new Map();    // ip -> [время запросов кода]
function allowIp(ip) {
  const now = Date.now();
  const arr = (ipHits.get(ip) || []).filter((t) => now - t < 3600 * 1000);
  if (arr.length >= 10) { ipHits.set(ip, arr); return false; }
  arr.push(now); ipHits.set(ip, arr);
  return true;
}
const lastMsgAt = new Map(); // userId -> время последнего сообщения

async function sendSms(phone, code) {
  if (!SMS_ENABLED) { console.log("[тестовый режим] код для " + phone + ": " + code); return; }
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const auth = Buffer.from(sid + ":" + process.env.TWILIO_AUTH_TOKEN).toString("base64");
  const r = await fetch("https://api.twilio.com/2010-04-01/Accounts/" + sid + "/Messages.json", {
    method: "POST",
    headers: { Authorization: "Basic " + auth, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: phone, From: process.env.TWILIO_FROM, Body: "Код входа в мессенджер: " + code })
  });
  if (!r.ok) throw new Error("Twilio вернул " + r.status);
}

// ---------- Сессии ----------
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function isSecure(req) { return !!req.socket.encrypted || req.headers["x-forwarded-proto"] === "https"; }
function sessionCookie(req, token, maxAge) {
  return "sid=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + (isSecure(req) ? "; Secure" : "");
}
function getSessionToken(req) { return parseCookies(req).sid || null; }
function currentUser(req) {
  const tok = getSessionToken(req);
  if (!tok) return null;
  const s = db.sessions[sha(tok)];
  if (!s || s.exp < Date.now()) return null;
  return db.users[s.userId] || null;
}

// ---------- Чаты ----------
function chatIdFor(a, b) { return [a, b].sort().join("_"); }
function ensureChat(a, b) {
  const id = chatIdFor(a, b);
  if (!db.chats[id]) db.chats[id] = { id, members: [a, b].sort(), seq: 0, messages: [], read: {} };
  return db.chats[id];
}
function getChat(id, user) {
  const c = db.chats[id];
  return c && c.members.includes(user.id) ? c : null;
}
function peerOf(chat, userId) { return chat.members.find((x) => x !== userId); }
function summary(chat, me) {
  const peer = db.users[peerOf(chat, me)];
  const last = chat.messages[chat.messages.length - 1] || null;
  const readN = (chat.read && chat.read[me]) || 0;
  let unread = 0;
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i];
    if (m.n <= readN) break;
    if (m.from !== me) unread++;
  }
  return { id: chat.id, peer: publicUser(peer), last: last && { text: last.text, t: last.t, from: last.from }, unread };
}

// ---------- Realtime (SSE) ----------
const streams = new Map(); // userId -> Set(res)
function push(userId, event, data) {
  const set = streams.get(userId);
  if (!set) return;
  const payload = "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
  set.forEach((r) => r.write(payload));
}

// ---------- HTTP ----------
function json(res, code, obj, headers) {
  res.writeHead(code, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, headers || {}));
  res.end(JSON.stringify(obj));
}
function fail(res, code, msg) { json(res, code, { error: msg }); }
function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!String(req.headers["content-type"] || "").startsWith("application/json")) return reject({ code: 415, msg: "Нужен JSON" });
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 10000) { reject({ code: 413, msg: "Слишком большой запрос" }); req.destroy(); } });
    req.on("end", () => {
      try { const v = JSON.parse(body || "{}"); resolve(v && typeof v === "object" ? v : {}); }
      catch (e) { reject({ code: 400, msg: "Неверный JSON" }); }
    });
    req.on("error", () => reject({ code: 400, msg: "Ошибка запроса" }));
  });
}

async function handleApi(req, res, p) {
  const m = req.method;

  // --- Вход: запрос кода ---
  if (m === "POST" && p === "/api/auth/request") {
    const body = await readJson(req);
    const phone = normalizePhone(body.phone);
    if (!phone) return fail(res, 400, "Введи номер с кодом страны, например +7 900 123-45-67");
    if (!allowIp(clientIp(req))) return fail(res, 429, "Слишком много попыток. Попробуй позже");
    const now = Date.now();
    const prev = pending.get(phone);
    if (prev && now - prev.sentAt < 60000) return fail(res, 429, "Код уже отправлен. Подожди минуту");
    const code = String(crypto.randomInt(100000, 1000000));
    pending.set(phone, { hash: sha(phone + ":" + code), exp: now + CODE_TTL_MS, attempts: 0, sentAt: now });
    try { await sendSms(phone, code); }
    catch (e) { pending.delete(phone); console.error(e.message); return fail(res, 502, "Не удалось отправить SMS"); }
    return json(res, 200, { ok: true, phone, devCode: DEV_MODE ? code : undefined });
  }

  // --- Вход: проверка кода ---
  if (m === "POST" && p === "/api/auth/verify") {
    const body = await readJson(req);
    const phone = normalizePhone(body.phone);
    if (!phone) return fail(res, 400, "Неверный номер");
    const rec = pending.get(phone);
    if (!rec || rec.exp < Date.now()) return fail(res, 400, "Код истёк. Запроси новый");
    if (rec.attempts >= 5) { pending.delete(phone); return fail(res, 429, "Слишком много попыток. Запроси новый код"); }
    rec.attempts++;
    const given = sha(phone + ":" + String(body.code || "").trim());
    if (!crypto.timingSafeEqual(Buffer.from(rec.hash), Buffer.from(given))) return fail(res, 400, "Неверный код");
    pending.delete(phone);
    let user = findByPhone(phone);
    if (!user) {
      user = { id: crypto.randomBytes(6).toString("hex"), phone, name: "", createdAt: Date.now() };
      db.users[user.id] = user;
    }
    const token = crypto.randomBytes(32).toString("hex");
    db.sessions[sha(token)] = { userId: user.id, exp: Date.now() + SESSION_DAYS * 86400000 };
    save();
    return json(res, 200, { user: publicUser(user) }, { "Set-Cookie": sessionCookie(req, token, SESSION_DAYS * 86400) });
  }

  // --- Дальше нужен вход ---
  const user = currentUser(req);
  if (!user) return fail(res, 401, "Нужно войти");

  if (m === "GET" && p === "/api/me") return json(res, 200, { user: publicUser(user) });

  if (m === "POST" && p === "/api/me") {
    const body = await readJson(req);
    const name = cleanName(body.name);
    if (!name) return fail(res, 400, "Введи имя");
    user.name = name; save();
    return json(res, 200, { user: publicUser(user) });
  }

  // --- Уведомления ---
  if (m === "GET" && p === "/api/push/key") {
    return json(res, 200, { publicKey: PUSH_READY ? db.push.vapid.publicKey : null });
  }
  if (m === "POST" && p === "/api/push/subscribe") {
    if (!PUSH_READY) return fail(res, 503, "Уведомления на сервере не включены");
    const body = await readJson(req);
    const sub = body.subscription || {};
    const ok = typeof sub.endpoint === "string" && /^https:\/\//.test(sub.endpoint) && sub.endpoint.length < 1000 &&
      sub.keys && typeof sub.keys.p256dh === "string" && sub.keys.p256dh.length < 200 &&
      typeof sub.keys.auth === "string" && sub.keys.auth.length < 100;
    if (!ok) return fail(res, 400, "Неверная подписка");
    // одно устройство = один аккаунт: убираем эту подписку у всех остальных
    Object.keys(db.push.subs).forEach((uid) => {
      db.push.subs[uid] = db.push.subs[uid].filter((x) => x.endpoint !== sub.endpoint);
      if (!db.push.subs[uid].length) delete db.push.subs[uid];
    });
    const list = db.push.subs[user.id] || [];
    list.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
    db.push.subs[user.id] = list.slice(-5);
    save();
    return json(res, 200, { ok: true });
  }
  if (m === "POST" && p === "/api/push/unsubscribe") {
    const body = await readJson(req);
    if (db.push.subs[user.id]) {
      db.push.subs[user.id] = db.push.subs[user.id].filter((x) => x.endpoint !== body.endpoint);
      if (!db.push.subs[user.id].length) delete db.push.subs[user.id];
      save();
    }
    return json(res, 200, { ok: true });
  }
  if (m === "POST" && p === "/api/presence") {
    const body = await readJson(req);
    lastVisible.set(user.id, body.visible ? Date.now() : 0);
    return json(res, 200, { ok: true });
  }

  if (m === "POST" && p === "/api/logout") {
    const tok = getSessionToken(req);
    if (tok) { delete db.sessions[sha(tok)]; save(); }
    return json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
  }

  if (m === "GET" && p === "/api/chats") {
    const list = Object.values(db.chats)
      .filter((c) => c.members.includes(user.id) && c.messages.length)
      .map((c) => summary(c, user.id))
      .sort((a, b) => b.last.t - a.last.t);
    return json(res, 200, { chats: list });
  }

  if (m === "POST" && p === "/api/chats") {
    const body = await readJson(req);
    const phone = normalizePhone(body.phone);
    if (!phone) return fail(res, 400, "Введи номер с кодом страны, например +7 900 123-45-67");
    if (phone === user.phone) return fail(res, 400, "Это твой номер");
    const peer = findByPhone(phone);
    if (!peer || !peer.name) return fail(res, 404, "Человек с таким номером ещё не зарегистрирован");
    const chat = ensureChat(user.id, peer.id);
    return json(res, 200, { chat: summary(chat, user.id) });
  }

  if (m === "GET" && p === "/api/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    res.write(": connected\n\n");
    if (!streams.has(user.id)) streams.set(user.id, new Set());
    streams.get(user.id).add(res);
    req.on("close", () => { const s = streams.get(user.id); if (s) { s.delete(res); if (!s.size) streams.delete(user.id); } });
    return;
  }

  const parts = p.split("/"); // ["", "api", "chats", id, "messages"|"read"]
  if (parts[2] === "chats" && parts.length === 5) {
    const chat = getChat(parts[3], user);
    if (!chat) return fail(res, 404, "Чат не найден");
    const peerId = peerOf(chat, user.id);

    if (m === "GET" && parts[4] === "messages") {
      return json(res, 200, { messages: chat.messages.slice(-200), peerRead: (chat.read && chat.read[peerId]) || 0 });
    }

    if (m === "POST" && parts[4] === "messages") {
      const body = await readJson(req);
      const text = cleanText(body.text).slice(0, MAX_MSG_LEN);
      if (!text) return fail(res, 400, "Пустое сообщение");
      const now = Date.now();
      if (now - (lastMsgAt.get(user.id) || 0) < 250) return fail(res, 429, "Слишком часто");
      lastMsgAt.set(user.id, now);
      const msg = { n: ++chat.seq, id: now.toString(36) + crypto.randomBytes(3).toString("hex"), from: user.id, text, t: now };
      chat.messages.push(msg);
      if (chat.messages.length > MAX_MSGS_PER_CHAT) chat.messages = chat.messages.slice(-MAX_MSGS_PER_CHAT);
      chat.read[user.id] = chat.seq; // свои сообщения считаются прочитанными
      save();
      chat.members.forEach((uid) => push(uid, "msg", { chatId: chat.id, msg, chat: summary(chat, uid) }));
      notifyPeer(user, peerId, chat, text);
      return json(res, 200, { message: msg });
    }

    if (m === "POST" && parts[4] === "read") {
      chat.read[user.id] = chat.seq; save();
      push(peerId, "read", { chatId: chat.id, n: chat.seq });
      push(user.id, "seen", { chatId: chat.id });
      return json(res, 200, { ok: true });
    }
  }

  return fail(res, 404, "Не найдено");
}

const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
  "/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
  "/icon-192.png": ["icon-192.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
  "/icon-maskable-512.png": ["icon-maskable-512.png", "image/png"],
  "/apple-touch-icon.png": ["apple-touch-icon.png", "image/png"]
};
function serveStatic(req, res, p) {
  const f = STATIC[p];
  if (!f) return fail(res, 404, "Не найдено");
  fs.readFile(path.join(PUBLIC_DIR, f[0]), (err, data) => {
    if (err) return fail(res, 500, "Ошибка сервера");
    res.writeHead(200, { "Content-Type": f[1], "Cache-Control": "no-cache" });
    res.end(req.method === "HEAD" ? undefined : data);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  try {
    const p = new URL(req.url, "http://x").pathname;
    if (p.startsWith("/api/")) return await handleApi(req, res, p);
    if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405, "Метод не поддерживается");
    return serveStatic(req, res, p);
  } catch (e) {
    if (e && e.code && e.msg) return fail(res, e.code, e.msg);
    console.error(e);
    if (!res.headersSent) fail(res, 500, "Ошибка сервера");
  }
});

setInterval(() => {
  const now = Date.now();
  streams.forEach((set) => set.forEach((r) => r.write(": ping\n\n")));
  Object.keys(db.sessions).forEach((k) => { if (db.sessions[k].exp < now) delete db.sessions[k]; });
  pending.forEach((v, k) => { if (v.exp < now) pending.delete(k); });
}, 25000);

loadDb().then(() => {
  initPush();
  server.listen(PORT, () => {
    console.log("Мессенджер запущен: http://localhost:" + PORT);
    console.log(PUSH_READY ? "Уведомления включены." : "Уведомления выключены (не установлена библиотека web-push).");
    if (DEV_MODE) console.log("ТЕСТОВЫЙ РЕЖИМ: SMS не отправляются, код входа показывается на экране.");
    else if (!SMS_ENABLED) console.log("ВНИМАНИЕ: SMS не настроены (TWILIO_*), войти будет невозможно.");
  });
}).catch((e) => {
  console.error("Не удалось подключиться к базе данных:", e.message);
  process.exit(1);
});
