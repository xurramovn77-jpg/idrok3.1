(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.IdrokLogic = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function recordTimestamp(r) {
    if (!r) return "";
    var v = r.value || {};
    return String(v.remembered_at || v.registered_at || r.updated_at || r.created_at || "");
  }

  /**
   * Resolves the active user login for the current browser/tab without letting
   * competing devices overwrite rs[0] or letting transient API errors drop auth.
   */
  function resolveSessionRecord(records, deviceToken, authFallback, authReady) {
    var list = Array.isArray(records) ? records.slice().sort(function (a, b) {
      return recordTimestamp(b).localeCompare(recordTimestamp(a));
    }) : [];

    var match = null;
    if (deviceToken) {
      for (var i = 0; i < list.length; i++) {
        var rec = list[i];
        if (rec && rec.value && rec.value.session_token === deviceToken) {
          match = rec;
          break;
        }
      }
    }

    if (match && match.value && match.value.login) {
      if (match.value.signed_out) {
        if (authFallback && authFallback.login) {
          return String(authFallback.login).trim().toLowerCase();
        }
        return "";
      }
      return String(match.value.login).trim().toLowerCase();
    }

    if (authFallback && authFallback.login) {
      return String(authFallback.login).trim().toLowerCase();
    }

    if (authReady && !match && (!authFallback || !authFallback.login)) {
      return "";
    }

    return "";
  }

  /**
   * Merges server records with cached browser localStorage records.
   * If server restarted empty and the collection was not intentionally cleared,
   * returns localRecords and marks needsServerRestore=true.
   */
  function mergeLocalAndServerRecords(serverRecords, localRecords, collectionCleared) {
    var srv = Array.isArray(serverRecords) ? serverRecords.filter(Boolean) : [];
    var loc = Array.isArray(localRecords) ? localRecords.filter(Boolean) : [];

    if (srv.length === 0) {
      if (loc.length > 0 && !collectionCleared) {
        return { records: loc.slice(), needsServerRestore: true };
      }
      return { records: [], needsServerRestore: false };
    }

    var byId = new Map();
    for (var i = 0; i < srv.length; i++) {
      byId.set(String(srv[i].id), srv[i]);
    }

    return {
      records: Array.from(byId.values()),
      needsServerRestore: false
    };
  }

  /**
   * Resolves a single canonical idrok_settings object from potentially fragmented
   * records created by React settings, theme switcher, and language switcher.
   */
  function resolveCanonicalSettings(records, lsLang, lsTheme) {
    var list = Array.isArray(records) ? records.filter(function (r) { return r && r.value && typeof r.value === "object"; }) : [];
    var canonicalRec = null;
    for (var i = 0; i < list.length; i++) {
      if (typeof list[i].value.dark === "boolean") {
        canonicalRec = list[i];
        break;
      }
    }
    if (!canonicalRec && list.length) canonicalRec = list[0];

    var merged = {};
    for (var j = 0; j < list.length; j++) {
      Object.assign(merged, list[j].value);
    }

    var lang = merged.lang === "en" || merged.lang === "ru" || merged.lang === "uz"
      ? merged.lang
      : (lsLang === "en" || lsLang === "ru" ? lsLang : "uz");

    var dark = typeof merged.dark === "boolean"
      ? merged.dark
      : (lsTheme === "light" ? false : true);

    var notifications = merged.notifications !== false;

    return {
      record: canonicalRec,
      settings: {
        lang: lang,
        dark: dark,
        notifications: notifications
      }
    };
  }

  function sortUsersByCriteria(users, criteria) {
    var arr = Array.isArray(users) ? users.slice() : [];
    arr.sort(function (a, b) {
      var av = (a && a.value) || {};
      var bv = (b && b.value) || {};
      if (criteria === "xp") {
        return (Number(bv.xp) || 0) - (Number(av.xp) || 0);
      }
      if (criteria === "name") {
        return String(av.name || av.login || "").localeCompare(String(bv.name || bv.login || ""));
      }
      if (criteria === "level") {
        return (Number(bv.level) || 1) - (Number(av.level) || 1) || (Number(bv.xp) || 0) - (Number(av.xp) || 0);
      }
      return recordTimestamp(b).localeCompare(recordTimestamp(a));
    });
    return arr;
  }

  function filterCoursesByVisibility(courses, hiddenIds, visibilityFilter, categoryFilter, query) {
    var list = Array.isArray(courses) ? courses : [];
    var hid = Array.isArray(hiddenIds) ? hiddenIds : [];
    var q = String(query || "").trim().toLowerCase();
    var vis = visibilityFilter || "all";
    var cat = categoryFilter || "all";
    return list.filter(function (c) {
      if (!c) return false;
      var isHidden = hid.indexOf(c.id) !== -1;
      if (vis === "visible" && isHidden) return false;
      if (vis === "hidden" && !isHidden) return false;
      if (cat !== "all" && c.category !== cat) return false;
      if (q && (String(c.title || "") + " " + String(c.category || "") + " " + String(c.id || "")).toLowerCase().indexOf(q) === -1) {
        return false;
      }
      return true;
    });
  }

  return {
    recordTimestamp: recordTimestamp,
    resolveSessionRecord: resolveSessionRecord,
    mergeLocalAndServerRecords: mergeLocalAndServerRecords,
    resolveCanonicalSettings: resolveCanonicalSettings,
    sortUsersByCriteria: sortUsersByCriteria,
    filterCoursesByVisibility: filterCoursesByVisibility
  };
});
