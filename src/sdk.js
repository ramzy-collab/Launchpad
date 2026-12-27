/* Formelab SDK: window.formelab (alias window.archie). No build step. */
(function () {
  "use strict";
  var mount = (function () {
    try {
      var p = new URL(document.baseURI).pathname;
      return p.endsWith("/") ? p : p.slice(0, p.lastIndexOf("/") + 1);
    } catch (e) {
      return "/";
    }
  })();

  function call(method, path, body, raw, extra) {
    var headers = { "x-formelab-mount": mount };
    var opts = { method: method, headers: headers, credentials: "same-origin" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      opts.body = raw ? body : JSON.stringify(body);
    }
    if (extra) Object.assign(headers, extra);
    return fetch("/_api/" + path, opts).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) {}
        if (!res.ok) {
          var info = (data && data.error) || {};
          var err = new Error(info.message || "Request failed with status " + res.status);
          err.code = info.code || "http_" + res.status;
          err.status = res.status;
          err.hint = info.hint || "";
          throw err;
        }
        // A list sent in pages (kv.list): where the next page starts.
        var next = res.headers.get("x-formelab-next");
        if (next && data) data.next = decodeURIComponent(next);
        return data;
      });
    });
  }

  var enc = encodeURIComponent;

  // Calls an API through Formelab with a saved key; json adds Content-Type for an object body.
  function relay(path, req, json) {
    req = req || {};
    var body = req.body, headers = req.headers;
    if (body != null && typeof body !== "string") {
      body = JSON.stringify(body);
      if (json) headers = Object.assign({ "Content-Type": "application/json" }, headers);
    }
    return call("POST", path, { url: req.url, method: req.method, headers: headers, body: body }).then(function (r) {
      r.json = function () { return JSON.parse(r.text); };
      return r;
    });
  }

  // Installing the app (formelab.app): keeps the browser's install dialog for app.install().
  var bip = null;
  function changed() { window.dispatchEvent(new Event("formelab:installchange")); }
  addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); bip = e; changed(); });
  addEventListener("appinstalled", function () { bip = null; changed(); });

  // Push notifications: the code loads from /_platform/notifications.js when first used.
  var pushLib = null;
  function push(name, arg) {
    pushLib = pushLib || new Promise(function (ok, no) {
      var s = document.createElement("script");
      s.src = "/_platform/notifications.js";
      s.onload = function () { ok(window.__formelabNotifications(call)); };
      s.onerror = function () { pushLib = null; no(new Error("Couldn't load notifications.")); };
      document.head.appendChild(s);
    });
    return pushLib.then(function (p) { return p[name](arg); });
  }
  // Asked at once: iPhones only show the question during the tap that asked.
  function ask() {
    var N = window.Notification;
    return Promise.resolve(!N ? "unsupported" : N.permission !== "default" ? N.permission : N.requestPermission());
  }
  function lazy(o, names, pre) {
    names.split(" ").forEach(function (n) { o[n] = function (x) { return push(pre + n, x); }; });
    return o;
  }
  var notifications = lazy({ requestPermission: ask, subscribe: function () { return push("subscribe", ask()); } }, "supported status permission unsubscribe subscribed send onMessage", "");
  notifications.devices = lazy({}, "list remove", "devices.");
  notifications.preferences = lazy({}, "get set", "preferences.");

  var formelab = {
    mount: mount,
    // The signed-in person, or null for someone who opened the app through its public link.
    me: function () { return call("GET", "me"); },
    // Sends a public-link visitor to sign in, then back to this page.
    signIn: function () {
      location.assign("/_platform/sign-in?return=" + enc(location.pathname + location.search + location.hash));
    },
    // Logs out of Formelab in this browser (every app), then reopens the app.
    signOut: function () {
      return fetch("/_platform/sign-out", { method: "POST", headers: { "x-formelab-request": "1" } }).then(function () { location.assign("/"); });
    },
    // Shared data (kv) and each person's private data (kv.mine) have the same calls.
    kv: (function () {
      function store(base) {
        return {
          get: function (key) {
            return call("GET", base + "/" + enc(key)).then(
              function (r) { return r.value; },
              function (e) { if (e.status === 404) return null; throw e; }
            );
          },
          set: function (key, value) {
            if (value === undefined) value = null;
            return call("PUT", base + "/" + enc(key), JSON.stringify(value), true);
          },
          list: function (prefix) {
            var all = [];
            function page(after) {
              return call("GET", base + "?prefix=" + enc(prefix || "") + (after ? "&after=" + enc(after) : "")).then(function (rows) {
                all = all.concat(rows);
                return rows.next ? page(rows.next) : all;
              });
            }
            return page("");
          },
          "delete": function (key) { return call("DELETE", base + "/" + enc(key)); }
        };
      }
      var kv = store("kv");
      kv.mine = store("me/kv");
      return kv;
    })(),
    // Who uses the app and their role (formelab.json): for the owner, editors and manage_roles.
    // Adding someone lets them open the app; nobody gets an email, so share the app's address yourself.
    // Tables (formelab.json "tables"): the server checks every read and write against the access rules.
    db: (function () {
      function q(op, b, k) { return call("POST", "db/" + op, b).then(function (r) { return k ? r[k] : r; }); }
      function w(x, o) { if (o && o.ifVersion !== undefined) x.ifVersion = o.ifVersion; return q("write", { writes: [x], single: true }, "results").then(function (r) { return r[0]; }); }
      return {
        select: function (t, o) { return q("select", { table: t, query: o || {} }); },
        get: function (t, id, o) { return q("get", { table: t, id: id, query: o || {} }, "row"); },
        count: function (t, o) { return q("count", { table: t, query: o || {} }, "count"); },
        history: function (t, id) { return q("history", { table: t, id: id }, "changes"); },
        insert: function (t, v) { return w({ insert: t, values: v }); },
        update: function (t, id, v, o) { return w({ update: t, id: id, values: v }, o); },
        "delete": function (t, id, o) { return w({ "delete": t, id: id }, o); },
        batch: function (ws) { return q("write", { writes: ws }, "results"); },
        grants: function (t, id) { return call("POST", "grants/" + enc(t), { id: id }).then(function (r) { return r.grants; }); }
      };
    })(),
    // Actions and named queries (formelab.json): the server checks who may run them and does all of it or nothing.
    actions: {
      run: function (n, input, o) {
        o = o || {};
        return call("POST", "actions/" + enc(n), { input: input || {}, idempotency_key: o.idempotencyKey, confirm: o.confirm === true });
      }
    },
    queries: {
      run: function (n, p, o) { o = o || {}; return call("POST", "queries/" + enc(n), { params: p || {}, after: o.after, limit: o.limit }); }
    },
    roles: {
      // Checks first, so someone who can't manage people gets the refusal without a refused request in the console.
      list: function () {
        return call("GET", "me").then(function (me) {
          if (me && !me.manages_people) {
            var err = new Error("You can't change who uses this app.");
            err.code = "not_allowed"; err.status = 403;
            err.hint = "Ask the app's owner, or someone whose role lets them manage people (manage_roles in formelab.json).";
            throw err;
          }
          return call("GET", "roles");
        });
      },
      set: function (email, role) { return call("PUT", "roles/" + enc(email), { role: role }); },
      remove: function (email) { return call("DELETE", "roles/" + enc(email)); }
    },
    // App Files: upload, then put the id in a "file" column with formelab.db or an action.
    files: {
      upload: function (f, o) {
        return call("POST", "files", f, true, { "content-type": f.type || "application/octet-stream", "x-file-name": enc((o && o.name) || f.name || "") }).then(function (r) { return r.file; });
      },
      url: function (f, o) { var id = (f && f.id) || f; return id ? "/_files/" + enc(id) + (o && o.download ? "?download=1" : "") : null; },
      info: function (f) { return call("GET", "files/" + enc((f && f.id) || f)).then(function (r) { return r.file; }); }
    },
    // The signed-in person's own Gmail ("mailboxes"); open() goes to Formelab's page for it.
    gmail: {
      status: function () { return call("GET", "gmail"); },
      send: function (m) { return call("POST", "gmail/send", m); },
      open: function (r) { location.assign("/_platform/gmail?return=" + enc(r || location.pathname + location.search)); }
    },
    // Form answers: anyone who can open the app sends them; only its owner and editors list them.
    responses: {
      submit: function (data) { return call("POST", "responses", data === undefined ? null : data); },
      list: function (o) {
        o = o || {};
        return call("GET", "responses?limit=" + enc(o.limit || 500) + (o.before ? "&before=" + enc(o.before) : ""));
      },
      "delete": function (id) { return call("DELETE", "responses/" + enc(id)); }
    },
    secrets: {
      set: function (name, value, opts) {
        return call("PUT", "secrets/" + enc(name), { value: value, hosts: opts && opts.hosts });
      },
      list: function () { return call("GET", "secrets"); },
      "delete": function (name) { return call("DELETE", "secrets/" + enc(name)); },
      proxy: function (name, req) { return relay("secrets/" + enc(name) + "/proxy", req); }
    },
    // The owner's connectors this app was built to use. Formelab adds the key; url may be a path.
    connectors: {
      list: function () { return call("GET", "connectors").then(function (r) { return Array.isArray(r) ? r : []; }); },
      fetch: function (name, url, o) {
        o = o || {};
        return relay("connectors/" + enc(name) + "/fetch", { url: url, method: o.method, headers: o.headers, body: o.body }, true);
      }
    },
    // Google Sheets through the app owner's connected Google account (Formelab: Connected apps).
    sheets: {
      available: function () { return call("GET", "sheets"); },
      request: function (method, path, options) {
        options = options || {};
        return call("POST", "sheets", { method: method, path: path, query: options.query, body: options.body }).then(function (r) { return r.data; });
      },
      read: function (spreadsheetId, range) {
        return formelab.sheets.request("GET", "spreadsheets/" + enc(spreadsheetId) + "/values/" + enc(range)).then(function (d) { return (d && d.values) || []; });
      },
      append: function (spreadsheetId, range, rows) {
        return formelab.sheets.request("POST", "spreadsheets/" + enc(spreadsheetId) + "/values/" + enc(range) + ":append",
          { query: { valueInputOption: "USER_ENTERED", insertDataOption: "INSERT_ROWS" }, body: { values: rows } });
      },
      update: function (spreadsheetId, range, rows) {
        return formelab.sheets.request("PUT", "spreadsheets/" + enc(spreadsheetId) + "/values/" + enc(range),
          { query: { valueInputOption: "USER_ENTERED" }, body: { values: rows } });
      },
      create: function (title) {
        return formelab.sheets.request("POST", "spreadsheets", { body: { properties: { title: title } } }).then(function (d) {
          return { id: d.spreadsheetId, url: d.spreadsheetUrl };
        });
      }
    },
    notifications: notifications,
    app: {
      installed: function () { return navigator.standalone === true || matchMedia("(display-mode: standalone)").matches; },
      canInstall: function () { return !!bip; },
      install: function () {
        var p = bip;
        bip = null;
        if (!p) return Promise.resolve("manual");
        p.prompt();
        return p.userChoice.then(function (c) { changed(); return c.outcome; });
      }
    },
    // Google Gemini through the app owner's connected key (Formelab: Connected apps).
    gemini: {
      available: function () { return call("GET", "ai/gemini"); },
      generate: function (prompt, options) {
        var req = typeof prompt === "string" ? Object.assign({}, options || {}, { prompt: prompt }) : (prompt || {});
        return call("POST", "ai/gemini", req).then(function (r) {
          r.json = function () { return JSON.parse(r.text); };
          return r;
        });
      }
    }
  };

  window.formelab = formelab;
  window.archie = formelab;
})();
