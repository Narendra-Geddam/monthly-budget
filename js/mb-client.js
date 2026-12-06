/* Monthly Budget PHP backend client.
 * A small supabase-js compatible facade (from/rpc/auth/storage/channel/functions) backed by /api/.
 * Inert unless window.MB_BACKEND === "php" (set in config.js), so the Supabase build keeps working unchanged.
 */
(function () {
  "use strict";
  if (window.MB_BACKEND !== "php") return;
  var API = (window.MB_API_BASE || "/api/").replace(/\/?$/, "/");
  var KEY = "mb-php-session";
  var listeners = [];
  var session = null;
  try { session = JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) { session = null; }
  if (session && session.expires_at && session.expires_at * 1000 < Date.now()) session = null;

  function setSession(s, event) {
    session = s || null;
    try { if (session) localStorage.setItem(KEY, JSON.stringify(session)); else localStorage.removeItem(KEY); } catch (e) {}
    listeners.slice().forEach(function (cb) { try { cb(event, session); } catch (e) { console.warn(e); } });
  }
  function errObj(status, body) {
    var e = { message: (body && body.message) || ("Request failed (" + status + ")"), code: (body && body.code) || String(status), details: null, hint: null, status: status };
    return e;
  }
  function call(path, opts) {
    opts = opts || {};
    var headers = Object.assign({}, opts.headers || {});
    if (session && session.access_token) { headers["X-MB-Token"] = session.access_token; headers["Authorization"] = "Bearer " + session.access_token; }
    var init = { method: opts.method || "POST", headers: headers, credentials: "same-origin", cache: "no-store" };
    if (opts.raw !== undefined) init.body = opts.raw;
    else if (opts.body !== undefined) { headers["Content-Type"] = "application/json"; init.body = JSON.stringify(opts.body); }
    return fetch(API + path, init).then(function (res) {
      return res.text().then(function (t) {
        var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = { message: t.slice(0, 200) }; }
        if (!res.ok) {
          if (res.status === 401 && session && !opts.keepSession) setSession(null, "SIGNED_OUT");
          return { data: null, error: errObj(res.status, j) };
        }
        return { data: j, error: null };
      });
    }, function (err) { return { data: null, error: { message: "Network error. Check your connection.", code: "NETWORK", details: String(err) } }; });
  }

  // ---------- one-time reset / set-password links: #mb_reset=TOKEN ----------
  var pendingRedeem = null;
  (function () {
    var m = /[#&?]mb_reset=([a-f0-9]{48})/.exec(location.hash || "") || /[?&]mb_reset=([a-f0-9]{48})/.exec(location.search || "");
    if (!m) return;
    try { history.replaceState(null, "", location.pathname); } catch (e) {}
    pendingRedeem = call("auth/redeem", { body: { token: m[1] }, keepSession: true }).then(function (r) {
      if (r.error) { window.MB_RESET_ERROR = r.error.message; return; }
      setSession(r.data.session, "PASSWORD_RECOVERY");
    });
  })();
  function ready() { return pendingRedeem || Promise.resolve(); }

  // ---------- query builder ----------
  function Query(table) {
    this.t = table; this.op = "select"; this.sel = "*"; this.filters = []; this.ord = [];
    this.lim = null; this.off = null; this.cnt = false; this.head = false; this.vals = null; this.ret = false; this.mode = null;
  }
  Query.prototype.select = function (cols, o) {
    if (this.op === "select") { this.sel = cols || "*"; if (o && o.count) this.cnt = true; if (o && o.head) this.head = true; }
    else { this.ret = true; this.sel = cols || "*"; }
    return this;
  };
  Query.prototype.insert = function (v) { this.op = "insert"; this.vals = v; return this; };
  Query.prototype.upsert = function (v) { this.op = "upsert"; this.vals = v; return this; };
  Query.prototype.update = function (v) { this.op = "update"; this.vals = v; return this; };
  Query.prototype["delete"] = function () { this.op = "delete"; return this; };
  ["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike"].forEach(function (op) {
    Query.prototype[op] = function (c, v) { this.filters.push([c, op, v]); return this; };
  });
  Query.prototype["in"] = function (c, v) { this.filters.push([c, "in", v]); return this; };
  Query.prototype.is = function (c, v) { this.filters.push([c, "is", v]); return this; };
  Query.prototype.not = function (c, op, v) { if (op === "is" && (v === null || v === "null")) this.filters.push([c, "not_is", null]); else throw new Error("not() only supports is null"); return this; };
  Query.prototype.match = function (o) { var self = this; Object.keys(o || {}).forEach(function (k) { self.filters.push([k, "eq", o[k]]); }); return this; };
  Query.prototype.order = function (c, o) { this.ord.push([c, !(o && o.ascending === false)]); return this; };
  Query.prototype.limit = function (n) { this.lim = n; return this; };
  Query.prototype.range = function (a, b) { this.off = a; this.lim = b - a + 1; return this; };
  Query.prototype.single = function () { this.mode = "single"; return this; };
  Query.prototype.maybeSingle = function () { this.mode = "maybe"; return this; };
  Query.prototype.exec = function () {
    var self = this;
    var body = { op: this.op, select: this.sel, filters: this.filters, order: this.ord, count: this.cnt, head: this.head, returning: this.ret };
    if (this.lim !== null) body.limit = this.lim;
    if (this.off !== null) body.offset = this.off;
    if (this.vals !== null) body.values = this.vals;
    return ready().then(function () { return call("rest/" + encodeURIComponent(self.t), { body: body }); }).then(function (r) {
      if (r.error) return { data: null, error: r.error, count: null, status: r.error.status };
      var data = r.data ? r.data.data : null; var count = r.data ? r.data.count : null;
      if (self.mode && Array.isArray(data)) {
        if (data.length > 1) return { data: null, count: count, error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" } };
        if (!data.length) return self.mode === "single" ? { data: null, count: count, error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" } } : { data: null, count: count, error: null };
        data = data[0];
      }
      return { data: data, count: count, error: null, status: 200 };
    });
  };
  Query.prototype.then = function (res, rej) { return this.exec().then(res, rej); };
  Query.prototype["catch"] = function (rej) { return this.exec()["catch"](rej); };

  // ---------- storage ----------
  function Bucket(name) { this.b = name; }
  function encPath(p) { return String(p).split("/").map(encodeURIComponent).join("/"); }
  Bucket.prototype.upload = function (path, blob, o) {
    var self = this;
    return ready().then(function () {
      return call("storage/upload?b=" + encodeURIComponent(self.b) + "&p=" + encodeURIComponent(path), { raw: blob, headers: { "Content-Type": (o && o.contentType) || (blob && blob.type) || "application/octet-stream", "X-Upsert": (o && o.upsert) ? "true" : "false" } });
    }).then(function (r) { return r.error ? { data: null, error: r.error } : { data: r.data.data, error: null }; });
  };
  Bucket.prototype.update = function (path, blob, o) { return this.upload(path, blob, Object.assign({}, o || {}, { upsert: true })); };
  Bucket.prototype.getPublicUrl = function (path) { return { data: { publicUrl: new URL(API + "storage/object?b=" + encodeURIComponent(this.b) + "&p=" + encodeURIComponent(path), location.href).href } }; };
  Bucket.prototype.createSignedUrl = function (path, ttl) {
    var self = this;
    return call("storage/sign", { body: { bucket: self.b, path: path, expiresIn: ttl || 3600 } }).then(function (r) { return r.error ? { data: null, error: r.error } : { data: r.data.data, error: null }; });
  };
  Bucket.prototype.list = function (prefix, o) {
    return call("storage/list", { body: { bucket: this.b, prefix: prefix || "", limit: (o && o.limit) || 100 } }).then(function (r) { return r.error ? { data: null, error: r.error } : { data: r.data.data, error: null }; });
  };
  Bucket.prototype.remove = function (paths) {
    return call("storage/remove", { body: { bucket: this.b, paths: paths || [] } }).then(function (r) { return r.error ? { data: null, error: r.error } : { data: r.data.data, error: null }; });
  };

  // ---------- realtime replacement: lightweight polling for postgres_changes ----------
  function Channel(name) { this.name = name; this.handlers = []; this.timer = null; this.last = null; }
  Channel.prototype.on = function (type, filter, cb) { this.handlers.push({ filter: filter || {}, cb: cb }); return this; };
  Channel.prototype.subscribe = function (statusCb) {
    var self = this;
    function poll() {
      if (!session || document.hidden) return;
      self.handlers.forEach(function (h) {
        if (h.filter.table !== "notifications") return;
        call("rest/notifications", { body: { op: "select", select: "id,created_at,read_at", filters: [["user_id", "eq", session.user.id]], order: [["created_at", false]], limit: 1, count: true } }).then(function (r) {
          if (r.error || !r.data) return;
          var top = r.data.data && r.data.data[0];
          var sig = (top ? top.id : "") + ":" + r.data.count;
          if (self.last !== null && sig !== self.last) { try { h.cb({ eventType: "INSERT", new: top || {} }); } catch (e) {} }
          self.last = sig;
        });
      });
    }
    poll();
    this.timer = setInterval(poll, 20000);
    this.vis = function () { if (!document.hidden) poll(); };
    document.addEventListener("visibilitychange", this.vis);
    if (statusCb) setTimeout(function () { statusCb("SUBSCRIBED"); }, 0);
    return this;
  };
  Channel.prototype.unsubscribe = function () { clearInterval(this.timer); if (this.vis) document.removeEventListener("visibilitychange", this.vis); return Promise.resolve("ok"); };

  // ---------- client ----------
  var client = {
    __backend: "php",
    from: function (t) { if (["avatars", "receipts"].indexOf(t) >= 0) return new Bucket(t); return new Query(t); },
    rpc: function (name, args) {
      return ready().then(function () { return call("rpc/" + encodeURIComponent(name), { body: args || {} }); })
        .then(function (r) { return r.error ? { data: null, error: r.error } : { data: r.data ? r.data.data : null, error: null }; });
    },
    channel: function (name) { return new Channel(name); },
    removeChannel: function (ch) { return ch && ch.unsubscribe ? ch.unsubscribe() : Promise.resolve("ok"); },
    removeAllChannels: function () { return Promise.resolve([]); },
    storage: { from: function (b) { return new Bucket(b); } },
    functions: {
      invoke: function (name, o) {
        if (name !== "send-push") return Promise.resolve({ data: null, error: { message: "Unknown function " + name } });
        return call("push/send", { body: (o && o.body) || {} }).then(function (r) { return r.error ? { data: r.data, error: r.error } : { data: r.data, error: null }; });
      }
    },
    auth: {
      getSession: function () { return ready().then(function () { return { data: { session: session }, error: null }; }); },
      getUser: function () {
        return ready().then(function () {
          if (!session) return { data: { user: null }, error: { message: "Auth session missing!" } };
          return call("auth/user", { method: "GET" }).then(function (r) { return r.error ? { data: { user: null }, error: r.error } : { data: { user: r.data.user }, error: null }; });
        });
      },
      onAuthStateChange: function (cb) {
        listeners.push(cb);
        ready().then(function () { try { cb("INITIAL_SESSION", session); } catch (e) {} });
        return { data: { subscription: { unsubscribe: function () { listeners = listeners.filter(function (x) { return x !== cb; }); } } } };
      },
      signInWithPassword: function (o) {
        return call("auth/login", { body: { email: o.email, password: o.password }, keepSession: true }).then(function (r) {
          if (r.error) return { data: { user: null, session: null }, error: r.error };
          setSession(r.data.session, "SIGNED_IN"); return { data: r.data, error: null };
        });
      },
      signUp: function (o) {
        return call("auth/signup", { body: { email: o.email, password: o.password, data: (o.options && o.options.data) || {} }, keepSession: true }).then(function (r) {
          if (r.error) return { data: { user: null, session: null }, error: r.error };
          setSession(r.data.session, "SIGNED_IN"); return { data: r.data, error: null };
        });
      },
      signOut: function () { return call("auth/logout", { body: {}, keepSession: true }).then(function () { setSession(null, "SIGNED_OUT"); return { error: null }; }); },
      resetPasswordForEmail: function (email) { return call("auth/recover", { body: { email: email }, keepSession: true }).then(function (r) { return { data: {}, error: r.error }; }); },
      updateUser: function (attrs) {
        return ready().then(function () { return call("auth/update", { body: attrs || {} }); }).then(function (r) {
          if (r.error) return { data: { user: null }, error: r.error };
          if (session) { session.user = r.data.user; setSession(session, "USER_UPDATED"); }
          return { data: { user: r.data.user }, error: null };
        });
      },
      refreshSession: function () { return Promise.resolve({ data: { session: session }, error: null }); }
    }
  };
  window.supabase = window.supabase || {};
  window.supabase.createClient = function () { return client; };
  window.MB_PHP_CLIENT = client;
})();
