(() => {
  const { bootAuthPage, client, showError, hideError, errorMessage, showToast, $, safeNextPath, originUrl } = window.MB;
  const nextPath = safeNextPath(new URLSearchParams(location.search).get("next"));
  const switchLink = document.getElementById("auth-switch-link");
  if (switchLink && nextPath && nextPath !== "dashboard.html") {
    switchLink.href = "signup.html?next=" + encodeURIComponent(nextPath);
  }
  document.getElementById("login-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    hideError("auth-error");
    const email = $("auth-email").value.trim();
    const password = $("auth-password").value;
    const btn = $("auth-submit");
    btn.disabled = true;
    try {
      const { error } = await client().auth.signInWithPassword({ email, password });
      if (error) throw error;
      location.replace(nextPath);
    } catch (err) {
      showError("auth-error", errorMessage(err));
    } finally {
      btn.disabled = false;
    }
  });
  const forgotBtn = $("forgot-btn");
  const forgotForm = $("forgot-form");
  const loginForm = document.getElementById("login-form");
  if (forgotBtn && forgotForm) {
    const forgotErrId = $("forgot-error") ? "forgot-error" : "auth-error";
    const okEl = () => $("forgot-ok") || $("auth-ok");
    const emailOk = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    forgotBtn.addEventListener("click", () => {
      loginForm.hidden = true;
      forgotForm.hidden = false;
      $("forgot-email").value = $("auth-email").value;
      hideError("auth-error");
      hideError("forgot-error");
    });
    $("forgot-cancel")?.addEventListener("click", () => {
      forgotForm.hidden = true;
      loginForm.hidden = false;
    });
    forgotForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      hideError("auth-error");
      hideError("forgot-error");
      const email = ($("forgot-email").value || $("auth-email").value || "").trim();
      if (!email) return showError(forgotErrId, "Enter the email on your account.");
      if (!emailOk(email)) return showError(forgotErrId, "Enter a valid email address.");
      const btn = $("forgot-submit");
      const previous = btn.textContent;
      if (btn._cool) { clearTimeout(btn._cool); btn._cool = null; }
      btn.disabled = true;
      btn.textContent = "Sending…";
      const ok = okEl();
      if (ok) { ok.hidden = true; ok.textContent = ""; }
      try {
        const { error } = await client().auth.resetPasswordForEmail(email, {
          redirectTo: originUrl("reset-password.html"),
        });
        if (error) throw error;
        const msg = "If an account exists for " + email + ", a reset link is on its way. Check your inbox and spam.";
        if (ok) {
          ok.hidden = false;
          ok.className = "form-ok";
          ok.textContent = msg;
        }
        showToast(msg, "ok");
        let left = 60;
        const tick = () => {
          if (left <= 0) {
            btn.disabled = false;
            btn.textContent = "Send reset link";
            btn._cool = null;
            return;
          }
          btn.disabled = true;
          btn.textContent = "Resend in " + left + "s";
          left -= 1;
          btn._cool = setTimeout(tick, 1000);
        };
        tick();
      } catch (err) {
        showError(forgotErrId, errorMessage(err));
        btn.disabled = false;
        btn.textContent = "Send reset link";
      }
    });
  }
  bootAuthPage();
  if (window.MB.bindInstall) window.MB.bindInstall({ control: document.getElementById("install-btn"), note: document.getElementById("install-note") });
})();
