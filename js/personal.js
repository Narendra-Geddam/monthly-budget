(() => {
  const MB = window.MB;
  const { $, escapeHtml, formatMoney, showError, hideError, errorMessage } = MB;
  const EXPENSE_CATS = (MB.PERSONAL_EXPENSE_CATS && MB.PERSONAL_EXPENSE_CATS.slice()) || MB.CATEGORIES.slice();

  function toneClass(pct) {
    if (pct >= 100) return "is-over";
    if (pct >= 80) return "is-warn";
    return "";
  }

  async function main() {
    const ctx = await MB.bootApp({ title: "Personal", month: true, keepMonth: true });
    if (!ctx) return;
    const nameEl = document.getElementById("room-name");
    if (nameEl) nameEl.textContent = "Personal";

    const { start, end } = MB.monthBounds(ctx.month);
    const rooms = (ctx.rooms && ctx.rooms.length) ? ctx.rooms : await MB.loadRooms().catch(() => []);
    // Private entries + my share of room bills (read live, never copied). Two extra queries per month.
    const [rows, shares] = await Promise.all([
      MB.loadPersonalRange(start, end),
      MB.loadRoomSharesRange(rooms, start, end).catch((err) => { console.warn(err); return []; }),
    ]);
    const counted = shares.filter((s) => s.counted);
    const waiting = shares.filter((s) => s.waiting);
    const cents = (n) => Math.round(Number(n) * 100);
    const income = rows.filter((r) => r.type === "income").reduce((s, r) => s + cents(r.amount), 0) / 100;
    const ownSpent = rows.filter((r) => r.type === "expense").reduce((s, r) => s + cents(r.amount), 0);
    const shareSpent = counted.reduce((s, r) => s + cents(r.amount), 0);
    const spent = (ownSpent + shareSpent) / 100;
    const byCat = {};
    rows.filter((r) => r.type === "expense").concat(counted).forEach((r) => { byCat[r.category] = (byCat[r.category] || 0) + Number(r.amount); });
    const shareNote = $("share-note");
    if (shareNote) {
      const bits = [];
      if (counted.length) bits.push("Includes " + formatMoney(shareSpent / 100) + " from your share of room bills.");
      if (waiting.length) bits.push(formatMoney(waiting.reduce((s, r) => s + cents(r.amount), 0) / 100) + " more is waiting and isn't counted yet.");
      shareNote.textContent = bits.join(" ");
      shareNote.hidden = !bits.length;
    }

    $("stat-income").textContent = formatMoney(income);
    $("stat-spent").textContent = formatMoney(spent);

    const { data: profile } = await MB.client().from("profiles").select("personal_budget_limit").eq("id", ctx.uid).maybeSingle();
    let limit = profile && profile.personal_budget_limit != null ? Number(profile.personal_budget_limit) : 0;
    const { data: catLimits } = await MB.client().from("personal_category_budgets").select("category, limit_amount").eq("user_id", ctx.uid);
    const limits = catLimits || [];

    const basis = income > 0 ? income : (limit > 0 ? limit : null);
    const leftCard = $("stat-net-card");
    const leftVal = $("stat-left");
    const leftLabel = leftCard ? leftCard.querySelector(".label") : null;
    const grid = leftCard && leftCard.closest(".summary-grid");
    if (basis == null) {
      if (leftCard) leftCard.hidden = true;
      if (grid) grid.classList.add("is-two");
    } else {
      if (leftCard) leftCard.hidden = false;
      if (grid) grid.classList.remove("is-two");
      const leftover = basis - spent;
      if (leftover >= 0) {
        if (leftLabel) leftLabel.textContent = "Left";
        if (leftVal) leftVal.textContent = formatMoney(leftover);
        if (leftCard) leftCard.className = "stat is-good";
      } else {
        if (leftLabel) leftLabel.textContent = "Over by";
        if (leftVal) leftVal.textContent = formatMoney(-leftover);
        if (leftCard) leftCard.className = "stat is-bad is-over";
      }
    }

    if (limit > 0) {
      const pct = Math.round((spent / limit) * 100);
      $("budget-label").textContent = formatMoney(spent) + " of " + formatMoney(limit) + " (" + pct + "%)";
      $("budget-bar").hidden = false;
      $("budget-fill").style.width = Math.min(100, pct) + "%";
      $("budget-fill").className = toneClass(pct);
      const banner = $("budget-banner");
      if (pct >= 100) {
        banner.hidden = false;
        banner.className = "budget-banner";
        banner.innerHTML = `<p><strong>Your personal budget is exceeded</strong>You've spent ${escapeHtml(formatMoney(spent))} of ${escapeHtml(formatMoney(limit))} this month.</p>`;
        MB.maybeBrowserNotify("Personal budget exceeded", "Spending is " + formatMoney(spent) + " of " + formatMoney(limit), "personal-over-" + ctx.month);
      } else if (pct >= 80) {
        banner.hidden = false;
        banner.className = "budget-banner is-warn";
        banner.innerHTML = `<p><strong>Your personal budget is at ${pct}%</strong>You've spent ${escapeHtml(formatMoney(spent))} of ${escapeHtml(formatMoney(limit))} this month.</p>`;
      }
    } else {
      $("budget-label").textContent = "No monthly limit set yet.";
    }

    const readEl = $("budget-read");
    const formEl = $("budget-form");
    const host = $("per-cat-rows");
    function hasLimits() {
      return limit > 0 || (limits && limits.length);
    }
    function catRow(category, amount) {
      const wrap = document.createElement("div");
      wrap.className = "split-row";
      wrap.style.margin = "8px 0";
      wrap.innerHTML = `<select class="select" data-cat>${EXPENSE_CATS.map((c) => `<option value="${escapeHtml(c)}" ${c === category ? "selected" : ""}>${escapeHtml(c)}</option>`).join("")}</select>
        <input type="number" min="0.01" step="0.01" data-amt placeholder="Limit" value="${amount != null ? escapeHtml(String(amount)) : ""}" />
        <button type="button" class="text-btn" data-remove>Remove</button>`;
      wrap.querySelector("[data-remove]").addEventListener("click", () => wrap.remove());
      return wrap;
    }
    function fillForm() {
      $("per-limit").value = limit > 0 ? String(limit) : "";
      host.innerHTML = "";
      (limits || []).forEach((b) => host.appendChild(catRow(b.category, b.limit_amount)));
      $("budget-ok").hidden = true;
    }
    function showRead() {
      formEl.hidden = true;
      readEl.hidden = false;
      if (!hasLimits()) {
        readEl.innerHTML = `<div class="budget-empty"><p class="card-sub">No limits set</p><button type="button" class="secondary-btn" id="budget-set">Set a limit</button></div>`;
        const setBtn = $("budget-set");
        if (setBtn) setBtn.addEventListener("click", showEdit);
        return;
      }
      const catHtml = (limits || []).map((b) => {
        const s = byCat[b.category] || 0;
        const p = Math.round((s / Number(b.limit_amount)) * 100);
        return `<div class="cat-budget-row"><div class="item-sub"><span>${escapeHtml(b.category)}</span><span>${escapeHtml(formatMoney(s))} of ${escapeHtml(formatMoney(b.limit_amount))}</span></div><div class="budget-bar"><span class="${toneClass(p)}" style="width:${Math.min(100, p)}%"></span></div></div>`;
      }).join("");
      readEl.innerHTML = `
        ${limit > 0 ? `<p class="budget-read-limit">Monthly limit ${escapeHtml(formatMoney(limit))}</p>` : `<p class="card-sub">No overall monthly limit</p>`}
        ${catHtml || ""}
        <button type="button" class="secondary-btn" id="budget-edit">Edit limits</button>`;
      const editBtn = $("budget-edit");
      if (editBtn) editBtn.addEventListener("click", showEdit);
    }
    function showEdit() {
      readEl.hidden = true;
      formEl.hidden = false;
      fillForm();
      $("per-limit").focus();
    }
    showRead();
    $("add-cat-limit")?.addEventListener("click", () => host.appendChild(catRow(EXPENSE_CATS[0], "")));
    const cancel = $("budget-cancel");
    if (cancel) cancel.addEventListener("click", () => showRead());
    $("budget-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const raw = $("per-limit").value.trim();
      const { error: pErr } = await MB.client().from("profiles").update({
        personal_budget_limit: raw === "" ? null : Number(raw),
      }).eq("id", ctx.uid);
      if (pErr) return MB.showPageError(errorMessage(pErr));
      const next = [...host.querySelectorAll(".split-row")].map((r) => ({
        category: r.querySelector("[data-cat]").value,
        limit_amount: Number(r.querySelector("[data-amt]").value),
      })).filter((b) => b.category && b.limit_amount > 0);
      const { error: dErr } = await MB.client().from("personal_category_budgets").delete().eq("user_id", ctx.uid);
      if (dErr) return MB.showPageError(errorMessage(dErr));
      if (next.length) {
        const { error: iErr } = await MB.client().from("personal_category_budgets").insert(next.map((b) => ({ user_id: ctx.uid, ...b })));
        if (iErr) return MB.showPageError(errorMessage(iErr));
      }
      await MB.client().rpc("evaluate_personal_budgets", { p_user_id: ctx.uid, p_month: ctx.month });
      limit = raw === "" ? 0 : Number(raw);
      limits.length = 0;
      next.forEach((b) => limits.push(b));
      if (limit > 0) {
        const pct = Math.round((spent / limit) * 100);
        $("budget-label").textContent = formatMoney(spent) + " of " + formatMoney(limit) + " (" + pct + "%)";
        $("budget-bar").hidden = false;
        $("budget-fill").style.width = Math.min(100, pct) + "%";
        $("budget-fill").className = toneClass(pct);
      } else {
        $("budget-label").textContent = "No monthly limit set yet.";
        $("budget-bar").hidden = true;
      }
      showRead();
    });

    const avatarOf = (cat) => (MB.categoryAvatarHtml || function (name) { return `<span class="cat-avatar" aria-hidden="true">${MB.categoryIcon(name)}</span>`; })(cat, "md");
    function ownRowHtml(r) {
      const typeBit = r.type === "income" ? " · income" : "";
      const chip = MB.categoryChip(r.category, { plain: true });
      return `
      <a class="list-item expense-row" href="add-expense.html?mode=personal&id=${escapeHtml(r.id)}">
        ${avatarOf(r.category)}
        <div class="expense-copy">
          <div class="item-title">${escapeHtml(r.note || r.category)}</div>
          <div class="item-sub">${chip} · ${escapeHtml(MB.friendlyDate(r.date))}${typeBit}</div>
        </div>
        <div class="item-amt ${r.type === "income" ? "pos" : "neg"}">${r.type === "income" ? "+" : "−"}${escapeHtml(formatMoney(r.amount))}</div>
      </a>`;
    }
    // Read-only: tapping opens the room bill, or Share requests when it needs my OK.
    function shareRowHtml(s) {
      const chip = MB.categoryChip(s.category, { plain: true });
      const href = s.needsMe ? "requests.html" : "activity.html#/activity/expense/" + encodeURIComponent(s.expense_id);
      const shareLine = "Your share " + formatMoney(s.amount) + " of " + formatMoney(s.total);
      const waitBit = s.waiting
        ? `<div class="item-sub share-wait"><span class="status-pill is-waiting">${escapeHtml(formatMoney(s.amount))} · ${s.needsMe ? "waiting for your OK" : "waiting for the payer to confirm"}</span></div>`
        : "";
      return `
      <a class="list-item expense-row is-room-share${s.waiting ? " is-waiting" : ""}" href="${escapeHtml(href)}" data-room-id="${escapeHtml(s.room_id || "")}">
        ${avatarOf(s.category)}
        <div class="expense-copy">
          <div class="item-title">${escapeHtml(s.description)}</div>
          <div class="item-sub">${escapeHtml(shareLine)}</div>
          ${waitBit}
          <div class="item-sub">${chip} · ${escapeHtml(MB.friendlyDate(s.date))} · <span class="room-tag">from ${escapeHtml(s.room_name)}</span></div>
        </div>
        <div class="item-amt ${s.waiting ? "is-waiting" : "neg"}">${s.waiting ? "" : "−"}${escapeHtml(formatMoney(s.amount))}</div>
      </a>`;
    }
    const listRows = rows.map((r) => ({ r, own: true })).concat(shares.map((r) => ({ r, own: false })));
    listRows.sort((a, b) => String(b.r.date).localeCompare(String(a.r.date)) || String(b.r.created_at || "").localeCompare(String(a.r.created_at || "")));
    const list = $("tx-list");
    list.innerHTML = listRows.length
      ? listRows.map((x) => (x.own ? ownRowHtml(x.r) : shareRowHtml(x.r))).join("")
      : MB.emptyState({ art: "images/illu-piggy.webp", title: "Your money, just for you", text: "Add a private expense or income. Only you can see these. Your share of room bills shows up here on its own.", href: "add-expense.html?mode=personal", cta: "Add a personal entry" });
    list.querySelectorAll(".is-room-share[data-room-id]").forEach((a) => {
      a.addEventListener("click", () => {
        const id = a.getAttribute("data-room-id");
        // Open the bill (or its Share requests) inside its own room.
        if (id && id !== MB.getActiveRoomId()) MB.setActiveRoomId(id);
      });
    });
  }
  (MB.runPage ? MB.runPage(main) : main().catch((err) => { console.error(err); MB.showPageError(MB.errorMessage(err)); }));
})();
