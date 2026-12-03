const { neon } = require("@neondatabase/serverless");
const passwords = require("./passwords");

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
      await sql`ALTER TABLE idrok_records ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`;
      await sql`
        CREATE TABLE IF NOT EXISTS idrok_record_history (
          history_id BIGSERIAL PRIMARY KEY,
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          value JSONB NOT NULL,
          operation TEXT NOT NULL,
          recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idrok_record_history_lookup_idx
        ON idrok_record_history (collection, id, recorded_at)
      `;
      await sql`
        CREATE OR REPLACE FUNCTION idrok_keep_history() RETURNS trigger AS $$
        BEGIN
          IF TG_OP = 'DELETE' THEN
            RAISE EXCEPTION 'IDROK: records are permanent and cannot be deleted';
          END IF;
          IF TG_OP = 'UPDATE' THEN
            INSERT INTO idrok_record_history (collection, id, value, operation)
            VALUES (OLD.collection, OLD.id, OLD.value - 'passwordHash' - 'resetPassword',
                    CASE WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN 'archive' ELSE 'update' END);
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
      `;
      await sql`DROP TRIGGER IF EXISTS idrok_records_keep_history ON idrok_records`;
      await sql`
        CREATE TRIGGER idrok_records_keep_history
        BEFORE UPDATE OR DELETE ON idrok_records
        FOR EACH ROW EXECUTE FUNCTION idrok_keep_history()
      `;
      await sql`
        CREATE OR REPLACE FUNCTION idrok_history_immutable() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'IDROK: history is permanent';
        END;
        $$ LANGUAGE plpgsql
      `;
      await sql`DROP TRIGGER IF EXISTS idrok_history_immutable ON idrok_record_history`;
      await sql`
        CREATE TRIGGER idrok_history_immutable
        BEFORE UPDATE OR DELETE ON idrok_record_history
        FOR EACH ROW EXECUTE FUNCTION idrok_history_immutable()
      `;
      await migratePasswords();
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
    SELECT * FROM idrok_records
    WHERE collection = ${collection} AND deleted_at IS NULL
    ORDER BY created_at ASC
  `;
  return rows.map(toRecord);
}

async function findByIdempotencyKey(collection, key) {
  await ensureSchema();
  const rows = await sql`
    SELECT * FROM idrok_records
    WHERE collection = ${collection} AND idempotency_key = ${key} AND deleted_at IS NULL
    LIMIT 1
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
      deleted_at = NULL,
      updated_at = now()
    RETURNING *
  `;
  return toRecord(rows[0]);
}

async function deleteRecord(collection, id) {
  await ensureSchema();
  await sql`
    UPDATE idrok_records SET deleted_at = now(), updated_at = now()
    WHERE collection = ${collection} AND id = ${id} AND deleted_at IS NULL
  `;
}

async function migratePasswords() {
  const rows = await sql`
    SELECT collection, id, value FROM idrok_records
    WHERE value ? 'passwordHash' OR value ? 'resetPassword'
  `;
  for (const row of rows) {
    const current = row.value || {};
    const needsHash = passwords.isClientHash(current.passwordHash) || typeof current.resetPassword === "string";
    if (!needsHash && !("resetPassword" in current)) continue;
    const protectedValue = passwords.protectValue(current, null);
    await sql`
      UPDATE idrok_records SET value = ${JSON.stringify(protectedValue)}::jsonb
      WHERE collection = ${row.collection} AND id = ${row.id}
    `;
  }

  const [{ count }] = await sql`
    SELECT count(*)::int AS count FROM idrok_record_history
    WHERE value ? 'passwordHash' OR value ? 'resetPassword'
  `;
  if (count > 0) {
    // History is append-only; the guard is lifted only to strip leaked password hashes, never to remove rows.
    await sql.transaction([
      sql`ALTER TABLE idrok_record_history DISABLE TRIGGER idrok_history_immutable`,
      sql`UPDATE idrok_record_history SET value = value - 'passwordHash' - 'resetPassword'
          WHERE value ? 'passwordHash' OR value ? 'resetPassword'`,
      sql`ALTER TABLE idrok_record_history ENABLE TRIGGER idrok_history_immutable`,
    ]);
  }
}

async function getRecord(collection, id) {
  await ensureSchema();
  const rows = await sql`
    SELECT * FROM idrok_records WHERE collection = ${collection} AND id = ${id} LIMIT 1
  `;
  return rows[0] || null;
}

async function findAccountsByLogin(login) {
  await ensureSchema();
  return sql`
    SELECT * FROM idrok_records
    WHERE collection = 'idrok_registration'
      AND deleted_at IS NULL
      AND lower(trim(value->>'login')) = ${String(login).trim().toLowerCase()}
    ORDER BY created_at ASC
  `;
}

async function setPasswordHash(collection, id, hash) {
  await sql`
    UPDATE idrok_records SET value = jsonb_set(value, '{passwordHash}', to_jsonb(${hash}::text)), updated_at = now()
    WHERE collection = ${collection} AND id = ${id}
  `;
}

async function findLoginBySessionToken(token) {
  if (!token) return null;
  await ensureSchema();
  const rows = await sql`
    SELECT value->>'login' AS login FROM idrok_records
    WHERE collection = 'idrok_session'
      AND deleted_at IS NULL
      AND value->>'session_token' = ${String(token)}
      AND COALESCE((value->>'signed_out')::boolean, false) = false
    ORDER BY updated_at DESC
    LIMIT 1
  `;
  const login = rows[0] && rows[0].login;
  return login ? String(login).trim().toLowerCase() : null;
}

async function isAssignedAdmin(login) {
  await ensureSchema();
  const rows = await sql`
    SELECT 1 FROM idrok_records reg
    JOIN idrok_records adm ON adm.collection = 'idrok_admin_data' AND adm.deleted_at IS NULL
    WHERE reg.collection = 'idrok_registration'
      AND reg.deleted_at IS NULL
      AND lower(trim(reg.value->>'login')) = ${login}
      AND adm.value->'adminMap' ? reg.id
      AND COALESCE(adm.value->'adminMap'->>reg.id, '') NOT IN ('', 'false', '0', 'null')
    LIMIT 1
  `;
  return rows.length > 0;
}

async function collectionStats() {
  await ensureSchema();
  return sql`
    SELECT r.collection,
      count(*) FILTER (WHERE r.deleted_at IS NULL)::int AS active,
      count(*) FILTER (WHERE r.deleted_at IS NOT NULL)::int AS archived,
      max(r.updated_at) AS last_change,
      (SELECT count(*)::int FROM idrok_record_history h WHERE h.collection = r.collection) AS history
    FROM idrok_records r
    GROUP BY r.collection
    ORDER BY r.collection
  `;
}

async function listArchived(limit = 100) {
  await ensureSchema();
  const rows = await sql`
    SELECT collection, id, value, created_at, updated_at, deleted_at FROM idrok_records
    WHERE deleted_at IS NOT NULL
    ORDER BY deleted_at DESC
    LIMIT ${limit}
  `;
  return rows.map((row) => ({
    collection: row.collection,
    id: row.id,
    value: passwords.redactValue(row.value),
    created_at: new Date(row.created_at).toISOString(),
    deleted_at: new Date(row.deleted_at).toISOString(),
  }));
}

async function restoreRecord(collection, id) {
  await ensureSchema();
  const rows = await sql`
    UPDATE idrok_records SET deleted_at = NULL, updated_at = now()
    WHERE collection = ${collection} AND id = ${id} AND deleted_at IS NOT NULL
    RETURNING id
  `;
  return rows.length > 0;
}

async function listHistory({ collection, id, limit = 100 }) {
  await ensureSchema();
  const rows = await sql`
    SELECT history_id, collection, id, value, operation, recorded_at FROM idrok_record_history
    WHERE (${collection ?? null}::text IS NULL OR collection = ${collection ?? null})
      AND (${id ?? null}::text IS NULL OR id = ${id ?? null})
    ORDER BY recorded_at DESC
    LIMIT ${limit}
  `;
  return rows.map((row) => ({
    history_id: Number(row.history_id),
    collection: row.collection,
    id: row.id,
    operation: row.operation,
    value: passwords.redactValue(row.value),
    recorded_at: new Date(row.recorded_at).toISOString(),
  }));
}

module.exports = {
  findLoginBySessionToken,
  isAssignedAdmin,
  collectionStats,
  listArchived,
  restoreRecord,
  listHistory,
  ensureSchema,
  listRecords,
  findByIdempotencyKey,
  upsertRecord,
  deleteRecord,
  getRecord,
  findAccountsByLogin,
  setPasswordHash,
};
