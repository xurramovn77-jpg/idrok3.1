const express = require("express");
const path = require("path");
const crypto = require("crypto");

try {
  process.loadEnvFile(path.join(__dirname, ".env.development.local"));
} catch {}

const db = require("./lib/db");
const passwords = require("./lib/passwords");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.use(express.json({ limit: "10mb" }));

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `rec-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function redactRecord(record) {
  return record ? { ...record, value: passwords.redactValue(record.value) } : record;
}

const FAILED_LOGIN_LIMIT = 8;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const failedLogins = new Map();

function loginThrottleKey(req, login) {
  return `${req.ip}|${String(login).trim().toLowerCase()}`;
}

function isLoginThrottled(key) {
  const entry = failedLogins.get(key);
  if (!entry) return false;
  if (Date.now() - entry.first > FAILED_LOGIN_WINDOW_MS) {
    failedLogins.delete(key);
    return false;
  }
  return entry.count >= FAILED_LOGIN_LIMIT;
}

function recordFailedLogin(key) {
  const entry = failedLogins.get(key);
  if (!entry || Date.now() - entry.first > FAILED_LOGIN_WINDOW_MS) {
    failedLogins.set(key, { first: Date.now(), count: 1 });
  } else {
    entry.count += 1;
  }
}

async function verifyLogin(req, login, secret) {
  if (typeof login !== "string" || !login.trim() || typeof secret !== "string" || !secret) {
    return { ok: false };
  }
  const key = loginThrottleKey(req, login);
  if (isLoginThrottled(key)) return { ok: false, throttled: true };

  const accounts = await db.findAccountsByLogin(login);
  for (const row of accounts) {
    const stored = row.value && row.value.passwordHash;
    if (passwords.verifySecret(secret, stored)) {
      failedLogins.delete(key);
      if (!passwords.isServerHash(stored)) {
        await db.setPasswordHash(row.collection, row.id, passwords.hashSecret(secret));
      }
      return { ok: true };
    }
  }
  recordFailedLogin(key);
  return { ok: false };
}

const SUPER_ADMIN = "alpha";
const ADMIN_WRITE_COLLECTIONS = new Set(["idrok_admin_data", "idrok_console", "idrok_audit"]);

async function resolveRequester(req) {
  const token = String(req.get("x-idrok-session") || "").trim();
  if (!token) return { token: "", login: null, isAdmin: false };
  const login = await db.findLoginBySessionToken(token);
  if (!login) return { token, login: null, isAdmin: false };
  const isAdmin = login === SUPER_ADMIN || (await db.isAssignedAdmin(login));
  return { token, login, isAdmin };
}

function hideForeignSessionTokens(records, ownToken) {
  return records.map((record) => {
    const value = record.value || {};
    if (!("session_token" in value) || (ownToken && value.session_token === ownToken)) return record;
    const { session_token: _hidden, ...rest } = value;
    return { ...record, value: rest };
  });
}

function getFailedLoginSummary() {
  const now = Date.now();
  const entries = [];
  for (const [key, entry] of failedLogins) {
    if (now - entry.first > FAILED_LOGIN_WINDOW_MS) continue;
    const login = key.slice(key.indexOf("|") + 1);
    entries.push({ login, count: entry.count, since: new Date(entry.first).toISOString(), blocked: entry.count >= FAILED_LOGIN_LIMIT });
  }
  return entries.sort((a, b) => b.count - a.count).slice(0, 50);
}

async function handleAdminAction(action, args, requester, res) {
  if (!requester.isAdmin) {
    return res.status(403).json({ error: "Admin huquqi server tomonidan tasdiqlanmadi" });
  }
  if (action === "admin.whoami") {
    return res.json({ data: { login: requester.login, isAdmin: true, isOwner: requester.login === SUPER_ADMIN } });
  }
  if (action === "admin.overview") {
    const [collections, archived] = await Promise.all([db.collectionStats(), db.listArchived(1)]);
    return res.json({
      data: {
        collections: collections.map((c) => ({ ...c, last_change: c.last_change ? new Date(c.last_change).toISOString() : null })),
        failedLogins: getFailedLoginSummary(),
        lastArchivedAt: archived[0] ? archived[0].deleted_at : null,
        serverTime: new Date().toISOString(),
      },
    });
  }
  if (action === "admin.archived") {
    const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 500);
    return res.json({ data: { records: await db.listArchived(limit) } });
  }
  if (action === "admin.restore") {
    const collection = String(args.collection || "");
    const id = String(args.id || "");
    if (!collection || !id) return res.status(400).json({ error: "Missing collection or id" });
    const restored = await db.restoreRecord(collection, id);
    return res.json({ data: { ok: restored } });
  }
  if (action === "admin.history") {
    const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 500);
    const records = await db.listHistory({
      collection: args.collection ? String(args.collection) : null,
      id: args.id ? String(args.id) : null,
      limit,
    });
    return res.json({ data: { records } });
  }
  return res.status(400).json({ error: `Unsupported action: ${action}` });
}

app.post("/actions", async (req, res) => {
  const { action, args = {} } = req.body || {};
  const collection = String(args.collection || "default");

  try {
    const requester = await resolveRequester(req);

    if (typeof action === "string" && action.startsWith("admin.")) {
      return await handleAdminAction(action, args, requester, res);
    }

    const isWrite = action === "records.create" || action === "records.replace" || action === "records.delete";
    if (isWrite && ADMIN_WRITE_COLLECTIONS.has(collection) && !requester.isAdmin) {
      return res.status(403).json({ error: "Bu ma'lumotni faqat admin o'zgartira oladi" });
    }

    if (action === "auth.verify") {
      const result = await verifyLogin(req, args.login, args.passwordHash);
      if (result.throttled) {
        return res.status(429).json({ data: { ok: false }, error: "Too many attempts. Try again later." });
      }
      return res.json({ data: { ok: result.ok } });
    }

    if (action === "records.list") {
      const records = (await db.listRecords(collection)).map(redactRecord);
      const visible = collection === "idrok_session" ? hideForeignSessionTokens(records, requester.token) : records;
      return res.json({ data: { records: visible } });
    }

    if (action === "records.create") {
      const idempotencyKey = args.idempotency_key ? String(args.idempotency_key) : null;
      if (idempotencyKey) {
        const existing = await db.findByIdempotencyKey(collection, idempotencyKey);
        if (existing) return res.json({ data: redactRecord(existing) });
      }
      const id = args.id ? String(args.id) : newId();
      const previous = args.id ? await db.getRecord(collection, id) : null;
      const record = await db.upsertRecord({
        collection,
        id,
        value: passwords.protectValue(args.value ?? {}, previous && previous.value),
        createdAt: args.created_at || null,
        idempotencyKey,
      });
      return res.json({ data: redactRecord(record) });
    }

    if (action === "records.replace") {
      const id = String(args.id || "");
      if (!id) return res.status(400).json({ error: "Missing record id" });
      const previous = await db.getRecord(collection, id);
      const record = await db.upsertRecord({
        collection,
        id,
        value: passwords.protectValue(args.value ?? {}, previous && previous.value),
      });
      return res.json({ data: redactRecord(record) });
    }

    if (action === "records.delete") {
      const id = String(args.id || "");
      await db.deleteRecord(collection, id);
      return res.json({ data: { ok: true, id } });
    }

    return res.status(400).json({ error: `Unsupported action: ${action}` });
  } catch (err) {
    console.error("IDROK action failed:", action, err && err.message ? err.message : err);
    return res.status(500).json({ error: err && err.message ? err.message : "Server error" });
  }
});

const htmlPath = path.join(__dirname, "IDROK.html");

app.get("/", (_req, res) => {
  res.sendFile(htmlPath);
});

app.get("/IDROK.html", (_req, res) => {
  res.sendFile(htmlPath);
});

app.use((_req, res) => {
  res.sendFile(htmlPath);
});

db.ensureSchema().catch((err) => {
  console.error("Failed to initialize database schema:", err && err.message ? err.message : err);
});

const server = app.listen(PORT, HOST, () => {
  console.log(`IDROK server listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
