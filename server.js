const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.use(express.json({ limit: "10mb" }));

// Persistent JSON file store backing `POST /actions` across restarts
const DATA_DIR = path.join(__dirname, "data");
const STORE_FILE = path.join(DATA_DIR, "idrok-store.json");
const collections = new Map();
const idempotencyIndex = new Map();

function loadStoreFromDisk() {
  try {
    if (!fs.existsSync(STORE_FILE)) return;
    const raw = fs.readFileSync(STORE_FILE, "utf8");
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.collections && typeof parsed.collections === "object") {
      for (const [colName, recs] of Object.entries(parsed.collections)) {
        const colMap = new Map();
        if (Array.isArray(recs)) {
          for (const rec of recs) {
            if (rec && rec.id) colMap.set(String(rec.id), rec);
          }
        }
        collections.set(colName, colMap);
      }
    }
    if (parsed && parsed.idempotencyIndex && typeof parsed.idempotencyIndex === "object") {
      for (const [k, v] of Object.entries(parsed.idempotencyIndex)) {
        idempotencyIndex.set(k, v);
      }
    }
  } catch (err) {
    console.error("Failed to load IDROK store from disk:", err && err.message ? err.message : err);
  }
}

function saveStoreToDisk() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const serialized = {
      collections: {},
      idempotencyIndex: Object.fromEntries(idempotencyIndex.entries()),
      saved_at: new Date().toISOString(),
    };
    for (const [colName, colMap] of collections.entries()) {
      serialized.collections[colName] = Array.from(colMap.values());
    }
    const tmpFile = `${STORE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(serialized), "utf8");
    fs.renameSync(tmpFile, STORE_FILE);
  } catch (err) {
    console.error("Failed to save IDROK store to disk:", err && err.message ? err.message : err);
  }
}

loadStoreFromDisk();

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
      const requestedId = args.id ? String(args.id) : "";
      const id = requestedId || (crypto.randomUUID ? crypto.randomUUID() : `rec-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
      const existingById = requestedId ? col.get(requestedId) : null;
      const record = {
        id,
        value: args.value ?? {},
        created_at: existingById ? existingById.created_at : (args.created_at || now),
        updated_at: now,
        ...(args.idempotency_key ? { idempotency_key: args.idempotency_key } : {}),
      };
      col.set(id, record);
      if (idemKey) {
        idempotencyIndex.set(idemKey, id);
      }
      saveStoreToDisk();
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
        ...(existing && existing.idempotency_key ? { idempotency_key: existing.idempotency_key } : {}),
      };
      col.set(id, record);
      saveStoreToDisk();
      return res.json({ data: record });
    }

    if (action === "records.delete") {
      const colName = String(args.collection || "default");
      const col = getCollection(colName);
      const id = String(args.id || "");
      const existed = col.delete(id);
      if (existed) {
        for (const [k, v] of idempotencyIndex.entries()) {
          if (k.startsWith(`${colName}::`) && v === id) {
            idempotencyIndex.delete(k);
          }
        }
        saveStoreToDisk();
      }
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
