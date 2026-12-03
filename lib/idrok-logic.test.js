const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveSessionRecord,
  mergeLocalAndServerRecords,
  resolveCanonicalSettings,
  sortUsersByCriteria,
  filterCoursesByVisibility
} = require("./idrok-logic.js");

test("resolveSessionRecord matches exact device token even when another device signed in more recently", () => {
  const records = [
    { id: "r2", value: { login: "other_user", session_token: "tok-other", remembered_at: "2026-12-03T10:05:00Z" } },
    { id: "r1", value: { login: "alpha", session_token: "tok-alpha", remembered_at: "2026-12-03T10:00:00Z" } }
  ];
  assert.equal(resolveSessionRecord(records, "tok-alpha", null, true), "alpha");
});

test("resolveSessionRecord keeps active tab login via authFallback when Eslab qolish is unchecked", () => {
  const records = [
    { id: "r2", value: { login: "other_user", session_token: "tok-other", remembered_at: "2026-12-03T10:05:00Z" } }
  ];
  assert.equal(resolveSessionRecord(records, "tok-missing", { login: "DelegatedAdmin" }, true), "delegatedadmin");
});

test("resolveSessionRecord returns empty string when signed out with no live fallback", () => {
  const records = [
    { id: "r1", value: { login: "alpha", session_token: "tok-alpha", signed_out: true, remembered_at: "2026-12-03T10:00:00Z" } }
  ];
  assert.equal(resolveSessionRecord(records, "tok-alpha", null, true), "");
});

test("mergeLocalAndServerRecords restores cached records when server returns empty after restart", () => {
  const cached = [{ id: "u1", value: { login: "student1" } }];
  const res = mergeLocalAndServerRecords([], cached, false);
  assert.equal(res.needsServerRestore, true);
  assert.equal(res.records.length, 1);
  assert.equal(res.records[0].id, "u1");
});

test("mergeLocalAndServerRecords respects intentional clear and does not resurrect deleted collection", () => {
  const cached = [{ id: "u1", value: { login: "student1" } }];
  const res = mergeLocalAndServerRecords([], cached, true);
  assert.equal(res.needsServerRestore, false);
  assert.equal(res.records.length, 0);
});

test("resolveCanonicalSettings prefers explicit dark boolean record and merges fragmented fields", () => {
  const recs = [
    { id: "s1", value: { lang: "en" } },
    { id: "s2", value: { dark: false, notifications: true } }
  ];
  const resolved = resolveCanonicalSettings(recs, "uz", "dark");
  assert.equal(resolved.record.id, "s2");
  assert.equal(resolved.settings.lang, "en");
  assert.equal(resolved.settings.dark, false);
  assert.equal(resolved.settings.notifications, true);
});

test("sortUsersByCriteria sorts correctly by XP, name, level, and newest", () => {
  const users = [
    { id: "1", created_at: "2026-01-01T00:00:00Z", value: { login: "z", name: "Zafar", xp: 100, level: 1 } },
    { id: "2", created_at: "2026-02-01T00:00:00Z", value: { login: "a", name: "Aziza", xp: 900, level: 3 } },
    { id: "3", created_at: "2026-03-01T00:00:00Z", value: { login: "b", name: "Bek", xp: 450, level: 2 } }
  ];
  assert.deepEqual(sortUsersByCriteria(users, "xp").map(u => u.id), ["2", "3", "1"]);
  assert.deepEqual(sortUsersByCriteria(users, "name").map(u => u.id), ["2", "3", "1"]);
  assert.deepEqual(sortUsersByCriteria(users, "level").map(u => u.id), ["2", "3", "1"]);
  assert.deepEqual(sortUsersByCriteria(users, "newest").map(u => u.id), ["3", "2", "1"]);
});

test("filterCoursesByVisibility filters visible vs hidden courses alongside category and search", () => {
  const courses = [
    { id: "html-css", title: "HTML & CSS", category: "Frontend" },
    { id: "node", title: "Node.js API", category: "Backend" },
    { id: "py", title: "Python Asoslari", category: "Python" }
  ];
  const hidden = ["node"];
  assert.deepEqual(filterCoursesByVisibility(courses, hidden, "hidden", "all", "").map(c => c.id), ["node"]);
  assert.deepEqual(filterCoursesByVisibility(courses, hidden, "visible", "all", "").map(c => c.id), ["html-css", "py"]);
  assert.deepEqual(filterCoursesByVisibility(courses, hidden, "visible", "Frontend", "html").map(c => c.id), ["html-css"]);
});
