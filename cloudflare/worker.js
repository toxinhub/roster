import { DurableObject } from "cloudflare:workers";

const SESSION_SECONDS = 8 * 60 * 60;
const encoder = new TextEncoder();

// One coordinator represents the single shared CCTV roster. All compound
// writes are serialized here; Workers KV remains the durable data store.
export class RosterCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rosterData = env.ROSTER_DATA;
    this.queue = Promise.resolve();
  }

  runExclusive(operation) {
    const current = this.queue.then(operation, operation);
    this.queue = current.then(() => undefined, () => undefined);
    return current;
  }

  getValue(key) {
    return this.runExclusive(() => this.rosterData.get(key));
  }

  putValue(key, value, expirationTtl) {
    return this.runExclusive(async () => {
      const options = Number.isInteger(expirationTtl) && expirationTtl > 0
        ? { expirationTtl }
        : undefined;
      await this.rosterData.put(key, value, options);
      return true;
    });
  }

  deleteValue(key) {
    return this.runExclusive(() => this.rosterData.delete(key));
  }

  consumeLoginAttempt(key, now) {
    return this.runExclusive(async () => {
      let item;
      try { item = JSON.parse(await this.rosterData.get(key) || "null"); } catch {}
      if (!item || !Number.isFinite(item.start) || now - item.start > 15 * 60 * 1000) {
        item = { count: 0, start: now };
      }
      if (item.count >= 8) return false;
      item.count++;
      await this.rosterData.put(key, JSON.stringify(item), { expirationTtl: 900 });
      return true;
    });
  }

  saveSchedule(dataJson, enforceVersion, expectedUpdatedAt, targetMonth) {
    return this.runExclusive(async () => {
      if (targetMonth && await this.rosterData.get("archive:" + targetMonth)) {
        return { ok: false, error: "MONTH_ARCHIVED" };
      }
      const currentRaw = await this.rosterData.get("schedule");
      if (enforceVersion) {
        let currentUpdatedAt = null;
        try { currentUpdatedAt = currentRaw ? (JSON.parse(currentRaw).updatedAt ?? null) : null; }
        catch { return { ok: false, error: "ROSTER_INVALID" }; }
        if (expectedUpdatedAt !== currentUpdatedAt) return { ok: false, error: "WRITE_CONFLICT" };
      }
      await this.rosterData.put("schedule", dataJson);
      return { ok: true, previousDataJson: currentRaw };
    });
  }

  async updateArchiveIndex(month) {
    const storage = this.ctx?.storage;
    if (!storage) return;
    let indexed = await storage.get("archive-month-index");
    if (!Array.isArray(indexed)) indexed = await listArchiveMonths(this.rosterData);
    const months = [...new Set([...indexed, month])].sort((a, b) => b.localeCompare(a));
    await storage.put("archive-month-index", months);
  }

  createArchive(month, dataJson) {
    return this.runExclusive(async () => {
      const key = "archive:" + month;
      if (await this.rosterData.get(key)) {
        await this.updateArchiveIndex(month);
        return { ok: false, error: "ARCHIVE_EXISTS" };
      }
      await this.rosterData.put(key, dataJson);
      await this.updateArchiveIndex(month);
      return { ok: true };
    });
  }

  listArchives() {
    return this.runExclusive(async () => {
      const storage = this.ctx?.storage;
      const indexed = storage ? await storage.get("archive-month-index") : [];
      const discovered = await listArchiveMonths(this.rosterData);
      const months = [...new Set([...(Array.isArray(indexed) ? indexed : []), ...discovered])]
        .filter(month => /^\d{4}-(0[1-9]|1[0-2])$/.test(month))
        .sort((a, b) => b.localeCompare(a));
      if (storage && (!Array.isArray(indexed) || months.length !== indexed.length)) {
        await storage.put("archive-month-index", months);
      }
      return months;
    });
  }
}

async function listArchiveMonths(kv) {
  const months = new Set();
  let cursor;
  do {
    const options = { prefix: "archive:", limit: 1000 };
    if (cursor) options.cursor = cursor;
    const page = await kv.list(options);
    for (const item of page.keys || []) {
      const match = /^archive:(\d{4}-(?:0[1-9]|1[0-2]))$/.exec(item.name || "");
      if (match) months.add(match[1]);
    }
    cursor = page.list_complete ? null : page.cursor;
    if (!page.list_complete && !cursor) throw new Error("ARCHIVE_LIST_INCOMPLETE");
  } while (cursor);
  return [...months].sort((a, b) => b.localeCompare(a));
}


function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store, private", ...headers }
  });
}
async function readJson(request, maxBytes = 262144) {
  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > maxBytes) throw new Error("BODY_TOO_LARGE");
  const raw = await request.text();
  if (encoder.encode(raw).byteLength > maxBytes) throw new Error("BODY_TOO_LARGE");
  try { return JSON.parse(raw); } catch { throw new Error("INVALID_JSON"); }
}
function jsonBodyError(error) {
  const tooLarge = error?.message === "BODY_TOO_LARGE";
  return json({ error: tooLarge ? "BODY_TOO_LARGE" : "INVALID_JSON" }, tooLarge ? 413 : 400);
}
function b64url(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function unb64url(value) {
  const raw = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(raw + "=".repeat((4 - raw.length % 4) % 4));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}
async function hmac(value, secret) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}
async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
function constantEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "https://toxinhub.github.io")
    .split(",").map(s => s.trim()).filter(Boolean);
}

function adminWriteOrigins(env) {
  // Preview deployments share the upstream Worker in this project. Only the
  // two production frontend origins may write to the live KV namespace.
  return String(env.ADMIN_WRITE_ORIGINS || "https://toxinhub.github.io,https://roster-bps.pages.dev")
    .split(",").map(s => s.trim()).filter(Boolean);
}
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = allowedOrigins(env);
  if (!allowed.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin"
  };
}
function withCors(response, cors) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function requireConfig(env) {
  const coordinatorRequired = String(env.REQUIRE_COORDINATOR || "").toLowerCase() === "true";
  return Boolean(env.SITE_PASSWORD && env.ADMIN_PASSWORD && env.SITE_PASSWORD !== env.ADMIN_PASSWORD &&
    env.SESSION_SECRET && env.SESSION_SECRET.length >= 32 && env.ROSTER_DATA &&
    (!coordinatorRequired || env.ROSTER_COORDINATOR));
}

function dataStore(env) {
  if (env.ROSTER_COORDINATOR) {
    const stub = env.ROSTER_COORDINATOR.getByName("cctv-roster-primary");
    return {
      get: key => stub.getValue(key),
      put: (key, value, options) => stub.putValue(key, value, options?.expirationTtl),
      delete: key => stub.deleteValue(key),
      consumeLoginAttempt: (key, now) => stub.consumeLoginAttempt(key, now),
      saveSchedule: (data, enforceVersion, expected, targetMonth) => stub.saveSchedule(data, enforceVersion, expected, targetMonth),
      createArchive: (month, data) => stub.createArchive(month, data),
      listArchives: () => stub.listArchives()
    };
  }
  return {
    get: key => env.ROSTER_DATA.get(key),
    put: (key, value, options) => env.ROSTER_DATA.put(key, value, options),
    delete: key => env.ROSTER_DATA.delete(key),
    consumeLoginAttempt: null,
    saveSchedule: null,
    createArchive: null,
    listArchives: () => listArchiveMonths(env.ROSTER_DATA)
  };
}
async function makeToken(role, env) {
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(encoder.encode(JSON.stringify({ role, iat: now, exp: now + SESSION_SECONDS, jti: crypto.randomUUID() })));
  return payload + "." + b64url(await hmac(payload, env.SESSION_SECRET));
}
async function getSession(request, env, store) {
  try {
    const header = request.headers.get("Authorization") || "";
    if (!header.startsWith("Bearer ")) return null;
    const [payload, signature, extra] = header.slice(7).trim().split(".");
    if (!payload || !signature || extra) return null;
    const expected = await hmac(payload, env.SESSION_SECRET);
    if (!constantEqual(unb64url(signature), expected)) return null;
    const session = JSON.parse(new TextDecoder().decode(unb64url(payload)));
    const now = Math.floor(Date.now() / 1000);
    if (!["site", "admin"].includes(session.role) || !Number.isInteger(session.exp) || session.exp <= now || session.iat > now + 60 || typeof session.jti !== "string") return null;
    if (await store.get("revoked:" + session.jti)) return null;
    return session;
  } catch { return null; }
}
async function requireRole(request, env, store, role = "site") {
  const session = await getSession(request, env, store);
  if (!session || (role === "admin" && session.role !== "admin")) return null;
  return session;
}
async function attemptKey(request) {
  // Hash the IP before storing the rate-limit key; never store the raw IP in KV.
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const hash = await digest(ip);
  return "login-attempts:" + Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
}
async function attemptRecord(request, env) {
  const key = await attemptKey(request);
  const now = Date.now();
  let item;
  try { item = JSON.parse(await env.ROSTER_DATA.get(key) || "null"); } catch {}
  if (!item || !Number.isFinite(item.start) || now - item.start > 15 * 60 * 1000) {
    item = { count: 0, start: now };
  }
  return { key, item };
}
async function canAttempt(request, env) {
  const { item } = await attemptRecord(request, env);
  return item.count < 8;
}
async function recordFailedAttempt(request, env) {
  const { key, item } = await attemptRecord(request, env);
  item.count++;
  await env.ROSTER_DATA.put(key, JSON.stringify(item), { expirationTtl: 900 });
}
async function clearFailedAttempts(request, env) {
  await env.ROSTER_DATA.delete(await attemptKey(request));
}
function validRoster(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (typeof data.month !== "string" || !data.month.trim() || data.month.length > 80) return false;
  if (!Array.isArray(data.days) || data.days.length < 1 || data.days.length > 37) return false;
  if (!Array.isArray(data.employees) || data.employees.length > 100) return false;
  if (!data.shiftTypes || typeof data.shiftTypes !== "object" || Array.isArray(data.shiftTypes)) return false;

  const allowedCodes = new Set(["A", "B", "C", "OFF", "L"]);
  for (const required of ["A", "B", "C", "OFF"]) {
    if (!Object.prototype.hasOwnProperty.call(data.shiftTypes, required)) return false;
  }
  for (const [code, type] of Object.entries(data.shiftTypes)) {
    if (!allowedCodes.has(code) || !type || typeof type !== "object" || Array.isArray(type)) return false;
    if (typeof type.label !== "string" || !type.label.trim() || type.label.length > 40) return false;
    if (type.note != null && (typeof type.note !== "string" || type.note.length > 120)) return false;
    if (typeof type.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(type.color)) return false;
  }

  const dates = new Set();
  let previousDate = "";
  for (const day of data.days) {
    if (!day || typeof day !== "object" || Array.isArray(day)) return false;
    if (typeof day.date !== "string" || !day.date.trim() || day.date.length > 8) return false;
    if (typeof day.weekday !== "string" || !day.weekday.trim() || day.weekday.length > 24) return false;
    if (typeof day.isoDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day.isoDate)) return false;
    const parsed = new Date(day.isoDate + "T00:00:00.000Z");
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day.isoDate) return false;
    const numericDate = Number(day.date.replace(/[০-৯]/g, digit => String("০১২৩৪৫৬৭৮৯".indexOf(digit))));
    const weekdays = ["রবিবার", "সোমবার", "মঙ্গলবার", "বুধবার", "বৃহস্পতিবার", "শুক্রবার", "শনিবার"];
    if (!Number.isInteger(numericDate) || numericDate !== parsed.getUTCDate()) return false;
    if (day.weekday !== weekdays[parsed.getUTCDay()]) return false;
    const rosterMonth = data.days[0].isoDate.slice(0, 7);
    const [rosterYear, rosterMonthNumber] = rosterMonth.split("-").map(Number);
    const nextMonthDate = new Date(Date.UTC(rosterYear, rosterMonthNumber, 1));
    const nextMonth = nextMonthDate.getUTCFullYear() + "-" + String(nextMonthDate.getUTCMonth() + 1).padStart(2, "0");
    const dateMonth = day.isoDate.slice(0, 7);
    if (dateMonth !== rosterMonth && dateMonth !== nextMonth) return false;
    if (dates.has(day.isoDate) || (previousDate && day.isoDate <= previousDate)) return false;
    dates.add(day.isoDate);
    previousDate = day.isoDate;
  }

  const rosterMonth = data.days[0].isoDate.slice(0, 7);
  const hasNextMonthDays = data.days.some(day => day.isoDate.slice(0, 7) !== rosterMonth);
  if (hasNextMonthDays) {
    const lastDay = new Date(data.days[data.days.length - 1].isoDate + "T00:00:00.000Z");
    if (lastDay.getUTCDay() !== 4) return false;
  }

  const names = new Set();
  for (const employee of data.employees) {
    if (!employee || typeof employee !== "object" || Array.isArray(employee)) return false;
    if (typeof employee.name !== "string" || !employee.name.trim() || employee.name.length > 80) return false;
    const normalizedName = employee.name.trim().toLocaleLowerCase();
    if (names.has(normalizedName)) return false;
    names.add(normalizedName);
    if (!Array.isArray(employee.shifts) || employee.shifts.length !== data.days.length) return false;
    if (!employee.shifts.every(code => typeof code === "string" && allowedCodes.has(code))) return false;
  }

  if (data.updatedAt != null && (typeof data.updatedAt !== "string" || data.updatedAt.length > 100)) return false;
  return true;
}
function withWeekSpillover(data) {
  if (!data || !Array.isArray(data.days) || !data.days.length) return data;
  const firstMonth = data.days[0].isoDate.slice(0, 7);
  const last = data.days[data.days.length - 1];
  if (last.isoDate.slice(0, 7) !== firstMonth) return data;
  const [year, month, day] = last.isoDate.split("-").map(Number);
  const monthEnd = new Date(Date.UTC(year, month, 0));
  if (day !== monthEnd.getUTCDate()) return data;
  const extraDays = (4 - monthEnd.getUTCDay() + 7) % 7;
  if (!extraDays) return data;
  const weekdays = ["রবিবার", "সোমবার", "মঙ্গলবার", "বুধবার", "বৃহস্পতিবার", "শুক্রবার", "শনিবার"];
  const toBangla = value => String(value).replace(/[0-9]/g, digit => "০১২৩৪৫৬৭৮৯"[Number(digit)]);
  const nextDays = Array.from({ length: extraDays }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1, day + index + 1));
    return { date: toBangla(date.getUTCDate()), weekday: weekdays[date.getUTCDay()], isoDate: date.toISOString().slice(0, 10) };
  });
  return {
    ...data,
    days: [...data.days, ...nextDays],
    employees: (data.employees || []).map(employee => ({
      ...employee,
      shifts: [...(Array.isArray(employee.shifts) ? employee.shifts : []), ...Array(extraDays).fill("OFF")]
    }))
  };
}


const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /(?:^|\.)notify\.windows\.com$/,
  /(?:^|\.)push\.apple\.com$/,
  /^(?:updates\.)?push\.services\.mozilla\.com$/
];
const DEFAULT_PUSH_SETTINGS = Object.freeze({
  newRosterEnabled: true,
  rosterChangeEnabled: true,
  weeklyReminderEnabled: true,
  tomorrowDutyEnabled: true,
  emergencyAnnouncementsEnabled: true,
  reminderDay: 4,
  reminderHour: 18,
  reminderMinute: 0
});
function validPushSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const key of ["newRosterEnabled", "rosterChangeEnabled", "weeklyReminderEnabled", "emergencyAnnouncementsEnabled"]) {
    if (typeof value[key] !== "boolean") return false;
  }
  if (value.tomorrowDutyEnabled != null && typeof value.tomorrowDutyEnabled !== "boolean") return false;
  return Number.isInteger(value.reminderDay) && value.reminderDay >= 0 && value.reminderDay <= 6 &&
    Number.isInteger(value.reminderHour) && value.reminderHour >= 0 && value.reminderHour <= 23 &&
    Number.isInteger(value.reminderMinute) && value.reminderMinute >= 0 && value.reminderMinute <= 59;
}
async function getPushSettings(env) {
  let saved = null;
  try { saved = JSON.parse(await env.PUSH_SUBSCRIPTIONS.get("settings:push") || "null"); } catch {}
  return validPushSettings(saved)
    ? { ...DEFAULT_PUSH_SETTINGS, ...saved, tomorrowDutyEnabled: saved.tomorrowDutyEnabled !== false }
    : { ...DEFAULT_PUSH_SETTINGS };
}
function pushConfigured(env) {
  return Boolean(env.PUSH_SUBSCRIPTIONS && env.VAPID_PUBLIC_KEY &&
    env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT);
}
function validPushSubscription(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      typeof value.endpoint !== "string" || value.endpoint.length > 2048 ||
      !value.keys || typeof value.keys.p256dh !== "string" ||
      typeof value.keys.auth !== "string") return false;
  try {
    const endpoint = new URL(value.endpoint);
    return endpoint.protocol === "https:" &&
      !endpoint.username && !endpoint.password &&
      PUSH_HOSTS.some(pattern => pattern.test(endpoint.hostname)) &&
      value.keys.p256dh.length >= 80 && value.keys.p256dh.length <= 100 &&
      value.keys.auth.length >= 16 && value.keys.auth.length <= 64;
  } catch { return false; }
}
async function sha256Hex(value) {
  const bytes = await digest(value);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).filter(key => key !== "updatedAt").sort()
      .map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}
async function hmacBytes(keyBytes, data) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}
async function hkdfExpand(prk, info, length) {
  const blocks = [];
  let previous = new Uint8Array(0);
  let total = 0;
  for (let counter = 1; total < length; counter++) {
    const input = new Uint8Array(previous.length + info.length + 1);
    input.set(previous, 0);
    input.set(info, previous.length);
    input[input.length - 1] = counter;
    previous = await hmacBytes(prk, input);
    blocks.push(previous);
    total += previous.length;
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const block of blocks) {
    const take = Math.min(block.length, length - offset);
    output.set(block.subarray(0, take), offset);
    offset += take;
  }
  return output;
}
async function hkdfExtract(salt, ikm) {
  return hmacBytes(salt, ikm);
}
function concatBytes(...parts) {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}
async function createVapidToken(endpoint, env) {
  const publicBytes = unb64url(env.VAPID_PUBLIC_KEY);
  const privateBytes = unb64url(env.VAPID_PRIVATE_KEY);
  if (publicBytes.length !== 65 || publicBytes[0] !== 4 || privateBytes.length !== 32) {
    throw new Error("INVALID_VAPID_KEY");
  }
  const jwk = {
    kty: "EC", crv: "P-256",
    x: b64url(publicBytes.subarray(1, 33)),
    y: b64url(publicBytes.subarray(33, 65)),
    d: b64url(privateBytes), ext: true
  };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = b64url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const audience = new URL(endpoint).origin;
  const claims = b64url(encoder.encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: env.VAPID_SUBJECT
  })));
  const unsigned = header + "." + claims;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(unsigned)
  ));
  return unsigned + "." + b64url(signature);
}
async function encryptWebPush(subscription, payload) {
  const clientPublic = unb64url(subscription.keys.p256dh);
  const authSecret = unb64url(subscription.keys.auth);
  if (clientPublic.length !== 65 || clientPublic[0] !== 4 || authSecret.length !== 16) {
    throw new Error("INVALID_SUBSCRIPTION_KEYS");
  }
  const clientKey = await crypto.subtle.importKey(
    "raw", clientPublic, { name: "ECDH", namedCurve: "P-256" }, false, []
  );
  const serverKeys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]
  );
  const serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", serverKeys.publicKey));
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: clientKey }, serverKeys.privateKey, 256
  ));
  const authPrk = await hkdfExtract(authSecret, sharedSecret);
  const keyInfo = concatBytes(encoder.encode("WebPush: info\0"), clientPublic, serverPublic);
  const ikm = await hkdfExpand(authPrk, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hkdfExtract(salt, ikm);
  const cek = await hkdfExpand(prk, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfExpand(prk, encoder.encode("Content-Encoding: nonce\0"), 12);
  const plaintext = encoder.encode(JSON.stringify(payload));
  if (plaintext.length > 3900) throw new Error("PUSH_PAYLOAD_TOO_LARGE");
  const record = concatBytes(plaintext, new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, record
  ));
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = serverPublic.length;
  return concatBytes(header, serverPublic, ciphertext);
}
async function sendWebPush(subscription, payload, env) {
  const endpoint = new URL(subscription.endpoint);
  const token = await createVapidToken(subscription.endpoint, env);
  const body = await encryptWebPush(subscription, payload);
  const response = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: "vapid t=" + token + ", k=" + env.VAPID_PUBLIC_KEY,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "60",
      Urgency: "high"
    },
    body
  });
  if (!response.ok) {
    const error = new Error("PUSH_DELIVERY_FAILED");
    error.statusCode = response.status;
    throw error;
  }
  return response;
}
async function sendPushToAll(env, payload) {
  if (!pushConfigured(env)) return { sent: 0, removed: 0, skipped: true };
  let cursor;
  let sent = 0;
  let removed = 0;
  do {
    const page = await env.PUSH_SUBSCRIPTIONS.list({ prefix: "sub:", limit: 1000, ...(cursor ? { cursor } : {}) });
    for (let i = 0; i < (page.keys || []).length; i += 20) {
      const batch = page.keys.slice(i, i + 20);
      await Promise.all(batch.map(async item => {
        const raw = await env.PUSH_SUBSCRIPTIONS.get(item.name);
        if (!raw) return;
        let subscription;
        try { subscription = JSON.parse(raw); } catch {
          await env.PUSH_SUBSCRIPTIONS.delete(item.name); removed++; return;
        }
        try {
          await sendWebPush(subscription, payload, env);
          sent++;
        } catch (error) {
          const status = Number(error?.statusCode || error?.status || 0);
          if (status === 404 || status === 410) {
            await env.PUSH_SUBSCRIPTIONS.delete(item.name);
            removed++;
          }
        }
      }));
    }
    cursor = page.list_complete ? null : page.cursor;
    if (!page.list_complete && !cursor) throw new Error("PUSH_LIST_INCOMPLETE");
  } while (cursor);
  return { sent, removed, skipped: false };
}
async function queueRosterPush(env, ctx, previousDataJson, nextData) {
  if (!ctx?.waitUntil || !pushConfigured(env)) return;
  try {
    let previous = null;
    try { previous = previousDataJson ? JSON.parse(previousDataJson) : null; } catch {}
    if (previous && stableJson(previous) === stableJson(nextData)) return;
    const settings = await getPushSettings(env);
    if (previous && !settings.rosterChangeEnabled) return;
    if (!previous && !settings.newRosterEnabled) return;
    const eventId = await sha256Hex(stableJson(nextData));
    const marker = "event:" + eventId;
    if (await env.PUSH_SUBSCRIPTIONS.get(marker)) return;
    await env.PUSH_SUBSCRIPTIONS.put(marker, "1", { expirationTtl: 86400 });
    ctx.waitUntil(sendPushToAll(env, {
      title: previous ? "রোস্টার আপডেট হয়েছে" : "নতুন রোস্টার প্রকাশিত হয়েছে",
      body: previous ? "ডিউটি রোস্টারে পরিবর্তন করা হয়েছে। বিস্তারিত দেখতে ট্যাপ করুন।" : "নতুন ডিউটি রোস্টার প্রকাশিত হয়েছে।",
      tag: "roster-" + eventId.slice(0, 20),
      url: "/"
    }).catch(() => undefined));
  } catch {
    // Push infrastructure must never turn a successful roster save into a failed save.
  }
}

async function handler(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith("/api/")) return json({ error: "NOT_FOUND" }, 404);
  const requestOrigin = request.headers.get("Origin") || "";
  // Status exposes only boolean configuration checks, so it can also be opened directly.
  if (!(path === "/api/status" && !requestOrigin) && !allowedOrigins(env).includes(requestOrigin)) {
    return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
  }
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  }
  if (path === "/api/status" && request.method === "GET") {
    return json({
      configured: requireConfig(env),
      checks: {
        sitePasswordPresent: Boolean(env.SITE_PASSWORD),
        adminPasswordPresent: Boolean(env.ADMIN_PASSWORD),
        siteAndAdminPasswordsDiffer: Boolean(env.SITE_PASSWORD && env.ADMIN_PASSWORD && env.SITE_PASSWORD !== env.ADMIN_PASSWORD),
        sessionSecretLengthAtLeast32: Boolean(env.SESSION_SECRET && env.SESSION_SECRET.length >= 32),
        dataBindingPresent: Boolean(env.ROSTER_DATA),
        coordinatorBindingPresent: Boolean(env.ROSTER_COORDINATOR),
        strongCoordinationEnabled: Boolean(env.ROSTER_COORDINATOR),
        coordinatorRequired: String(env.REQUIRE_COORDINATOR || "").toLowerCase() === "true",
        pushBindingPresent: Boolean(env.PUSH_SUBSCRIPTIONS),
        pushConfigured: pushConfigured(env),
        originAllowed: true
      }
    });
  }
  if (!requireConfig(env)) return json({ error: "AUTH_NOT_CONFIGURED" }, 503);
  const store = dataStore(env);

  if (path === "/api/login" && request.method === "POST") {
    let body;
    try { body = await readJson(request, 4096); } catch (error) { return jsonBodyError(error); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "INVALID_JSON" }, 400);
    if (typeof body.password !== "string" || body.password.length < 1 || body.password.length > 256) return json({ error: "INVALID_PASSWORD" }, 400);
    const loginKey = await attemptKey(request);
    const allowed = store.consumeLoginAttempt
      ? await store.consumeLoginAttempt(loginKey, Date.now())
      : await canAttempt(request, env);
    if (!allowed) return json({ error: "TOO_MANY_ATTEMPTS" }, 429, { "Retry-After": "900" });
    if (env.SITE_PASSWORD === env.ADMIN_PASSWORD) return json({ error: "PASSWORDS_MUST_DIFFER" }, 503);
    const supplied = await digest(body.password);
    const isAdmin = constantEqual(supplied, await digest(env.ADMIN_PASSWORD));
    const isSite = constantEqual(supplied, await digest(env.SITE_PASSWORD));
    if (!isAdmin && !isSite) {
      if (!store.consumeLoginAttempt) await recordFailedAttempt(request, env);
      return json({ error: "INVALID_CREDENTIALS" }, 401);
    }
    if (store.consumeLoginAttempt) await store.delete(loginKey);
    else await clearFailedAttempts(request, env);
    return json({ ok: true, role: isAdmin ? "admin" : "site", token: await makeToken(isAdmin ? "admin" : "site", env), expiresIn: SESSION_SECONDS });
  }

  if (path === "/api/push/public-key" && request.method === "GET") {
    if (!pushConfigured(env)) return json({ error: "PUSH_NOT_CONFIGURED" }, 503);
    return json({ publicKey: env.VAPID_PUBLIC_KEY });
  }
  if (path === "/api/push/subscribe" && request.method === "POST") {
    if (!await requireRole(request, env, store, "site")) return json({ error: "AUTH_REQUIRED" }, 401);
    if (!pushConfigured(env)) return json({ error: "PUSH_NOT_CONFIGURED" }, 503);
    let body;
    try { body = await readJson(request, 8192); } catch (error) { return jsonBodyError(error); }
    if (!validPushSubscription(body)) return json({ error: "INVALID_SUBSCRIPTION" }, 400);
    const key = "sub:" + await sha256Hex(body.endpoint);
    await env.PUSH_SUBSCRIPTIONS.put(key, JSON.stringify({
      endpoint: body.endpoint,
      keys: { p256dh: body.keys.p256dh, auth: body.keys.auth },
      createdAt: new Date().toISOString()
    }));
    return json({ ok: true }, 201);
  }
  if (path === "/api/push/unsubscribe" && request.method === "POST") {
    if (!await requireRole(request, env, store, "site")) return json({ error: "AUTH_REQUIRED" }, 401);
    if (!env.PUSH_SUBSCRIPTIONS) return json({ error: "PUSH_NOT_CONFIGURED" }, 503);
    let body;
    try { body = await readJson(request, 4096); } catch (error) { return jsonBodyError(error); }
    if (typeof body?.endpoint !== "string" || body.endpoint.length > 2048) return json({ error: "INVALID_SUBSCRIPTION" }, 400);
    let endpoint;
    try { endpoint = new URL(body.endpoint); } catch { return json({ error: "INVALID_SUBSCRIPTION" }, 400); }
    if (endpoint.protocol !== "https:" || !PUSH_HOSTS.some(pattern => pattern.test(endpoint.hostname))) {
      return json({ error: "INVALID_SUBSCRIPTION" }, 400);
    }
    await env.PUSH_SUBSCRIPTIONS.delete("sub:" + await sha256Hex(body.endpoint));
    return json({ ok: true });
  }
  if (path === "/api/admin/push/settings" && request.method === "GET") {
    if (!await requireRole(request, env, store, "admin")) return json({ error: "ADMIN_AUTH_REQUIRED" }, 401);
    return json({ settings: await getPushSettings(env), audience: "all" });
  }
  if (path === "/api/admin/push/settings" && request.method === "POST") {
    if (!await requireRole(request, env, store, "admin")) return json({ error: "ADMIN_AUTH_REQUIRED" }, 401);
    if (!adminWriteOrigins(env).includes(requestOrigin)) return json({ error: "PREVIEW_READ_ONLY" }, 403);
    let body;
    try { body = await readJson(request, 4096); } catch (error) { return jsonBodyError(error); }
    if (!validPushSettings(body?.settings)) return json({ error: "INVALID_PUSH_SETTINGS" }, 400);
    await env.PUSH_SUBSCRIPTIONS.put("settings:push", JSON.stringify(body.settings));
    return json({ ok: true, settings: body.settings, audience: "all" });
  }
  if (path === "/api/admin/push/test" && request.method === "POST") {
    if (!await requireRole(request, env, store, "admin")) return json({ error: "ADMIN_AUTH_REQUIRED" }, 401);
    if (!adminWriteOrigins(env).includes(requestOrigin)) return json({ error: "PREVIEW_READ_ONLY" }, 403);
    if (!pushConfigured(env)) return json({ error: "PUSH_NOT_CONFIGURED" }, 503);
    const result = await sendPushToAll(env, {
      title: "পরীক্ষামূলক নোটিফিকেশন",
      body: "CCTV · PJL রোস্টারের Push Notification কাজ করছে।",
      tag: "roster-push-test",
      url: "/"
    });
    return json({ ok: true, ...result });
  }
  if (path === "/api/admin/push/announce" && request.method === "POST") {
    if (!await requireRole(request, env, store, "admin")) return json({ error: "ADMIN_AUTH_REQUIRED" }, 401);
    if (!adminWriteOrigins(env).includes(requestOrigin)) return json({ error: "PREVIEW_READ_ONLY" }, 403);
    if (!pushConfigured(env)) return json({ error: "PUSH_NOT_CONFIGURED" }, 503);
    let body;
    try { body = await readJson(request, 2048); } catch (error) { return jsonBodyError(error); }
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    const message = typeof body?.body === "string" ? body.body.trim() : "";
    if (title.length < 2 || title.length > 90 || message.length < 2 || message.length > 180) {
      return json({ error: "INVALID_ANNOUNCEMENT" }, 400);
    }
    const settings = await getPushSettings(env);
    if (!settings.emergencyAnnouncementsEnabled) return json({ error: "ANNOUNCEMENTS_DISABLED" }, 409);
    const result = await sendPushToAll(env, {
      title,
      body: message,
      tag: "roster-announcement-" + Date.now(),
      url: "/"
    });
    return json({ ok: true, ...result });
  }

  if (path === "/api/session" && request.method === "GET") {
    const session = await getSession(request, env, store);
    return session ? json({ authenticated: true, role: session.role, expiresAt: session.exp }) : json({ authenticated: false }, 401);
  }
  if (path === "/api/logout" && request.method === "POST") {
    const session = await getSession(request, env, store);
    if (!session) return json({ error: "AUTH_REQUIRED" }, 401);
    const remaining = Math.max(1, session.exp - Math.floor(Date.now() / 1000));
    await store.put("revoked:" + session.jti, "1", { expirationTtl: remaining });
    return json({ ok: true });
  }
  if (path === "/api/roster" && request.method === "GET") {
    if (!await requireRole(request, env, store, "site")) return json({ error: "AUTH_REQUIRED" }, 401);
    const raw = await store.get("schedule");
    if (!raw) return json({ error: "ROSTER_NOT_SEEDED" }, 503);
    try { return json(withWeekSpillover(JSON.parse(raw))); } catch { return json({ error: "ROSTER_INVALID" }, 503); }
  }
  if (path === "/api/archives" && request.method === "GET") {
    if (!await requireRole(request, env, store, "site")) return json({ error: "AUTH_REQUIRED" }, 401);
    return json({ months: await store.listArchives() });
  }
  if (path === "/api/archive" && request.method === "GET") {
    if (!await requireRole(request, env, store, "site")) return json({ error: "AUTH_REQUIRED" }, 401);
    const month = url.searchParams.get("month") || "";
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return json({ error: "INVALID_MONTH" }, 400);
    const raw = await store.get("archive:" + month);
    if (!raw) return json({ error: "NOT_FOUND" }, 404);
    try { return json(JSON.parse(raw)); } catch { return json({ error: "ARCHIVE_INVALID" }, 503); }
  }
  if (path === "/api/admin/save" && request.method === "POST") {
    if (!await requireRole(request, env, store, "admin")) return json({ error: "ADMIN_AUTH_REQUIRED" }, 401);
    if (!adminWriteOrigins(env).includes(requestOrigin)) return json({ error: "PREVIEW_READ_ONLY" }, 403);
    let body;
    try { body = await readJson(request, 262144); } catch (error) { return jsonBodyError(error); }
    if (!body || typeof body !== "object" || Array.isArray(body) || !validRoster(body.data)) return json({ error: "INVALID_ROSTER" }, 400);
    const enforceVersion = Object.prototype.hasOwnProperty.call(body, "expectedUpdatedAt");
    if (enforceVersion && body.expectedUpdatedAt !== null && typeof body.expectedUpdatedAt !== "string") {
      return json({ error: "INVALID_VERSION" }, 400);
    }
    const targetMonth = body.data.days[0].isoDate.slice(0, 7);
    let previousDataJson = null;
    if (store.saveSchedule) {
      const saved = await store.saveSchedule(JSON.stringify(body.data), enforceVersion, body.expectedUpdatedAt, targetMonth);
      if (!saved.ok) return json({ error: saved.error }, saved.error === "WRITE_CONFLICT" || saved.error === "MONTH_ARCHIVED" ? 409 : 503);
      previousDataJson = saved.previousDataJson || null;
    } else {
      if (await store.get("archive:" + targetMonth)) return json({ error: "MONTH_ARCHIVED" }, 409);
      previousDataJson = await store.get("schedule");
      if (enforceVersion) {
        let currentUpdatedAt = null;
        try { currentUpdatedAt = previousDataJson ? (JSON.parse(previousDataJson).updatedAt ?? null) : null; }
        catch { return json({ error: "ROSTER_INVALID" }, 503); }
        if (body.expectedUpdatedAt !== currentUpdatedAt) return json({ error: "WRITE_CONFLICT" }, 409);
      }
      await store.put("schedule", JSON.stringify(body.data));
    }
    await queueRosterPush(env, ctx, previousDataJson, body.data);
    return json({ ok: true, updatedAt: body.data.updatedAt || null });
  }
  if (path === "/api/admin/archive" && request.method === "POST") {
    if (!await requireRole(request, env, store, "admin")) return json({ error: "ADMIN_AUTH_REQUIRED" }, 401);
    if (!adminWriteOrigins(env).includes(requestOrigin)) return json({ error: "PREVIEW_READ_ONLY" }, 403);
    let body;
    try { body = await readJson(request, 262144); } catch (error) { return jsonBodyError(error); }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        !/^\d{4}-(0[1-9]|1[0-2])$/.test(body.month || "") ||
        !validRoster(body.data) ||
        body.data.days[0].isoDate.slice(0, 7) !== body.month) {
      return json({ error: "INVALID_ARCHIVE" }, 400);
    }
    if (store.createArchive) {
      const archived = await store.createArchive(body.month, JSON.stringify(body.data));
      if (!archived.ok) return json({ error: archived.error }, 409);
    } else {
      const key = "archive:" + body.month;
      if (await store.get(key)) return json({ error: "ARCHIVE_EXISTS" }, 409);
      await store.put(key, JSON.stringify(body.data));
    }
    return json({ ok: true, month: body.month });
  }
  return json({ error: "NOT_FOUND" }, 404);
}
export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    try {
      return withCors(await handler(request, env, ctx), cors);
    } catch {
      return withCors(json({ error: "INTERNAL_ERROR" }, 500), cors);
    }
  },
  async scheduled(controller, env, ctx) {
    if (!pushConfigured(env)) return;
    const store = dataStore(env);
    const raw = await store.get("schedule");
    const settings = await getPushSettings(env);
    const scheduledAt = new Date(controller?.scheduledTime || Date.now());
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Dhaka", weekday: "short", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(scheduledAt);
    const part = key => parts.find(item => item.type === key)?.value || "";
    const localDate = part("year") + "-" + part("month") + "-" + part("day");
    const hour = Number(part("hour"));
    const minute = Number(part("minute"));
    const weekdayIndex = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(part("weekday"));

    if (raw && settings.weeklyReminderEnabled &&
        weekdayIndex === settings.reminderDay &&
        hour === settings.reminderHour &&
        minute === settings.reminderMinute) {
      const weeklyMarker = "event:weekly-reminder:" + localDate;
      if (!await env.PUSH_SUBSCRIPTIONS.get(weeklyMarker)) {
        await env.PUSH_SUBSCRIPTIONS.put(weeklyMarker, "1", { expirationTtl: 8 * 24 * 60 * 60 });
        ctx.waitUntil(sendPushToAll(env, {
          title: "ডিউটি রিমাইন্ডার",
          body: "নির্ধারিত সাপ্তাহিক রিমাইন্ডার। রোস্টার দেখে নিন।",
          tag: weeklyMarker,
          url: "/"
        }).catch(() => undefined));
      }
    }

    if (!settings.tomorrowDutyEnabled || hour !== 23 || minute !== 30) return;
    const tomorrow = new Date(Date.UTC(Number(part("year")), Number(part("month")) - 1, Number(part("day")) + 1));
    const tomorrowIso = tomorrow.toISOString().slice(0, 10);
    const dutyMarker = "event:tomorrow-duty:" + tomorrowIso;
    if (await env.PUSH_SUBSCRIPTIONS.get(dutyMarker)) return;

    let roster = null;
    try { roster = raw ? JSON.parse(raw) : null; } catch {}
    const dayIndex = Array.isArray(roster?.days)
      ? roster.days.findIndex(day => day && day.isoDate === tomorrowIso)
      : -1;
    const dateLabel = new Intl.DateTimeFormat("bn-BD", {
      timeZone: "Asia/Dhaka", weekday: "long", day: "numeric", month: "long"
    }).format(new Date(tomorrowIso + "T06:00:00.000Z"));
    let body;
    if (dayIndex < 0) {
      body = "আগামীকালের (" + dateLabel + ") ডিউটি রোস্টার এখনো প্রকাশিত হয়নি।";
    } else {
      const groups = [
        ["A", "A Shift"],
        ["B", "B Shift"],
        ["C", "C Shift"],
        ["OFF", "OFF"],
        ["L", "Leave"]
      ];
      const rows = groups.map(([code, label]) => {
        const names = (Array.isArray(roster.employees) ? roster.employees : [])
          .filter(employee => Array.isArray(employee.shifts) && employee.shifts[dayIndex] === code)
          .map(employee => String(employee.name || "").trim())
          .filter(Boolean);
        return label + ": " + (names.length ? names.join(", ").slice(0, 420) : "—");
      });
      body = "আগামীকাল " + dateLabel + " এর ডিউটি\n" + rows.join("\n");
      if (!roster.employees?.length) body = "আগামীকাল " + dateLabel + " এর জন্য কোনো কর্মীর ডিউটি নির্ধারিত নেই।";
      const encoder = new TextEncoder();
      while (encoder.encode(body).length > 3000) body = body.slice(0, -1);
    }
    await env.PUSH_SUBSCRIPTIONS.put(dutyMarker, "1", { expirationTtl: 3 * 24 * 60 * 60 });
    ctx.waitUntil(sendPushToAll(env, {
      title: "আগামীকালের ডিউটি · " + dateLabel,
      body,
      tag: dutyMarker,
      url: "/"
    }).catch(() => undefined));
  }
};