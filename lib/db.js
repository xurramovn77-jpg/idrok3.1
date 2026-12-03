const { neon } = require("@neondatabase/serverless");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is not set. Connect the Neon integration.");
}

const sql = neon(process.env.DATABASE_URL);

let schemaReady = null;

function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS idrok_records (
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          value JSONB NOT NULL DEFAULT '{}'::jsonb,
          idempotency_key TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (collection, id)
        )
      `;
      await sql`
        CREATE UNIQUE INDEX IF NOT EXISTS idrok_records_idem_idx
        ON idrok_records (collection, idempotency_key)
        WHERE idempotency_key IS NOT NULL
      `;
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

function toRecord(row) {
  return {
    id: row.id,
    value: row.value ?? {},
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    ...(row.idempotency_key ? { idempotency_key: row.idempotency_key } : {}),
  };
}

async function listRecords(collection) {
  await ensureSchema();
  const rows = await sql`
    SELECT * FROM idrok_records WHERE collection = ${collection} ORDER BY created_at ASC
  `;
  return rows.map(toRecord);
}

async function findByIdempotencyKey(collection, key) {
  await ensureSchema();
  const rows = await sql`
    SELECT * FROM idrok_records WHERE collection = ${collection} AND idempotency_key = ${key} LIMIT 1
  `;
  return rows[0] ? toRecord(rows[0]) : null;
}

async function upsertRecord({ collection, id, value, createdAt, idempotencyKey }) {
  await ensureSchema();
  const rows = await sql`
    INSERT INTO idrok_records (collection, id, value, idempotency_key, created_at, updated_at)
    VALUES (
      ${collection},
      ${id},
      ${JSON.stringify(value ?? {})}::jsonb,
      ${idempotencyKey ?? null},
      COALESCE(${createdAt ?? null}::timestamptz, now()),
      now()
    )
    ON CONFLICT (collection, id) DO UPDATE SET
      value = EXCLUDED.value,
      idempotency_key = COALESCE(idrok_records.idempotency_key, EXCLUDED.idempotency_key),
      updated_at = now()
    RETURNING *
  `;
  return toRecord(rows[0]);
}

async function deleteRecord(collection, id) {
  await ensureSchema();
  await sql`DELETE FROM idrok_records WHERE collection = ${collection} AND id = ${id}`;
}

module.exports = { ensureSchema, listRecords, findByIdempotencyKey, upsertRecord, deleteRecord };
