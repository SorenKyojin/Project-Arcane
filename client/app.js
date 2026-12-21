// Client web pur : identique dans le navigateur (PWA) et dans la coque Tauri.
const $ = (id) => document.getElementById(id);
let ws = null;
let lastAuthor = null;

// En navigateur servi par le serveur, on utilise l'origine courante.
// Dans Tauri (origine locale), l'utilisateur saisit l'adresse du serveur.
const isTauri = !location.protocol.startsWith("http") || location.hostname === "tauri.localhost";
function serverBase() {
  const typed = $("server").value.trim();
  if (typed) return typed.replace(/\/$/, "");
  return isTauri ? "" : location.origin;
}

$("server").value = localStorage.getItem("server") || (isTauri ? "" : location.origin);

async function auth(path) {
  $("auth-error").textContent = "";
  const base = serverBase();
  if (!base) { $("auth-error").textContent = "Indique l'adresse du serveur."; return; }
  try {
    const res = await fetch(`${base}/api/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: $("username").value, password: $("password").value }),
    });
    if (!res.ok) {
      $("auth-error").textContent = { 401: "Identifiants incorrects.", 409: "Ce nom est déjà pris.", 400: "Nom ou mot de passe invalide (8 caractères minimum)." }[res.status] || "Erreur serveur.";
      return;
    }
    const { token, username } = await res.json();
    localStorage.setItem("server", base);
    localStorage.setItem("token", token);
    localStorage.setItem("username", username);
    start(base, token, username);
  } catch {
    $("auth-error").textContent = "Serveur injoignable.";
  }
}

function start(base, token, username) {
  $("auth").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("me-name").textContent = username;
  $("me-avatar").textContent = username.slice(0, 1).toUpperCase();
  $("messages").replaceChildren();
  lastAuthor = null;

  ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`);
  ws.onmessage = (e) => addMessage(JSON.parse(e.data));
  ws.onclose = (e) => {
    if (e.code === 1006 || e.code === 1008) logout(); // jeton refusé ou connexion perdue
  };
}

function addMessage({ author, content, ts }) {
  const box = $("messages");
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 80;
  const row = document.createElement("div");
  const grouped = author === lastAuthor;
  row.className = "flex gap-4 px-4 hover:bg-black/5 " + (grouped ? "py-0.5" : "mt-4 py-0.5");

  const left = document.createElement("div");
  left.className = "w-10 shrink-0";
  if (!grouped) {
    left.className += " h-10 rounded-full bg-accent flex items-center justify-center font-medium";
    left.textContent = author.slice(0, 1).toUpperCase();
  }

  const body = document.createElement("div");
  body.className = "min-w-0";
  if (!grouped) {
    const head = document.createElement("div");
    const name = document.createElement("span");
    name.className = "font-medium text-white mr-2";
    name.textContent = author;
    const time = document.createElement("span");
    time.className = "text-xs text-muted";
    time.textContent = new Date(ts * 1000).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
    head.append(name, time);
    body.append(head);
  }
  const text = document.createElement("p");
  text.className = "whitespace-pre-wrap break-words";
  text.textContent = content; // textContent : pas d'injection HTML
  body.append(text);

  row.append(left, body);
  box.append(row);
  lastAuthor = author;
  if (stick) box.scrollTop = box.scrollHeight;
}

function logout() {
  if (ws) ws.close();
  localStorage.removeItem("token");
  $("app").classList.add("hidden");
  $("auth").classList.remove("hidden");
}

$("auth-form").addEventListener("submit", (e) => { e.preventDefault(); auth("login"); });
$("btn-register").addEventListener("click", () => auth("register"));
$("btn-logout").addEventListener("click", logout);
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("input").value.trim();
  if (!v || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ content: v }));
  $("input").value = "";
});

// Reconnexion automatique si un jeton est déjà stocké
const t = localStorage.getItem("token"), u = localStorage.getItem("username"), s = localStorage.getItem("server");
if (t && u && s) start(s, t, u);
