(() => {
  const MB = window.MB;
  const { $, escapeHtml, showError, hideError, errorMessage } = MB;
  async function main() {
    const ctx = await MB.bootApp({ title: "Profile" });
    if (!ctx) return;
    const email = (ctx.session && ctx.session.user && ctx.session.user.email) || "";
    const fallbackName = ctx.profile.display_name || (email ? email.split("@")[0] : "You");
    if ($("profile-name")) $("profile-name").value = ctx.profile.display_name || fallbackName;
    const heading = $("profile-display-name");
    if (heading) heading.textContent = fallbackName;
    if ($("profile-email")) { $("profile-email").textContent = email; $("profile-email").hidden = !email; }
    document.querySelectorAll("[data-panel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const panel = $("panel-" + btn.getAttribute("data-panel"));
        if (!panel) return;
        panel.hidden = !panel.hidden;
      });
    });
    const inRoom = !!(ctx.room && ctx.room.id);
    ["row-leave", "row-invite"].forEach((id) => {
      const el = $(id);
      if (el && !inRoom) el.hidden = true;
    });
    const roomsRow = $("row-rooms");
    if (roomsRow && ctx.rooms && !ctx.rooms.length && !inRoom) roomsRow.querySelector(".row-sub").textContent = "Join or create a room";
    const switchRow = $("row-switch-group");
    if (switchRow) switchRow.addEventListener("click", () => {
      if (MB.openGroupSwitcher) MB.openGroupSwitcher(ctx.rooms);
    });
    if ($("profile-phone")) $("profile-phone").value = ctx.profile.phone || "";
    if ($("profile-upi")) $("profile-upi").value = ctx.profile.upi_id || "";
    if ($("profile-currency")) $("profile-currency").innerHTML = MB.CURRENCIES.map((c) => `<option value="${c.code}">${c.code} (${c.symbol})</option>`).join("");
    if ($("profile-currency")) $("profile-currency").value = MB.currency;
    const preview = $("avatar-preview");
    preview.innerHTML = ctx.profile.avatar_url
      ? `<img src="${escapeHtml(ctx.profile.avatar_url)}" alt="" loading="lazy">`
      : escapeHtml(MB.initials(fallbackName));
    if (!ctx.profile.avatar_url && MB.avatarSwatch) {
      const sw = MB.avatarSwatch(ctx.uid || fallbackName);
      preview.style.setProperty("--avatar-bg", sw.bg);
      preview.style.setProperty("--avatar-fg", sw.fg);
      preview.style.background = sw.bg;
      preview.style.color = sw.fg;
    }
    if (ctx.profile.avatar_url) preview.className = "avatar avatar-xl";
    function paintPreview(url, name) {
      if (url) {
        preview.className = "avatar avatar-xl";
        preview.innerHTML = `<img src="${escapeHtml(url)}" alt="">`;
      }
      if (MB.patchProfile) {
        MB.patchProfile({ display_name: name || ($("profile-name") && $("profile-name").value) || fallbackName, avatar_url: url });
      } else {
        MB.paintHeaderAvatar({ display_name: name || fallbackName, avatar_url: url });
      }
    }
    $("profile-avatar")?.addEventListener("change", async (ev) => {
      const input = ev.target;
      const file = input.files && input.files[0];
      input.value = "";
      if (!file) return;
      hideError("avatar-error");
      hideError("profile-error");
      if ($("avatar-ok")) $("avatar-ok").hidden = true;
      preview.classList.add("is-uploading");
      let localUrl = "";
      try {
        if (file.type && file.type.startsWith("image/")) {
          localUrl = URL.createObjectURL(file);
          paintPreview(localUrl, $("profile-name").value);
        }
        const blob = await MB.compressImage(file, 512, 0.82);
        const path = ctx.uid + "/avatar-" + Date.now() + ".jpg";
        const { error: upErr } = await MB.client().storage.from("avatars").upload(path, blob, {
          upsert: true,
          contentType: "image/jpeg",
          cacheControl: "3600",
        });
        if (upErr) throw upErr;
        const { data } = MB.client().storage.from("avatars").getPublicUrl(path);
        const baseUrl = (data && data.publicUrl) || "";
        if (!baseUrl) throw new Error("Could not get a URL for the photo.");
        const url = baseUrl + (baseUrl.indexOf("?") >= 0 ? "&" : "?") + "v=" + Date.now();
        const { data: saved, error } = await MB.client().rpc("update_my_profile", { p_patch: { avatar_url: url } });
        if (error) throw error;
        if (saved) ctx.profile = Object.assign(ctx.profile || {}, saved);
        else ctx.profile.avatar_url = url;
        paintPreview(url, (saved && saved.display_name) || $("profile-name").value);
        try {
          const { data: listed } = await MB.client().storage.from("avatars").list(ctx.uid, { limit: 50 });
          const stale = (listed || [])
            .map((f) => f && f.name)
            .filter((name) => name && (ctx.uid + "/" + name) !== path)
            .map((name) => ctx.uid + "/" + name);
          if (stale.length) await MB.client().storage.from("avatars").remove(stale);
        } catch (cleanupErr) { console.warn(cleanupErr); }
        if ($("avatar-ok")) {
          $("avatar-ok").hidden = false;
          $("avatar-ok").textContent = "Photo updated.";
        }
        if (MB.showToast) MB.showToast("Photo updated.", "ok");
      } catch (err) {
        showError("avatar-error", errorMessage(err));
        if (MB.showToast) MB.showToast(errorMessage(err), "error");
        const fallback = ctx.profile && ctx.profile.avatar_url;
        if (fallback) paintPreview(fallback, $("profile-name").value);
        else {
          preview.className = "avatar-fallback avatar-xl";
          preview.innerHTML = escapeHtml(MB.initials($("profile-name").value || fallbackName));
        }
      } finally {
        preview.classList.remove("is-uploading");
        if (localUrl) URL.revokeObjectURL(localUrl);
      }
    });
    function collectProfileErrors() {
      const nameEl = $("profile-name");
      const errors = [];
      if (!nameEl || !nameEl.value.trim()) errors.push({ el: nameEl, message: "Enter a display name." });
      return errors;
    }
    const validateProfile = MB.bindFormValidation
      ? MB.bindFormValidation($("profile-form"), collectProfileErrors, { button: $("profile-save") })
      : () => true;
    $("profile-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      hideError("profile-error");
      if (!validateProfile(true)) return;
      const name = $("profile-name").value.trim();
      const currency = $("profile-currency").value;
      const phone = $("profile-phone").value.trim();
      const upi = $("profile-upi").value.trim();
      const { data, error } = await MB.client().rpc("update_my_profile", {
        p_patch: { display_name: name, currency, phone, upi_id: upi },
      });
      if (error) return showError("profile-error", errorMessage(error));
      MB.setCurrency(currency);
      const next = data || { display_name: name, currency, phone, upi_id: upi, avatar_url: ctx.profile.avatar_url };
      ctx.profile = Object.assign(ctx.profile || {}, next);
      if (MB.patchProfile) MB.patchProfile(next);
      $("profile-ok").hidden = false;
      $("profile-ok").textContent = "Saved.";
      if ($("profile-display-name")) $("profile-display-name").textContent = name;
      MB.paintHeaderAvatar(ctx.profile);
    });
    MB.bindPasswordRules({ passwordId: "new-password", confirmId: "new-password-confirm", hintId: "pw-hint", matchId: "pw-match", min: 8 });
    $("password-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      hideError("pw-error");
      $("pw-ok").hidden = true;
      const password = $("new-password").value;
      const confirm = $("new-password-confirm").value;
      if (password.length < 8) return showError("pw-error", "Password must be at least 8 characters.");
      if (password !== confirm) return showError("pw-error", "Passwords do not match.");
      const { error } = await MB.client().auth.updateUser({ password });
      if (error) return showError("pw-error", errorMessage(error));
      $("pw-ok").hidden = false;
      $("pw-ok").textContent = "Password updated.";
      $("password-form").reset();
    });
    // Delete my account and data: red confirm dialog that needs "DELETE" typed.
    function openDeleteDialog() {
      const owned = (ctx.rooms || []).filter((r) => r && r.role === "owner");
      const ownedNames = owned.map((r) => r.name).filter(Boolean);
      const ownerNote = owned.length
        ? '<p class="del-warn"><strong>You own ' + (ownedNames.length ? ownedNames.map(escapeHtml).join(", ") : "a room") + '.</strong> Deleting your account also deletes ' + (owned.length > 1 ? "those rooms" : "that room") + ' and everything in ' + (owned.length > 1 ? "them" : "it") + ', for every member.</p>'
        : "";
      const dlg = document.createElement("dialog");
      dlg.className = "modal del-dialog";
      dlg.setAttribute("aria-labelledby", "del-title");
      dlg.innerHTML = '<form method="dialog" id="del-form" novalidate>' +
        '<h2 class="del-title" id="del-title">Delete my account and data</h2>' +
        '<p class="del-lead">This cannot be undone.</p>' +
        '<ul class="del-list">' +
        '<li>Your login, profile, photo, personal budget and notifications are deleted.</li>' +
        '<li>Expenses you added or paid for, and payments you recorded or took part in, are deleted from the room. Room balances for everyone else change.</li>' +
        '<li>Your share of other people\u2019s expenses is removed from them.</li>' +
        '<li>Past history entries stay in the room, without your name.</li>' +
        '</ul>' + ownerNote +
        '<label class="field del-field"><span>Type DELETE to confirm</span><input type="text" id="del-input" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="DELETE" /></label>' +
        '<p class="form-error" id="del-error" hidden></p>' +
        '<div class="modal-actions"><button type="button" class="secondary-btn" id="del-cancel">Cancel</button>' +
        '<button type="submit" class="danger-solid" id="del-go" disabled>Delete everything</button></div></form>';
      document.body.appendChild(dlg);
      const input = dlg.querySelector("#del-input");
      const go = dlg.querySelector("#del-go");
      const errEl = dlg.querySelector("#del-error");
      const cancel = dlg.querySelector("#del-cancel");
      const close = () => { try { dlg.close(); } catch (e) { /* ignore */ } dlg.remove(); };
      input.addEventListener("input", () => { go.disabled = input.value.trim() !== "DELETE"; });
      cancel.addEventListener("click", close);
      dlg.addEventListener("cancel", () => { dlg.remove(); });
      dlg.querySelector("#del-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        if (input.value.trim() !== "DELETE") return;
        go.disabled = true; cancel.disabled = true; input.disabled = true;
        go.textContent = "Deleting…";
        errEl.hidden = true;
        try {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error("You need to be online to delete your account.");
          const cl = MB.client();
          // Remove profile photos through the Storage API first (the database cannot delete storage files directly).
          const uidNow = ctx.uid || (ctx.session && ctx.session.user && ctx.session.user.id);
          if (uidNow) {
            const { data: files, error: listErr } = await cl.storage.from("avatars").list(uidNow, { limit: 100 });
            if (listErr) throw listErr;
            const paths = (files || []).map((f) => uidNow + "/" + f.name);
            if (paths.length) {
              const { error: rmErr } = await cl.storage.from("avatars").remove(paths);
              if (rmErr) throw rmErr;
            }
          }
          const { error } = await cl.rpc("delete_my_account");
          if (error) throw error;
          if (MB.clearCachedState) MB.clearCachedState();
          try { await cl.auth.signOut(); } catch (e2) { /* the account is already gone */ }
          location.replace("login.html");
        } catch (err) {
          errEl.textContent = errorMessage(err) || "Could not delete your account. Please try again.";
          errEl.hidden = false;
          cancel.disabled = false; input.disabled = false; go.textContent = "Delete everything";
          go.disabled = input.value.trim() !== "DELETE";
        }
      });
      if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", "");
      try { input.focus(); } catch (e) { /* ignore */ }
    }
    $("delete-account")?.addEventListener("click", openDeleteDialog);
    if (location.hash === "#delete-account") {
      setTimeout(() => { try { $("delete-account").scrollIntoView({ block: "center" }); } catch (e) { /* ignore */ } }, 300);
    }

    $("logout")?.addEventListener("click", async () => {
      const out = await MB.client().auth.signOut();
      if (out && out.error && out.error.code === "CANCELLED") return;
      if (MB.clearCachedState) MB.clearCachedState();
      location.replace("login.html");
    });
  }

  (MB.runPage ? MB.runPage(main) : main().catch((err) => { console.error(err); MB.showPageError(MB.errorMessage(err)); }));
})();
