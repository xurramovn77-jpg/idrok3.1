const express = require("express");
const path = require("path");
const crypto = require("crypto");

try {
  process.loadEnvFile(path.join(__dirname, ".env.development.local"));
} catch {}

const db = require("./lib/db");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.use(express.json({ limit: "10mb" }));

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `rec-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

app.post("/actions", async (req, res) => {
  const { action, args = {} } = req.body || {};
  const collection = String(args.collection || "default");

  try {
    if (action === "records.list") {
      const records = await db.listRecords(collection);
      return res.json({ data: { records } });
    }

    if (action === "records.create") {
      const idempotencyKey = args.idempotency_key ? String(args.idempotency_key) : null;
      if (idempotencyKey) {
        const existing = await db.findByIdempotencyKey(collection, idempotencyKey);
        if (existing) return res.json({ data: existing });
      }
      const record = await db.upsertRecord({
        collection,
        id: args.id ? String(args.id) : newId(),
        value: args.value ?? {},
        createdAt: args.created_at || null,
        idempotencyKey,
      });
      return res.json({ data: record });
    }

    if (action === "records.replace") {
      const id = String(args.id || "");
      if (!id) return res.status(400).json({ error: "Missing record id" });
      const record = await db.upsertRecord({ collection, id, value: args.value ?? {} });
      return res.json({ data: record });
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
