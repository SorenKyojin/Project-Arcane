// Client web pur : identique dans le navigateur (PWA) et dans la coque Tauri.
const $ = (id) => document.getElementById(id);
const emptyFriends = () => ({ friends: [], incoming: [], outgoing: [], blocked: [] });
const state = {
  base: "", token: "", me: null, userId: null,
  guilds: [], guildId: null, channelId: null, unread: new Set(),
  view: "home",          // "home" (amis / messages privés) ou "guild"
  homeMode: "friends",   // "friends" ou "dm"
  dmId: null, tab: "online",
  friends: emptyFriends(), dms: [],
};
let ws = null;
let modalHandler = null;
let authMode = "login";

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

// ---------- Sons de notification ----------
const NOTIFY_SOUNDS = [
  { id: "notify1", label: "Notification 1", src: "res/notify1.mp3" },
  { id: "notify2", label: "Notification 2", src: "res/notify2.mp3" },
  { id: "notify3", label: "Notification 3", src: "res/notify3.mp3" },
  { id: "notify4", label: "Notification 4", src: "res/notify4.mp3" },
  { id: "notify5", label: "Notification 5", src: "res/notify5.mp3" },
];
const FRIENDSHIP_SOUND_SRC = "res/friendship.mp3";

const soundPrefs = { notifySound: "notify1", soundEnabled: true };
try {
  const savedSnd = JSON.parse(localStorage.getItem("arcane_sounds") || "{}");
  if (NOTIFY_SOUNDS.some((s) => s.id === savedSnd.notifySound)) soundPrefs.notifySound = savedSnd.notifySound;
  if (typeof savedSnd.soundEnabled === "boolean") soundPrefs.soundEnabled = savedSnd.soundEnabled;
} catch { /* valeurs par défaut */ }

const audioCache = new Map();
let lastSoundAt = 0;

function getAudio(src) {
  let audio = audioCache.get(src);
  if (!audio) {
    audio = new Audio(src);
    audio.preload = "auto";
    audioCache.set(src, audio);
  }
  return audio;
}

function playSound(src, { bypassMute = false, throttleMs = 400 } = {}) {
  if (!bypassMute && !soundPrefs.soundEnabled) return;
  const now = Date.now();
  if (throttleMs && now - lastSoundAt < throttleMs) return;
  lastSoundAt = now;
  try {
    const base = getAudio(src);
    const clip = base.cloneNode();
    clip.volume = 0.7;
    clip.play().catch(() => { /* bloqué tant qu'il n'y a pas eu d'interaction utilisateur */ });
  } catch { /* audio indisponible */ }
}

function playNotifySound() {
  const item = NOTIFY_SOUNDS.find((s) => s.id === soundPrefs.notifySound) || NOTIFY_SOUNDS[0];
  playSound(item.src);
}

function saveSoundPrefs() {
  try { localStorage.setItem("arcane_sounds", JSON.stringify(soundPrefs)); } catch { /* ignoré */ }
}

function renderSoundSettings() {
  const sel = $("notify-sound-select");
  if (!sel) return;
  sel.replaceChildren();
  for (const s of NOTIFY_SOUNDS) {
    const opt = el("option", "", s.label);
    opt.value = s.id;
    opt.selected = s.id === soundPrefs.notifySound;
    sel.append(opt);
  }
  const toggle = $("notify-sound-enabled");
  if (toggle) toggle.checked = soundPrefs.soundEnabled;
}

// ---------- Notifications du bureau (navigateur et Tauri) ----------
// Navigateur : API Notification (nécessite HTTPS ou localhost). Tauri : plugin notification (window.__TAURI__.notification).
// Une notification n'est affichée que si la fenêtre n'a pas le focus ; le son est géré à part (sons Arcane).
const tauriNotif = () => (window.__TAURI__ && window.__TAURI__.notification) || null;

const desktopPrefs = { enabled: true };
try {
  const savedDesk = JSON.parse(localStorage.getItem("arcane_desktop_notify") || "{}");
  if (typeof savedDesk.enabled === "boolean") desktopPrefs.enabled = savedDesk.enabled;
} catch { /* valeurs par défaut */ }
function saveDesktopPrefs() {
  try { localStorage.setItem("arcane_desktop_notify", JSON.stringify(desktopPrefs)); } catch { /* ignoré */ }
}

/** "granted" | "denied" | "default" | "insecure" | "unsupported" */
async function desktopPermission() {
  const t = tauriNotif();
  if (t) {
    try { return (await t.isPermissionGranted()) ? "granted" : "default"; } catch { return "unsupported"; }
  }
  if (!("Notification" in window)) return "unsupported";
  if (!window.isSecureContext) return "insecure";
  return Notification.permission;
}

/** À appeler depuis un geste de l'utilisateur (clic). */
async function requestDesktopPermission() {
  const t = tauriNotif();
  try {
    if (t) return await t.requestPermission();
    if (!("Notification" in window) || !window.isSecureContext) return "denied";
    return await Notification.requestPermission();
  } catch { return "denied"; }
}

async function notifyDesktop({ title, body, tag, onClick, force = false }) {
  if (!desktopPrefs.enabled) return;
  if (!force && document.hasFocus()) return; // tu as déjà Arcane sous les yeux
  const text = body && body.length > 140 ? body.slice(0, 137) + "…" : body || "";
  try {
    const t = tauriNotif();
    if (t) {
      if (!(await t.isPermissionGranted())) return;
      t.sendNotification({ title, body: text, silent: true }); // pas de rappel au clic sur le bureau avec Tauri
      return;
    }
    if (!("Notification" in window) || !window.isSecureContext || Notification.permission !== "granted") return;
    const n = new Notification(title, { body: text, tag, silent: true }); // silent : le son est joué par Arcane
    n.onclick = () => { window.focus(); n.close(); if (onClick) onClick(); };
  } catch { /* notifications indisponibles */ }
}

async function renderDesktopSettings() {
  const perm = await desktopPermission();
  const sw = $("notify-desktop-enabled");
  const status = $("desktop-notify-status");
  if (!sw || !status) return;
  sw.checked = desktopPrefs.enabled && perm === "granted";
  sw.disabled = perm === "unsupported" || perm === "insecure";
  $("btn-test-desktop").disabled = sw.disabled;
  status.textContent = {
    granted: sw.checked ? "Activées : tu es notifié quand Arcane n'est pas au premier plan." : "Désactivées.",
    default: "Active l'interrupteur pour autoriser les notifications.",
    denied: "Bloquées par le navigateur : autorise-les dans les réglages du site (cadenas de la barre d'adresse).",
    insecure: "Indisponibles : le navigateur exige une connexion HTTPS (ou localhost).",
    unsupported: "Non prises en charge ici.",
  }[perm];
}

$("notify-desktop-enabled")?.addEventListener("change", async (e) => {
  if (e.target.checked) {
    let perm = await desktopPermission();
    if (perm !== "granted") perm = await requestDesktopPermission();
    desktopPrefs.enabled = perm === "granted";
  } else {
    desktopPrefs.enabled = false;
  }
  saveDesktopPrefs();
  renderDesktopSettings();
});

$("btn-test-desktop")?.addEventListener("click", async () => {
  let perm = await desktopPermission();
  if (perm !== "granted") perm = await requestDesktopPermission();
  if (perm === "granted") { desktopPrefs.enabled = true; saveDesktopPrefs(); }
  await renderDesktopSettings();
  if (perm === "granted") {
    notifyDesktop({ title: "Arcane", body: "Les notifications du bureau fonctionnent !", tag: "test", force: true });
  }
});

function openSettings() {
  renderSoundSettings();
  renderDesktopSettings();
  $("settings").showModal();
}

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
  settings.onclick = openSettings;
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

// ---------- API ----------
async function api(path, method = "GET", body) {
  const res = await fetch(`${state.base}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { logout(); throw new Error("401"); }
  if (!res.ok) throw new Error(String(res.status));
  if (res.status === 204) return null;
  return res.json();
}

// ---------- Connexion / inscription ----------
function setAuthMode(mode) {
  authMode = mode;
  const login = mode === "login";
  $("auth-title").textContent = login ? "Content de te revoir" : "Créer un compte";
  $("username-label").textContent = login ? "Pseudo ou identifiant (pseudo#discriminant)" : "Pseudo";
  $("disc-label").classList.toggle("hidden", login);
  $("btn-login").textContent = login ? "Se connecter" : "Créer mon compte";
  $("btn-register").textContent = login ? "Créer un compte" : "J'ai déjà un compte";
  $("auth-error").textContent = "";
}

async function auth(mode) {
  $("auth-error").textContent = "";
  const base = serverBase();
  if (!base) { $("auth-error").textContent = "Indique l'adresse du serveur."; return; }
  const body = { username: $("username").value.trim(), password: $("password").value };
  if (mode === "register") body.discriminator = $("discriminator").value.trim();
  try {
    const res = await fetch(`${base}/api/${mode}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errors = mode === "login"
        ? { 401: "Identifiants incorrects.", 409: "Plusieurs comptes portent ce pseudo : saisis pseudo#discriminant." }
        : { 409: "Ce pseudo existe déjà avec ce discriminant.", 400: "Pseudo (2 à 32 caractères, sans #), discriminant (3 à 5 lettres ou chiffres) ou mot de passe (8 caractères minimum) invalide." };
      $("auth-error").textContent = errors[res.status] || "Erreur serveur.";
      return;
    }
    const { token } = await res.json();
    localStorage.setItem("server", base);
    localStorage.setItem("token", token);
    start(base, token, { welcome: mode === "register" });
  } catch {
    $("auth-error").textContent = "Serveur injoignable.";
  }
}

async function start(base, token, opts = {}) {
  Object.assign(state, {
    base, token, me: null, userId: null, guilds: [], guildId: null, channelId: null,
    homeMode: "friends", dmId: null, tab: "online", friends: emptyFriends(), dms: [],
  });
  state.unread.clear();
  connectWs();
  knownFriendIds = null;
  knownIncomingIds = null;
  try {
    const [me, guilds] = await Promise.all([api("/me"), api("/guilds")]);
    state.me = me;
    state.userId = me.id;
    state.guilds = guilds;
  } catch (e) {
    if (e.message !== "401") { disconnect(); showAuth(); $("auth-error").textContent = "Serveur injoignable."; }
    return;
  }
  const tag = `${state.me.username}#${state.me.discriminator}`;
  $("auth").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("me-name").textContent = state.me.username;
  $("me-sub").textContent = "#" + state.me.discriminator;
  $("me-avatar").textContent = state.me.username.slice(0, 1).toUpperCase();
  $("me-tag").textContent = tag;
  $("my-tag-inline").textContent = tag;
  renderGuilds();
  renderHomeAll();
  loadFriends();
  loadDms();
  if (state.guilds.length) selectGuild(state.guilds[0].id);
  else showHome();
  if (opts.welcome) {
    ask({
      title: "Bienvenue sur Arcane !",
      text: `Ton identifiant est ${tag}. Partage-le avec tes amis pour qu'ils puissent t'ajouter.`,
      input: false,
      onSubmit: async () => null,
    });
  }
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
  knownFriendIds = null;
  knownIncomingIds = null;
  disconnect();
  localStorage.removeItem("token");
  showAuth();
}

// ---------- Temps réel ----------
function connectWs(isRetry = false) {
  const sock = new WebSocket(`${state.base.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(state.token)}`);
  ws = sock;
  sock.onopen = () => {
    if (!isRetry) return;
    // rattrape ce qui a été manqué pendant la coupure
    loadFriends();
    loadDms();
    if (state.channelId) selectChannel(state.channelId);
    if (state.homeMode === "dm" && state.dmId != null) openDm(state.dmId);
  };
  sock.onmessage = (e) => onEvent(JSON.parse(e.data));
  sock.onclose = () => {
    if (ws === sock && state.token) setTimeout(() => { if (ws === sock && state.token) connectWs(true); }, 3000);
  };
}

function onEvent(ev) {
  switch (ev.type) {
    case "message": onChannelMessage(ev); break;
    case "channel_created": {
      const g = state.guilds.find((x) => x.id === ev.guild_id);
      if (g && !g.channels.some((c) => c.id === ev.channel.id)) g.channels.push(ev.channel);
      if (ev.guild_id === state.guildId) renderChannels();
      break;
    }
    case "presence": setPresence(ev.user_id, ev.online); break;
    case "friends_changed": loadFriends(); break;
    case "dm_message": onDmMessage(ev); break;
  }
}
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isMentioningMe(ev) {
  if (!state.me || ev.author_id === state.userId || !ev.content) return false;
  const name = escapeRegExp(state.me.username);
  const tag = escapeRegExp(`${state.me.username}#${state.me.discriminator}`);
  const re = new RegExp(`(?:^|[\\s([{"'«])@(?:${tag}|${name})(?=$|[\\s)\\]}.,!?:;»'"])`, "i");
  return re.test(ev.content);
}

/** Message reçu dans un salon : affichage, non-lus, et son + notification du bureau en cas de mention. */
function onChannelMessage(ev) {
  const inChannel = ev.channel_id === state.channelId;
  if (inChannel) addMessage(ev, true);
  else { state.unread.add(ev.channel_id); renderChannels(); }
  if (!isMentioningMe(ev)) return;
  if (inChannel && state.view === "guild" && document.hasFocus()) return; // tu le lis déjà
  playNotifySound();
  const g = state.guilds.find((x) => x.id === ev.guild_id);
  const c = g && g.channels.find((x) => x.id === ev.channel_id);
  notifyDesktop({
    title: `${ev.author} dans #${c ? c.name : "salon"}${g ? ` (${g.name})` : ""}`,
    body: ev.content,
    tag: `channel-${ev.channel_id}`,
    onClick: () => { selectGuild(ev.guild_id); if (c) selectChannel(c.id); },
  });
}

// ---------- Vues : accueil (amis / messages privés) / serveur ----------
const currentGuild = () => state.guilds.find((g) => g.id === state.guildId);
const currentDm = () => state.dms.find((d) => d.id === state.dmId);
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
  renderHomeAll();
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

function renderHomeAll() {
  renderHome();
  renderHomeSidebar();
  renderHomePane();
  updateBadge();
}

/** Pastille rouge sur le bouton Arcane : demandes d'amis reçues + messages privés non lus. */
function updateBadge() {
  const total = state.friends.incoming.length + state.dms.reduce((n, d) => n + d.unread, 0);
  const badge = $("home-badge");
  badge.textContent = total > 99 ? "99+" : String(total);
  badge.classList.toggle("hidden", total === 0);
}

/** Avatar rond avec pastille de présence. */
function avatar(u, size, border) {
  const wrap = el("div", "relative shrink-0 " + size);
  wrap.append(
    el("div", "flex h-full w-full items-center justify-center rounded-full bg-accent text-sm font-medium text-on", u.username.slice(0, 1).toUpperCase()),
    el("span", `absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 ${border} ` + (u.online ? "bg-ok" : "bg-muted")),
  );
  return wrap;
}

// ----- Colonne latérale de l'accueil : Amis + liste des messages privés -----
function renderHomeSidebar() {
  const on = state.homeMode === "friends";
  $("nav-friends").className = "flex w-full items-center gap-3 rounded px-2 py-2.5 transition-colors " +
    (on ? "bg-hov text-hi" : "text-muted hover:bg-hov2 hover:text-text");
  const pending = state.friends.incoming.length;
  $("nav-friends-badge").textContent = String(pending);
  $("nav-friends-badge").classList.toggle("hidden", pending === 0);

  const list = $("dm-list");
  list.replaceChildren();
  if (!state.dms.length) {
    list.append(el("p", "px-2 py-1 text-xs text-muted", "Aucune conversation pour l'instant."));
    return;
  }
  for (const dm of state.dms) {
    const active = state.homeMode === "dm" && state.dmId === dm.id;
    const b = el("button", "flex w-full items-center gap-3 rounded px-2 py-1.5 text-left transition-colors " +
      (active ? "bg-hov text-hi" : dm.unread ? "text-hi hover:bg-hov2" : "text-muted hover:bg-hov2 hover:text-text"));
    b.append(
      avatar(dm.user, "h-8 w-8", "border-side"),
      el("span", "min-w-0 flex-1 truncate " + (dm.unread ? "font-semibold" : ""), dm.user.username),
    );
    if (dm.unread) b.append(el("span", "rounded-full bg-bad px-1.5 text-xs font-semibold text-on", dm.unread > 99 ? "99+" : String(dm.unread)));
    b.onclick = () => openDm(dm.id);
    list.append(b);
  }
}

// ----- Zone principale de l'accueil : amis ou conversation -----
function renderHomePane() {
  const dm = state.homeMode === "dm" ? currentDm() : null;
  if (state.homeMode === "dm" && !dm) state.homeMode = "friends";
  $("friends-view").classList.toggle("hidden", !!dm);
  $("dm-view").classList.toggle("hidden", !dm);
  if (dm) {
    $("dm-avatar").replaceChildren(avatar(dm.user, "h-7 w-7", "border-chat"));
    $("dm-title").textContent = dm.user.username;
    $("dm-tag").textContent = "#" + dm.user.discriminator;
    $("dm-input").placeholder = `Envoyer un message à @${dm.user.username}`;
  } else {
    renderFriendsView();
  }
}

const FRIEND_TABS = [["online", "En ligne"], ["all", "Tous"], ["pending", "En attente"], ["blocked", "Bloqué"], ["add", "Ajouter un ami"]];

function renderFriendsView() {
  const tabs = $("friend-tabs");
  tabs.replaceChildren();
  for (const [id, label] of FRIEND_TABS) {
    const on = state.tab === id;
    const cls = id === "add"
      ? "inline-flex items-center rounded px-2 py-0.5 text-sm font-medium transition-colors " + (on ? "text-ok" : "bg-ok text-on hover:brightness-110")
      : "inline-flex items-center rounded px-2 py-0.5 text-sm transition-colors " + (on ? "bg-hov text-hi" : "text-muted hover:bg-hov2 hover:text-text");
    const b = el("button", cls, label);
    if (id === "pending" && state.friends.incoming.length) {
      b.append(el("span", "ml-1.5 rounded-full bg-bad px-1.5 text-xs font-semibold text-on", String(state.friends.incoming.length)));
    }
    b.onclick = () => { state.tab = id; renderFriendsView(); };
    tabs.append(b);
  }

  const adding = state.tab === "add";
  $("friends-add").classList.toggle("hidden", !adding);
  $("friends-list").classList.toggle("hidden", adding);
  if (!adding) renderFriendsList();
}

function iconBtn(icon, title, onClick, tone) {
  const b = el("button", "flex h-9 w-9 items-center justify-center rounded-full bg-side text-muted transition-colors " +
    (tone === "bad" ? "hover:text-bad" : tone === "ok" ? "hover:text-ok" : "hover:text-hi"));
  b.title = title;
  b.append(el("i", `ph ${icon} text-lg`));
  b.onclick = onClick;
  return b;
}

function userRow(u, status, actions) {
  const row = el("div", "flex items-center gap-3 border-t border-line px-2 py-2.5 transition-colors hover:bg-hov2");
  const info = el("div", "min-w-0 flex-1");
  const name = el("div", "truncate");
  name.append(el("span", "font-semibold text-hi", u.username), el("span", "text-sm text-muted", "#" + u.discriminator));
  info.append(name, el("div", "text-xs text-muted", status));
  const acts = el("div", "flex gap-2");
  actions.forEach(([icon, title, fn, tone]) => acts.append(iconBtn(icon, title, fn, tone)));
  row.append(avatar(u, "h-10 w-10", "border-chat"), info, acts);
  return row;
}

async function friendAction(fn) {
  try { await fn(); } catch { /* erreur déjà gérée (401) ou réseau */ }
  loadFriends();
}

function renderFriendsList() {
  const f = state.friends;
  const byName = (a, b) => a.username.localeCompare(b.username);
  const sortedFriends = [...f.friends].sort((a, b) => (b.online - a.online) || byName(a, b));
  const friendActions = (u) => [
    ["ph-chat-circle", "Envoyer un message", () => openDmWith({ user_id: u.id })],
    ["ph-user-minus", "Retirer des amis", () => friendAction(() => api(`/friends/${u.id}`, "DELETE")), "bad"],
    ["ph-prohibit", "Bloquer", () => friendAction(() => api(`/friends/${u.id}/block`, "POST")), "bad"],
  ];
  let sections = [];
  let empty = ["", ""];
  switch (state.tab) {
    case "online": {
      const users = sortedFriends.filter((u) => u.online);
      sections = [["En ligne", users, (u) => userRow(u, "En ligne", friendActions(u))]];
      empty = ["Personne n'est en ligne pour l'instant.", "Tes amis connectés apparaîtront ici."];
      break;
    }
    case "all":
      sections = [["Tous les amis", sortedFriends, (u) => userRow(u, u.online ? "En ligne" : "Hors ligne", friendActions(u))]];
      empty = ["Tu n'as pas encore d'amis.", "Ajoute-en grâce à leur identifiant, dans l'onglet « Ajouter un ami »."];
      break;
    case "pending":
      sections = [
        ["Demandes reçues", f.incoming, (u) => userRow(u, "Demande d'ami reçue", [
          ["ph-check", "Accepter", () => friendAction(() => api(`/friends/${u.id}/accept`, "POST")), "ok"],
          ["ph-x", "Refuser", () => friendAction(() => api(`/friends/${u.id}`, "DELETE")), "bad"],
        ])],
        ["Demandes envoyées", f.outgoing, (u) => userRow(u, "Demande d'ami envoyée", [
          ["ph-x", "Annuler la demande", () => friendAction(() => api(`/friends/${u.id}`, "DELETE")), "bad"],
        ])],
      ];
      empty = ["Aucune demande d'ami en attente.", "Les demandes envoyées et reçues apparaîtront ici."];
      break;
    case "blocked":
      sections = [["Bloqués", f.blocked, (u) => userRow(u, "Bloqué", [
        ["ph-lock-open", "Débloquer", () => friendAction(() => api(`/friends/${u.id}`, "DELETE")), "ok"],
      ])]];
      empty = ["Tu n'as bloqué personne.", ""];
      break;
  }

  const box = $("friends-list");
  box.replaceChildren();
  let any = false;
  for (const [title, users, render] of sections) {
    if (!users.length) continue;
    any = true;
    box.append(el("p", "mb-2 mt-4 text-xs font-semibold text-muted first:mt-0", `${title} — ${users.length}`));
    users.forEach((u) => box.append(render(u)));
  }
  if (!any) {
    const wrap = el("div", "flex flex-col items-center justify-center py-16 text-center");
    wrap.innerHTML = '<svg class="h-24 w-24 text-hov" aria-hidden="true"><use href="#logo" /></svg>'; // contenu statique
    wrap.append(el("p", "mt-4 text-lg font-semibold text-hi", empty[0]));
    if (empty[1]) wrap.append(el("p", "mt-1 max-w-sm text-sm text-muted", empty[1]));
    box.append(wrap);
  }
}

// ---------- Amis : chargement, présence ----------
let knownFriendIds = null;
let knownIncomingIds = null;

async function loadFriends() {
  let next;
  try { next = await api("/friends"); } catch { return; }

  const nextIds = new Set((next.friends || []).map((u) => u.id));
  const nextIncoming = new Set((next.incoming || []).map((u) => u.id));
  if (knownFriendIds !== null) {
    const gainedFriend = [...nextIds].some((id) => !knownFriendIds.has(id));
    if (gainedFriend) {
      playSound(FRIENDSHIP_SOUND_SRC, { throttleMs: 800 });
      const u = (next.friends || []).find((f) => !knownFriendIds.has(f.id));
      if (u) notifyDesktop({ title: "Nouvel ami", body: `${u.username}#${u.discriminator} et toi êtes maintenant amis.`, tag: "friend-accepted" });
    }
    const newRequest = (next.incoming || []).find((u) => knownIncomingIds && !knownIncomingIds.has(u.id));
    if (newRequest) {
      notifyDesktop({
        title: "Demande d'ami",
        body: `${newRequest.username}#${newRequest.discriminator} t'a envoyé une demande d'ami.`,
        tag: "friend-request",
        onClick: () => { state.tab = "pending"; state.homeMode = "friends"; state.dmId = null; showHome(); },
      });
    }
  }
  knownFriendIds = nextIds;
  knownIncomingIds = nextIncoming;

  state.friends = next;
  renderHomeAll();
}
// async function loadFriends() {
//   try { state.friends = await api("/friends"); } catch { return; }
//   renderHomeAll();
// }

function setPresence(uid, online) {
  const upd = (u) => { if (u.id === uid) u.online = online; };
  Object.values(state.friends).forEach((list) => list.forEach(upd));
  state.dms.forEach((d) => upd(d.user));
  renderHomeAll();
}

// ---------- Messages privés ----------
const sortDms = () => state.dms.sort((a, b) => b.last_ts - a.last_ts);

async function loadDms() {
  try { state.dms = await api("/dms"); } catch { return; }
  renderHomeAll();
}

function upsertDm(dm) {
  const i = state.dms.findIndex((d) => d.id === dm.id);
  if (i >= 0) state.dms[i] = dm; else state.dms.push(dm);
  sortDms();
}

const DM_ERRORS = {
  400: "Identifiant invalide. Format : pseudo#discriminant.",
  403: "Tu ne peux pas écrire à cette personne (il faut être amis ou partager un serveur, et ne pas être bloqué).",
  404: "Aucun utilisateur trouvé avec cet identifiant.",
};

/** Ouvre (ou crée) une conversation. Renvoie un message d'erreur, ou null en cas de succès. */
async function openDmWith({ user_id, tag }) {
  try {
    const dm = await api("/dms", "POST", user_id != null ? { user_id } : { tag });
    upsertDm(dm);
    await openDm(dm.id);
    return null;
  } catch (e) {
    return DM_ERRORS[e.message] || "Impossible d'ouvrir la conversation.";
  }
}

async function openDm(id) {
  state.homeMode = "dm";
  state.dmId = id;
  const dm = currentDm();
  if (dm) dm.unread = 0;
  setView("home");
  renderHomeAll();
  const box = $("dm-messages");
  box.replaceChildren();
  delete box.dataset.last;
  try {
    const msgs = await api(`/dms/${id}/messages`);
    if (state.dmId !== id) return; // l'utilisateur a changé de conversation entre-temps
    msgs.forEach((m) => addMessage(m, false, box));
    box.scrollTop = box.scrollHeight;
    animateIn(box);
    api(`/dms/${id}/read`, "POST").catch(() => {});
  } catch { /* erreur déjà gérée (401) ou réseau */ }
  $("dm-input").focus();
}

function onDmMessage(ev) {
  const dm = state.dms.find((d) => d.id === ev.dm_id);
  if (!dm) { loadDms(); return; } // nouvelle conversation : le message est déjà dans l'historique
  dm.last_ts = ev.ts;
  const viewing = state.view === "home" && state.homeMode === "dm" && state.dmId === dm.id;
  const mine = ev.author_id === state.userId;
  if (viewing) {
    addMessage(ev, true, $("dm-messages"));
    if (!mine && document.hasFocus()) api(`/dms/${dm.id}/read`, "POST").catch(() => {});
  } else if (!mine) {
    dm.unread += 1;
  }
  if (!mine && (!viewing || !document.hasFocus())) {
    playNotifySound();
    notifyDesktop({
      title: dm.user.username,
      body: ev.content,
      tag: `dm-${dm.id}`,
      onClick: () => openDm(dm.id),
    });
  }
  sortDms();
  renderHomeAll();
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
  delete box.dataset.last;
  try {
    const msgs = await api(`/channels/${id}/messages`);
    if (state.channelId !== id) return; // l'utilisateur a changé de salon entre-temps
    msgs.forEach((m) => addMessage(m, false));
    box.scrollTop = box.scrollHeight;
    animateIn(box);
  } catch { /* erreur déjà gérée (401) ou réseau */ }
}

/** Ajoute un message dans un conteneur (salon par défaut, ou conversation privée). */
function addMessage({ author, author_id, content, ts }, live = false, box = $("messages")) {
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 80;
  const key = String(author_id ?? author);
  const grouped = box.dataset.last === key;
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
  box.dataset.last = key;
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
$("notify-sound-select")?.addEventListener("change", (e) => {
  soundPrefs.notifySound = e.target.value;
  saveSoundPrefs();
  playNotifySound(); // aperçu immédiat au choix
});
$("notify-sound-enabled")?.addEventListener("change", (e) => {
  soundPrefs.soundEnabled = e.target.checked;
  saveSoundPrefs();
});
$("btn-test-notify")?.addEventListener("click", () => {
  playSound(
    (NOTIFY_SOUNDS.find((s) => s.id === soundPrefs.notifySound) || NOTIFY_SOUNDS[0]).src,
    { bypassMute: true, throttleMs: 0 },
  );
});

function openFind() {
  ask({
    title: "Trouver ou commencer une conversation",
    text: "Saisis l'identifiant de la personne (pseudo#discriminant). Il faut être amis ou partager un serveur.",
    placeholder: "pseudo#discriminant",
    ok: "Ouvrir",
    onSubmit: async (tag) => (tag ? openDmWith({ tag }) : "Saisis un identifiant."),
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

$("btn-settings").addEventListener("click", openSettings);
$("settings-close").addEventListener("click", () => $("settings").close());
$("settings-x").addEventListener("click", () => $("settings").close());
$("fx-animations").addEventListener("change", (e) => { fx.animations = e.target.checked; applyFx(); });
$("btn-logout").addEventListener("click", () => { $("settings").close(); logout(); });
$("btn-copy-tag").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("me-tag").textContent); } catch { return; }
  const label = $("btn-copy-tag").querySelector("span");
  label.textContent = "Copié";
  setTimeout(() => { label.textContent = "Copier"; }, 1500);
});

// ---------- Événements d'interface ----------
$("auth-form").addEventListener("submit", (e) => { e.preventDefault(); auth(authMode); });
$("btn-register").addEventListener("click", () => setAuthMode(authMode === "login" ? "register" : "login"));
$("btn-home").addEventListener("click", showHome);
$("btn-add-guild").addEventListener("click", openCreateGuild);
$("btn-add-channel").addEventListener("click", openCreateChannel);
$("btn-invite").addEventListener("click", openInvite);
$("btn-find").addEventListener("click", openFind);
$("btn-new-dm").addEventListener("click", openFind);
$("nav-friends").addEventListener("click", () => { state.homeMode = "friends"; state.dmId = null; renderHomeAll(); });

$("friend-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const tag = $("friend-input").value.trim();
  const msg = $("friend-msg");
  if (!tag) return;
  const errors = {
    400: "Identifiant invalide. Format : pseudo#discriminant.",
    403: "Tu as bloqué cette personne : débloque-la d'abord.",
    404: "Aucun utilisateur trouvé avec cet identifiant.",
    409: "Demande déjà envoyée, ou vous êtes déjà amis.",
  };
  try {
    await api("/friend-requests", "POST", { tag });
    msg.className = "mt-3 min-h-5 text-sm text-ok";
    msg.textContent = `Demande d'ami envoyée à ${tag}.`;
    $("friend-input").value = "";
    loadFriends();
  } catch (err) {
    msg.className = "mt-3 min-h-5 text-sm text-bad";
    msg.textContent = errors[err.message] || "Impossible d'envoyer la demande.";
  }
});

$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("input").value.trim();
  if (!v || !state.channelId || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ channel_id: state.channelId, content: v }));
  $("input").value = "";
});

$("dm-composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("dm-input").value.trim();
  if (!v || state.dmId == null || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ dm_id: state.dmId, content: v }));
  $("dm-input").value = "";
});

// Au retour sur la fenêtre, la conversation affichée est marquée comme lue
window.addEventListener("focus", () => {
  if (state.token && state.view === "home" && state.homeMode === "dm" && state.dmId != null) {
    const dm = currentDm();
    if (dm && dm.unread) { dm.unread = 0; renderHomeAll(); }
    api(`/dms/${state.dmId}/read`, "POST").catch(() => {});
  }
});

// ---------- Démarrage ----------
applyFx(false);
renderSoundSettings();
renderDesktopSettings();
renderHomeAll();
// Reconnexion automatique si un jeton est déjà stocké
const savedToken = localStorage.getItem("token"), savedServer = localStorage.getItem("server");
if (savedToken && savedServer) start(savedServer, savedToken);
