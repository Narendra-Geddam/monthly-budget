/* Monthly Budget offline layer (v63). Loaded before common.js.
 * - Saves every successful read (tables and get_/list_ rpcs) per signed-in user, and serves the saved
 *   copy when the network is down. No banners or notes: it just renders the saved data.
 * - New expenses and personal entries made offline go to a local outbox (client ids, dedupe check),
 *   show up right away in lists and totals, and are sent in order when the network is back.
 * - Everything else that writes stays online-only and shows a friendly toast.
 * No database changes: it only calls the same tables and functions the app already uses.
 */
(function () {
  "use strict";
  var DB_NAME = "mb-offline";
  var LAST_USER_KEY = "mb-last-user";
  var FLASH_KEY = "mb-flash-toast";
  var SYNCED_KEY = "mb-synced-expense-ids";
  var MAX_ENTRY_CHARS = 1500000;
  var MAX_ENTRIES_PER_USER = 400;
  var MAX_TOTAL_CHARS = 24000000;
  var OFFLINE_WRITE_MSG = "You're offline, try again when connected.";
  var OFFLINE_READ_MSG = "Nothing to show yet. It'll load once you're connected.";
  var QUEUED_MSG = "Saved. It'll update in the room once you're back online.";
  var QUEUED_PERSONAL_MSG = "Saved. It'll sync once you're back online.";
  var QUIET_RPC = { generate_recurring_for_month: 1, evaluate_personal_budgets: 1, mark_notifications_read: 1, upsert_push_subscription: 1, delete_push_subscription: 1 };
  var NO_RELOAD_PAGES = { "add-expense.html": 1, "login.html": 1, "signup.html": 1, "reset-password.html": 1, "profile.html": 1, "room-settings.html": 1, "settings.html": 1, "appearance.html": 1, "invite.html": 1, "room.html": 1 };

  var rawClient = null;
  var servedFromCache = false;
  var outbox = [];
  var outboxLoaded = false;
  var outboxReady = null;
  var known = { rooms: {}, members: {} };
  var lastToast = { msg: "", at: 0 };
  var failedToasted = {};
  var syncing = false;
  var pollTimer = null;

  // ---------- small helpers ----------
  function uuid() {
    try { if (crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) { /* fall through */ }
    var b = new Uint8Array(16); crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join("");
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }
  function isOffline() { return typeof navigator !== "undefined" && navigator.onLine === false; }
  function isNetErr(e) {
    if (!e) return false;
    if (e.code === "OFFLINE_READ" || e.code === "OFFLINE_WRITE") return true;
    var s = String((e.message || "") + " " + (e.details || "") + " " + (e.name || "") + " " + (e.code || "") + " " + (typeof e === "string" ? e : ""));
    return /failed to fetch|networkerror|network request failed|load failed|fetch failed|network error|err_internet|err_network|err_connection|timed out|timeout/i.test(s);
  }
  function jget(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } }
  function jset(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } }
  function currentUid() { var u = jget(LAST_USER_KEY); return u && u.id ? u.id : null; }
  function stable(v) { try { return JSON.stringify(v); } catch (e) { return String(v); } }
  function page() { var f = (location.pathname.split("/").pop() || "index.html"); return f.indexOf(".") < 0 ? f + ".html" : f; }
  function toast(msg, kind) {
    var now = Date.now();
    if (lastToast.msg === msg && now - lastToast.at < 2500) return;
    lastToast = { msg: msg, at: now };
    function go() {
      if (window.MB && window.MB.showToast) { window.MB.showToast(msg, kind); return; }
      var el = document.getElementById("mb-toast");
      if (!el) { el = document.createElement("div"); el.id = "mb-toast"; el.className = "mb-toast"; el.setAttribute("role", "status"); document.body.appendChild(el); }
      el.textContent = msg; el.hidden = false;
      clearTimeout(go._t); go._t = setTimeout(function () { el.hidden = true; }, 3500);
    }
    if (document.body) go(); else document.addEventListener("DOMContentLoaded", go);
  }
  function flash(msg) { try { sessionStorage.setItem(FLASH_KEY, JSON.stringify({ msg: msg, at: Date.now() })); } catch (e) { /* ignore */ } }

  // ---------- storage (IndexedDB, with an in-memory fallback) ----------
  var backendP = null;
  function openDb() {
    return new Promise(function (resolve, reject) {
      var r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = function () {
        var db = r.result;
        if (!db.objectStoreNames.contains("reads")) db.createObjectStore("reads", { keyPath: "key" }).createIndex("uid", "uid");
        if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "id" }).createIndex("uid", "uid");
      };
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
      r.onblocked = function () { reject(new Error("blocked")); };
    });
  }
  function idbBackend(db) {
    function run(store, mode, fn) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(store, mode); var out;
        tx.oncomplete = function () { resolve(out); };
        tx.onerror = tx.onabort = function () { reject(tx.error); };
        out = fn(tx.objectStore(store), tx);
        if (out && typeof out.onsuccess !== "undefined" && "result" in out) { var req = out; out = undefined; req.onsuccess = function () { out = req.result; }; }
      });
    }
    return {
      get: function (s, k) { return run(s, "readonly", function (st) { return st.get(k); }); },
      put: function (s, o) { return run(s, "readwrite", function (st) { return st.put(o); }); },
      del: function (s, k) { return run(s, "readwrite", function (st) { return st.delete(k); }); },
      all: function (s) { return run(s, "readonly", function (st) { return st.getAll(); }); },
      delUid: function (s, uid) {
        return new Promise(function (resolve) {
          var tx = db.transaction(s, "readwrite"); var idx = tx.objectStore(s).index("uid");
          var req = idx.openKeyCursor(IDBKeyRange.only(uid));
          req.onsuccess = function () { var c = req.result; if (c) { tx.objectStore(s).delete(c.primaryKey); c.continue(); } };
          tx.oncomplete = function () { resolve(); }; tx.onerror = tx.onabort = function () { resolve(); };
        });
      },
      delNotUid: function (s, uid) {
        return new Promise(function (resolve) {
          var tx = db.transaction(s, "readwrite"); var st = tx.objectStore(s);
          var req = st.openCursor();
          req.onsuccess = function () { var c = req.result; if (c) { if (c.value && c.value.uid !== uid) c.delete(); c.continue(); } };
          tx.oncomplete = function () { resolve(); }; tx.onerror = tx.onabort = function () { resolve(); };
        });
      }
    };
  }
  function memBackend() {
    var m = { reads: {}, outbox: {} };
    return {
      get: function (s, k) { return Promise.resolve(m[s][k]); },
      put: function (s, o) { m[s][o.key || o.id] = o; return Promise.resolve(); },
      del: function (s, k) { delete m[s][k]; return Promise.resolve(); },
      all: function (s) { return Promise.resolve(Object.keys(m[s]).map(function (k) { return m[s][k]; })); },
      delUid: function (s, uid) { Object.keys(m[s]).forEach(function (k) { if (m[s][k].uid === uid) delete m[s][k]; }); return Promise.resolve(); },
      delNotUid: function (s, uid) { Object.keys(m[s]).forEach(function (k) { if (m[s][k].uid !== uid) delete m[s][k]; }); return Promise.resolve(); }
    };
  }
  function backend() {
    if (!backendP) backendP = (typeof indexedDB === "undefined" ? Promise.reject(new Error("no idb")) : openDb().then(idbBackend)).catch(function () { return memBackend(); });
    return backendP;
  }

  // ---------- read cache ----------
  var writesSincePrune = 0;
  function cacheWrite(key, uid, res) {
    if (!key || !uid) return;
    var size = 0;
    try { size = JSON.stringify(res.data).length; } catch (e) { return; }
    if (size > MAX_ENTRY_CHARS) return;
    var row = { key: key, uid: uid, savedAt: Date.now(), size: size, data: res.data, count: res.count == null ? null : res.count };
    backend().then(function (b) { return b.put("reads", row); }).then(function () {
      writesSincePrune += 1;
      if (writesSincePrune >= 30) { writesSincePrune = 0; prune(uid); }
    }).catch(function () { /* quota or private mode: skip */ });
  }
  function cacheRead(key) {
    if (!key) return Promise.resolve(null);
    return backend().then(function (b) { return b.get("reads", key); }).catch(function () { return null; });
  }
  function prune(uid) {
    backend().then(function (b) { return b.all("reads"); }).then(function (rows) {
      var mine = rows.filter(function (r) { return r.uid === uid; }).sort(function (a, b) { return b.savedAt - a.savedAt; });
      var total = 0, drop = [];
      mine.forEach(function (r, i) { total += r.size || 0; if (i >= MAX_ENTRIES_PER_USER || total > MAX_TOTAL_CHARS) drop.push(r.key); });
      if (!drop.length) return null;
      return backend().then(function (b) { return Promise.all(drop.map(function (k) { return b.del("reads", k); })); });
    }).catch(function () { /* ignore */ });
  }

  // ---------- outbox ----------
  function loadOutbox() {
    if (outboxReady) return outboxReady;
    outboxReady = backend().then(function (b) { return b.all("outbox"); }).then(function (rows) {
      outbox = rows.sort(function (a, b) { return a.seq - b.seq; });
      outbox.forEach(function (it) { if (it.status === "sending") { it.status = "pending"; it.maybeSent = true; } });
      outboxLoaded = true; markSoon();
    }).catch(function () { outboxLoaded = true; });
    return outboxReady;
  }
  function saveItem(it) { return backend().then(function (b) { return b.put("outbox", it); }).catch(function () { /* keep in memory */ }); }
  function dropItem(id) {
    outbox = outbox.filter(function (x) { return x.id !== id; });
    return backend().then(function (b) { return b.del("outbox", id); }).catch(function () { /* ignore */ }).then(function () { try { updateFastFlag(); } catch (e) { /* ignore */ } bc("changed"); markSoon(); });
  }
  function nextSeq() { var m = 0; outbox.forEach(function (x) { if (x.seq > m) m = x.seq; }); return Math.max(m + 1, Date.now()); }
  function activeItems(uid) {
    return outbox.filter(function (x) { return x.uid === uid && (x.status === "pending" || x.status === "failed"); }).sort(function (a, b) { return a.seq - b.seq; });
  }
  function pendingCount(uid) { return outbox.filter(function (x) { return x.uid === uid && x.kind !== "upload"; }).length; }
  var chan = null;
  try { chan = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("mb-outbox") : null; } catch (e) { chan = null; }
  function bc(m) { try { if (chan) chan.postMessage(m); } catch (e) { /* ignore */ } }
  if (chan) chan.onmessage = function () { outboxReady = null; loadOutbox(); };

  // ---------- pending rows for merging into reads ----------
  function iso(ms) { return new Date(ms).toISOString(); }
  function expenseRow(it) {
    var a = it.args || {};
    return { id: "pending-" + it.id, room_id: a.p_room_id, paid_by: a.p_paid_by, created_by: it.uid, amount: a.p_amount, description: a.p_description, category: a.p_category, date: a.p_date,
      created_at: iso(it.queuedAt), receipt_path: a.p_receipt_path || null, original_amount: a.p_original_amount || null, original_currency: a.p_original_currency || null,
      fx_rate: a.p_fx_rate || null, tax_amount: a.p_tax || 0, tip_amount: a.p_tip || 0, _pending: true };
  }
  function splitRows(it) {
    var a = it.args || {}; var id = "pending-" + it.id; var at = iso(it.queuedAt);
    var rows = (a.p_splits || []).map(function (s) {
      var mine = s.user_id === it.uid;
      return { expense_id: id, user_id: s.user_id, share_amount: s.share_amount, status: mine ? "accepted" : "pending", responded_at: mine ? at : null, forced_by: null, forced_at: null, _pending: true };
    });
    if (a.p_paid_by && a.p_paid_by !== it.uid && !rows.some(function (r) { return r.user_id === a.p_paid_by; })) {
      rows.push({ expense_id: id, user_id: a.p_paid_by, share_amount: 0, status: "pending", responded_at: null, forced_by: null, forced_at: null, _pending: true });
    }
    return rows;
  }
  function pendingOf(uid, kind) {
    return activeItems(uid).filter(function (x) { return x.kind === kind; });
  }
  function expenseItems(uid) { return activeItems(uid).filter(function (x) { return x.kind === "rpc" && x.name === "add_expense"; }); }
  function txItems(uid) { return activeItems(uid).filter(function (x) { return x.kind === "insert" && x.table === "transactions"; }); }
  function txRows(uid) {
    var rows = [];
    txItems(uid).forEach(function (it) { (it.rows || []).forEach(function (r) { rows.push(Object.assign({ created_at: iso(it.queuedAt), _pending: true }, r)); }); });
    return rows;
  }
  function pendingIdSet(uid) {
    var s = [];
    activeItems(uid).forEach(function (it) {
      if (it.kind === "rpc") { s.push("pending-" + it.id); s.push("pending-act-" + it.id); }
      if (it.kind === "insert") (it.rows || []).forEach(function (r) { s.push(r.id); s.push("pending-act-" + r.id); });
    });
    return s;
  }

  function cmp(a, b) {
    var na = Number(a), nb = Number(b);
    if (a != null && b != null && a !== "" && b !== "" && isFinite(na) && isFinite(nb) && typeof a !== "boolean") return na < nb ? -1 : na > nb ? 1 : 0;
    var sa = String(a == null ? "" : a), sb = String(b == null ? "" : b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  function matchOps(row, ops) {
    for (var i = 0; i < ops.length; i++) {
      var n = ops[i][0], a = ops[i][1] || [], col = a[0], val = a[1];
      if (["eq", "neq", "gt", "gte", "lt", "lte", "in", "is"].indexOf(n) < 0) continue;
      if (!(col in row)) continue;
      var v = row[col];
      if (n === "eq" && String(v) !== String(val)) return false;
      if (n === "neq" && String(v) === String(val)) return false;
      if (n === "gt" && !(cmp(v, val) > 0)) return false;
      if (n === "gte" && !(cmp(v, val) >= 0)) return false;
      if (n === "lt" && !(cmp(v, val) < 0)) return false;
      if (n === "lte" && !(cmp(v, val) <= 0)) return false;
      if (n === "in" && (val || []).map(String).indexOf(String(v)) < 0) return false;
      if (n === "is" && ((v == null) !== (val === null))) return false;
    }
    return true;
  }
  function mergeTable(ctx, res, uid) {
    if (!uid || !outboxLoaded || !res) return res;
    var rows = [];
    if (ctx.table === "room_expenses") rows = expenseItems(uid).map(expenseRow);
    else if (ctx.table === "expense_splits") expenseItems(uid).forEach(function (it) { rows = rows.concat(splitRows(it)); });
    else if (ctx.table === "transactions") rows = txRows(uid);
    if (!rows.length) return res;
    rows = rows.filter(function (r) { return matchOps(r, ctx.ops); });
    if (!rows.length) return res;
    var head = ctx.ops.some(function (o) { return o[0] === "select" && o[1] && o[1][1] && o[1][1].head; });
    if (head) { res.count = (res.count || 0) + rows.length; return res; }
    if (Array.isArray(res.data)) {
      var data = res.data.concat(rows);
      var orders = ctx.ops.filter(function (o) { return o[0] === "order"; });
      if (orders.length) {
        data.sort(function (x, y) {
          for (var i = 0; i < orders.length; i++) {
            var col = orders[i][1][0], asc = !(orders[i][1][1] && orders[i][1][1].ascending === false);
            var c = cmp(x[col], y[col]);
            if (c) return asc ? c : -c;
          }
          return 0;
        });
      }
      var lim = ctx.ops.filter(function (o) { return o[0] === "limit"; }).pop();
      if (lim && lim[1] && lim[1][0] > 0) data = data.slice(0, lim[1][0]);
      res.data = data;
      if (res.count != null) res.count += rows.length;
    } else if (res.data == null && rows.length === 1 && ctx.ops.some(function (o) { return o[0] === "single" || o[0] === "maybeSingle"; })) {
      res.data = rows[0]; res.error = null;
    }
    return res;
  }

  function rememberKnown(name, data) {
    try {
      if (name === "get_app_state" && data) {
        (data.rooms || []).forEach(function (r) { if (r && r.id) known.rooms[r.id] = r; });
        if (data.room_id && data.members) known.members[data.room_id] = data.members;
      } else if (name === "get_home_data" && data && data.rooms) {
        Object.keys(data.rooms).forEach(function (id) {
          var m = data.rooms[id] && data.rooms[id].members;
          if (m) known.members[id] = m.map(function (x) { return { id: x.user_id, display_name: x.display_name, avatar_url: x.avatar_url, role: x.role }; });
        });
      }
    } catch (e) { /* ignore */ }
  }
  function monthOf(d) { return String(d || "").slice(0, 7); }
  function mergeRpc(name, args, res, uid) {
    if (!uid || !outboxLoaded || !res || !res.data) return res;
    var d = res.data;
    try {
      if (name === "get_app_state" && d.room_id && d.period) {
        var items = expenseItems(uid).filter(function (it) { var a = it.args || {}; return a.p_room_id === d.room_id && String(a.p_date) >= String(d.period.start) && String(a.p_date) <= String(d.period.end); });
        if (items.length) {
          d.expenses = items.map(expenseRow).concat(d.expenses || []).sort(function (x, y) { return cmp(y.date, x.date) || cmp(y.created_at, x.created_at); });
          items.forEach(function (it) { d.splits = (d.splits || []).concat(splitRows(it)); });
        }
        var sbm = d.spend_by_month || {};
        expenseItems(uid).forEach(function (it) {
          var a = it.args || {}; if (a.p_room_id !== d.room_id) return;
          var m = monthOf(a.p_date); sbm[m] = (Number(sbm[m]) || 0) + (Number(a.p_amount) || 0);
        });
        d.spend_by_month = sbm;
      } else if (name === "get_home_data" && d.rooms) {
        expenseItems(uid).forEach(function (it) {
          var a = it.args || {}; var r = d.rooms[a.p_room_id]; if (!r) return;
          r.expenses = (r.expenses || []).concat([expenseRow(it)]);
          r.splits = (r.splits || []).concat(splitRows(it));
        });
        var personal = d.personal || [];
        txRows(uid).forEach(function (t) { if (String(t.date) >= String((args || {}).p_start) && String(t.date) <= String((args || {}).p_end)) personal = personal.concat([t]); });
        d.personal = personal;
      } else if (name === "get_activity" && args && !args.p_cursor) {
        mergeActivity(d, args, uid);
      }
    } catch (e) { /* never break a read because of the merge */ }
    return res;
  }
  function mergeActivity(d, args, uid) {
    var kind = args.p_kind || "mine";
    var out = [];
    var person = args.p_person_id || null;
    if (kind === "mine" || kind === "all" || kind === "expenses") {
      var roomIds = args.p_room_ids;
      if (!(Array.isArray(roomIds) && roomIds.length === 0)) {
        expenseItems(uid).forEach(function (it) {
          var a = it.args || {};
          if (Array.isArray(roomIds) && roomIds.indexOf(a.p_room_id) < 0) return;
          var shares = {}; (a.p_splits || []).forEach(function (s) { shares[s.user_id] = s.share_amount; });
          if (person && person !== uid && person !== a.p_paid_by && !(person in shares)) return;
          out.push({ id: "pending-act-" + it.id, room_id: a.p_room_id, action: "expense_added", actor_id: uid, actor_name: null, actor_avatar: null, target_type: "expense", target_id: "pending-" + it.id,
            detail: { description: a.p_description, amount: a.p_amount, category: a.p_category, paid_by: a.p_paid_by, shares: shares }, created_at: iso(it.queuedAt), _pending: true });
        });
      }
    }
    if ((kind === "mine" || kind === "all") && args.p_include_personal && (!person || person === uid)) {
      txRows(uid).forEach(function (t) {
        out.push({ id: "pending-act-" + t.id, room_id: null, action: "personal_added", actor_id: uid, actor_name: null, actor_avatar: null, target_type: "personal", target_id: t.id,
          detail: { type: t.type, amount: t.amount, category: t.category, note: t.note, description: t.note }, created_at: t.created_at, _pending: true });
      });
    }
    if (!out.length) return;
    d.items = out.concat(d.items || []).sort(function (x, y) { return cmp(y.created_at, x.created_at); });
  }
  function pendingDetail(args, uid) {
    var id = String(args.p_id || "").replace(/^pending-/, "");
    var it = expenseItems(uid).filter(function (x) { return x.id === id; })[0];
    if (!it) return null;
    var a = it.args || {};
    var room = known.rooms[a.p_room_id] || { id: a.p_room_id, name: "Room" };
    return { type: "expense", deleted: false, room: { id: room.id, name: room.name, type: room.type }, viewer_role: "member", is_manager: false,
      expense: expenseRow(it), splits: splitRows(it), items: (a.p_items || []).map(function (x, i) { return { id: "pi-" + i, description: x.description, amount: x.amount, sort_order: i, member_ids: x.member_ids || [] }; }),
      members: known.members[a.p_room_id] || [],
      history: [{ id: "pending-act-" + it.id, action: "expense_added", actor_id: uid, actor_name: "You", target_type: "expense", target_id: "pending-" + it.id, detail: { paid_by: a.p_paid_by, description: a.p_description, amount: a.p_amount }, created_at: iso(it.queuedAt) }] };
  }

  // ---------- reads ----------
  function readKey(uid, ctx) {
    if (!uid) return null;
    return uid + "|" + (ctx.rpc ? "rpc:" + ctx.rpc + ":" + stable(ctx.args) + ":" + stable(ctx.ops) : "q:" + ctx.table + ":" + stable(ctx.ops));
  }
  // v70: items added with the fast path (saved on this device, sent right after the page change) are sent
  // before any read goes out, so the numbers a read brings back already include them.
  function fastPending(uid) { return !!uid && activeItems(uid).some(function (x) { return x.fast && x.status === "pending"; }); }
  function gateReads(uid) {
    if (!fastPending(uid) || isOffline()) return null;
    return syncOutbox("fast").catch(function () { return 0; });
  }
  function execRead(t, ctx) {
    var uid = currentUid();
    var key = readKey(uid, ctx);
    return loadOutbox().then(function () { return gateReads(uid); }).then(function () {
      if (ctx.rpc === "get_activity_detail" && ctx.args && /^pending-/.test(String(ctx.args.p_id || ""))) {
        var pd = pendingDetail(ctx.args, uid);
        if (pd) return { data: pd, error: null, count: null, status: 200, statusText: "OK" };
      }
      var cached = function () {
        return cacheRead(key).then(function (row) {
          if (!row) return { data: null, error: { message: OFFLINE_READ_MSG, code: "OFFLINE_READ", details: "", hint: "" }, count: null, status: 0, statusText: "" };
          servedFromCache = true; startReachabilityPoll();
          return { data: row.data, error: null, count: row.count, status: 200, statusText: "OK", _offline: true };
        });
      };
      var done = function (res) { return finishRead(ctx, res, uid); };
      if (isOffline()) return cached().then(done);
      return Promise.resolve(t).then(function (res) {
        if (res && !res.error) { if (key) cacheWrite(key, uid, { data: res.data, count: res.count }); return res; }
        if (res && res.error && isNetErr(res.error)) return cached();
        return res;
      }, function (err) {
        if (isNetErr(err)) return cached();
        throw err;
      }).then(done);
    });
  }
  function finishRead(ctx, res, uid) {
    if (!res || res.error) return res;
    if (ctx.rpc) { rememberKnown(ctx.rpc, res.data); return mergeRpc(ctx.rpc, ctx.args, res, uid); }
    return mergeTable(ctx, res, uid);
  }

  // ---------- writes ----------
  function offlineWrite(quiet) {
    if (!quiet) toast(OFFLINE_WRITE_MSG);
    return { data: null, error: { message: OFFLINE_WRITE_MSG, code: "OFFLINE_WRITE", details: "", hint: "" }, count: null, status: 0, statusText: "" };
  }
  function queueItem(it, msg) {
    return loadOutbox().then(function () {
      outbox.push(it);
      return saveItem(it);
    }).then(function () { bc("changed"); markSoon(); flash(msg); toast(msg, "ok"); startReachabilityPoll(); });
  }
  function execWrite(t, ctx) {
    var uid = currentUid();
    var quiet = !!(ctx.rpc && QUIET_RPC[ctx.rpc]);
    if (!quiet) { try { window.dispatchEvent(new CustomEvent("mb-write")); } catch (e) { /* ignore */ } }
    var isExpense = ctx.rpc === "add_expense";
    var insOp = ctx.ops.filter(function (o) { return o[0] === "insert"; })[0];
    var isTx = ctx.table === "transactions" && insOp && ctx.ops.every(function (o) { return ["insert", "select", "single", "maybeSingle"].indexOf(o[0]) >= 0; });
    var queueable = !!uid && (isExpense || isTx);
    function queue() {
      var it;
      if (isExpense) {
        it = { id: uuid(), uid: uid, seq: nextSeq(), kind: "rpc", name: "add_expense", args: ctx.args || {}, queuedAt: Date.now(), status: "pending", attempts: 0, maybeSent: false, label: (ctx.args || {}).p_description || "" };
        var row = expenseRow(it);
        return queueItem(it, QUEUED_MSG).then(function () { return { data: row, error: null, count: null, status: 200, statusText: "OK" }; });
      }
      var rows = [].concat(insOp[1][0]);
      it = { id: uuid(), uid: uid, seq: nextSeq(), kind: "insert", table: "transactions", rows: rows, queuedAt: Date.now(), status: "pending", attempts: 0, maybeSent: false, label: (rows[0] && rows[0].note) || "" };
      var single = ctx.ops.some(function (o) { return o[0] === "single" || o[0] === "maybeSingle"; });
      return queueItem(it, QUEUED_PERSONAL_MSG).then(function () { return { data: single ? rows[0] : rows, error: null, count: null, status: 201, statusText: "Created" }; });
    }
    if (isOffline()) return queueable ? queue() : Promise.resolve(offlineWrite(quiet));
    return Promise.resolve(t).then(function (res) {
      if (res && res.error && isNetErr(res.error)) {
        if (queueable) { return queue(); }
        return offlineWrite(quiet);
      }
      return res;
    }, function (err) {
      if (isNetErr(err)) return queueable ? queue() : offlineWrite(quiet);
      throw err;
    });
  }

  // ---------- builder proxy ----------
  var WRITE_OPS = ["insert", "update", "upsert", "delete"];
  function isWrite(ctx) {
    if (ctx.rpc) return !/^(get_|list_)/.test(ctx.rpc);
    return ctx.ops.some(function (o) { return WRITE_OPS.indexOf(o[0]) >= 0; });
  }
  function wrapBuilder(b, ctx) {
    var exec = function () { return isWrite(ctx) ? execWrite(b, ctx) : execRead(b, ctx); };
    return new Proxy(b, {
      get: function (t, prop) {
        if (prop === "then") return function (a, r) { return exec().then(a, r); };
        if (prop === "catch") return function (r) { return exec().catch(r); };
        if (prop === "finally") return function (f) { return exec().finally(f); };
        var v = t[prop];
        if (typeof v !== "function") return v;
        return function () {
          var args = Array.prototype.slice.call(arguments);
          if (prop === "insert" && ctx.table === "transactions") args[0] = withIds(args[0]);
          var out = v.apply(t, args);
          var next = { table: ctx.table, rpc: ctx.rpc, args: ctx.args, ops: ctx.ops.concat([[String(prop), args]]) };
          if (out && typeof out.then === "function") return wrapBuilder(out, next);
          return out;
        };
      }
    });
  }
  function withIds(v) {
    function one(r) { if (r && typeof r === "object" && !Array.isArray(r) && !r.id) { var c = Object.assign({}, r); c.id = uuid(); return c; } return r; }
    return Array.isArray(v) ? v.map(one) : one(v);
  }

  // ---------- storage + functions guards (receipts are queued with the expense) ----------
  function wrapStorage(storage) {
    return new Proxy(storage, {
      get: function (t, prop) {
        if (prop !== "from") { var v = t[prop]; return typeof v === "function" ? v.bind(t) : v; }
        return function (bucket) {
          var bk = t.from(bucket);
          return new Proxy(bk, {
            get: function (b, p) {
              var f = b[p];
              if (typeof f !== "function") return f;
              if (["upload", "update", "remove", "move", "copy"].indexOf(p) < 0) return f.bind(b);
              return function () {
                var args = Array.prototype.slice.call(arguments);
                var uid = currentUid();
                var canQueue = p === "upload" && bucket === "receipts" && uid && args[1];
                var queueUp = function () {
                  var it = { id: uuid(), uid: uid, seq: nextSeq(), kind: "upload", bucket: bucket, path: args[0], blob: args[1], opts: args[2] || {}, queuedAt: Date.now(), status: "pending", attempts: 0 };
                  return loadOutbox().then(function () { outbox.push(it); return saveItem(it); }).then(function () { bc("changed"); return { data: { path: args[0] }, error: null }; });
                };
                if (isOffline()) return canQueue ? queueUp() : Promise.resolve(offlineWrite(false));
                return Promise.resolve(f.apply(b, args)).then(function (res) {
                  if (res && res.error && isNetErr(res.error)) return canQueue ? queueUp() : offlineWrite(false);
                  return res;
                }, function (err) {
                  if (isNetErr(err)) return canQueue ? queueUp() : offlineWrite(false);
                  throw err;
                });
              };
            }
          });
        };
      }
    });
  }
  function wrapFunctions(fns) {
    return new Proxy(fns, {
      get: function (t, prop) {
        var v = t[prop];
        if (prop !== "invoke" || typeof v !== "function") return typeof v === "function" ? v.bind(t) : v;
        return function () {
          var args = arguments;
          if (isOffline()) return Promise.resolve(offlineWrite(false));
          return Promise.resolve(v.apply(t, args)).then(function (res) {
            if (res && res.error && isNetErr(res.error)) return offlineWrite(false);
            return res;
          }, function (err) { if (isNetErr(err)) return offlineWrite(false); throw err; });
        };
      }
    });
  }

  // ---------- auth: keep the signed-in user while offline, clean up on sign-out ----------
  function saveLastUser(user) {
    if (!user || !user.id) return;
    var prev = currentUid();
    var meta = user.user_metadata || {};
    jset(LAST_USER_KEY, { id: user.id, email: user.email || "", meta: { full_name: meta.full_name || meta.name || "" } });
    if (prev && prev !== user.id) { purgeOtherUsers(user.id); }
  }
  function purgeOtherUsers(uid) {
    backend().then(function (b) { return b.delNotUid("reads", uid); }).catch(function () { /* ignore */ });
  }
  function clearLocalKeys(uid) {
    try {
      var drop = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && (k.indexOf("monthly-budget-home:") === 0 || k.indexOf("monthly-budget-app-state") === 0 || k === SYNCED_KEY)) drop.push(k);
      }
      drop.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) { /* ignore */ }
  }
  function purgeUser(uid, withOutbox) {
    var jobs = [];
    if (uid) {
      jobs.push(backend().then(function (b) { return b.delUid("reads", uid); }));
      if (withOutbox) {
        jobs.push(backend().then(function (b) { return b.delUid("outbox", uid); }));
        outbox = outbox.filter(function (x) { return x.uid !== uid; });
      }
    }
    clearLocalKeys(uid);
    try { sessionStorage.removeItem(FLASH_KEY); } catch (e) { /* ignore */ }
    if (withOutbox) { try { localStorage.removeItem(LAST_USER_KEY); } catch (e2) { /* ignore */ } }
    return Promise.all(jobs.map(function (p) { return p.catch(function () { return null; }); })).then(function () { bc("changed"); });
  }
  function wrapAuth(auth) {
    return new Proxy(auth, {
      get: function (t, prop) {
        var v = t[prop];
        if (prop === "getSession") {
          return function () {
            return Promise.resolve().then(function () { return v.call(t); }).then(function (r) { return r; }, function (e) { return { data: { session: null }, error: e }; }).then(function (r) {
              var s = r && r.data && r.data.session;
              if (s && s.user) { saveLastUser(s.user); return r; }
              if (isOffline() || (r && r.error && isNetErr(r.error))) {
                var lu = jget(LAST_USER_KEY);
                if (lu && lu.id) return { data: { session: { access_token: "", refresh_token: "", expires_at: 0, offline: true, user: { id: lu.id, email: lu.email || "", user_metadata: lu.meta || {} } } }, error: null };
              }
              return r;
            });
          };
        }
        if (prop === "onAuthStateChange") {
          return function (cb) {
            return v.call(t, function (ev, s) {
              if (ev === "SIGNED_IN" && s && s.user) saveLastUser(s.user);
              if (ev === "SIGNED_OUT") { var u = currentUid(); if (u) backend().then(function (b) { return b.delUid("reads", u); }).catch(function () { /* ignore */ }); }
              return cb(ev, s);
            });
          };
        }
        if (prop === "signOut") {
          return function (opts) {
            var uid = currentUid();
            return loadOutbox().then(function () {
              var go = isOffline() ? Promise.resolve() : syncOutbox("signout");
              return go.catch(function () { /* ignore */ });
            }).then(function () {
              var n = uid ? pendingCount(uid) : 0;
              if (n > 0) {
                var ok = true;
                try { ok = window.confirm(n + (n === 1 ? " item hasn't" : " items haven't") + " synced yet. If you sign out now, " + (n === 1 ? "it" : "they") + " will be lost. Sign out anyway?"); } catch (e) { ok = true; }
                if (!ok) return { error: { message: "Sign-out cancelled.", code: "CANCELLED" } };
              }
              return Promise.resolve(v.call(t, opts)).then(function (res) {
                if (res && res.error && isNetErr(res.error)) return res;
                return purgeUser(uid, true).then(function () { return res; });
              });
            });
          };
        }
        return typeof v === "function" ? v.bind(t) : v;
      }
    });
  }

  function wrapClient(raw) {
    rawClient = raw;
    var authP = null;
    var proxy = new Proxy(raw, {
      get: function (t, prop) {
        if (prop === "from") return function (table) { return wrapBuilder(t.from(table), { table: table, rpc: null, args: null, ops: [] }); };
        if (prop === "rpc") return function (name, args, opts) { return wrapBuilder(t.rpc(name, args, opts), { table: null, rpc: name, args: args || {}, ops: [] }); };
        if (prop === "auth") { if (!authP) authP = wrapAuth(t.auth); return authP; }
        if (prop === "storage") return wrapStorage(t.storage);
        if (prop === "functions") return wrapFunctions(t.functions);
        var v = t[prop];
        return typeof v === "function" ? v.bind(t) : v;
      }
    });
    loadOutbox().then(function () {
      var u = currentUid();
      setTimeout(function () { syncOutbox("open"); }, fastPending(u) ? 0 : 1200);
    });
    return proxy;
  }

  // ---------- sending the outbox ----------
  function recentSynced() { return jget(SYNCED_KEY) || []; }
  function rememberSynced(id) { if (!id) return; var l = recentSynced(); l.push(id); jset(SYNCED_KEY, l.slice(-200)); }
  function label(it) { return it.label ? "\u201c" + String(it.label).slice(0, 40) + "\u201d" : "an item"; }
  function sendItem(it, uid) {
    var raw = rawClient;
    if (it.kind === "upload") {
      return raw.storage.from(it.bucket).upload(it.path, it.blob, Object.assign({ upsert: true }, it.opts || {}));
    }
    if (it.kind === "insert") {
      return raw.from(it.table).insert(it.rows);
    }
    var a = it.args || {};
    var dedupe = it.maybeSent || it.attempts > 0;
    var check = dedupe
      ? raw.from("room_expenses").select("id, created_at").eq("room_id", a.p_room_id).eq("created_by", uid).eq("amount", a.p_amount).eq("description", a.p_description).eq("date", a.p_date).gte("created_at", iso(it.queuedAt - 120000)).limit(5)
      : Promise.resolve({ data: [], error: null });
    return Promise.resolve(check).then(function (c) {
      if (c && c.error) return c;
      var seen = recentSynced();
      var hit = ((c && c.data) || []).filter(function (r) { return seen.indexOf(r.id) < 0; })[0];
      if (hit) { rememberSynced(hit.id); return { data: hit, error: null }; }
      return raw.rpc("add_expense", a).then(function (r) { if (r && r.data && r.data.id) rememberSynced(r.data.id); return r; });
    });
  }
  var currentSync = null;
  function syncOutbox(reason) {
    if (currentSync) return currentSync;
    var p = syncOutboxRun(reason);
    currentSync = p;
    var clear = function () { if (currentSync === p) currentSync = null; };
    p.then(clear, clear);
    return p;
  }
  function syncOutboxRun(reason) {
    if (syncing || !rawClient || isOffline()) return Promise.resolve(0);
    var uid = currentUid();
    if (!uid) return Promise.resolve(0);
    return loadOutbox().then(function () {
      var list = activeItems(uid);
      if (reason !== "open" && reason !== "online" && reason !== "signout") list = list.filter(function (x) { return x.status === "pending"; });
      if (!list.length) return 0;
      var run = function () {
        syncing = true;
        var synced = 0;
        var fastSynced = 0;
        var chain = Promise.resolve(true);
        list.forEach(function (it) {
          chain = chain.then(function (go) {
            if (!go) return false;
            it.status = "sending"; it.attempts = (it.attempts || 0) + 1;
            return saveItem(it).then(function () { return sendItem(it, uid); }).then(function (res) {
              var err = res && res.error;
              if (!err || (err.code === "23505")) { synced += 1; if (it.fast) fastSynced += 1; return dropItem(it.id).then(function () { return true; }); }
              if (isNetErr(err)) { it.status = "pending"; it.maybeSent = true; return saveItem(it).then(function () { return false; }); }
              it.status = "failed"; it.lastError = String(err.message || "").slice(0, 200);
              return saveItem(it).then(function () {
                if (!failedToasted[it.id]) { failedToasted[it.id] = 1; toast("Couldn\u2019t add " + label(it) + " yet. It\u2019s still saved on this device.", "error"); }
                return true;
              });
            }, function (e) {
              it.status = "pending"; it.maybeSent = true;
              return saveItem(it).then(function () { return !isNetErr(e) ? true : false; });
            });
          });
        });
        return chain.then(function () { syncing = false; if (synced > 0) afterSync(synced - fastSynced); return synced; }, function () { syncing = false; return 0; });
      };
      if (navigator.locks && navigator.locks.request) {
        return navigator.locks.request("mb-outbox-sync", { ifAvailable: true }, function (lock) { return lock ? run() : 0; });
      }
      return run();
    });
  }
  function afterSync(reloadCount) {
    try { window.dispatchEvent(new CustomEvent("mb-outbox-synced")); } catch (e) { /* ignore */ }
    if (reloadCount > 0) quietRefresh();
    else { try { updateFastFlag(); } catch (e) { /* ignore */ } }
  }
  function formBusy() {
    var a = document.activeElement;
    if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return true;
    return !!document.querySelector("dialog[open], .sheet.is-open, .modal.is-open");
  }
  function quietRefresh() {
    if (NO_RELOAD_PAGES[page()]) return;
    var go = function () {
      if (formBusy()) { setTimeout(go, 4000); return; }
      try {
        var last = Number(sessionStorage.getItem("mb-last-refresh") || 0);
        if (Date.now() - last < 4000) return;
        sessionStorage.setItem("mb-last-refresh", String(Date.now()));
        sessionStorage.setItem("mb-scroll", String(window.scrollY || 0) + "|" + page());
      } catch (e) { /* ignore */ }
      location.reload();
    };
    if (document.visibilityState === "hidden") { document.addEventListener("visibilitychange", function once() { if (document.visibilityState === "visible") { document.removeEventListener("visibilitychange", once); go(); } }); return; }
    go();
  }

  // ---------- coming back online ----------
  function onBack(reason) {
    syncOutbox(reason).then(function (n) {
      if (!n && servedFromCache) { servedFromCache = false; quietRefresh(); }
    });
  }
  function startReachabilityPoll() {
    if (pollTimer) return;
    pollTimer = setInterval(function () {
      var uid = currentUid();
      var need = servedFromCache || (uid && activeItems(uid).some(function (x) { return x.status === "pending"; }));
      if (!need) { clearInterval(pollTimer); pollTimer = null; return; }
      if (isOffline()) return;
      var base = location.pathname.replace(/[^\/]*$/, "");
      fetch(base + "version.json?x=" + Date.now(), { cache: "no-store" }).then(function (r) { if (r && r.ok) onBack("poll"); }).catch(function () { /* still offline */ });
    }, 15000);
  }
  window.addEventListener("online", function () { setTimeout(function () { onBack("online"); }, 600); });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible" && !isOffline()) { var u = currentUid(); if (u && loadOutbox && activeItems(u).length) syncOutbox("visible"); } });

  // ---------- pending style (no banners: just a quiet look on the rows) ----------
  var markQueued = false;
  function markSoon() { if (markQueued) return; markQueued = true; (window.requestAnimationFrame || setTimeout)(function () { markQueued = false; markPending(); }); }
  function markPending() {
    var uid = currentUid(); if (!uid || !document.body) return;
    var ids = pendingIdSet(uid);
    document.querySelectorAll(".mb-pending").forEach(function (el) { el.classList.remove("mb-pending"); });
    ids.forEach(function (id) {
      var sel = '[href*="' + id + '"],[data-href*="' + id + '"],[data-id="' + id + '"],[data-expense-id="' + id + '"],[data-target-id="' + id + '"],[data-item-id="' + id + '"]';
      document.querySelectorAll(sel).forEach(function (el) { el.classList.add("mb-pending"); });
    });
  }
  function startObserver() {
    try { new MutationObserver(function () { if (outbox.length) markSoon(); }).observe(document.body, { childList: true, subtree: true }); } catch (e) { /* ignore */ }
    markSoon();
    try {
      var f = JSON.parse(sessionStorage.getItem(FLASH_KEY) || "null");
      if (f && Date.now() - f.at < 8000 && f.msg) { sessionStorage.removeItem(FLASH_KEY); toast(f.msg, "ok"); }
      var sc = (sessionStorage.getItem("mb-scroll") || "").split("|");
      if (sc[0] && sc[1] === page()) { sessionStorage.removeItem("mb-scroll"); setTimeout(function () { window.scrollTo(0, Number(sc[0]) || 0); }, 400); }
    } catch (e) { /* ignore */ }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startObserver); else startObserver();
  loadOutbox();

  // ---------- v70: fast add ----------
  var FAST_FLAG = "mb-fast-pending";
  function updateFastFlag() {
    try {
      var u = currentUid();
      if (u && activeItems(u).some(function (x) { return x.fast; })) localStorage.setItem(FAST_FLAG, "1");
      else localStorage.removeItem(FAST_FLAG);
    } catch (e) { /* ignore */ }
  }
  // Saves a new room expense on this device and returns at once; the next page sends it.
  // Resolves false when it could not be saved, so the caller falls back to the normal send.
  function queueFast(args) {
    var uid = currentUid();
    if (!uid || isOffline()) return Promise.resolve(false);
    var it = { id: uuid(), uid: uid, seq: nextSeq(), kind: "rpc", name: "add_expense", args: args || {}, queuedAt: Date.now(), status: "pending", attempts: 0, maybeSent: false, label: (args || {}).p_description || "", fast: true };
    try { localStorage.setItem(FAST_FLAG, "1"); window.dispatchEvent(new CustomEvent("mb-write")); } catch (e) { /* ignore */ }
    return loadOutbox().then(function () { outbox.push(it); return saveItem(it); }).then(function () { bc("changed"); return true; }, function () { return false; });
  }
  // Home's saved numbers plus anything still waiting to be sent, so a new expense shows at once.
  function mergeHome(payload) {
    var uid = currentUid();
    if (!payload || !uid) return Promise.resolve(payload);
    return loadOutbox().then(function () {
      var items = expenseItems(uid);
      if (!items.length) return payload;
      var out = JSON.parse(JSON.stringify(payload));
      items.forEach(function (it) {
        var a = it.args || {}; var r = out.rooms && out.rooms[a.p_room_id]; if (!r || !r.data) return;
        var id = "pending-" + it.id;
        if ((r.data.expenses || []).some(function (e) { return e.id === id; })) return;
        r.data.expenses = (r.data.expenses || []).concat([expenseRow(it)]);
        r.data.splits = (r.data.splits || []).concat(splitRows(it));
      });
      return out;
    }).catch(function () { return payload; });
  }

  window.MBOffline = {
    queueFast: queueFast,
    mergeHome: mergeHome,
    wrap: wrapClient,
    isOffline: isOffline,
    isNetworkError: isNetErr,
    syncNow: function () { return syncOutbox("manual"); },
    pendingCount: function () { var u = currentUid(); return u ? pendingCount(u) : 0; },
    friendly: { write: OFFLINE_WRITE_MSG, read: OFFLINE_READ_MSG },
    purge: purgeUser
  };
})();
