const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

const source = fs.readFileSync(new URL("../cloudflare/worker.js", "file://" + __filename), "utf8");
const sentRequests = [];
const context = {
  BaseDurableObject: class {
    constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  },
  TextEncoder,
  TextDecoder,
  Response,
  Request,
  Headers,
  URL,
  crypto: webcrypto,
  btoa,
  atob,
  fetch: async (url, options) => {
    sentRequests.push({ url: String(url), options });
    return new Response(null, { status: 201 });
  }
};
const normalized = source
  .replace(/^import .*?;\s*/gm, "")
  .replace("export class RosterCoordinator", "class RosterCoordinator")
  .replace("extends DurableObject", "extends BaseDurableObject")
  .replace("export default", "const workerDefault =");
vm.runInNewContext(
  normalized + "\nthis.__worker = workerDefault;\nthis.__Coordinator = RosterCoordinator;",
  context,
  { filename: "cloudflare/worker.js" }
);
const worker = context.__worker;
const Coordinator = context.__Coordinator;

const PROD = "https://roster-bps.pages.dev";
const PREVIEW = "https://dc30fdd7.roster-bps.pages.dev";

class MemoryKV {
  constructor() { this.values = new Map(); }
  async get(key) { return this.values.has(key) ? this.values.get(key) : null; }
  async put(key, value) { this.values.set(key, String(value)); }
  async delete(key) { this.values.delete(key); }
  async list(options = {}) {
    const keys = [...this.values.keys()]
      .filter(key => key.startsWith(options.prefix || ""))
      .sort()
      .map(name => ({ name }));
    return { keys, list_complete: true, cursor: undefined };
  }
}

class MemoryDOStorage {
  constructor() { this.values = new Map(); }
  async get(key) { return this.values.get(key); }
  async put(key, value) { this.values.set(key, value); }
}

function toB64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}
async function makeVapidKeys() {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  );
  const publicJwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const privateJwk = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
  const publicBytes = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(publicJwk.x, "base64url"),
    Buffer.from(publicJwk.y, "base64url")
  ]);
  return { publicKey: toB64url(publicBytes), privateKey: privateJwk.d };
}
async function makeSubscription(endpoint) {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]
  );
  const publicKey = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey));
  const auth = webcrypto.getRandomValues(new Uint8Array(16));
  return { endpoint, keys: { p256dh: toB64url(publicKey), auth: toB64url(auth) } };
}
async function makeEnv() {
  const kv = new MemoryKV();
  const coordinator = new Coordinator({ storage: new MemoryDOStorage() }, { ROSTER_DATA: kv });
  const stub = {
    getValue: coordinator.getValue.bind(coordinator),
    putValue: coordinator.putValue.bind(coordinator),
    deleteValue: coordinator.deleteValue.bind(coordinator),
    consumeLoginAttempt: coordinator.consumeLoginAttempt.bind(coordinator),
    saveSchedule: coordinator.saveSchedule.bind(coordinator),
    createArchive: coordinator.createArchive.bind(coordinator),
    listArchives: coordinator.listArchives.bind(coordinator)
  };
  const pushKv = new MemoryKV();
  const vapid = await makeVapidKeys();
  return {
    kv,
    pushKv,
    env: {
      SITE_PASSWORD: "site-test-password",
      ADMIN_PASSWORD: "admin-test-password",
      SESSION_SECRET: "test-session-secret-with-at-least-thirty-two-characters",
      ALLOWED_ORIGINS: PROD + "," + PREVIEW,
      ADMIN_WRITE_ORIGINS: PROD,
      REQUIRE_COORDINATOR: "true",
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: "mailto:roster@example.test",
      PUSH_SUBSCRIPTIONS: pushKv,
      ROSTER_DATA: kv,
      ROSTER_COORDINATOR: { getByName: () => stub }
    }
  };
}

function sampleRoster(overrides = {}) {
  return {
    month: "নভেম্বর ২০২৬",
    days: [{ date: "১", weekday: "রবিবার", isoDate: "2026-11-01" }],
    employees: [{ name: "কর্মী A", shifts: ["A"] }],
    shiftTypes: {
      A: { label: "সকাল", note: "06:00–14:00", color: "#123456" },
      B: { label: "বিকেল", note: "14:00–22:00", color: "#234567" },
      C: { label: "রাত", note: "22:00–06:00", color: "#345678" },
      OFF: { label: "ছুটি", note: "", color: "#456789" }
    },
    updatedAt: "2026-11-24T12:00:00.000Z",
    ...overrides
  };
}

async function call(env, path, options = {}) {
  const headers = new Headers({ Origin: options.origin || PROD });
  if (options.token) headers.set("Authorization", "Bearer " + options.token);
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  if (options.ip) headers.set("CF-Connecting-IP", options.ip);
  const request = new Request("https://worker.test" + path, {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const pending = [];
  const response = await worker.fetch(request, env, { waitUntil: promise => pending.push(promise) });
  await Promise.all(pending);
  return response;
}

async function login(env, password, ip = "203.0.113.10") {
  const response = await call(env, "/api/login", {
    method: "POST",
    body: { password },
    ip
  });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(payload.ok, true);
  return payload.token;
}


test("push subscription requires a valid site session and stores a validated endpoint", async () => {
  sentRequests.length = 0;
  const { env, pushKv } = await makeEnv();
  const invalidSessionSubscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/test");
  const denied = await call(env, "/api/push/subscribe", {
    method: "POST",
    body: invalidSessionSubscription
  });
  assert.equal(denied.status, 401);
  const token = await login(env, "site-test-password");
  const subscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/test-device");
  const saved = await call(env, "/api/push/subscribe", { method: "POST", token, body: subscription });
  assert.equal(saved.status, 201);
  assert.equal((await saved.json()).ok, true);
  const entries = await pushKv.list({ prefix: "sub:" });
  assert.equal(entries.keys.length, 1);
});

test("test push is admin-only and broadcasts to registered devices", async () => {
  sentRequests.length = 0;
  const { env } = await makeEnv();
  const siteToken = await login(env, "site-test-password");
  const denied = await call(env, "/api/admin/push/test", { method: "POST", token: siteToken, body: {} });
  assert.equal(denied.status, 401);
  const adminToken = await login(env, "admin-test-password");
  const subscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/test-device");
  const siteToken2 = await login(env, "site-test-password", "203.0.113.11");
  await call(env, "/api/push/subscribe", { method: "POST", token: siteToken2, body: subscription });
  const sent = await call(env, "/api/admin/push/test", { method: "POST", token: adminToken, body: {} });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).sent, 1);
  assert.equal(sentRequests.length, 1);
});

test("meaningful roster save queues one push; metadata-only save does not", async () => {
  sentRequests.length = 0;
  const { env } = await makeEnv();
  const adminToken = await login(env, "admin-test-password");
  const subscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/test-device");
  const siteToken = await login(env, "site-test-password", "203.0.113.12");
  await call(env, "/api/push/subscribe", { method: "POST", token: siteToken, body: subscription });
  const first = sampleRoster();
  const initial = await call(env, "/api/admin/save", {
    method: "POST", token: adminToken, body: { data: first, expectedUpdatedAt: null }
  });
  assert.equal(initial.status, 200);
  assert.equal(sentRequests.length, 1);
  const meaningfulChange = sampleRoster({
    employees: [{ name: "কর্মী A", shifts: ["B"] }],
    updatedAt: "2026-11-24T12:15:00.000Z"
  });
  const changed = await call(env, "/api/admin/save", {
    method: "POST", token: adminToken,
    body: { data: meaningfulChange, expectedUpdatedAt: first.updatedAt }
  });
  assert.equal(changed.status, 200);
  assert.equal(sentRequests.length, 2);

  const metadataOnly = sampleRoster({
    employees: [{ name: "কর্মী A", shifts: ["B"] }],
    updatedAt: "2026-11-24T12:30:00.000Z"
  });
  const second = await call(env, "/api/admin/save", {
    method: "POST", token: adminToken,
    body: { data: metadataOnly, expectedUpdatedAt: meaningfulChange.updatedAt }
  });
  assert.equal(second.status, 200);
  assert.equal(sentRequests.length, 2);
});

test("site role cannot write to the admin save endpoint", async () => {
  const { env } = await makeEnv();
  const token = await login(env, "site-test-password");
  const response = await call(env, "/api/admin/save", {
    method: "POST",
    token,
    body: { data: sampleRoster(), expectedUpdatedAt: null }
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "ADMIN_AUTH_REQUIRED");
});

test("preview-origin admin writes are denied without touching production data", async () => {
  const { env, kv } = await makeEnv();
  const token = await login(env, "admin-test-password");
  const response = await call(env, "/api/admin/save", {
    method: "POST",
    token,
    origin: PREVIEW,
    body: { data: sampleRoster(), expectedUpdatedAt: null }
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, "PREVIEW_READ_ONLY");
  assert.equal(await kv.get("schedule"), null);
});

test("emergency announcement is admin-only and broadcasts a validated message", async () => {
  sentRequests.length = 0;
  const { env, pushKv } = await makeEnv();
  const subscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/announcement-device");
  await pushKv.put("sub:announcement", JSON.stringify(subscription));
  const siteToken = await login(env, "site-test-password");
  const denied = await call(env, "/api/admin/push/announce", {
    method: "POST", token: siteToken, body: { title: "জরুরি", body: "পরীক্ষা" }
  });
  assert.equal(denied.status, 401);

  const adminToken = await login(env, "admin-test-password");
  const sent = await call(env, "/api/admin/push/announce", {
    method: "POST", token: adminToken, body: { title: "জরুরি ঘোষণা", body: "পরীক্ষামূলক বার্তা" }
  });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).sent, 1);
  assert.equal(sentRequests.length, 1);
  assert.equal(sentRequests[0].options.headers["Content-Encoding"], "aes128gcm");
});

test("Admin can read and update notification rules and reminder schedule", async () => {
  const { env, pushKv } = await makeEnv();
  const siteToken = await login(env, "site-test-password");
  const adminToken = await login(env, "admin-test-password");
  const denied = await call(env, "/api/admin/push/settings", { token: siteToken });
  assert.equal(denied.status, 401);

  const initial = await call(env, "/api/admin/push/settings", { token: adminToken });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), {
    settings: {
      newRosterEnabled: true, rosterChangeEnabled: true,
      weeklyReminderEnabled: true, tomorrowDutyEnabled: true,
      emergencyAnnouncementsEnabled: true,
      reminderDay: 4, reminderHour: 18, reminderMinute: 0
    },
    audience: "all"
  });

  const settings = {
    newRosterEnabled: false, rosterChangeEnabled: true,
    weeklyReminderEnabled: true, tomorrowDutyEnabled: true, emergencyAnnouncementsEnabled: false,
    reminderDay: 5, reminderHour: 20, reminderMinute: 35
  };
  const saved = await call(env, "/api/admin/push/settings", {
    method: "POST", token: adminToken, body: { settings }
  });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).settings, settings);
  assert.equal(await pushKv.get("settings:push"), JSON.stringify(settings));

  const invalid = await call(env, "/api/admin/push/settings", {
    method: "POST", token: adminToken, body: { settings: { ...settings, reminderHour: 24 } }
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, "INVALID_PUSH_SETTINGS");
});

test("Admin notification rules suppress disabled roster and announcement events", async () => {
  sentRequests.length = 0;
  const { env, kv, pushKv } = await makeEnv();
  const adminToken = await login(env, "admin-test-password");
  const settings = {
    newRosterEnabled: false, rosterChangeEnabled: false,
    weeklyReminderEnabled: true, emergencyAnnouncementsEnabled: false,
    reminderDay: 4, reminderHour: 18, reminderMinute: 0
  };
  await pushKv.put("settings:push", JSON.stringify(settings));
  const subscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/rules-device");
  await pushKv.put("sub:rules", JSON.stringify(subscription));
  const save = await call(env, "/api/admin/save", {
    method: "POST", token: adminToken,
    body: { data: sampleRoster(), expectedUpdatedAt: null }
  });
  assert.equal(save.status, 200);
  assert.equal(sentRequests.length, 0);
  const announcement = await call(env, "/api/admin/push/announce", {
    method: "POST", token: adminToken, body: { title: "জরুরি", body: "পরীক্ষা" }
  });
  assert.equal(announcement.status, 409);
  assert.equal((await announcement.json()).error, "ANNOUNCEMENTS_DISABLED");
  assert.equal(sentRequests.length, 0);
});

test("Admin-configured reminder weekday and time are honoured in Bangladesh timezone", async () => {
  sentRequests.length = 0;
  const { env, kv, pushKv } = await makeEnv();
  await kv.put("schedule", JSON.stringify(sampleRoster()));
  await pushKv.put("settings:push", JSON.stringify({
    newRosterEnabled: true, rosterChangeEnabled: true,
    weeklyReminderEnabled: true, emergencyAnnouncementsEnabled: true,
    reminderDay: 5, reminderHour: 20, reminderMinute: 35
  }));
  const subscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/custom-reminder-device");
  await pushKv.put("sub:custom-reminder", JSON.stringify(subscription));

  const wrongMinute = [];
  await worker.scheduled({ scheduledTime: Date.parse("2026-12-25T14:30:00.000Z"), cron: "* * * * *" }, env, {
    waitUntil: promise => wrongMinute.push(promise)
  });
  await Promise.all(wrongMinute);
  assert.equal(sentRequests.length, 0);

  const expected = [];
  await worker.scheduled({ scheduledTime: Date.parse("2026-12-25T14:35:00.000Z"), cron: "* * * * *" }, env, {
    waitUntil: promise => expected.push(promise)
  });
  await Promise.all(expected);
  assert.equal(sentRequests.length, 1);
});


test("tomorrow duty notification broadcasts at 23:30 Bangladesh time with per-shift assignments once", async () => {
  sentRequests.length = 0;
  const { env, kv, pushKv } = await makeEnv();
  await kv.put("schedule", JSON.stringify(sampleRoster({
    days: [{ date: "২৩", weekday: "বুধবার", isoDate: "2026-12-23" }],
    employees: [
      { name: "রহিম", shifts: ["A"] },
      { name: "করিম", shifts: ["B"] },
      { name: "সুমন", shifts: ["C"] },
      { name: "জামাল", shifts: ["OFF"] },
      { name: "কামাল", shifts: ["L"] }
    ]
  })));
  const subscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/tomorrow-duty-device");
  await pushKv.put("sub:tomorrow-duty", JSON.stringify(subscription));

  const beforeTime = [];
  await worker.scheduled({ scheduledTime: Date.parse("2026-12-22T17:29:00.000Z"), cron: "* * * * *" }, env, {
    waitUntil: promise => beforeTime.push(promise)
  });
  await Promise.all(beforeTime);
  assert.equal(sentRequests.length, 0);

  const expected = [];
  const controller = { scheduledTime: Date.parse("2026-12-22T17:30:00.000Z"), cron: "* * * * *" };
  await worker.scheduled(controller, env, { waitUntil: promise => expected.push(promise) });
  await Promise.all(expected);
  assert.equal(sentRequests.length, 1);
  assert.ok(await pushKv.get("event:tomorrow-duty:2026-12-23"));

  const repeated = [];
  await worker.scheduled(controller, env, { waitUntil: promise => repeated.push(promise) });
  await Promise.all(repeated);
  assert.equal(sentRequests.length, 1);
});

test("tomorrow duty notification can be disabled independently of weekly reminders", async () => {
  sentRequests.length = 0;
  const { env, kv, pushKv } = await makeEnv();
  await kv.put("schedule", JSON.stringify(sampleRoster({
    days: [{ date: "২৩", weekday: "বুধবার", isoDate: "2026-12-23" }]
  })));
  await pushKv.put("settings:push", JSON.stringify({
    newRosterEnabled: true, rosterChangeEnabled: true,
    weeklyReminderEnabled: true, tomorrowDutyEnabled: false,
    emergencyAnnouncementsEnabled: true,
    reminderDay: 4, reminderHour: 18, reminderMinute: 0
  }));
  const subscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/tomorrow-duty-disabled");
  await pushKv.put("sub:tomorrow-duty-disabled", JSON.stringify(subscription));
  const waited = [];
  await worker.scheduled({ scheduledTime: Date.parse("2026-12-22T17:30:00.000Z"), cron: "* * * * *" }, env, {
    waitUntil: promise => waited.push(promise)
  });
  await Promise.all(waited);
  assert.equal(sentRequests.length, 0);
});

test("Thursday scheduled reminder broadcasts once per Bangladesh local date", async () => {
  sentRequests.length = 0;
  const { env, kv, pushKv } = await makeEnv();
  await kv.put("schedule", JSON.stringify(sampleRoster()));
  const subscription = await makeSubscription("https://fcm.googleapis.com/fcm/send/reminder-device");
  await pushKv.put("sub:reminder", JSON.stringify(subscription));
  const waited = [];
  const controller = { scheduledTime: Date.parse("2026-12-24T12:00:00.000Z"), cron: "* * * * *" };
  await worker.scheduled(controller, env, { waitUntil: promise => waited.push(promise) });
  await Promise.all(waited);
  assert.equal(sentRequests.length, 1);
  const repeated = [];
  await worker.scheduled(controller, env, { waitUntil: promise => repeated.push(promise) });
  await Promise.all(repeated);
  assert.equal(sentRequests.length, 1);
});

test("admin save accepts the current version and rejects a stale second writer", async () => {
  const { env, kv } = await makeEnv();
  const token = await login(env, "admin-test-password");
  const first = sampleRoster();
  const saved = await call(env, "/api/admin/save", {
    method: "POST",
    token,
    body: { data: first, expectedUpdatedAt: null }
  });
  assert.equal(saved.status, 200);

  const stale = sampleRoster({
    month: "নভেম্বর ২০২৬ — stale edit",
    updatedAt: "2026-11-24T12:05:00.000Z"
  });
  const conflict = await call(env, "/api/admin/save", {
    method: "POST",
    token,
    body: { data: stale, expectedUpdatedAt: null }
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, "WRITE_CONFLICT");
  assert.deepEqual(JSON.parse(await kv.get("schedule")), first);
});

test("admin cannot overwrite a month after it has been archived", async () => {
  const { env, kv } = await makeEnv();
  const token = await login(env, "admin-test-password");
  const archived = sampleRoster();
  await kv.put("archive:2026-11", JSON.stringify(archived));

  const attempted = sampleRoster({
    month: "নভেম্বর ২০২৬ — edited",
    updatedAt: "2026-11-24T13:00:00.000Z"
  });
  const response = await call(env, "/api/admin/save", {
    method: "POST",
    token,
    body: { data: attempted, expectedUpdatedAt: null }
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "MONTH_ARCHIVED");
  assert.equal(await kv.get("schedule"), null);
});

test("archive index lists only saved month keys in newest-first order and requires a session", async () => {
  const { env, kv } = await makeEnv();
  const denied = await call(env, "/api/archives");
  assert.equal(denied.status, 401);

  await kv.put("archive:2026-09", JSON.stringify(sampleRoster()));
  await kv.put("archive:2026-11", JSON.stringify(sampleRoster()));
  await kv.put("archive:invalid", "{}");
  await kv.put("schedule", JSON.stringify(sampleRoster()));

  const token = await login(env, "site-test-password");
  const response = await call(env, "/api/archives", { token });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).months, ["2026-11", "2026-09"]);
});

test("archive creation is idempotently protected and the saved archive is readable", async () => {
  const { env } = await makeEnv();
  const token = await login(env, "admin-test-password");
  const data = sampleRoster();
  const body = { month: "2026-11", data };

  const created = await call(env, "/api/admin/archive", { method: "POST", token, body });
  assert.equal(created.status, 200);
  const duplicate = await call(env, "/api/admin/archive", { method: "POST", token, body });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error, "ARCHIVE_EXISTS");

  const read = await call(env, "/api/archive?month=2026-11", { token });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), data);

  const history = await call(env, "/api/archives", { token });
  assert.equal(history.status, 200);
  assert.deepEqual((await history.json()).months, ["2026-11"]);
});

test("logout revokes the issued session token immediately", async () => {
  const { env } = await makeEnv();
  const token = await login(env, "site-test-password");

  const before = await call(env, "/api/session", { token });
  assert.equal(before.status, 200);
  assert.equal((await before.json()).authenticated, true);

  const loggedOut = await call(env, "/api/logout", { method: "POST", token });
  assert.equal(loggedOut.status, 200);
  assert.equal((await loggedOut.json()).ok, true);

  const after = await call(env, "/api/session", { token });
  assert.equal(after.status, 401);
  assert.equal((await after.json()).authenticated, false);

  const roster = await call(env, "/api/roster", { token });
  assert.equal(roster.status, 401);
  assert.equal((await roster.json()).error, "AUTH_REQUIRED");
});

test("login rate limiting stops the ninth attempt in the same 15-minute window", async () => {
  const { env } = await makeEnv();
  const ip = "198.51.100.42";
  for (let attempt = 0; attempt < 8; attempt++) {
    const response = await call(env, "/api/login", {
      method: "POST",
      ip,
      body: { password: "incorrect-password" }
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, "INVALID_CREDENTIALS");
  }
  const limited = await call(env, "/api/login", {
    method: "POST",
    ip,
    body: { password: "incorrect-password" }
  });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error, "TOO_MANY_ATTEMPTS");
});

test("concurrent schedule writes with the same expected version produce one winner", async () => {
  const kv = new MemoryKV();
  const coordinator = new Coordinator({}, { ROSTER_DATA: kv });
  const a = coordinator.saveSchedule(JSON.stringify(sampleRoster({ month: "Writer A" })), true, null);
  const b = coordinator.saveSchedule(JSON.stringify(sampleRoster({ month: "Writer B" })), true, null);
  const results = await Promise.all([a, b]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.filter(result => result.error === "WRITE_CONFLICT").length, 1);
});

test("concurrent archive creation for the same month produces one winner", async () => {
  const kv = new MemoryKV();
  const coordinator = new Coordinator({}, { ROSTER_DATA: kv });
  const a = coordinator.createArchive("2026-11", JSON.stringify(sampleRoster({ month: "Archive A" })));
  const b = coordinator.createArchive("2026-11", JSON.stringify(sampleRoster({ month: "Archive B" })));
  const results = await Promise.all([a, b]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.filter(result => result.error === "ARCHIVE_EXISTS").length, 1);
});
