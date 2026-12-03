const crypto = require("crypto");

const PLACEHOLDER = "server-protected";
const SCRYPT_PREFIX = "scrypt";
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keyLen: 64 };
const CLIENT_HASH_RE = /^[0-9a-f]{8}-[0-9a-f]{8}-\d+$/;
const SECRET_FIELDS = ["passwordHash", "resetPassword"];

// Mirrors the browser's wl() so plaintext reset passwords can be turned into the value the login form sends.
function clientHash(text) {
  let a = 2166136261;
  let r = 16777619;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a ^= c;
    a = Math.imul(a, 16777619);
    r ^= c;
    r = Math.imul(r, 16777619);
  }
  return `${(a >>> 0).toString(16).padStart(8, "0")}-${(r >>> 0).toString(16).padStart(8, "0")}-${text.length}`;
}

function isServerHash(value) {
  return typeof value === "string" && value.startsWith(`${SCRYPT_PREFIX}$`);
}

function isClientHash(value) {
  return typeof value === "string" && CLIENT_HASH_RE.test(value);
}

function hashSecret(secret) {
  const { N, r, p, keyLen } = SCRYPT_PARAMS;
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(secret, salt, keyLen, { N, r, p });
  return [SCRYPT_PREFIX, N, r, p, salt.toString("base64"), derived.toString("base64")].join("$");
}

function verifySecret(secret, stored) {
  if (typeof secret !== "string" || typeof stored !== "string") return false;
  if (isServerHash(stored)) {
    const [, n, r, p, saltB64, hashB64] = stored.split("$");
    const expected = Buffer.from(hashB64, "base64");
    const derived = crypto.scryptSync(secret, Buffer.from(saltB64, "base64"), expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
    return crypto.timingSafeEqual(derived, expected);
  }
  if (isClientHash(stored)) {
    const a = Buffer.from(secret);
    const b = Buffer.from(stored);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return false;
}

function hasSecrets(value) {
  return Boolean(value) && typeof value === "object" && SECRET_FIELDS.some((f) => f in value);
}

// Converts incoming secrets to a salted scrypt hash. Placeholders or missing values keep the stored hash.
function protectValue(value, existingValue) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const next = { ...value };
  const previousHash = existingValue && typeof existingValue === "object" ? existingValue.passwordHash : undefined;

  if (typeof next.resetPassword === "string" && next.resetPassword.length > 0) {
    next.passwordHash = hashSecret(clientHash(next.resetPassword));
    next.passwordResetAt = new Date().toISOString();
  } else if (isClientHash(next.passwordHash)) {
    next.passwordHash = hashSecret(next.passwordHash);
  } else if ("passwordHash" in next && !isServerHash(next.passwordHash) && previousHash) {
    next.passwordHash = previousHash;
  } else if (!("passwordHash" in next) && previousHash) {
    next.passwordHash = previousHash;
  } else if ("passwordHash" in next && !isServerHash(next.passwordHash)) {
    delete next.passwordHash;
  }

  delete next.resetPassword;
  return next;
}

function redactValue(value) {
  if (!hasSecrets(value)) return value;
  const next = { ...value };
  if (next.passwordHash) next.passwordHash = PLACEHOLDER;
  delete next.resetPassword;
  return next;
}

module.exports = {
  PLACEHOLDER,
  clientHash,
  hashSecret,
  verifySecret,
  isClientHash,
  isServerHash,
  protectValue,
  redactValue,
};
