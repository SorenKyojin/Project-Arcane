// Client web pur : identique dans le navigateur (PWA) et dans la coque Tauri.
window.ARCANE_JS = 9; // numéro de version de ce fichier (contrôlé par index.html)
const CLIENT_BUILD = 9;

// Accès aux éléments de la page. Si un élément manque (index.html et app.js de versions différentes),
// on renvoie un faux élément inoffensif plutôt que de planter tout le script, et on le signale.
const missingIds = new Set();
function ghost(id) {
  missingIds.add(id);
  const g = new Proxy(function () {}, {
    get: (_, k) => {
      if (k === Symbol.toPrimitive) return () => "";
      if (k === "children") return [];
      if (k === "classList") return { add() {}, remove() {}, toggle() {}, contains: () => false };
      if (k === "dataset" || k === "style") return {};
      return g;
    },
    set: () => true,
    apply: () => g,
  });
  return g;
}
const $ = (id) => document.getElementById(id) || ghost(id);
const emptyFriends = () => ({ friends: [], incoming: [], outgoing: [], blocked: [] });
const state = {
  base: "", token: "", me: null, userId: null,
  guilds: [], guildId: null, channelId: null, unread: new Set(),
  view: "home",          // "home" (amis / messages privés) ou "guild"
  homeMode: "friends",   // "friends" ou "dm"
  dmId: null, tab: "online",
  friends: emptyFriends(), dms: [],
  members: new Map(),    // id de serveur -> membres (rôles et présence)
  mentions: [], events: [], showMembers: true,
};
let ws = null;
let modalHandler = null;
let authMode = "login";

// ---------- Bandeau d'information et erreurs inattendues ----------
const CLIENT_API_VERSION = 8;
function showBanner(text) {
  const b = $("banner");
  if (!b) return;
  $("banner-text").textContent = text;
  b.hidden = false;
}
$("banner-close").addEventListener("click", () => { $("banner").hidden = true; });
window.addEventListener("error", (e) => showBanner(`Erreur inattendue : ${e.message}`));
window.addEventListener("unhandledrejection", (e) => {
  const msg = e.reason && e.reason.message ? e.reason.message : String(e.reason);
  if (/^\d+$/.test(msg)) return; // simple code HTTP déjà géré ailleurs
  showBanner(`Erreur inattendue : ${msg}`);
});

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
    members: new Map(), mentions: [], events: [],
  });
  state.unread.clear();
  connectWs();
  knownFriendIds = null;
  knownIncomingIds = null;
  try {
    const [me, guilds] = await Promise.all([api("/me"), api("/guilds")]);
    state.me = me;
    state.userId = me.id;
    state.guilds = guilds.map(normGuild);
    loadEvents();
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
  checkServerVersion();
  renderGuilds();
  renderHomeAll();
  loadFriends();
  loadDms();
  loadMentions();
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
    case "roles_changed":
    case "members_changed":
    case "channels_changed":
    case "guild_updated": refreshGuild(ev.guild_id); break;
    case "presence": setPresence(ev.user_id, ev.online); break;
    case "friends_changed": loadFriends(); break;
    case "dm_message": onDmMessage(ev); break;
  }
}
/** Message reçu dans un salon : affichage, non-lus, et son + notification du bureau en cas de mention. */
function onChannelMessage(ev) {
  const inChannel = ev.channel_id === state.channelId;
  if (inChannel) addMessage(ev, true);
  else { state.unread.add(ev.channel_id); renderChannels(); }
  if (!(ev.mention_ids || []).includes(state.userId)) return;
  addMention(ev);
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
  updateInboxBadge();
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
      if (u) {
        pushEvent(`${u.username}#${u.discriminator} et toi êtes maintenant amis.`);
        notifyDesktop({ title: "Nouvel ami", body: `${u.username}#${u.discriminator} et toi êtes maintenant amis.`, tag: "friend-accepted" });
      }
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
  state.members.forEach((list) => list.forEach(upd));
  renderMembers();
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
    b.dataset.guildId = String(g.id);
    b.onclick = () => selectGuild(g.id);
    wrap.append(pill, b);
    nav.append(wrap);
  }
}

function renderChannels() {
  const g = currentGuild();
  $("guild-name").textContent = g ? g.name : "Arcane";
  $("guild-menu-btn").classList.toggle("pointer-events-none", !g);
  $("guild-caret").classList.toggle("hidden", !g);
  $("btn-add-channel").classList.toggle("hidden", !can(g, PERM.CHANNELS));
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
  renderMembers();
  loadMembers(id);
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
    const [msgs] = await Promise.all([api(`/channels/${id}/messages`), ensureMembers(state.guildId)]);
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
      authorSpan(author, author_id, box),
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
  g = normGuild(g);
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

function openCreateChannel(g = currentGuild()) {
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
        if (g.id !== state.guildId) selectGuild(g.id);
        selectChannel(c.id);
        return null;
      } catch { return "Impossible de créer le salon."; }
    },
  });
}

async function openInvite(g = currentGuild()) {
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

// (menus du clic droit : voir le gestionnaire global « contextmenu » plus bas)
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
$("btn-add-channel").addEventListener("click", () => openCreateChannel());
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

/** Garantit les champs ajoutés par les rôles, même si le serveur lancé est une ancienne version. */
function normGuild(g) {
  g.roles = Array.isArray(g.roles) ? g.roles : [];
  if (typeof g.permissions !== "number") g.permissions = g.owner_id === state.userId ? 7 : 0;
  return g;
}

async function checkServerVersion() {
  let v = 0;
  try { v = (await api("/version")).version; } catch { v = 0; }
  $("about-version").textContent = `Arcane · client ${CLIENT_BUILD} · serveur ${v || "ancienne version"}`;
  if (v < CLIENT_API_VERSION) {
    showBanner("Le serveur Arcane en cours d'exécution n'est pas à jour : arrête-le, remplace server/src/main.rs par la nouvelle version, puis relance « cargo run » dans le dossier server.");
  }
}

// ---------- Membres, rôles et paramètres du serveur ----------
const PERM = { CHANNELS: 1, ROLES: 2, GUILD: 4 };
const can = (g, bit) => !!g && (g.permissions & bit) !== 0;
const isOwner = (g) => !!g && g.owner_id === state.userId;
const ROLE_COLORS = ["#e74c3c", "#e67e22", "#f1c40f", "#2ecc71", "#1abc9c", "#3498db", "#9b59b6", "#e91e63", "#95a5a6"];
const PERM_LABELS = [
  [PERM.CHANNELS, "Gérer les salons", "Créer des salons dans le serveur."],
  [PERM.ROLES, "Gérer les rôles", "Créer, modifier et attribuer les rôles situés sous le sien."],
  [PERM.GUILD, "Gérer le serveur", "Modifier le nom et les paramètres du serveur."],
];

const guildMembers = (gid) => state.members.get(gid) || [];
const byName = (a, b) =>
  a.username.localeCompare(b.username, undefined, { sensitivity: "base" }) || a.discriminator.localeCompare(b.discriminator);
/** Rôles d'un membre, du plus haut au plus bas (g.roles est déjà trié ainsi par le serveur). */
const memberRoles = (g, m) => g.roles.filter((r) => m.role_ids.includes(r.id));
function nameColor(g, m) {
  const r = memberRoles(g, m).find((x) => x.color);
  return r ? r.color : "";
}
function memberTop(g, m) {
  if (m.id === g.owner_id) return Infinity;
  const roles = memberRoles(g, m);
  return roles.length ? roles[0].position : -Infinity;
}
const myTop = (g) => (isOwner(g) ? Infinity : memberTop(g, guildMembers(g.id).find((m) => m.id === state.userId) || { id: -1, role_ids: [] }));
/** Peut-on attribuer ou retirer des rôles à ce membre ? (le serveur revérifie) */
const canEditMember = (g, m) => can(g, PERM.ROLES) && (isOwner(g) || (m.id !== g.owner_id && myTop(g) > memberTop(g, m)));

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); } catch { /* presse-papiers indisponible */ }
}

// ----- Chargement des membres et du serveur -----
const memberLoads = new Map();
function loadMembers(gid) {
  const p = (async () => {
    try {
      const list = await api(`/guilds/${gid}/members`);
      state.members.set(gid, list.map((m) => ({ ...m, role_ids: m.role_ids || [] })));
    } catch { return; }
    if (gid === state.guildId) renderMembers();
    if (gsOpen() && gs.gid === gid) renderGuildSettings();
  })();
  memberLoads.set(gid, p);
  return p;
}
function ensureMembers(gid) {
  if (gid == null || state.members.has(gid)) return Promise.resolve();
  return memberLoads.get(gid) || loadMembers(gid);
}
async function refreshGuild(gid) {
  try {
    var g = normGuild(await api(`/guilds/${gid}`));
    const i = state.guilds.findIndex((x) => x.id === gid);
    if (i < 0) return;
    state.guilds[i] = g;
  } catch { return; }
  renderGuilds();
  if (gid === state.guildId) {
    renderChannels();
    // le salon affiché a été supprimé : on passe au premier salon restant
    if (state.channelId != null && !g.channels.some((c) => c.id === state.channelId) && g.channels.length) selectChannel(g.channels[0].id);
  }
  await loadMembers(gid);
}

/** Nom d'auteur d'un message, coloré selon son rôle dans le serveur. */
function authorSpan(author, authorId, box) {
  const s = el("span", "font-medium text-hi mr-2", author);
  if (box.id === "messages") {
    const g = currentGuild();
    const m = g && guildMembers(g.id).find((x) => x.id === authorId);
    const color = m && nameColor(g, m);
    if (color) s.style.color = color;
  }
  return s;
}

// ----- Panneau des membres (à droite du salon) -----
function renderMembers() {
  const box = $("members-list");
  box.replaceChildren();
  const g = currentGuild();
  if (!g) return;
  const members = guildMembers(g.id);
  const online = members.filter((m) => m.online).sort(byName);
  const offline = members.filter((m) => !m.online).sort(byName);
  const groups = [];
  const used = new Set();
  for (const r of g.roles.filter((x) => x.hoist)) {
    const list = online.filter((m) => !used.has(m.id) && m.role_ids.includes(r.id));
    list.forEach((m) => used.add(m.id));
    if (list.length) groups.push([r.name, list, false]);
  }
  const rest = online.filter((m) => !used.has(m.id));
  if (rest.length) groups.push(["En ligne", rest, false]);
  if (offline.length) groups.push(["Hors ligne", offline, true]);
  for (const [title, list, dim] of groups) {
    box.append(el("p", "mb-1 mt-4 px-2 text-xs font-semibold text-muted first:mt-0", `${title} — ${list.length}`));
    list.forEach((m) => box.append(memberRow(g, m, dim)));
  }
}

function memberRow(g, m, dim) {
  const row = el("button", "flex w-full items-center gap-3 rounded px-2 py-1.5 text-left transition-colors hover:bg-hov2 " + (dim ? "opacity-50 hover:opacity-100" : ""));
  const name = el("span", "min-w-0 flex-1 truncate font-medium", m.username);
  const color = nameColor(g, m);
  if (color) name.style.color = color;
  row.append(avatar(m, "h-8 w-8", "border-side"), name);
  if (m.id === g.owner_id) {
    const crown = el("i", "ph-fill ph-crown-simple shrink-0 text-sm");
    crown.style.color = "#f0b232";
    crown.title = "Propriétaire";
    row.append(crown);
  }
  row.dataset.memberId = String(m.id); // clic droit : menu du membre
  return row;
}

function memberMenuItems(g, m) {
  const me = m.id === state.userId;
  const f = state.friends;
  const known = [...f.friends, ...f.incoming, ...f.outgoing].some((u) => u.id === m.id);
  const tag = `${m.username}#${m.discriminator}`;
  const items = [];
  if (!me) items.push(["Envoyer un message", "ph-chat-circle", () => openDmWith({ user_id: m.id })]);
  if (!me && !known) {
    items.push(["Ajouter en ami", "ph-user-plus", () => api("/friend-requests", "POST", { tag }).then(loadFriends).catch(() => {})]);
  }
  items.push(["Copier l'identifiant", "ph-copy", () => copyText(tag)]);
  if (canEditMember(g, m)) items.push("-", ["Gérer les rôles", "ph-shield", () => openGuildSettings("members")]);
  return items;
}

function applyMembersPanel() {
  $("app").dataset.members = state.showMembers ? "on" : "off";
  $("btn-members").className = "flex h-8 w-8 items-center justify-center rounded transition-colors hover:bg-hov2 " +
    (state.showMembers ? "text-hi" : "text-muted hover:text-hi");
  try { localStorage.setItem("arcane_members", state.showMembers ? "on" : "off"); } catch { /* ignoré */ }
}
$("btn-members").addEventListener("click", () => { state.showMembers = !state.showMembers; applyMembersPanel(); });

// ----- Menu déroulant générique -----
let menuAnchor = null;
function closeMenu() { $("menu").classList.add("hidden"); menuAnchor = null; }
/** items : [libellé, icône, action, "bad"?] ou "-" pour un séparateur. */
function fillMenu(items) {
  const m = $("menu");
  m.replaceChildren();
  for (const it of items) {
    if (it === "-") { m.append(el("div", "my-1 h-px bg-hov")); continue; }
    const [label, icon, fn, tone] = it;
    const b = el("button", "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors " +
      (tone === "bad" ? "text-bad hover:bg-bad hover:text-on" : "hover:bg-accent hover:text-on"));
    b.append(el("i", `ph ${icon} text-base`), el("span", "", label));
    b.onclick = () => { closeMenu(); fn(); };
    m.append(b);
  }
  return m;
}
function placeMenu(m, x, y) {
  m.classList.remove("hidden");
  m.style.left = Math.max(8, Math.min(x, innerWidth - m.offsetWidth - 8)) + "px";
  m.style.top = Math.max(8, Math.min(y, innerHeight - m.offsetHeight - 8)) + "px";
}
/** items : [libellé, icône, action, "bad"?] ou "-" pour un séparateur. Ouvert sous (ou à gauche de) un élément. */
function openMenu(anchor, items, side = "below") {
  if (menuAnchor === anchor && !$("menu").classList.contains("hidden")) { closeMenu(); return; }
  const m = fillMenu(items);
  menuAnchor = anchor;
  m.classList.remove("hidden");
  const r = anchor.getBoundingClientRect();
  placeMenu(m, side === "left" ? r.left - m.offsetWidth - 8 : r.left, side === "left" ? r.top : r.bottom + 4);
}
/** Ouvre le menu à la position du curseur (clic droit). */
function openMenuAt(x, y, items) {
  const m = fillMenu(items);
  menuAnchor = null;
  placeMenu(m, x, y);
}
document.addEventListener("click", (e) => {
  if (menuAnchor && e.composedPath().includes(menuAnchor)) return; // le clic qui a ouvert le menu
  closeMenu();
});

function guildMenuItems(g) {
  const items = [["Inviter des gens", "ph-user-plus", () => openInvite(g)]];
  if (can(g, PERM.CHANNELS)) items.push(["Créer un salon", "ph-plus-circle", () => openCreateChannel(g)]);
  if (can(g, PERM.GUILD) || can(g, PERM.ROLES) || can(g, PERM.CHANNELS)) {
    items.push("-", ["Paramètres du serveur", "ph-gear", () => openGuildSettings(undefined, g)]);
  }
  return items;
}
$("guild-menu-btn").addEventListener("click", () => {
  const g = currentGuild();
  if (g) openMenu($("guild-menu-btn"), guildMenuItems(g), "below");
});

// Le menu contextuel du navigateur est remplacé par celui d'Arcane.
// Exception : les champs de saisie gardent le menu natif (copier / coller).
document.addEventListener("contextmenu", (e) => {
  const t = e.target && e.target.closest ? e.target : null;
  if (t && t.closest("input, textarea, select, [contenteditable='true']")) { closeCtx(); closeMenu(); return; }
  e.preventDefault();
  closeCtx();
  closeMenu();
  if (!t || document.querySelector("dialog[open]")) return; // pas de menu sous une fenêtre ouverte
  if (t.closest("#btn-home")) { openCtx(e.clientX, e.clientY); return; }
  const guildBtn = t.closest("[data-guild-id]");
  if (guildBtn) {
    const g = state.guilds.find((x) => x.id === Number(guildBtn.dataset.guildId));
    if (g) openMenuAt(e.clientX, e.clientY, guildMenuItems(g));
    return;
  }
  const memberRow = t.closest("[data-member-id]");
  if (memberRow) {
    const g = currentGuild();
    const m = g && guildMembers(g.id).find((x) => x.id === Number(memberRow.dataset.memberId));
    if (g && m) openMenuAt(e.clientX, e.clientY, memberMenuItems(g, m));
  }
});
window.addEventListener("blur", closeMenu);

// ----- Paramètres du serveur : aperçu, rôles, membres -----
const gs = { gid: null, tab: "overview", roleId: null, draft: null, pickFor: null, msg: "", msgBad: false };
const gsOpen = () => $("guild-settings").open;

async function openGuildSettings(tab, g = currentGuild()) {
  if (!g) return;
  await ensureMembers(g.id); // nécessaire pour calculer la hiérarchie des rôles
  Object.assign(gs, { gid: g.id, tab: tab || (can(g, PERM.GUILD) ? "overview" : can(g, PERM.CHANNELS) ? "channels" : "roles"), roleId: null, draft: null, pickFor: null, msg: "", msgBad: false });
  renderGuildSettings();
  if (!gsOpen()) $("guild-settings").showModal();
}
$("gs-close").addEventListener("click", () => $("guild-settings").close());

function gsMessage() {
  return el("p", "mt-3 min-h-5 text-sm " + (gs.msgBad ? "text-bad" : "text-ok"), gs.msg);
}
function setGsMessage(text, bad) { gs.msg = text; gs.msgBad = !!bad; }

function toggleRow(label, desc, checked, onChange, disabled = false) {
  const row = el("label", "flex cursor-pointer items-center justify-between gap-3 py-2" + (disabled ? " pointer-events-none opacity-50" : ""));
  const text = el("span");
  text.append(el("span", "block text-sm font-medium text-hi", label), el("span", "block text-xs text-muted", desc));
  const sw = el("span", "switch");
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = checked;
  input.onchange = () => onChange(input.checked);
  sw.append(input, el("span", "switch-track"));
  row.append(text, sw);
  return row;
}

function renderGuildSettings() {
  const g = state.guilds.find((x) => x.id === gs.gid);
  if (!g) { $("guild-settings").close(); return; }
  const tabs = [];
  if (can(g, PERM.GUILD)) tabs.push(["overview", "Aperçu", "ph-info"]);
  if (can(g, PERM.CHANNELS)) tabs.push(["channels", "Salons", "ph-hash"]);
  if (can(g, PERM.ROLES)) tabs.push(["roles", "Rôles", "ph-shield"], ["members", "Membres"  , "ph-users"]);
  if (!tabs.length) { $("guild-settings").close(); return; } // droits retirés entre-temps
  if (!tabs.some(([id]) => id === gs.tab)) gs.tab = tabs[0][0];
  $("gs-guild").textContent = g.name;
  $("gs-title").textContent = tabs.find(([id]) => id === gs.tab)[1];
  const nav = $("gs-nav");
  nav.replaceChildren();
  for (const [id, label, icon] of tabs) {
    const on = gs.tab === id;
    const b = el("button", "flex items-center gap-2 rounded px-2 py-1.5 text-left text-sm transition-colors " +
      (on ? "bg-hov text-hi" : "text-muted hover:bg-hov2 hover:text-text"));
    b.append(el("i", `ph ${icon} text-lg`), el("span", "", label));
    b.onclick = () => { gs.tab = id; setGsMessage(""); renderGuildSettings(); };
    nav.append(b);
  }
  const body = $("gs-body");
  body.replaceChildren();
  if (gs.tab === "overview") renderGsOverview(g, body);
  else if (gs.tab === "channels") renderGsChannels(g, body);
  else if (gs.tab === "roles") renderGsRoles(g, body);
  else renderGsMembers(g, body);
}

/** Réordonnancement des salons par glisser-déposer (souris ou tactile), sans dépendre du glisser-déposer natif. */
function enableChannelSort(list, g) {
  list.querySelectorAll(".sort-handle").forEach((handle) => {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const row = handle.closest("[data-channel-id]");
      const body = $("gs-body");
      row.classList.add("sort-dragging");
      document.body.classList.add("sorting");
      const move = (ev) => {
        const br = body.getBoundingClientRect();
        if (ev.clientY < br.top + 36) body.scrollTop -= 14;
        else if (ev.clientY > br.bottom - 36) body.scrollTop += 14;
        const before = [...list.children].filter((r) => r !== row).find((r) => {
          const b = r.getBoundingClientRect();
          return ev.clientY < b.top + b.height / 2;
        });
        if (before) { if (row.nextElementSibling !== before) list.insertBefore(row, before); }
        else if (list.lastElementChild !== row) list.append(row);
      };
      const done = async () => {
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", done);
        document.removeEventListener("pointercancel", done);
        row.classList.remove("sort-dragging");
        document.body.classList.remove("sorting");
        const ids = [...list.children].map((r) => Number(r.dataset.channelId));
        if (ids.join() === g.channels.map((c) => c.id).join()) return; // rien n'a bougé
        g.channels = ids.map((id) => g.channels.find((c) => c.id === id));
        renderChannels(); // la colonne des salons suit tout de suite
        try {
          await api(`/guilds/${g.id}/channels/order`, "PUT", { ids });
          setGsMessage("Ordre enregistré.");
        } catch {
          setGsMessage("Impossible d'enregistrer l'ordre.", true);
        }
        await refreshGuild(g.id);
      };
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", done);
      document.addEventListener("pointercancel", done);
    });
  });
}

function renderGsChannels(g, body) {
  body.append(el("p", "mb-3 text-sm text-muted", "Crée, renomme ou supprime les salons. Glisse la poignée à gauche d'un salon pour changer son ordre d'affichage."));
  const form = el("form", "mb-4 flex gap-2");
  const input = el("input", "field min-w-0 flex-1 rounded-lg px-4 py-2.5 text-sm outline-none");
  input.placeholder = "nouveau-salon";
  input.maxLength = 50;
  const add = el("button", "btn-primary shrink-0 rounded bg-accent px-4 py-2 text-sm font-medium text-on", "Créer");
  add.type = "submit";
  form.append(input, add);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    try {
      const c = await api(`/guilds/${g.id}/channels`, "POST", { name });
      setGsMessage(`Salon #${c.name} créé.`);
      await refreshGuild(g.id);
    } catch {
      setGsMessage("Impossible de créer le salon.", true);
      renderGuildSettings();
    }
  };
  body.append(form);
  const list = el("div");
  for (const c of g.channels) {
    const row = el("div", "flex items-center gap-2 border-t border-line bg-chat py-2");
    row.dataset.channelId = String(c.id);
    const handle = el("span", "sort-handle flex h-8 w-6 shrink-0 items-center justify-center text-muted");
    handle.title = "Glisser pour réordonner";
    handle.append(el("i", "ph ph-dots-six-vertical text-xl"));
    row.append(handle, el("i", "ph ph-hash shrink-0 text-lg text-muted"));
    const name = el("input", "field min-w-0 flex-1 rounded px-3 py-1.5 text-sm outline-none");
    name.value = c.name;
    name.maxLength = 50;
    const save = iconBtn("ph-check", "Enregistrer le nom", async () => {
      try {
        await api(`/channels/${c.id}`, "PATCH", { name: name.value.trim() });
        setGsMessage("Nom du salon enregistré.");
        await refreshGuild(g.id);
      } catch {
        setGsMessage("Impossible de renommer le salon.", true);
        renderGuildSettings();
      }
    }, "ok");
    const del = iconBtn("ph-trash", g.channels.length <= 1 ? "Un serveur garde au moins un salon" : "Supprimer le salon", () => ask({
      title: `Supprimer #${c.name} ?`,
      text: "Les messages de ce salon seront supprimés définitivement.",
      input: false,
      ok: "Supprimer",
      onSubmit: async () => {
        try {
          await api(`/channels/${c.id}`, "DELETE");
          setGsMessage("");
          await refreshGuild(g.id);
          return null;
        } catch { return "Suppression impossible."; }
      },
    }), "bad");
    del.disabled = g.channels.length <= 1;
    if (del.disabled) del.className += " opacity-40";
    row.append(name, save, del);
    list.append(row);
  }
  body.append(list);
  enableChannelSort(list, g);
  body.append(gsMessage());
}

function renderGsOverview(g, body) {
  const label = el("label", "block text-xs font-semibold uppercase text-muted", "Nom du serveur");
  const input = el("input", "field mt-2 w-full rounded-lg px-4 py-3 text-base normal-case outline-none");
  input.value = g.name;
  input.maxLength = 50;
  label.append(input);
  const save = el("button", "btn-primary mt-3 rounded bg-accent px-4 py-2 text-sm font-medium text-on", "Enregistrer");
  save.onclick = async () => {
    try {
      await api(`/guilds/${g.id}`, "PATCH", { name: input.value.trim() });
      setGsMessage("Nom enregistré.");
      await refreshGuild(g.id);
    } catch {
      setGsMessage("Impossible d'enregistrer (nom invalide ou droits insuffisants).", true);
      renderGuildSettings();
    }
  };
  const owner = guildMembers(g.id).find((m) => m.id === g.owner_id);
  body.append(label, save, gsMessage(), el("p", "mt-4 text-sm text-muted", `Propriétaire : ${owner ? `${owner.username}#${owner.discriminator}` : "—"}`));
}

function smallBtn(icon, title, onClick, disabled) {
  const b = el("button", "flex h-7 w-6 items-center justify-center text-muted transition-colors hover:text-hi disabled:opacity-30");
  b.title = title;
  b.disabled = disabled;
  b.append(el("i", `ph ${icon}`));
  b.onclick = onClick;
  return b;
}

async function roleCall(g, fn, errorText) {
  try { await fn(); } catch { setGsMessage(errorText, true); renderGuildSettings(); return; }
  await refreshGuild(g.id);
}

function renderGsRoles(g, body) {
  const top = myTop(g);
  const wrap = el("div", "flex gap-4");
  const left = el("div", "w-56 shrink-0");
  const add = el("button", "btn-primary mb-3 flex w-full items-center justify-center gap-2 rounded bg-accent px-3 py-2 text-sm font-medium text-on");
  add.append(el("i", "ph ph-plus"), el("span", "", "Créer un rôle"));
  add.onclick = () => roleCall(g, async () => {
    const r = await api(`/guilds/${g.id}/roles`, "POST", { name: "nouveau rôle" });
    gs.roleId = r.id;
    gs.draft = null;
    setGsMessage("");
  }, "Impossible de créer le rôle.");
  left.append(add);
  if (!g.roles.length) left.append(el("p", "text-sm text-muted", "Aucun rôle pour l'instant."));
  g.roles.forEach((r, i) => {
    const on = r.id === gs.roleId;
    const row = el("div", "mb-1 flex items-center rounded transition-colors " + (on ? "bg-hov" : "hover:bg-hov2"));
    const pick = el("button", "flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-sm");
    const dot = el("span", "h-3 w-3 shrink-0 rounded-full bg-muted");
    if (r.color) dot.style.background = r.color;
    pick.append(dot, el("span", "truncate " + (on ? "text-hi" : ""), r.name));
    pick.onclick = () => { gs.roleId = r.id; gs.draft = null; setGsMessage(""); renderGuildSettings(); };
    row.append(pick);
    if (r.position < top) {
      const above = g.roles[i - 1];
      const move = (delta) => roleCall(g, () => api(`/guilds/${g.id}/roles/${r.id}/move`, "POST", { delta }), "Impossible de déplacer le rôle.");
      row.append(
        smallBtn("ph-caret-up", "Monter", () => move(1), !above || above.position >= top),
        smallBtn("ph-caret-down", "Descendre", () => move(-1), i === g.roles.length - 1),
      );
    }
    left.append(row);
  });
  const right = el("div", "min-w-0 flex-1");
  const role = g.roles.find((r) => r.id === gs.roleId);
  if (role) renderRoleEditor(g, role, right, top);
  else right.append(el("p", "text-sm text-muted", "Sélectionne un rôle pour le modifier, ou crée-en un. Les rôles du haut priment sur ceux du bas."));
  wrap.append(left, right);
  body.append(wrap);
}

function swatchBtn(color, selected, disabled, onPick) {
  const b = el("button", "h-6 w-6 rounded-full transition-transform hover:scale-110 " +
    (selected ? "ring-2 ring-hi ring-offset-2 ring-offset-chat " : "") + (color ? "" : "border border-dashed border-muted"));
  b.type = "button";
  b.title = color || "Aucune couleur";
  if (color) b.style.background = color;
  b.disabled = disabled;
  b.onclick = onPick;
  return b;
}

function renderRoleEditor(g, role, box, top) {
  const editable = role.position < top;
  if (!gs.draft || gs.draft.id !== role.id) {
    gs.draft = { id: role.id, name: role.name, color: role.color, hoist: role.hoist, permissions: role.permissions };
  }
  const d = gs.draft;

  const nameLabel = el("label", "block text-xs font-semibold uppercase text-muted", "Nom du rôle");
  const nameInput = el("input", "field mt-2 w-full rounded-lg px-4 py-2.5 text-sm normal-case outline-none");
  nameInput.value = d.name;
  nameInput.maxLength = 32;
  nameInput.disabled = !editable;
  nameInput.oninput = () => { d.name = nameInput.value; };
  nameLabel.append(nameInput);

  const colorTitle = el("p", "mt-4 text-xs font-semibold uppercase text-muted", "Couleur");
  const colors = el("div", "mt-2 flex flex-wrap items-center gap-2");
  const pickColor = (c) => () => { d.color = c; renderGuildSettings(); };
  colors.append(swatchBtn("", d.color === "", !editable, pickColor("")));
  ROLE_COLORS.forEach((c) => colors.append(swatchBtn(c, d.color === c, !editable, pickColor(c))));
  const custom = document.createElement("input");
  custom.type = "color";
  custom.value = d.color || "#99aab5";
  custom.title = "Couleur personnalisée";
  custom.className = "h-6 w-8 cursor-pointer rounded border-0 bg-transparent p-0";
  custom.disabled = !editable;
  custom.onchange = () => { d.color = custom.value; renderGuildSettings(); };
  colors.append(custom);

  const hoist = toggleRow("Afficher séparément", "Liste ses membres en ligne dans un groupe à part.", d.hoist, (v) => { d.hoist = v; }, !editable);

  const permsTitle = el("p", "mt-3 text-xs font-semibold uppercase text-muted", "Permissions");
  const perms = el("div");
  for (const [bit, label, desc] of PERM_LABELS) {
    const lacking = !isOwner(g) && !can(g, bit) && !(d.permissions & bit); // on n'accorde pas ce qu'on n'a pas
    perms.append(toggleRow(label, desc, (d.permissions & bit) !== 0, (v) => {
      d.permissions = v ? d.permissions | bit : d.permissions & ~bit;
    }, !editable || lacking));
  }

  box.append(nameLabel, colorTitle, colors, hoist, permsTitle, perms);
  if (!editable) {
    box.append(el("p", "mt-3 text-sm text-muted", "Ce rôle est situé au même niveau que le tien ou au-dessus : tu ne peux pas le modifier."));
  } else {
    const actions = el("div", "mt-4 flex items-center gap-3");
    const save = el("button", "btn-primary rounded bg-accent px-4 py-2 text-sm font-medium text-on", "Enregistrer");
    save.onclick = () => roleCall(g, async () => {
      await api(`/guilds/${g.id}/roles/${role.id}`, "PATCH", { name: d.name.trim(), color: d.color, hoist: d.hoist, permissions: d.permissions });
      gs.draft = null;
      setGsMessage("Rôle enregistré.");
    }, "Impossible d'enregistrer le rôle (nom invalide ou droits insuffisants).");
    const del = el("button", "flex items-center gap-2 rounded border border-bad px-4 py-2 text-sm text-bad transition-colors hover:bg-bad hover:text-on");
    del.append(el("i", "ph ph-trash"), el("span", "", "Supprimer"));
    del.onclick = () => ask({
      title: `Supprimer le rôle « ${role.name} » ?`,
      text: "Les membres qui le portent le perdront.",
      input: false,
      ok: "Supprimer",
      onSubmit: async () => {
        try {
          await api(`/guilds/${g.id}/roles/${role.id}`, "DELETE");
          gs.roleId = null;
          gs.draft = null;
          setGsMessage("");
          await refreshGuild(g.id);
          return null;
        } catch { return "Suppression impossible."; }
      },
    });
    actions.append(save, del);
    box.append(actions);
  }
  box.append(gsMessage());
}

function renderGsMembers(g, body) {
  const top = myTop(g);
  body.append(el("p", "mb-2 text-sm text-muted", "Attribue ou retire des rôles aux membres. Tu ne peux gérer que les rôles et les membres situés sous ton propre rôle."));
  for (const m of [...guildMembers(g.id)].sort(byName)) {
    const editable = canEditMember(g, m);
    const row = el("div", "flex items-start gap-3 border-t border-line py-2.5");
    const info = el("div", "min-w-0 flex-1");
    const title = el("div", "truncate");
    title.append(el("span", "font-semibold text-hi", m.username), el("span", "text-sm text-muted", "#" + m.discriminator));
    const chips = el("div", "mt-1 flex flex-wrap items-center gap-1");
    for (const r of memberRoles(g, m)) {
      const removable = editable && r.position < top;
      const chip = el("span", "inline-flex items-center gap-1.5 rounded-full bg-hov2 px-2 py-0.5 text-xs text-hi");
      const dot = el("span", "h-2.5 w-2.5 rounded-full bg-muted");
      if (r.color) dot.style.background = r.color;
      chip.append(dot, el("span", "", r.name));
      if (removable) {
        const x = el("button", "text-muted transition-colors hover:text-bad");
        x.title = "Retirer ce rôle";
        x.append(el("i", "ph ph-x"));
        x.onclick = () => roleCall(g, () => api(`/guilds/${g.id}/members/${m.id}/roles/${r.id}`, "DELETE"), "Impossible de retirer ce rôle.");
        chip.append(x);
      }
      chips.append(chip);
    }
    if (editable) {
      const plus = el("button", "rounded-full border border-line px-2 py-0.5 text-xs text-muted transition-colors hover:text-hi", gs.pickFor === m.id ? "Fermer" : "+ Rôle");
      plus.onclick = () => { gs.pickFor = gs.pickFor === m.id ? null : m.id; renderGuildSettings(); };
      chips.append(plus);
    }
    info.append(title, chips);
    if (editable && gs.pickFor === m.id) {
      const free = g.roles.filter((r) => !m.role_ids.includes(r.id) && r.position < top);
      const picker = el("div", "mt-2 flex flex-wrap gap-1 rounded bg-hov2 p-2");
      if (!free.length) picker.append(el("span", "text-xs text-muted", "Aucun autre rôle disponible."));
      for (const r of free) {
        const b = el("button", "inline-flex items-center gap-1.5 rounded-full bg-hov px-2 py-0.5 text-xs text-hi transition-colors hover:brightness-125");
        const dot = el("span", "h-2.5 w-2.5 rounded-full bg-muted");
        if (r.color) dot.style.background = r.color;
        b.append(dot, el("span", "", r.name));
        b.onclick = () => roleCall(g, () => api(`/guilds/${g.id}/members/${m.id}/roles/${r.id}`, "PUT"), "Impossible d'attribuer ce rôle.");
        picker.append(b);
      }
      info.append(picker);
    }
    row.append(avatar(m, "h-9 w-9", "border-chat"), info);
    body.append(row);
  }
  body.append(gsMessage());
}

// ---------- Boîte de réception : notifications et 10 dernières mentions ----------
const inboxState = { tab: "notifications", anchor: null };
const inboxOpen = () => !$("inbox").classList.contains("hidden");
const seenKey = () => `arcane_seen_mention_${state.userId}`;
const eventsKey = () => `arcane_events_${state.userId}`;
const seenMention = () => Number(localStorage.getItem(seenKey()) || 0);
const unseenMentions = () => state.mentions.filter((m) => m.id > seenMention()).length;
const unseenEvents = () => state.events.filter((e) => !e.seen).length;

function loadEvents() {
  try { state.events = JSON.parse(localStorage.getItem(eventsKey()) || "[]"); } catch { state.events = []; }
}
function saveEvents() {
  try { localStorage.setItem(eventsKey(), JSON.stringify(state.events)); } catch { /* ignoré */ }
}
/** Ajoute une ligne au journal des notifications (ex. « X et toi êtes maintenant amis »). */
function pushEvent(text) {
  state.events.unshift({ id: Date.now(), text, ts: Math.floor(Date.now() / 1000), seen: false });
  state.events.length = Math.min(state.events.length, 20);
  saveEvents();
  updateBadge();
  if (inboxOpen()) renderInbox();
}

async function loadMentions() {
  try { state.mentions = await api("/mentions"); } catch { return; }
  updateBadge();
  if (inboxOpen()) renderInbox();
}
function addMention(ev) {
  const g = state.guilds.find((x) => x.id === ev.guild_id);
  const c = g && g.channels.find((x) => x.id === ev.channel_id);
  state.mentions.unshift({
    id: ev.id, channel_id: ev.channel_id, guild_id: ev.guild_id,
    guild_name: g ? g.name : "", channel_name: c ? c.name : "",
    author_id: ev.author_id, author: ev.author, content: ev.content, ts: ev.ts,
  });
  state.mentions.length = Math.min(state.mentions.length, 10);
  updateBadge();
  if (inboxOpen()) renderInbox();
}

function updateInboxBadge() {
  const total = state.friends.incoming.length + state.dms.reduce((n, d) => n + d.unread, 0) + unseenMentions() + unseenEvents();
  document.querySelectorAll(".js-inbox-badge").forEach((b) => {
    b.textContent = total > 99 ? "99+" : String(total);
    b.classList.toggle("hidden", total === 0);
  });
}

function timeAgo(ts) {
  const d = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (d < 60) return "à l'instant";
  if (d < 3600) return `il y a ${Math.floor(d / 60)} min`;
  if (d < 86400) return `il y a ${Math.floor(d / 3600)} h`;
  return `il y a ${Math.floor(d / 86400)} j`;
}

function inboxRow({ left, title, sub, meta, fresh = false, onClick, actions = [] }) {
  const row = el(onClick ? "button" : "div", "flex w-full items-start gap-3 rounded px-2 py-2 text-left transition-colors " + (onClick ? "hover:bg-hov2" : ""));
  const text = el("div", "min-w-0 flex-1");
  text.append(el("div", "truncate text-sm font-medium text-hi", title));
  if (sub) text.append(el("div", "line-clamp-2 break-words text-xs text-muted", sub));
  if (meta) text.append(el("div", "mt-0.5 text-xs text-muted", meta));
  row.append(left, text);
  if (fresh) row.append(el("span", "mt-1 h-2 w-2 shrink-0 rounded-full bg-accent"));
  actions.forEach(([icon, label, fn, tone]) => row.append(iconBtn(icon, label, fn, tone)));
  if (onClick) row.onclick = onClick;
  return row;
}
const inboxIcon = (icon) => {
  const d = el("div", "flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-hov text-hi");
  d.append(el("i", `ph ${icon} text-lg`));
  return d;
};
const inboxTitle = (text) => el("p", "px-2 pb-1 pt-3 text-xs font-semibold text-muted first:pt-1", text);

function renderInbox() {
  const box = $("inbox");
  const head = el("div", "flex items-center gap-1 border-b border-line px-3 py-2");
  head.append(el("p", "mr-auto font-semibold text-hi", "Boîte de réception"));
  const counts = { notifications: unseenEvents() + state.friends.incoming.length + state.dms.reduce((n, d) => n + d.unread, 0), mentions: unseenMentions() };
  for (const [id, label] of [["notifications", "Notifications"], ["mentions", "Mentions"]]) {
    const b = el("button", "inline-flex items-center gap-1.5 rounded px-2 py-1 text-sm transition-colors " +
      (inboxState.tab === id ? "bg-hov text-hi" : "text-muted hover:bg-hov2 hover:text-text"), label);
    if (counts[id]) b.append(el("span", "rounded-full bg-bad px-1.5 text-[10px] font-bold leading-4 text-on", String(counts[id])));
    b.onclick = () => { inboxState.tab = id; renderInbox(); };
    head.append(b);
  }
  const list = el("div", "max-h-[60vh] overflow-y-auto p-2");

  if (inboxState.tab === "notifications") {
    const f = state.friends;
    const unreadDms = state.dms.filter((d) => d.unread);
    if (f.incoming.length) {
      list.append(inboxTitle("Demandes d'ami"));
      for (const u of f.incoming) {
        list.append(inboxRow({
          left: avatar(u, "h-9 w-9", "border-menu"),
          title: `${u.username}#${u.discriminator}`,
          sub: "t'a envoyé une demande d'ami",
          actions: [
            ["ph-check", "Accepter", () => friendAction(() => api(`/friends/${u.id}/accept`, "POST")), "ok"],
            ["ph-x", "Refuser", () => friendAction(() => api(`/friends/${u.id}`, "DELETE")), "bad"],
          ],
        }));
      }
    }
    if (unreadDms.length) {
      list.append(inboxTitle("Messages privés non lus"));
      for (const d of unreadDms) {
        list.append(inboxRow({
          left: avatar(d.user, "h-9 w-9", "border-menu"),
          title: d.user.username,
          sub: `${d.unread} nouveau${d.unread > 1 ? "x" : ""} message${d.unread > 1 ? "s" : ""}`,
          meta: timeAgo(d.last_ts),
          onClick: () => { closeInbox(); openDm(d.id); },
        }));
      }
    }
    if (state.events.length) {
      list.append(inboxTitle("Récent"));
      for (const e of state.events) {
        list.append(inboxRow({ left: inboxIcon("ph-user-check"), title: e.text, meta: timeAgo(e.ts), fresh: !e.seen }));
      }
    }
    if (!list.children.length) list.append(el("p", "px-3 py-8 text-center text-sm text-muted", "Rien de nouveau pour l'instant."));
    if (unseenEvents()) { state.events.forEach((e) => { e.seen = true; }); saveEvents(); }
  } else {
    const seen = seenMention();
    if (!state.mentions.length) list.append(el("p", "px-3 py-8 text-center text-sm text-muted", "Aucune mention récente."));
    for (const m of state.mentions) {
      list.append(inboxRow({
        left: inboxIcon("ph-at"),
        title: `${m.author} dans #${m.channel_name}`,
        sub: m.content,
        meta: `${m.guild_name} · ${timeAgo(m.ts)}`,
        fresh: m.id > seen,
        onClick: () => goToMention(m),
      }));
    }
    const max = state.mentions.reduce((n, m) => Math.max(n, m.id), 0);
    if (max > seen) { try { localStorage.setItem(seenKey(), String(max)); } catch { /* ignoré */ } }
  }
  box.replaceChildren(head, list);
  updateBadge();
}

function goToMention(m) {
  closeInbox();
  if (!state.guilds.some((g) => g.id === m.guild_id)) return;
  selectGuild(m.guild_id);
  const g = currentGuild();
  if (g && g.channels.some((c) => c.id === m.channel_id)) selectChannel(m.channel_id);
}

function closeInbox() { $("inbox").classList.add("hidden"); inboxState.anchor = null; }
function openInbox(anchor) {
  if (inboxOpen() && inboxState.anchor === anchor) { closeInbox(); return; }
  closeMenu();
  inboxState.anchor = anchor;
  renderInbox();
  const box = $("inbox");
  box.classList.remove("hidden");
  const r = anchor.getBoundingClientRect();
  box.style.left = Math.max(8, Math.min(r.right - box.offsetWidth, innerWidth - box.offsetWidth - 8)) + "px";
  box.style.top = r.bottom + 8 + "px";
}
document.querySelectorAll(".js-inbox-btn").forEach((b) => b.addEventListener("click", () => openInbox(b)));
document.addEventListener("click", (e) => {
  if (!inboxOpen()) return;
  const path = e.composedPath();
  if (path.includes($("inbox")) || (inboxState.anchor && path.includes(inboxState.anchor))) return;
  closeInbox();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeInbox(); closeMenu(); } });

// Page et script de versions différentes : on le dit clairement
window.addEventListener("load", () => {
  if (missingIds.size) {
    showBanner(`index.html et app.js ne sont pas de la même version (éléments manquants : ${[...missingIds].join(", ")}). Remplace les deux fichiers par ceux de la dernière archive.`);
  }
});

// ---------- Démarrage ----------
state.showMembers = localStorage.getItem("arcane_members") !== "off";
applyMembersPanel();
applyFx(false);
renderSoundSettings();
renderDesktopSettings();
renderHomeAll();
// Reconnexion automatique si un jeton est déjà stocké
const savedToken = localStorage.getItem("token"), savedServer = localStorage.getItem("server");
if (savedToken && savedServer) start(savedServer, savedToken);
