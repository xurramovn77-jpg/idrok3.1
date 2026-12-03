const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.use(express.json({ limit: "10mb" }));

// In-memory store mocking the `POST /actions` records backend used by IDROK.html
const collections = new Map();
const idempotencyIndex = new Map();

function getCollection(name) {
  const key = String(name || "default");
  if (!collections.has(key)) {
    collections.set(key, new Map());
  }
  return collections.get(key);
}

app.post("/actions", (req, res) => {
  const { action, args = {} } = req.body || {};

  try {
    if (action === "records.list") {
      const col = getCollection(args.collection);
      return res.json({ data: { records: Array.from(col.values()) } });
    }

    if (action === "records.create") {
      const colName = String(args.collection || "default");
      const col = getCollection(colName);
      const idemKey = args.idempotency_key ? `${colName}::${args.idempotency_key}` : null;

      if (idemKey && idempotencyIndex.has(idemKey)) {
        const existingId = idempotencyIndex.get(idemKey);
        if (col.has(existingId)) {
          return res.json({ data: col.get(existingId) });
        }
      }

      const now = new Date().toISOString();
      const id = crypto.randomUUID ? crypto.randomUUID() : `rec-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const record = {
        id,
        value: args.value ?? {},
        created_at: now,
        updated_at: now,
      };
      col.set(id, record);
      if (idemKey) {
        idempotencyIndex.set(idemKey, id);
      }
      return res.json({ data: record });
    }

    if (action === "records.replace") {
      const col = getCollection(args.collection);
      const id = String(args.id || "");
      if (!id) {
        return res.status(400).json({ error: "Missing record id" });
      }
      const existing = col.get(id);
      const now = new Date().toISOString();
      const record = {
        id,
        value: args.value ?? {},
        created_at: existing ? existing.created_at : now,
        updated_at: now,
      };
      col.set(id, record);
      return res.json({ data: record });
    }

    if (action === "records.delete") {
      const col = getCollection(args.collection);
      const id = String(args.id || "");
      col.delete(id);
      return res.json({ data: { ok: true, id } });
    }

    return res.status(400).json({ error: `Unsupported action: ${action}` });
  } catch (err) {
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

const server = app.listen(PORT, HOST, () => {
  console.log(`IDROK server listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
