"use strict";

(async () => {
  const loader = document.currentScript;
  const {build, gate, entry} = loader.dataset;
  const scope = new URL("./", loader.src);
  const storageKey = "wirelog.session:" + scope.pathname + ":" + gate;
  const pendingKey = storageKey + ":oauth";
  const workerURL = new URL("wirelog-worker.js?access=github", scope).href;
  const form = document.getElementById("unlock");
  const button = form.querySelector("button");
  const error = document.getElementById("error");
  const restoring = document.getElementById("restoring");
  const retry = document.getElementById("retry-connection");
  const lifetime = new AbortController();
  const embedded = window.parent !== window;
  let session;
  let credential = "";

  // Discard the previous website-password session when upgrading an existing tab.
  try { sessionStorage.removeItem("wirelog.unlock:" + scope.pathname); } catch { /* Storage is optional. */ }
  if (!embedded && entry === "candles/index.html") {
    location.replace(new URL("./#candles" + location.search, scope).href);
    return;
  }

  function showError(reason) {
    error.textContent = reason;
    error.hidden = false;
  }
  function savedSession() {
    try { return sessionStorage.getItem(storageKey) || ""; } catch { return ""; }
  }
  function saveSession(ticket) {
    try {
      if (ticket) sessionStorage.setItem(storageKey, ticket);
      else sessionStorage.removeItem(storageKey);
    } catch { /* The current connection still works when tab storage is unavailable. */ }
  }
  function forget() {
    session = undefined;
    credential = "";
  }
  function disconnect() {
    saveSession("");
    forget();
    lifetime.abort();
    document.documentElement.hidden = true;
    location.reload();
  }
  window.addEventListener("pagehide", event => {
    forget();
    lifetime.abort();
    if (event.persisted) document.documentElement.hidden = true;
  });
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });

  async function activate(key, token = "", ticket = "") {
    const response = await fetch(new URL("locked/" + build + "/" + entry + ".bin", scope), {
      credentials: "omit", redirect: "error", signal: lifetime.signal,
    });
    if (!response.ok) throw new Error("The site was updated. Refresh this page and try again.");
    const encrypted = new Uint8Array(await response.arrayBuffer());
    const file = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: encrypted.subarray(0, 12), additionalData: new TextEncoder().encode(entry),
    }, key, encrypted.subarray(12));
    if (lifetime.signal.aborted) return;
    session = {build, key};
    credential = token;
    if (!embedded) {
      saveSession(ticket);
      window.wirelogAccess = Object.freeze({credential: () => credential, disconnect});
    }
    // The original document uses deferred classic scripts and ES modules. Attach the
    // complete DOM before running them, in source order, at their original URLs.
    const unlocked = new DOMParser().parseFromString(new TextDecoder().decode(file), "text/html");
    const scripts = [...unlocked.querySelectorAll("script")];
    scripts.forEach(script => script.remove());
    document.documentElement.replaceWith(document.adoptNode(unlocked.documentElement));
    try {
      for (const original of scripts) {
        const script = document.createElement("script");
        for (const {name, value} of original.attributes) script.setAttribute(name, value);
        script.textContent = original.textContent;
        const loaded = script.src ? new Promise((resolve, reject) => {
          script.onload = resolve;
          script.onerror = () => reject(new Error("The panel could not load."));
        }) : Promise.resolve();
        document.head.append(script);
        await loaded;
      }
    } catch {
      if (lifetime.signal.aborted) return;
      forget();
      const notice = document.createElement("p");
      notice.setAttribute("role", "alert");
      notice.textContent = "Wirelog could not finish loading. Refresh the page to try again.";
      document.body.replaceChildren(notice);
    }
  }

  function allowedParent() {
    if (!embedded || entry !== "candles/index.html") return false;
    try {
      const parent = window.parent;
      return parent === window.top && parent.location.origin === scope.origin &&
        [scope.pathname, scope.pathname + "index.html"].includes(parent.location.pathname) &&
        parent.document.querySelector("iframe.candle-viewer")?.contentWindow === window;
    } catch { return false; }
  }
  if (embedded) {
    form.hidden = true;
    if (!allowedParent()) {
      showError("Open Wirelog in its own tab to connect.");
      return;
    }
  } else {
    window.addEventListener("message", event => {
      if (event.origin !== scope.origin || event.data !== "wirelog-candle-session" || !event.ports[0]) return;
      const frame = document.querySelector("iframe.candle-viewer");
      if (!frame || event.source !== frame.contentWindow) return;
      try {
        const path = event.source.location.pathname;
        if (path !== scope.pathname + "candles/" && path !== scope.pathname + "candles/index.html") return;
      } catch { return; }
      event.ports[0].postMessage(session || null);
    });
  }
  if (!navigator.serviceWorker || !globalThis.crypto?.subtle) {
    showError("Open Wirelog in a browser that supports secure connections and service workers.");
    return;
  }
  navigator.serviceWorker.addEventListener("message", event => {
    if (event.source?.scriptURL !== workerURL || event.data !== "wirelog-github-session" || !event.ports[0]) return;
    event.ports[0].postMessage(session || null);
  });
  try {
    await navigator.serviceWorker.register(workerURL, {scope: scope.href, updateViaCache: "none"});
    await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller?.scriptURL !== workerURL) {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          navigator.serviceWorker.removeEventListener("controllerchange", check);
          reject(new Error("The browser could not open the protected site."));
        }, 12000);
        function check() {
          if (navigator.serviceWorker.controller?.scriptURL !== workerURL) return;
          clearTimeout(timeout);
          navigator.serviceWorker.removeEventListener("controllerchange", check);
          resolve();
        }
        navigator.serviceWorker.addEventListener("controllerchange", check);
        check();
      });
    }
  } catch {
    showError("The browser could not start the protected site. Allow service workers and refresh this page.");
    return;
  }

  if (embedded) {
    const channel = new MessageChannel();
    try {
      const shared = await new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), 5000);
        channel.port1.onmessage = event => { clearTimeout(timer); resolve(event.data); };
        window.parent.postMessage("wirelog-candle-session", scope.origin, [channel.port2]);
      });
      if (shared?.build !== build || !shared.key) throw new Error("Reconnect from the main Wirelog tab.");
      await activate(shared.key);
    } catch {
      showError("Refresh the main Wirelog tab and reconnect to open the candle viewer.");
    } finally {
      channel.port1.close();
    }
    return;
  }
  async function connect(attempt) {
    button.disabled = true;
    form.hidden = true;
    restoring.hidden = false;
    retry.hidden = true;
    error.hidden = true;
    try {
      const response = await fetch(gate + "/unlock", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({build, ...attempt}), credentials: "omit", referrerPolicy: "no-referrer",
        redirect: "error", cache: "no-store", signal: lifetime.signal,
      });
      if (response.status === 401 || response.status === 403) {
        saveSession("");
        throw new Error(response.status === 401 ? "Your sign-in expired. Sign in with GitHub again."
          : "This GitHub account needs collaborator access to the Wirelog repository.");
      }
      if (response.status === 429) throw new Error("Too many requests. Please try again later.");
      if (!response.ok) throw new Error("GitHub connection is unavailable. Please try again.");
      const {key: encoded, session: ticket, token} = await response.json();
      if (typeof encoded !== "string" || !/^[\w-]{43}$/.test(encoded) || typeof token !== "string" || !token ||
          typeof ticket !== "string" || !ticket) throw new Error("Could not restore the Wirelog session.");
      const bytes = Uint8Array.from(atob(encoded.replace(/-/g, "+").replace(/_/g, "/") + "="), c => c.charCodeAt(0));
      const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
      await activate(key, token, ticket);
    } catch (reason) {
      forget();
      if (!lifetime.signal.aborted) {
        showError(reason instanceof TypeError ? "Unable to reach the GitHub connection service. Please try again." : reason.message);
        retry.hidden = !savedSession();
        form.hidden = false;
      }
    } finally {
      restoring.hidden = true;
      button.disabled = false;
    }
  }
  function base64url(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    try {
      const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
      const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
      const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
      sessionStorage.setItem(pendingKey, JSON.stringify({state, verifier, hash: location.hash, created: Date.now()}));
      const url = new URL("/login", gate);
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", challenge);
      location.assign(url.href);
    } catch {
      button.disabled = false;
      showError("Allow this site to use tab storage, then try signing in again.");
    }
  });
  retry.addEventListener("click", () => {
    if (!button.disabled && savedSession()) return connect({session: savedSession()});
  });
  const url = new URL(location.href);
  if (url.searchParams.has("code") || url.searchParams.has("state") || url.searchParams.has("error")) {
    const state = url.searchParams.get("state"), code = url.searchParams.get("code");
    const denied = url.searchParams.has("error");
    let pending;
    try {
      pending = JSON.parse(sessionStorage.getItem(pendingKey));
      sessionStorage.removeItem(pendingKey);
    } catch { /* Missing state requires a fresh sign-in. */ }
    const matches = pending && typeof state === "string" && state === pending.state &&
      /^[\w-]{43}$/.test(pending.verifier) && Date.now() >= pending.created && Date.now() - pending.created < 600_000;
    // Drop the single-use authorization code from the address bar and preserve deep links.
    const returnHash = matches && typeof pending.hash === "string" && pending.hash.startsWith("#") ? pending.hash : "";
    history.replaceState(null, "", scope.pathname + returnHash);
    if (matches && !denied && code) return connect({code, verifier: pending.verifier});
    showError(denied ? "GitHub sign-in was cancelled." : "This sign-in request expired or belongs to a different tab. Sign in again.");
  } else {
    const saved = savedSession();
    if (saved) return connect({session: saved});
  }
  form.hidden = false;
  button.disabled = false;
})();
