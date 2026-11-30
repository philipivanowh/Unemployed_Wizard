// Login page (/login.html?next=<path>): a username and a password. A username nobody has yet
// makes a new account (see src/auth.ts). Afterwards the browser goes back to `next`.

(() => {
  const next = safeNext(new URLSearchParams(location.search).get("next"));
  const form = document.getElementById("login-form") as HTMLFormElement;
  const username = document.getElementById("username") as HTMLInputElement;
  const password = document.getElementById("password") as HTMLInputElement;
  const submit = document.getElementById("submit") as HTMLButtonElement;
  const formError = document.getElementById("form-error") as HTMLElement;
  const loggedInBox = document.getElementById("logged-in") as HTMLElement;

  function fieldError(name: "username" | "password", message: string): void {
    const input = name === "username" ? username : password;
    (document.getElementById(`${name}-error`) as HTMLElement).textContent = message;
    input.setAttribute("aria-invalid", message ? "true" : "false");
  }

  function clearErrors(): void {
    fieldError("username", "");
    fieldError("password", "");
    formError.hidden = true;
  }

  // Already logged in: offer to carry on, or to switch accounts.
  void (async () => {
    const res = await fetch("/api/auth/me", { cache: "no-store" }).catch(() => null);
    const me = res?.ok ? ((await res.json()) as { user: { username: string } | null }).user : null;
    if (!me) {
      username.focus();
      return;
    }
    (document.getElementById("current-user") as HTMLElement).textContent = me.username;
    loggedInBox.hidden = false;
    form.hidden = true;
    document.getElementById("continue")!.addEventListener("click", () => location.assign(next));
    document.getElementById("log-out")!.addEventListener("click", async (e) => {
      e.preventDefault();
      await logOut();
      loggedInBox.hidden = true;
      form.hidden = false;
      username.focus();
    });
  })();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearErrors();
    const name = username.value.trim();
    if (!/^[a-zA-Z0-9._-]{3,30}$/.test(name)) {
      fieldError("username", "Use 3–30 letters, numbers, dots, dashes or underscores.");
      username.focus();
      return;
    }
    if (password.value.length < 6) {
      fieldError("password", "Use at least 6 characters.");
      password.focus();
      return;
    }

    submit.disabled = true;
    submit.textContent = "Logging in…";
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: name, password: password.value }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        details?: { path?: string; message?: string }[];
      };
      if (res.ok) {
        location.assign(next);
        return;
      }
      if (res.status === 401) {
        fieldError("password", "Wrong password for this username.");
        formError.textContent = "That username is taken. If it isn't yours, pick a different one.";
        formError.hidden = false;
        password.select();
        return;
      }
      for (const d of body.details ?? []) {
        if (d.path === "username" || d.path === "password") fieldError(d.path, d.message ?? "Invalid");
      }
      formError.textContent = body.error ?? `Something went wrong (HTTP ${res.status}). Please try again.`;
      formError.hidden = false;
    } catch {
      formError.textContent = "Couldn't reach the server. Check your connection and try again.";
      formError.hidden = false;
    } finally {
      submit.disabled = false;
      submit.textContent = "Log in";
    }
  });
})();
