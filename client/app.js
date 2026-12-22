// Client web pur : identique dans le navigateur (PWA) et dans la coque Tauri.
const $ = (id) => document.getElementById(id);
const state = {
  base: "", token: "", username: "", userId: null,
  guilds: [], guildId: null, channelId: null, unread: new Set(),
  view: "home", tab: "online",
};
let ws = null;
let lastAuthor = null;
let modalHandler = null;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---------- Thèmes et animations ----------
// Les couleurs et effets de chaque thème sont définis dans style.css (data-theme sur <html>).
const THEMES = [
  { id: "classic", name: "Classique", desc: "Couleurs plates, comme Discord.", sw: ["#1e1f22", "#2b2d31", "#313338", "#5865f2"] },
  { id: "arcane", name: "Arcane", desc: "Dégradés sobres et contours fins.", sw: ["#181926", "#222436", "#292b3f", "#5865f2"] },
  { id: "lueur", name: "Lueur", desc: "Vert spectral et lueur intérieure.", sw: ["#061010", "#0a1817", "#0c1d1b", "#1dc896"] },
  { id: "aero", name: "Aero", desc: "Verre et reflets, façon Windows Vista / 7.", sw: ["#78b0e4", "#d6eafa", "#eef7fe", "#26b26e"] },
];
const fx = { theme: "arcane", animations: true };
try {
  const saved = JSON.parse(localStorage.getItem("fx") || "{}");
  if (THEMES.some((t) => t.id === saved.theme)) fx.theme = saved.theme;
  if (typeof saved.animations === "boolean") fx.animations = saved.animations;
} catch { /* valeurs par défaut */ }
if (localStorage.getItem("fx") === null && matchMedia("(prefers-reduced-motion: reduce)").matches) fx.animations = false;

function applyFx(save = true) {
  const root = document.documentElement;
  root.dataset.theme = fx.theme;
  root.dataset.animations = fx.animations ? "on" : "off";
  if (save) { try { localStorage.setItem("fx", JSON.stringify(fx)); } catch { /* stockage indisponible */ } }
  $("fx-animations").checked = fx.animations;
  renderThemeCards();
  renderCtx();
}
function setTheme(id) { fx.theme = id; applyFx(); }
function toggleAnim() { fx.animations = !fx.animations; applyFx(); }

function renderThemeCards() {
  const grid = $("theme-grid");
  grid.replaceChildren();
  for (const t of THEMES) {
    const on = t.id === fx.theme;
    const card = el("button", "rounded-lg p-2 text-left transition-colors " + (on ? "bg-hov ring-2 ring-accent" : "bg-hov2 hover:bg-hov"));
    card.type = "button";
    const preview = el("div", "mb-2 flex h-12 overflow-hidden rounded");
    [["w-3", t.sw[0]], ["w-8", t.sw[1]], ["flex-1", t.sw[2]], ["w-4", t.sw[3]]].forEach(([w, c]) => {
      const part = el("div", w);
      part.style.background = c;
      preview.append(part);
    });
    const head = el("div", "flex items-center justify-between text-sm font-medium text-hi");
    head.append(el("span", "", t.name));
    if (on) head.append(el("i", "ph ph-check"));
    card.append(preview, head, el("p", "text-xs text-muted", t.desc));
    card.onclick = () => setTheme(t.id);
    grid.append(card);
  }
}

function ctxItem(label, checked, onClick) {
  const b = el("button", "flex w-full items-center justify-between rounded px-2 py-1.5 text-left transition-colors hover:bg-accent hover:text-on");
  b.append(el("span", "", label), el("i", "ph ph-check w-4 text-center" + (checked ? "" : " invisible")));
  b.onclick = onClick;
  return b;
}
function renderCtx() {
  const settings = el("button", "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors hover:bg-accent hover:text-on");
  settings.append(el("i", "ph ph-palette"), el("span", "", "Paramètres d'apparence"));
  settings.onclick = () => $("settings").showModal();
  $("ctx").replaceChildren(
    ctxItem("Animations", fx.animations, toggleAnim),
    el("div", "my-1 h-px bg-hov"),
    el("p", "px-2 pb-1 pt-1 text-xs font-semibold text-muted", "Thème"),
    ...THEMES.map((t) => ctxItem(t.name, t.id === fx.theme, () => setTheme(t.id))),
    el("div", "my-1 h-px bg-hov"),
    settings,
  );
}

function animateIn(node) {
  node.classList.remove("fx-enter");
  void node.offsetWidth; // relance l'animation
  node.classList.add("fx-enter");
}

// En navigateur servi par le serveur, on utilise l'origine courante.
// Dans Tauri (origine locale), l'utilisateur saisit l'adresse du serveur.
const isTauri = !location.protocol.startsWith("http") || location.hostname === "tauri.localhost";
function serverBase() {
  const typed = $("server").value.trim();
  if (typed) return typed.replace(/\/$/, "");
  return isTauri ? "" : location.origin;
}
$("server").value = localStorage.getItem("server") || (isTauri ? "" : location.origin);

function jwtSub(token) {
  try {
    const p = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(p)).sub;
  } catch { return null; }
}

// ---------- API ----------
async function api(path, method = "GET", body) {
  const res = await fetch(`${state.base}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { logout(); throw new Error("401"); }
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

// ---------- Connexion ----------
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

async function start(base, token, username) {
  Object.assign(state, { base, token, username, userId: jwtSub(token), guilds: [], guildId: null, channelId: null });
  state.unread.clear();
  connectWs();
  try {
    state.guilds = await api("/guilds");
  } catch (e) {
    if (e.message !== "401") { disconnect(); showAuth(); $("auth-error").textContent = "Serveur injoignable."; }
    return;
  }
  $("auth").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("me-name").textContent = username;
  $("me-avatar").textContent = username.slice(0, 1).toUpperCase();
  renderGuilds();
  if (state.guilds.length) selectGuild(state.guilds[0].id);
  else showHome();
}

function disconnect() {
  const old = ws;
  ws = null;
  if (old) old.close();
  state.token = "";
}
function showAuth() {
  $("app").classList.add("hidden");
  $("auth").classList.remove("hidden");
}
function logout() {
  disconnect();
  localStorage.removeItem("token");
  showAuth();
}

// ---------- Temps réel ----------
function connectWs(isRetry = false) {
  const sock = new WebSocket(`${state.base.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(state.token)}`);
  ws = sock;
  sock.onopen = () => { if (isRetry && state.channelId) selectChannel(state.channelId); }; // rattrape les messages manqués
  sock.onmessage = (e) => onEvent(JSON.parse(e.data));
  sock.onclose = () => {
    if (ws === sock && state.token) setTimeout(() => { if (ws === sock && state.token) connectWs(true); }, 3000);
  };
}

function onEvent(ev) {
  if (ev.type === "message") {
    if (ev.channel_id === state.channelId) addMessage(ev, true);
    else { state.unread.add(ev.channel_id); renderChannels(); }
  } else if (ev.type === "channel_created") {
    const g = state.guilds.find((x) => x.id === ev.guild_id);
    if (g && !g.channels.some((c) => c.id === ev.channel.id)) g.channels.push(ev.channel);
    if (ev.guild_id === state.guildId) renderChannels();
  }
}

// ---------- Vues : accueil (messages privés) / serveur ----------
const currentGuild = () => state.guilds.find((g) => g.id === state.guildId);
const initials = (name) => [...name.trim()].slice(0, 2).join("").toUpperCase();

function setView(v) {
  const changed = state.view !== v;
  state.view = v;
  $("app").dataset.view = v;
  renderGuilds();
  renderHome();
  if (changed) animateIn(v === "home" ? $("pane-home") : $("pane-guild"));
}

function showHome() {
  setView("home");
  renderFriends();
}

function renderHome() {
  const active = state.view === "home";
  const b = $("btn-home");
  b.className = "h-12 w-12 shrink-0 flex items-center justify-center transition-all active:scale-95 " +
    (active ? "rounded-xl bg-accent text-on" : "rounded-3xl bg-chat text-text hover:rounded-xl hover:bg-accent hover:text-on");
  b.dataset.active = String(active);
  $("home-pill").className = "absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-hi transition-all " +
    (active ? "h-10" : "h-0 group-hover:h-5");
}

const TABS = {
  online: ["Personne n'est en ligne pour l'instant.", "Tes amis connectés apparaîtront ici."],
  all: ["Tu n'as pas encore d'amis.", "Le système d'amis arrive à la prochaine étape."],
  pending: ["Aucune demande d'ami en attente.", "Les demandes envoyées et reçues apparaîtront ici."],
  blocked: ["Tu n'as bloqué personne.", ""],
  add: ["Ajouter un ami", "Tu pourras bientôt ajouter des amis avec leur nom d'utilisateur."],
};

function renderFriends() {
  document.querySelectorAll("#friend-tabs [data-tab]").forEach((b) => {
    const on = b.dataset.tab === state.tab;
    if (b.dataset.tab === "add") {
      b.className = "rounded px-2 py-0.5 text-sm font-medium transition-colors " +
        (on ? "text-ok" : "bg-ok text-on hover:brightness-110");
    } else {
      b.className = "rounded px-2 py-0.5 text-sm transition-colors " +
        (on ? "bg-hov text-hi" : "text-muted hover:bg-hov2 hover:text-text");
    }
  });
  const [title, text] = TABS[state.tab];
  $("friends-title").textContent = title;
  $("friends-text").textContent = text;
}

// ---------- Rendu : serveurs et salons ----------
function renderGuilds() {
  const nav = $("guild-list");
  nav.replaceChildren();
  for (const g of state.guilds) {
    const active = state.view === "guild" && g.id === state.guildId;
    const wrap = el("div", "group relative flex w-full justify-center");
    const pill = el("span", "absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-hi transition-all " +
      (active ? "h-10" : "h-0 group-hover:h-5"));
    const b = el("button", "h-12 w-12 shrink-0 flex items-center justify-center font-medium transition-all active:scale-95 " +
      (active ? "rounded-xl bg-accent text-on" : "rounded-3xl bg-chat text-text hover:rounded-xl hover:bg-accent hover:text-on"), initials(g.name));
    b.title = g.name;
    b.onclick = () => selectGuild(g.id);
    wrap.append(pill, b);
    nav.append(wrap);
  }
}

function renderChannels() {
  const g = currentGuild();
  $("guild-name").textContent = g ? g.name : "Arcane";
  $("btn-invite").classList.toggle("hidden", !g);
  $("btn-add-channel").classList.toggle("hidden", !(g && g.owner_id === state.userId));
  const list = $("channel-list");
  list.replaceChildren();
  if (!g) {
    $("channel-hash").classList.add("hidden");
    $("channel-title").textContent = "";
    $("input").disabled = true;
    $("input").placeholder = "Sélectionne un salon";
    $("messages").replaceChildren(el("p", "px-4 text-muted", "Crée un serveur ou rejoins-en un avec un code d'invitation (bouton + à gauche)."));
    return;
  }
  for (const c of g.channels) {
    const active = c.id === state.channelId;
    const unread = state.unread.has(c.id);
    const b = el("button", "flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left transition-colors " +
      (active ? "bg-hov text-hi" : unread ? "font-semibold text-hi hover:bg-hov2" : "text-muted hover:bg-hov2 hover:text-text"));
    b.append(el("i", "ph ph-hash shrink-0 text-lg"), el("span", "truncate", c.name));
    b.onclick = () => selectChannel(c.id);
    list.append(b);
  }
}

function selectGuild(id) {
  state.guildId = id;
  state.channelId = null;
  setView("guild");
  const g = currentGuild();
  if (g && g.channels.length) selectChannel(g.channels[0].id);
  else renderChannels();
}

async function selectChannel(id) {
  state.channelId = id;
  state.unread.delete(id);
  const g = currentGuild();
  const c = g && g.channels.find((x) => x.id === id);
  renderChannels();
  if (!c) return;
  $("channel-hash").classList.remove("hidden");
  $("channel-title").textContent = c.name;
  $("input").disabled = false;
  $("input").placeholder = `Envoyer un message dans #${c.name}`;
  const box = $("messages");
  box.replaceChildren();
  lastAuthor = null;
  try {
    const msgs = await api(`/channels/${id}/messages`);
    if (state.channelId !== id) return; // l'utilisateur a changé de salon entre-temps
    msgs.forEach((m) => addMessage(m, false));
    box.scrollTop = box.scrollHeight;
    animateIn(box);
  } catch { /* erreur déjà gérée (401) ou réseau */ }
}

function addMessage({ author, content, ts }, live = false) {
  const box = $("messages");
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 80;
  const grouped = author === lastAuthor;
  const row = el("div", (live ? "fx-message " : "") + "flex gap-4 px-4 transition-colors hover:bg-hov2 " + (grouped ? "py-0.5" : "mt-4 py-0.5"));

  const left = el("div", "w-10 shrink-0");
  if (!grouped) {
    left.className += " h-10 rounded-full bg-accent text-on flex items-center justify-center font-medium";
    left.textContent = author.slice(0, 1).toUpperCase();
  }

  const body = el("div", "min-w-0");
  if (!grouped) {
    const head = el("div");
    head.append(
      el("span", "font-medium text-hi mr-2", author),
      el("span", "text-xs text-muted", new Date(ts * 1000).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })),
    );
    body.append(head);
  }
  body.append(el("p", "whitespace-pre-wrap break-words", content)); // textContent : pas d'injection HTML

  row.append(left, body);
  box.append(row);
  lastAuthor = author;
  if (stick) box.scrollTop = box.scrollHeight;
}

// ---------- Boîte de dialogue générique ----------
function ask({ title, text = "", placeholder = "", value = "", ok = "OK", input = true, readOnly = false, alt = null, onSubmit }) {
  $("modal-title").textContent = title;
  $("modal-text").textContent = text;
  const inp = $("modal-input");
  inp.classList.toggle("hidden", !input);
  inp.placeholder = placeholder;
  inp.value = value;
  inp.readOnly = readOnly;
  $("modal-error").textContent = "";
  $("modal-ok").textContent = ok;
  const altBtn = $("modal-alt");
  altBtn.classList.toggle("hidden", !alt);
  if (alt) {
    altBtn.textContent = alt.label;
    altBtn.onclick = () => { $("modal").close(); alt.run(); };
  }
  modalHandler = onSubmit;
  $("modal").showModal();
  if (input) inp.focus();
  if (readOnly) inp.select();
}
$("modal-cancel").addEventListener("click", () => $("modal").close());
$("modal-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!modalHandler) return;
  const err = await modalHandler($("modal-input").value.trim());
  if (err) $("modal-error").textContent = err;
  else $("modal").close();
});

function comingSoon(title) {
  ask({
    title,
    text: "Cette fonction arrive avec les messages privés et le système d'amis, à la prochaine étape.",
    input: false,
    onSubmit: async () => null,
  });
}

function addGuildToState(g) {
  const i = state.guilds.findIndex((x) => x.id === g.id);
  if (i >= 0) state.guilds[i] = g; else state.guilds.push(g);
  selectGuild(g.id);
}

function openCreateGuild() {
  ask({
    title: "Créer un serveur",
    text: "Donne un nom à ton serveur. Un salon #général sera créé automatiquement.",
    placeholder: "Nom du serveur",
    ok: "Créer",
    alt: { label: "Rejoindre avec un code", run: openJoinGuild },
    onSubmit: async (name) => {
      if (!name) return "Le nom est obligatoire.";
      try { addGuildToState(await api("/guilds", "POST", { name })); return null; }
      catch { return "Impossible de créer le serveur."; }
    },
  });
}

function openJoinGuild() {
  ask({
    title: "Rejoindre un serveur",
    text: "Saisis le code d'invitation que tu as reçu.",
    placeholder: "ex. k7m2x9pq",
    ok: "Rejoindre",
    alt: { label: "Créer un serveur", run: openCreateGuild },
    onSubmit: async (code) => {
      if (!code) return "Saisis un code.";
      try { addGuildToState(await api(`/invites/${encodeURIComponent(code)}/join`, "POST")); return null; }
      catch { return "Code d'invitation invalide."; }
    },
  });
}

function openCreateChannel() {
  const g = currentGuild();
  if (!g) return;
  ask({
    title: "Créer un salon textuel",
    placeholder: "nouveau-salon",
    ok: "Créer",
    onSubmit: async (name) => {
      if (!name) return "Le nom est obligatoire.";
      try {
        const c = await api(`/guilds/${g.id}/channels`, "POST", { name });
        if (!g.channels.some((x) => x.id === c.id)) g.channels.push(c);
        selectChannel(c.id);
        return null;
      } catch { return "Impossible de créer le salon."; }
    },
  });
}

async function openInvite() {
  const g = currentGuild();
  if (!g) return;
  try {
    const { code } = await api(`/guilds/${g.id}/invites`, "POST");
    ask({
      title: `Inviter des amis sur ${g.name}`,
      text: "Partage ce code : il se saisit via le bouton + puis « Rejoindre avec un code ».",
      value: code,
      readOnly: true,
      ok: "Copier",
      onSubmit: async () => { try { await navigator.clipboard.writeText(code); } catch { /* ignoré */ } return null; },
    });
  } catch { /* 401 géré dans api() */ }
}

// ---------- Menu contextuel du bouton Arcane + paramètres ----------
function closeCtx() { $("ctx").classList.add("hidden"); }
function openCtx(x, y) {
  const m = $("ctx");
  renderCtx();
  m.classList.remove("hidden");
  m.style.left = Math.max(8, Math.min(x, innerWidth - m.offsetWidth - 8)) + "px";
  m.style.top = Math.max(8, Math.min(y, innerHeight - m.offsetHeight - 8)) + "px";
}

$("btn-home").addEventListener("contextmenu", (e) => { e.preventDefault(); openCtx(e.clientX, e.clientY); });
document.addEventListener("contextmenu", (e) => { if (!e.target.closest("#btn-home")) closeCtx(); });
document.addEventListener("click", closeCtx);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeCtx(); });
window.addEventListener("blur", closeCtx);
window.addEventListener("resize", closeCtx);

$("btn-settings").addEventListener("click", () => $("settings").showModal());
$("settings-close").addEventListener("click", () => $("settings").close());
$("settings-x").addEventListener("click", () => $("settings").close());
$("fx-animations").addEventListener("change", (e) => { fx.animations = e.target.checked; applyFx(); });
$("btn-logout").addEventListener("click", () => { $("settings").close(); logout(); });

// ---------- Événements d'interface ----------
$("auth-form").addEventListener("submit", (e) => { e.preventDefault(); auth("login"); });
$("btn-register").addEventListener("click", () => auth("register"));
$("btn-home").addEventListener("click", showHome);
$("btn-add-guild").addEventListener("click", openCreateGuild);
$("btn-add-channel").addEventListener("click", openCreateChannel);
$("btn-invite").addEventListener("click", openInvite);
$("btn-find").addEventListener("click", () => comingSoon("Trouver ou commencer une conversation"));
$("btn-new-dm").addEventListener("click", () => comingSoon("Créer un message privé"));
$("nav-friends").addEventListener("click", () => { state.tab = "online"; renderFriends(); });
$("friend-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tab]");
  if (!b) return;
  state.tab = b.dataset.tab;
  renderFriends();
});
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("input").value.trim();
  if (!v || !state.channelId || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ channel_id: state.channelId, content: v }));
  $("input").value = "";
});

// ---------- Démarrage ----------
applyFx(false);
renderHome();
renderFriends();
// Reconnexion automatique si un jeton est déjà stocké
const t = localStorage.getItem("token"), u = localStorage.getItem("username"), s = localStorage.getItem("server");
if (t && u && s) start(s, t, u);
