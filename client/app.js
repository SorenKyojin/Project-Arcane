// Client web pur : identique dans le navigateur (PWA) et dans la coque Tauri.
window.ARCANE_JS = 15; // numéro de version de ce fichier (contrôlé par index.html)
const CLIENT_BUILD = 15;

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
  profiles: new Map(),   // id d'utilisateur -> profil (undefined : pas encore chargé, null : introuvable)
};
let ws = null;
let modalHandler = null;
let authMode = "login";

// ---------- Bandeau d'information et erreurs inattendues ----------
const CLIENT_API_VERSION = 14;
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

/** Statut « Indisponible » (pastille rouge) : tous les sons et notifications du bureau sont coupés. */
function isDnd() { return !!(state.me && state.me.status === "dnd"); }

function playSound(src, { bypassMute = false, throttleMs = 400 } = {}) {
  if (!bypassMute && (!soundPrefs.soundEnabled || isDnd())) return;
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
  if (!force && (isDnd() || document.hasFocus())) return; // « Indisponible » : silence ; sinon tu as déjà Arcane sous les yeux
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
        : { 409: "Ce pseudo existe déjà avec ce discriminant.", 400: "Pseudo (2 à 16 caractères, sans #), discriminant (3 à 5 lettres ou chiffres) ou mot de passe (8 caractères minimum) invalide." };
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
    members: new Map(), mentions: [], events: [], profiles: new Map(),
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
  $("me-sub").textContent = "#" + state.me.discriminator;
  $("btn-user-card").dataset.openProfile = String(state.me.id);
  refreshOwnStatusUi();
  refreshOwnProfileUi();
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
    case "guild_added": addOrRefreshGuild(ev.guild_id); break;
    case "gallery_changed":
      if (galOpen() && gal.tab === ev.kind) loadGallery(ev.kind);
      break;
    case "profile_updated":
      state.profiles.delete(ev.user_id);
      ensureProfiles([ev.user_id]);
      break;
    case "presence": setPresence(ev.user_id, ev.online, ev.status); break;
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
  const dot = el("span", `status-dot absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 ${border}`);
  dot.dataset.status = statusOf(u);
  wrap.append(avatarFace(u.id, u.username, "h-full w-full"), dot);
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
      nameSpan(dm.user.id, dm.user.username, "min-w-0 flex-1 truncate " + (dm.unread ? "font-semibold" : "")),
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
    $("dm-title").dataset.openProfile = String(dm.user.id);
    $("dm-title").dataset.profileSide = "below";
    $("dm-title").dataset.nameUid = String(dm.user.id);
    $("dm-title").dataset.fallback = dm.user.username;
    fillName($("dm-title"));
    $("dm-tag").textContent = `${dm.user.username}#${dm.user.discriminator}`;
    $("dm-input").placeholder = `Envoyer un message à ${displayName(dm.user.id, dm.user.username)}`;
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
  name.append(nameSpan(u.id, u.username, "font-semibold text-hi"));
  info.append(name, el("div", "text-xs text-muted", `${u.username}#${u.discriminator} · ${status}`));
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
      sections = [["En ligne", users, (u) => userRow(u, statusLabel(u), friendActions(u))]];
      empty = ["Personne n'est en ligne pour l'instant.", "Tes amis connectés apparaîtront ici."];
      break;
    }
    case "all":
      sections = [["Tous les amis", sortedFriends, (u) => userRow(u, statusLabel(u), friendActions(u))]];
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

function setPresence(uid, online, status) {
  const st = status || (online ? "online" : "offline");
  const upd = (u) => { if (u.id === uid) { u.online = st !== "offline"; u.status = st; } };
  Object.values(state.friends).forEach((list) => list.forEach(upd));
  state.dms.forEach((d) => upd(d.user));
  state.members.forEach((list) => list.forEach(upd));
  const prof = state.profiles.get(uid);
  if (prof) prof.status = st;
  if (state.me && uid === state.me.id) { state.me.status = st; state.me.online = st !== "offline"; refreshOwnStatusUi(); }
  renderMembers();
  renderHomeAll();
  if (profilePopOpen() && popState.uid === uid) renderProfilePopContent();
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
      title: displayName(dm.user.id, dm.user.username),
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
    if (g.icon) paintCropped(b, resolveUrl(g.icon), g.icon_crop, 1);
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

  const left = grouped ? el("div", "w-10 shrink-0") : avatarFace(author_id, author, "h-10 w-10 shrink-0 font-medium");
  if (!grouped && author_id != null) { left.dataset.openProfile = String(author_id); left.dataset.profileSide = "right"; }

  const body = el("div", "min-w-0");
  if (!grouped) {
    const head = el("div");
    head.append(
      authorSpan(author, author_id, box),
      el("span", "text-xs text-muted", new Date(ts * 1000).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })),
    );
    body.append(head);
  }
  const rendered = renderContent(content, box.id === "messages" ? currentGuild() : null); // nœuds de texte : pas d'injection HTML
  const textEl = el("p", "whitespace-pre-wrap break-words");
  textEl.append(rendered.frag);
  body.append(textEl);
  if (rendered.mentionsMe && author_id !== state.userId) row.classList.add("msg-mentioned");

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

// (la fenêtre de création d'un serveur est définie plus bas : « Création d'un serveur »)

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
  closeSuggest();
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

// ---------- Profils : avatars, bannières, fonds et pseudonymes stylés ----------
const DEFAULT_AVATARS = ["blobby1.png", "blobby2.png", "blobby3.png", "blobby4.png", "blobby5.png"];
const FONT_STACKS = {
  default: "",
  serif: "Georgia, 'Times New Roman', serif",
  mono: "Consolas, 'Courier New', monospace",
  rounded: "'Arial Rounded MT Bold', Nunito, 'Trebuchet MS', sans-serif",
  script: "'Segoe Script', 'Brush Script MT', 'Snell Roundhand', cursive",
  display: "Impact, 'Arial Black', sans-serif",
  elegant: "'Palatino Linotype', 'Book Antiqua', Palatino, serif",
  tech: "Bahnschrift, 'Lucida Console', monospace",
  // polices Google Fonts, hébergées localement (client/vendor/fonts, voir scripts/copy-fonts.js)
  gothic: "'Grenze Gotisch', 'Old English Text MT', serif",
  doom: "'Pirata One', 'Grenze Gotisch', serif",
  metal: "'New Rocker', 'Pirata One', serif",
};
const NEW_FONTS = ["gothic", "doom", "metal"]; // signalées par une pastille dans la grille
const FONT_LABELS = { default: "Par défaut", serif: "Classique (serif)", mono: "Machine (mono)", rounded: "Arrondie", script: "Manuscrite", display: "Affiche", elegant: "Élégante", tech: "Technique", gothic: "Gothique", doom: "Doom", metal: "Metal" };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clone = (o) => JSON.parse(JSON.stringify(o));
const gradientCss = (g) => (g.stops.length === 1
  ? `linear-gradient(${g.angle}deg, ${g.stops[0].color}, ${g.stops[0].color})`
  : `linear-gradient(${g.angle}deg, ${g.stops.map((s) => `${s.color} ${s.pos}%`).join(", ")})`);
const bgCss = (bg) => (!bg ? "" : bg.kind === "solid" ? bg.stops[0].color : gradientCss(bg));
function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}
const resolveUrl = (u) => (!u ? "" : /^(blob:|data:|https?:)/.test(u) ? u : state.base + u);

// ----- Images cadrées : l'image d'origine est conservée, le cadrage (décalage, zoom, rotation) est appliqué à l'affichage.
// Cela fonctionne aussi pour les GIF animés, sans les réencoder.
function cropLayout(crop, boxAr) {
  const ar = crop && crop.ar > 0 ? crop.ar : boxAr;
  const wide = ar >= boxAr;
  return {
    w: wide ? (ar / boxAr) * 100 : 100, h: wide ? 100 : (boxAr / ar) * 100,
    x: crop ? crop.x : 0, y: crop ? crop.y : 0, s: crop ? crop.s : 1, r: crop ? crop.r : 0,
  };
}
function applyCropVars(img, crop, boxAr) {
  const c = cropLayout(crop, boxAr);
  img.style.width = c.w + "%";
  img.style.height = c.h + "%";
  img.style.setProperty("--x", String(c.x));
  img.style.setProperty("--y", String(c.y));
  img.style.setProperty("--s", String(c.s));
  img.style.setProperty("--r", String(c.r));
}
function paintCropped(box, url, crop, boxAr) {
  box.classList.add("crop-box");
  const img = document.createElement("img");
  img.className = "crop-img";
  img.draggable = false;
  img.alt = "";
  img.src = url;
  applyCropVars(img, crop, boxAr);
  box.replaceChildren(img);
}
function updateCrop(box, crop, boxAr) {
  const img = box.querySelector(".crop-img");
  if (img) applyCropVars(img, crop, boxAr);
}

// ----- Cache des profils (chargés à la demande, par lots)
const profilePending = new Set();
let profileTimer = null;
function ensureProfiles(ids) {
  for (const id of ids) if (Number.isFinite(id) && !state.profiles.has(id)) profilePending.add(id);
  if (profileTimer || !profilePending.size || !state.token) return;
  profileTimer = setTimeout(async () => {
    profileTimer = null;
    const batch = [...profilePending].slice(0, 100);
    batch.forEach((id) => profilePending.delete(id));
    try {
      const list = await api(`/profiles?ids=${batch.join(",")}`);
      list.forEach((p) => state.profiles.set(p.id, p));
      batch.forEach((id) => { if (!state.profiles.has(id)) state.profiles.set(id, null); }); // introuvable ou invisible
      batch.forEach(hydrateProfile);
    } catch {
      // serveur injoignable ou trop ancien : pas de nouvelle tentative immédiate (évite de le harceler), on réessaiera dans 30 s
      batch.forEach((id) => state.profiles.set(id, null));
      setTimeout(() => batch.forEach((id) => { if (state.profiles.get(id) === null) state.profiles.delete(id); }), 30000);
    }
    if (profilePending.size) ensureProfiles([]);
  }, 30);
}

/** Met à jour, partout où ils sont affichés, l'avatar et le pseudonyme d'un utilisateur. */
function hydrateProfile(uid) {
  document.querySelectorAll(`[data-avatar-uid="${uid}"]`).forEach((f) => fillAvatar(f, uid, f.dataset.fallback));
  document.querySelectorAll(`[data-name-uid="${uid}"]`).forEach((n) => fillName(n));
  if (state.me && uid === state.me.id) refreshOwnProfileUi();
  if (applyIdentity(uid)) { renderMembers(); renderHomeAll(); }
}

/** Reporte le pseudo et le discriminant actuels d'un utilisateur dans les listes déjà chargées. */
function applyIdentity(uid) {
  const p = state.profiles.get(uid);
  if (!p || !p.username) return false;
  let changed = false;
  const upd = (u) => {
    if (u.id === uid && (u.username !== p.username || u.discriminator !== p.discriminator)) {
      u.username = p.username;
      u.discriminator = p.discriminator;
      changed = true;
    }
  };
  Object.values(state.friends).forEach((list) => list.forEach(upd));
  state.dms.forEach((d) => upd(d.user));
  state.members.forEach((list) => list.forEach(upd));
  if (state.me && state.me.id === uid) { upd(state.me); refreshOwnIdentityUi(); }
  return changed;
}
function refreshOwnIdentityUi() {
  if (!state.me) return;
  const tag = `${state.me.username}#${state.me.discriminator}`;
  $("me-sub").textContent = "#" + state.me.discriminator;
  $("me-tag").textContent = tag;
  $("my-tag-inline").textContent = tag;
  refreshOwnProfileUi();
}

function fillAvatar(face, uid, name) {
  face.dataset.avatarUid = String(uid);
  face.dataset.fallback = name || "?";
  const p = state.profiles.get(uid);
  if (p && p.avatar) { paintCropped(face, resolveUrl(p.avatar), p.avatar_crop, 1); return; }
  face.classList.remove("crop-box");
  face.replaceChildren();
  face.textContent = (name || "?").slice(0, 1).toUpperCase();
  if (p === undefined) ensureProfiles([uid]);
}
function avatarFace(uid, name, cls) {
  const face = el("div", "flex items-center justify-center rounded-full bg-accent text-sm font-medium text-on " + cls);
  fillAvatar(face, uid, name);
  return face;
}

// ----- Pseudonyme d'affichage et son style
// Directions de l'animation : sens du déplacement de l'arc-en-ciel (prisme) ou du reflet (phare).
// ang : angle du dégradé (dans le sens du déplacement) ; size : taille du motif ; from/to : positions de départ et d'arrivée.
const DIR_ICONS = { nw: "ph-arrow-up-left", up: "ph-arrow-up", ne: "ph-arrow-up-right", left: "ph-arrow-left", right: "ph-arrow-right", sw: "ph-arrow-down-left", down: "ph-arrow-down", se: "ph-arrow-down-right" };
const DIR_LABELS = { nw: "Vers le haut à gauche", up: "Vers le haut", ne: "Vers le haut à droite", left: "Vers la gauche", right: "Vers la droite", sw: "Vers le bas à gauche", down: "Vers le bas", se: "Vers le bas à droite" };
const RAINBOW = ["#ff3b3b", "#ff9f1a", "#ffe14d", "#3ddc6a", "#2ec5ff", "#5b6bff", "#b05bff"];
// prisme : le motif contient deux cycles et glisse d'exactement un cycle, la boucle est donc sans à-coup
const PRISM_SPEC = {
  right: { ang: 90, size: "200% 100%", from: "100% 0%", to: "0% 0%" },
  left: { ang: 270, size: "200% 100%", from: "0% 0%", to: "100% 0%" },
  down: { ang: 180, size: "100% 400%", from: "0% 66.667%", to: "0% 0%" },
  up: { ang: 0, size: "100% 400%", from: "0% 0%", to: "0% 66.667%" },
  se: { ang: 135, size: "200% 200%", from: "100% 100%", to: "0% 0%" },
  nw: { ang: 315, size: "200% 200%", from: "0% 0%", to: "100% 100%" },
  ne: { ang: 45, size: "200% 200%", from: "100% 0%", to: "0% 100%" },
  sw: { ang: 225, size: "200% 200%", from: "0% 100%", to: "100% 0%" },
};
// phare : une bande lumineuse (motif trois fois plus grand que le texte) traverse le texte de part en part, puis fait une pause
const BEACON_SPEC = {
  right: { ang: 90, size: "300% 100%", from: "85% 0%", to: "15% 0%" },
  left: { ang: 270, size: "300% 100%", from: "15% 0%", to: "85% 0%" },
  down: { ang: 180, size: "100% 300%", from: "0% 85%", to: "0% 15%" },
  up: { ang: 0, size: "100% 300%", from: "0% 15%", to: "0% 85%" },
  se: { ang: 135, size: "300% 300%", from: "85% 85%", to: "15% 15%" },
  nw: { ang: 315, size: "300% 300%", from: "15% 15%", to: "85% 85%" },
  ne: { ang: 45, size: "300% 300%", from: "85% 15%", to: "15% 85%" },
  sw: { ang: 225, size: "300% 300%", from: "15% 85%", to: "85% 15%" },
};

function applyNameStyle(node, st, roleColor = "") {
  const css = node.style;
  css.color = roleColor || "";
  css.fontFamily = "";
  css.fontSynthesis = "";
  css.backgroundImage = "";
  css.backgroundSize = "";
  css.backgroundRepeat = "";
  css.backgroundPosition = "";
  css.webkitBackgroundClip = "";
  css.backgroundClip = "";
  css.webkitTextFillColor = "";
  css.filter = "";
  css.removeProperty("--p-from");
  css.removeProperty("--p-to");
  node.classList.remove("name-anim", "name-prism", "name-beacon");
  if (!st) return;
  if (FONT_STACKS[st.font]) {
    css.fontFamily = FONT_STACKS[st.font];
    if (NEW_FONTS.includes(st.font)) css.fontSynthesis = "none"; // ces polices n'ont pas de version grasse : pas de faux gras
  }
  const first = st.stops[0].color;
  const clipText = () => { css.webkitBackgroundClip = "text"; css.backgroundClip = "text"; css.webkitTextFillColor = "transparent"; };
  if (st.kind === "solid") {
    css.color = first;
  } else if (st.kind === "gradient" || st.kind === "animated") {
    css.backgroundImage = gradientCss(st);
    clipText();
    if (st.kind === "animated") { css.backgroundSize = "300% 100%"; node.classList.add("name-anim"); }
  } else if (st.kind === "prism") {
    const sp = PRISM_SPEC[st.dir] || PRISM_SPEC.right;
    css.backgroundImage = `linear-gradient(${sp.ang}deg, ${[...RAINBOW, ...RAINBOW, RAINBOW[0]].join(", ")})`;
    css.backgroundSize = sp.size;
    css.setProperty("--p-from", sp.from);
    css.setProperty("--p-to", sp.to);
    clipText();
    node.classList.add("name-prism");
  } else if (st.kind === "beacon") {
    const sp = BEACON_SPEC[st.dir] || BEACON_SPEC.right;
    const base = st.stops.length > 1 ? gradientCss(st) : `linear-gradient(${first}, ${first})`;
    css.backgroundImage = `linear-gradient(${sp.ang}deg, transparent 42%, rgba(255, 238, 140, 0.95) 50%, transparent 58%), ${base}`;
    css.backgroundSize = `${sp.size}, 100% 100%`;
    css.backgroundRepeat = "no-repeat, no-repeat";
    css.backgroundPosition = `${sp.from}, 0% 0%`; // animations coupées : la bande reste hors du texte
    css.setProperty("--p-from", sp.from);
    css.setProperty("--p-to", sp.to);
    clipText();
    node.classList.add("name-beacon");
  }
  if (st.effect === "glow") css.filter = `drop-shadow(0 0 6px ${first})`;
  else if (st.effect === "shadow") css.filter = "drop-shadow(1px 1px 1px rgba(0,0,0,.7))";
}
/** Pseudonyme d'affichage s'il existe, sinon pseudo (texte brut, pour les titres et notifications). */
function displayName(uid, username) {
  const p = state.profiles.get(uid);
  return (p && (p.display_name || p.username)) || username;
}
function fillName(node) {
  const uid = Number(node.dataset.nameUid);
  const p = state.profiles.get(uid);
  node.textContent = (p && (p.display_name || p.username)) || node.dataset.fallback;
  applyNameStyle(node, p && p.name_style, node.dataset.roleColor || "");
  if (p === undefined) ensureProfiles([uid]);
}
function nameSpan(uid, username, cls = "", roleColor = "") {
  const s = el("span", cls);
  s.dataset.nameUid = String(uid);
  s.dataset.fallback = username;
  if (roleColor) s.dataset.roleColor = roleColor;
  fillName(s);
  return s;
}
function refreshOwnProfileUi() {
  if (!state.me) return;
  fillAvatar($("me-avatar"), state.me.id, state.me.username);
  const n = $("me-name");
  n.dataset.nameUid = String(state.me.id);
  n.dataset.fallback = state.me.username;
  fillName(n);
}

// ----- Carte de profil (aperçu de l'éditeur ; prête pour l'affichage du profil)
function renderProfileCard(p, user, opts = {}) {
  const username = p.username || (user && user.username) || "Utilisateur";
  const disc = p.discriminator || (user && user.discriminator) || "";
  const card = el("div", "profile-card" + (opts.big ? " is-big" : ""));
  card.style.background = bgCss(p.bg) || "rgb(var(--c-menu))";
  const lum = p.bg ? p.bg.stops.reduce((n, s) => n + luminance(s.color), 0) / p.bg.stops.length : 0.1;
  card.style.color = lum > 0.62 ? "#15161a" : "#f5f6fa";
  const banner = el("div", "banner-box");
  if (p.banner) paintCropped(banner, resolveUrl(p.banner), p.banner_crop, 2.5);
  else banner.style.background = "rgba(0,0,0,.28)";
  const avatarBox = el("div", "profile-card-avatar");
  const face = el("div", "profile-card-face");
  if (p.avatar) paintCropped(face, resolveUrl(p.avatar), p.avatar_crop, 1);
  avatarBox.append(face);
  if (opts.status) {
    const dot = el("span", "status-dot profile-card-dot");
    dot.dataset.status = opts.status;
    avatarBox.append(dot);
  }
  const body = el("div", "px-4 pb-4");
  const name = el("div", "profile-card-name font-bold leading-tight");
  const nameNode = el("span", "", p.display_name || username);
  applyNameStyle(nameNode, p.name_style);
  name.append(nameNode);
  body.append(avatarBox, name, el("div", "text-sm opacity-70", disc ? `${username}#${disc}` : username));
  if (opts.status) {
    const row = el("div", "mt-2 flex items-center gap-2 text-sm");
    const dot = el("span", "status-dot h-2.5 w-2.5 rounded-full");
    dot.dataset.status = opts.status;
    row.append(dot, el("span", "opacity-90", STATUS_LABEL[opts.status] || "Hors ligne"));
    body.append(row);
  }
  if (opts.roles && opts.roles.length) {
    body.append(el("div", "mt-3 text-xs font-semibold uppercase opacity-60", "Rôles"));
    const chips = el("div", "mt-1 flex flex-wrap gap-1");
    for (const r of opts.roles) {
      const chip = el("span", "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs");
      chip.style.background = "rgba(128,128,128,.25)";
      const dot = el("span", "h-2.5 w-2.5 rounded-full");
      dot.style.background = r.color || "#80848e";
      chip.append(dot, el("span", "", r.name));
      chips.append(chip);
    }
    body.append(chips);
  }
  card.append(banner, body);
  return card;
}

// ----- Petits composants d'interface de l'éditeur
function peSection(title, content) {
  const s = el("section", "mb-6");
  s.append(el("p", "mb-2 text-xs font-semibold uppercase text-muted", title), content);
  return s;
}
function labeled(label, control) {
  const l = el("div", "space-y-1");
  l.append(el("p", "text-xs text-muted", label), control);
  return l;
}
function selectEl(options, value, onChange) {
  const wrap = el("div", "relative");
  const sel = el("select", "field w-full appearance-none rounded px-3 py-2 pr-9 text-sm outline-none");
  for (const [v, label] of options) { const o = el("option", "", label); o.value = v; sel.append(o); }
  sel.value = value;
  sel.onchange = () => onChange(sel.value);
  wrap.append(sel, el("i", "ph ph-caret-down pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted"));
  return wrap;
}
function rangeInput(min, max, step, value, onInput) {
  const r = document.createElement("input");
  r.type = "range"; r.min = String(min); r.max = String(max); r.step = String(step); r.value = String(value);
  r.className = "w-full";
  r.sync = () => r.style.setProperty("--pct", ((Number(r.value) - Number(r.min)) / (Number(r.max) - Number(r.min))) * 100 + "%");
  r.sync();
  r.oninput = () => { r.sync(); onInput(Number(r.value)); };
  return r;
}
function colorInput(value, onInput) {
  const c = document.createElement("input");
  c.type = "color"; c.value = value; c.className = "color-swatch";
  c.oninput = () => onInput(c.value);
  return c;
}
function fileButton(label, accept, onFile) {
  const l = el("label", "inline-flex cursor-pointer items-center gap-2 rounded bg-hov2 px-3 py-2 text-sm text-hi transition-colors hover:bg-hov");
  l.append(el("i", "ph ph-upload-simple text-base"), el("span", "", label));
  const input = document.createElement("input");
  input.type = "file"; input.accept = accept; input.className = "hidden";
  input.onchange = () => { if (input.files && input.files[0]) onFile(input.files[0]); input.value = ""; };
  l.append(input);
  return l;
}
function textButton(icon, label, onClick, extra = "") {
  const b = el("button", "inline-flex items-center gap-1.5 rounded bg-hov2 px-3 py-1.5 text-sm text-hi transition-colors hover:bg-hov disabled:opacity-40 " + extra);
  b.type = "button";
  b.append(el("i", `ph ${icon}`), el("span", "", label));
  b.onclick = onClick;
  return b;
}

// ----- Éditeur de dégradé : poignées glissables le long de l'axe du dégradé (comme l'éditeur de thème de profil de Discord)
function axisOf(angle, w, h) {
  const t = (angle * Math.PI) / 180;
  const dx = Math.sin(t), dy = -Math.cos(t);
  return { dx, dy, L: Math.abs(w * dx) + Math.abs(h * dy) || 1 };
}
function gradientEditor(g, { minStops = 2, maxStops = 4, height = "h-36", onChange }) {
  const wrap = el("div", "space-y-3");
  const box = el("div", `relative w-full max-w-xs rounded-lg ${height}`);
  const handles = [];
  const raf = (f) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(f) : setTimeout(f, 0));
  const layout = () => {
    const w = box.clientWidth || 320, h = box.clientHeight || 144;
    const { dx, dy, L } = axisOf(g.angle, w, h);
    g.stops.forEach((st, i) => {
      const hd = handles[i];
      if (!hd) return;
      hd.style.left = w / 2 + (st.pos / 100 - 0.5) * L * dx + "px";
      hd.style.top = h / 2 + (st.pos / 100 - 0.5) * L * dy + "px";
      hd.style.background = st.color;
    });
  };
  const paint = () => { box.style.background = gradientCss(g); layout(); };
  const change = () => { paint(); onChange(); };
  const add = textButton("ph-plus", "Ajouter une couleur", () => {
    if (g.stops.length >= maxStops) return;
    g.stops.push({ color: "#ffffff", pos: 50 });
    g.stops.sort((p, q) => p.pos - q.pos);
    build();
    change();
  });
  const updateAdd = () => { add.disabled = g.stops.length >= maxStops; };

  function build() {
    box.replaceChildren();
    handles.length = 0;
    g.stops.forEach((st, i) => {
      const hd = el("div", "grad-handle");
      hd.title = "Glisser : déplacer · clic : changer la couleur" + (g.stops.length > minStops ? " · double-clic : supprimer" : "");
      const input = colorInput(st.color, (v) => { st.color = v; change(); });
      input.className = "grad-color";
      hd.append(input);
      let moved = false;
      hd.addEventListener("click", (e) => { if (moved) { e.preventDefault(); e.stopPropagation(); moved = false; } }, true); // après un glissement, pas de sélecteur de couleur
      hd.addEventListener("dblclick", () => {
        if (g.stops.length <= minStops) return;
        g.stops.splice(i, 1);
        build();
        change();
      });
      hd.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        const sx = e.clientX, sy = e.clientY;
        moved = false;
        const move = (ev) => {
          if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
          moved = true;
          const r = box.getBoundingClientRect();
          const w = r.width || 320, h = r.height || 144;
          const { dx, dy, L } = axisOf(g.angle, w, h);
          const px = ev.clientX - r.left - w / 2, py = ev.clientY - r.top - h / 2;
          st.pos = Math.round(clamp(((px * dx + py * dy) / L + 0.5) * 100, 0, 100));
          change();
        };
        const up = () => {
          document.removeEventListener("pointermove", move);
          document.removeEventListener("pointerup", up);
          document.removeEventListener("pointercancel", up);
          if (moved) { g.stops.sort((p, q) => p.pos - q.pos); build(); change(); }
        };
        document.addEventListener("pointermove", move);
        document.addEventListener("pointerup", up);
        document.addEventListener("pointercancel", up);
      });
      box.append(hd);
      handles.push(hd);
    });
    updateAdd();
    paint();
    raf(layout);
  }

  const angleText = el("p", "text-xs text-muted", `Angle : ${g.angle}°`);
  const angle = rangeInput(0, 360, 1, g.angle, (v) => { g.angle = v; angleText.textContent = `Angle : ${v}°`; change(); });
  build();
  const angleRow = el("div", "space-y-1");
  angleRow.append(angleText, angle);
  wrap.append(box, add, angleRow);
  return wrap;
}

// ----- Zone de cadrage : glisser pour déplacer, molette ou curseur pour zoomer, boutons et curseur pour tourner
function cropperBlock({ boxAr, width, url, crop, onChange }) {
  const wrap = el("div", "space-y-2");
  const box = el("div", "crop-edit rounded-lg");
  box.style.width = width + "px";
  box.style.aspectRatio = String(boxAr);
  paintCropped(box, url, crop, boxAr);
  const upd = () => { updateCrop(box, crop, boxAr); onChange(); };
  box.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = { sx: e.clientX, sy: e.clientY, x: crop.x, y: crop.y };
    const move = (ev) => {
      const r = box.getBoundingClientRect();
      crop.x = start.x + (ev.clientX - start.sx) / (r.width || 1);
      crop.y = start.y + (ev.clientY - start.sy) / (r.height || 1);
      upd();
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
  });
  const zoom = rangeInput(0.2, 6, 0.01, crop.s, (v) => { crop.s = v; upd(); });
  const rot = rangeInput(-180, 180, 1, crop.r, (v) => { crop.r = v; upd(); });
  box.addEventListener("wheel", (e) => {
    e.preventDefault();
    crop.s = clamp(crop.s * (e.deltaY < 0 ? 1.06 : 0.94), 0.2, 6);
    zoom.value = String(crop.s);
    zoom.sync();
    upd();
  }, { passive: false });
  const turn = (deg) => { crop.r = ((crop.r + deg + 540) % 360) - 180; rot.value = String(crop.r); rot.sync(); upd(); };
  const reset = () => { Object.assign(crop, { x: 0, y: 0, s: 1, r: 0 }); zoom.value = "1"; rot.value = "0"; zoom.sync(); rot.sync(); upd(); };
  const buttons = el("div", "flex flex-wrap gap-2");
  buttons.append(
    textButton("ph-arrow-counter-clockwise", "-90°", () => turn(-90)),
    textButton("ph-arrow-clockwise", "+90°", () => turn(90)),
    textButton("ph-arrows-counter-clockwise", "Réinitialiser", reset),
  );
  wrap.append(box, el("p", "text-xs text-muted", "Glisse l'image pour la déplacer, molette ou curseur pour zoomer."), labeled("Zoom", zoom), labeled("Rotation", rot), buttons);
  return wrap;
}

// ----- Envoi des images
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image illisible"));
    img.src = url;
  });
}
/** Prépare une image avant l'envoi : les GIF sont envoyés tels quels (animation conservée), les autres images sont réduites si elles sont très grandes. */
async function prepareUpload(file) {
  const url = URL.createObjectURL(file);
  const img = await loadImage(url);
  const ar = img.naturalWidth / img.naturalHeight;
  if (file.type === "image/gif") return { blob: file, ar, url };
  const maxDim = 1600;
  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
  if (scale === 1 && file.size <= 1500000) return { blob: file, ar, url };
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((res) => canvas.toBlob(res, "image/webp", 0.9));
  return { blob: blob || file, ar: canvas.width / canvas.height, url };
}
async function uploadBlob(path, blob) {
  const res = await fetch(`${state.base}/api${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${state.token}`, "Content-Type": blob.type || "application/octet-stream" },
    body: blob,
  });
  if (res.status === 401) { logout(); throw new Error("401"); }
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

// ----- Éditeur de profil
const pe = { d: null, busy: false, draw: {}, timer: null };
const defNameStyle = (kind) => ({
  font: "default", kind, angle: 90, effect: "none", dir: "right",
  stops: kind === "solid" || kind === "prism" ? [{ color: "#ffffff", pos: 0 }]
    : kind === "beacon" ? [{ color: "#9db4ff", pos: 0 }]
    : [{ color: "#7aa2ff", pos: 0 }, { color: "#d36bff", pos: 100 }],
});
const defBg = (kind) => ({
  kind, angle: 180,
  stops: kind === "solid" ? [{ color: "#3a3f8f", pos: 0 }] : [{ color: "#4b3fb8", pos: 0 }, { color: "#b8453f", pos: 100 }],
});
function switchKind(obj, kind) {
  obj.kind = kind;
  if (kind === "solid" || kind === "prism") obj.stops = [obj.stops[0]];
  else if (kind !== "beacon" && obj.stops.length < 2) obj.stops.push({ color: "#d36bff", pos: 100 }); // le phare accepte une seule couleur
  if ((kind === "prism" || kind === "beacon") && !obj.dir) obj.dir = "right";
  return obj;
}

function fallbackProfile() {
  return { id: state.userId, display_name: "", avatar: `/df_pfp/${DEFAULT_AVATARS[Math.abs(state.userId) % DEFAULT_AVATARS.length]}`, avatar_crop: null, banner: null, banner_crop: null, bg: null, name_style: null };
}
const peAvatarCustom = () => !!pe.d.avatar.file || (!pe.d.avatar.defaultName && !!pe.d.avatar.url && pe.d.avatar.url.startsWith("/uploads/"));
const peAvatarSrc = () => (pe.d.avatar.file ? pe.d.avatar.file.url : pe.d.avatar.defaultName ? `/df_pfp/${pe.d.avatar.defaultName}` : pe.d.avatar.url);
const peAvatarCrop = () => (peAvatarCustom() ? pe.d.avatar.crop : null);
const peBannerSrc = () => (pe.d.banner.removed ? null : pe.d.banner.file ? pe.d.banner.file.url : pe.d.banner.url);
const peBannerCrop = () => (peBannerSrc() ? pe.d.banner.crop : null);

function setPeMsg(text, bad = false) {
  const m = $("pe-msg");
  m.textContent = text;
  m.className = "mr-auto text-sm " + (bad ? "text-bad" : "text-muted");
}
function renderPreview() {
  if (!pe.d || !state.me) return;
  const d = pe.d;
  const prof = { id: state.userId, display_name: d.display_name.trim(), avatar: peAvatarSrc(), avatar_crop: peAvatarCrop(), banner: peBannerSrc(), banner_crop: peBannerCrop(), bg: d.bg, name_style: d.name_style };
  $("pe-preview").replaceChildren(renderProfileCard(prof, state.me, { status: (state.me && state.me.status) || "online" }));
}
function schedulePreview() {
  if (pe.timer) return;
  pe.timer = setTimeout(() => { pe.timer = null; renderPreview(); }, 40);
}

/** Si l'image enregistrée n'a pas de cadrage (envoi interrompu), on en crée un à partir de ses dimensions. */
async function ensureCrop(slot, url) {
  if (slot.crop || !url) return;
  try {
    const img = await loadImage(resolveUrl(url));
    slot.crop = { x: 0, y: 0, s: 1, r: 0, ar: img.naturalWidth / img.naturalHeight };
  } catch { slot.crop = { x: 0, y: 0, s: 1, r: 0, ar: 1 }; }
}

async function chooseImage(kind, file) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { setPeMsg("Format non pris en charge : PNG, JPEG, WebP ou GIF.", true); return; }
  const limit = (kind === "avatar" ? 8 : 10) * 1024 * 1024;
  if (file.size > 40 * 1024 * 1024) { setPeMsg("Image trop lourde.", true); return; }
  let prep;
  try { prep = await prepareUpload(file); } catch { setPeMsg("Impossible de lire cette image.", true); return; }
  if (prep.blob.size > limit) { setPeMsg(`Image trop lourde (maximum ${limit / 1024 / 1024} Mo${file.type === "image/gif" ? ", les GIF ne sont pas réduits" : ""}).`, true); return; }
  setPeMsg("");
  const slot = kind === "avatar" ? pe.d.avatar : pe.d.banner;
  slot.file = prep;
  slot.crop = { x: 0, y: 0, s: 1, r: 0, ar: prep.ar };
  if (kind === "avatar") slot.defaultName = null; else slot.removed = false;
  pe.draw[kind]();
  renderPreview();
}

function avatarSection() {
  const box = el("div", "space-y-3");
  const draw = async () => {
    if (peAvatarCustom()) await ensureCrop(pe.d.avatar, peAvatarSrc());
    box.replaceChildren();
    const row = el("div", "flex flex-wrap items-center gap-2");
    row.append(fileButton("Importer une image", "image/png,image/jpeg,image/webp,image/gif", (f) => chooseImage("avatar", f)));
    row.append(el("span", "text-xs text-muted", "PNG, JPEG, WebP ou GIF animé"));
    box.append(row);
    const grid = el("div", "flex flex-wrap gap-2");
    for (const n of DEFAULT_AVATARS) {
      const on = !pe.d.avatar.file && (pe.d.avatar.defaultName === n || (!pe.d.avatar.defaultName && pe.d.avatar.url === `/df_pfp/${n}`));
      const b = el("button", "avatar-choice" + (on ? " is-on" : ""));
      b.type = "button";
      b.title = n.replace(".png", "");
      const img = document.createElement("img");
      img.src = resolveUrl(`/df_pfp/${n}`);
      img.alt = "";
      b.append(img);
      b.onclick = () => { pe.d.avatar.defaultName = n; pe.d.avatar.file = null; draw(); renderPreview(); };
      grid.append(b);
    }
    box.append(el("p", "text-xs text-muted", "Ou choisis une image fournie par Arcane :"), grid);
    if (peAvatarCustom() && pe.d.avatar.crop) {
      box.append(cropperBlock({ boxAr: 1, width: 224, url: resolveUrl(peAvatarSrc()), crop: pe.d.avatar.crop, onChange: schedulePreview }));
      box.append(textButton("ph-share-network", "Partager dans la galerie", () => shareToGallery("avatar")));
    }
  };
  pe.draw.avatar = draw;
  draw();
  return box;
}

function bannerSection() {
  const box = el("div", "space-y-3");
  const draw = async () => {
    if (peBannerSrc()) await ensureCrop(pe.d.banner, peBannerSrc());
    box.replaceChildren();
    const row = el("div", "flex flex-wrap items-center gap-2");
    row.append(fileButton("Importer une bannière", "image/png,image/jpeg,image/webp,image/gif", (f) => chooseImage("banner", f)));
    if (peBannerSrc()) {
      row.append(textButton("ph-trash", "Retirer la bannière", () => { pe.d.banner.file = null; pe.d.banner.removed = true; draw(); renderPreview(); }));
    }
    row.append(el("span", "text-xs text-muted", "PNG, JPEG, WebP ou GIF animé"));
    box.append(row);
    if (peBannerSrc() && pe.d.banner.crop) {
      box.append(cropperBlock({ boxAr: 2.5, width: 320, url: resolveUrl(peBannerSrc()), crop: pe.d.banner.crop, onChange: schedulePreview }));
      box.append(textButton("ph-share-network", "Partager dans la galerie", () => shareToGallery("banner")));
    }
  };
  pe.draw.banner = draw;
  draw();
  return box;
}

function nameInputSection() {
  const box = el("div", "space-y-1");
  const input = el("input", "field w-full rounded-lg px-4 py-2.5 text-sm outline-none");
  input.maxLength = 32;
  input.placeholder = state.me ? state.me.username : "Pseudonyme d'affichage";
  input.value = pe.d.display_name;
  input.oninput = () => { pe.d.display_name = input.value; schedulePreview(); };
  box.append(input, el("p", "text-xs text-muted", "Affiché à la place de ton pseudo. Il peut être identique à celui d'un autre membre ; ton identifiant reste unique."));
  return box;
}

/** Grille de boutons d'aperçu « Aa » (comme sur Discord) ; la police choisie montre le style en cours. */
function fontGrid(st, onPick) {
  const grid = el("div", "font-grid");
  let selected = null;
  for (const key of Object.keys(FONT_STACKS)) {
    const on = st.font === key;
    const b = el("button", "font-tile" + (on ? " is-on" : ""));
    b.type = "button";
    b.title = FONT_LABELS[key];
    const sample = el("span", "font-sample", "Aa");
    if (FONT_STACKS[key]) sample.style.fontFamily = FONT_STACKS[key];
    if (NEW_FONTS.includes(key)) b.append(el("span", "font-new"));
    if (on) { applyNameStyle(sample, st); selected = sample; }
    b.append(sample);
    b.onclick = () => { st.font = key; onPick(); };
    grid.append(b);
  }
  grid.refresh = () => { if (selected) applyNameStyle(selected, st); };
  return grid;
}

/** Croix directionnelle 3 × 3 : choisit le sens de l'animation. */
function dirPad(st, onPick) {
  const pad = el("div", "dir-pad");
  for (const d of ["nw", "up", "ne", "left", null, "right", "sw", "down", "se"]) {
    if (!d) { pad.append(el("span", "dir-center")); continue; }
    const b = el("button", "dir-btn" + (st.dir === d ? " is-on" : ""));
    b.type = "button";
    b.title = DIR_LABELS[d];
    b.append(el("i", `ph ${DIR_ICONS[d]}`));
    b.onclick = () => onPick(d);
    pad.append(b);
  }
  return pad;
}

function nameStyleSection() {
  const box = el("div", "space-y-3");
  const draw = () => {
    box.replaceChildren();
    const st = pe.d.name_style;
    const kinds = [["none", "Aucun style"], ["solid", "Couleur unie"], ["gradient", "Dégradé"], ["animated", "Dégradé animé"], ["prism", "Prisme"], ["beacon", "Phare"]];
    box.append(labeled("Style", selectEl(kinds, st ? st.kind : "none", (v) => {
      pe.d.name_style = v === "none" ? null : pe.d.name_style ? switchKind(pe.d.name_style, v) : defNameStyle(v);
      draw();
      renderPreview();
    })));
    if (!st) return;
    const grid = fontGrid(st, () => { draw(); renderPreview(); });
    const sync = () => { grid.refresh(); schedulePreview(); };
    box.append(labeled("Police", grid));
    if (st.kind === "solid") {
      box.append(labeled("Couleur", colorInput(st.stops[0].color, (v) => { st.stops[0].color = v; sync(); })));
    } else if (st.kind === "gradient" || st.kind === "animated") {
      box.append(labeled("Couleurs", gradientEditor(st, { minStops: 2, maxStops: 4, height: "h-20", onChange: sync })));
    } else if (st.kind === "prism") {
      box.append(labeled("Direction de l'arc-en-ciel", dirPad(st, (d) => { st.dir = d; draw(); renderPreview(); })));
    } else if (st.kind === "beacon") {
      box.append(
        labeled("Couleur ou dégradé (une seule couleur = couleur unie)", gradientEditor(st, { minStops: 1, maxStops: 4, height: "h-20", onChange: sync })),
        labeled("Direction du reflet", dirPad(st, (d) => { st.dir = d; draw(); renderPreview(); })),
      );
    }
    box.append(labeled("Lueur ou ombre", selectEl([["none", "Aucune"], ["glow", "Lueur"], ["shadow", "Ombre portée"]], st.effect, (v) => { st.effect = v; sync(); })));
  };
  draw();
  return box;
}

function bgSection() {
  const box = el("div", "space-y-3");
  const draw = () => {
    box.replaceChildren();
    const bg = pe.d.bg;
    const kinds = [["none", "Par défaut"], ["solid", "Couleur unie"], ["gradient", "Dégradé"]];
    box.append(labeled("Fond du profil", selectEl(kinds, bg ? bg.kind : "none", (v) => {
      pe.d.bg = v === "none" ? null : pe.d.bg ? switchKind(pe.d.bg, v) : defBg(v);
      draw();
      renderPreview();
    })));
    if (!bg) return;
    if (bg.kind === "solid") box.append(labeled("Couleur", colorInput(bg.stops[0].color, (v) => { bg.stops[0].color = v; schedulePreview(); })));
    else box.append(labeled("Dégradé", gradientEditor(bg, { minStops: 2, maxStops: 4, height: "h-40", onChange: schedulePreview })));
  };
  draw();
  return box;
}

function renderProfileEditor() {
  $("pe-body").replaceChildren(
    peSection("Pseudonyme d'affichage", nameInputSection()),
    peSection("Style du pseudonyme", nameStyleSection()),
    peSection("Photo de profil", avatarSection()),
    peSection("Bannière du profil", bannerSection()),
    peSection("Couleur de fond du profil", bgSection()),
  );
  renderPreview();
}

function openProfileEditor() {
  if (!state.me) return;
  const p = state.profiles.get(state.userId) || fallbackProfile();
  pe.d = {
    display_name: p.display_name || "",
    name_style: p.name_style ? clone(p.name_style) : null,
    bg: p.bg ? clone(p.bg) : null,
    avatar: { url: p.avatar, crop: p.avatar_crop ? clone(p.avatar_crop) : null, file: null, defaultName: null },
    banner: { url: p.banner, crop: p.banner_crop ? clone(p.banner_crop) : null, file: null, removed: false },
  };
  pe.busy = false;
  $("pe-save").disabled = false;
  setPeMsg("");
  renderProfileEditor();
  if ($("settings").open) $("settings").close();
  $("profile-editor").showModal();
}

const PE_ERRORS = { 413: "Image trop lourde.", 415: "Format d'image non pris en charge.", 400: "Certaines valeurs sont invalides." };
async function saveProfile() {
  if (pe.busy || !pe.d) return;
  const d = pe.d;
  pe.busy = true;
  $("pe-save").disabled = true;
  setPeMsg("Enregistrement…");
  try {
    if (d.avatar.file) await uploadBlob("/me/avatar", d.avatar.file.blob);
    else if (d.avatar.defaultName) await api("/me/avatar/default", "PUT", { name: d.avatar.defaultName });
    if (d.banner.file) await uploadBlob("/me/banner", d.banner.file.blob);
    else if (d.banner.removed && d.banner.url) await api("/me/banner", "DELETE");
    const prof = await api("/me/profile", "PUT", {
      display_name: d.display_name.trim(),
      avatar_crop: peAvatarCrop(),
      banner_crop: peBannerCrop(),
      bg: d.bg,
      name_style: d.name_style,
    });
    state.profiles.set(prof.id, prof);
    hydrateProfile(prof.id);
    $("profile-editor").close();
  } catch (e) {
    setPeMsg(PE_ERRORS[e.message] || "Impossible d'enregistrer le profil.", true);
    pe.busy = false;
    $("pe-save").disabled = false;
  }
}

$("btn-edit-profile").addEventListener("click", openProfileEditor);
$("pe-close").addEventListener("click", () => $("profile-editor").close());
$("pe-cancel").addEventListener("click", () => $("profile-editor").close());
$("pe-save").addEventListener("click", saveProfile);
$("profile-editor").addEventListener("close", () => {
  if (pe.d) [pe.d.avatar.file, pe.d.banner.file].forEach((f) => { if (f) URL.revokeObjectURL(f.url); });
  pe.d = null;
});

// ---------- Statuts, carte de profil (fenêtre contextuelle) et profil complet ----------
const STATUSES = [["online", "En ligne"], ["idle", "Inactif"], ["dnd", "Indisponible"], ["busy", "Occupé"], ["offline", "Hors ligne"]];
const STATUS_LABEL = Object.fromEntries(STATUSES);
const statusOf = (u) => (u && u.status) || (u && u.online ? "online" : "offline");
const statusLabel = (u) => STATUS_LABEL[statusOf(u)] || "Hors ligne";

function refreshOwnStatusUi() {
  $("me-dot").dataset.status = (state.me && state.me.status) || "online";
}
async function setStatus(st) {
  try { await api("/me/status", "PUT", { status: st }); } catch { return; }
  state.me.status = st;
  state.me.online = st !== "offline";
  const prof = state.profiles.get(state.userId);
  if (prof) prof.status = st;
  refreshOwnStatusUi();
  closeProfilePop();
}

/** Profil d'un utilisateur, immédiatement (depuis le cache ou en le demandant au serveur). */
async function loadProfileNow(uid) {
  const cached = state.profiles.get(uid);
  if (cached) return cached;
  try {
    const list = await api(`/profiles?ids=${uid}`);
    list.forEach((p) => state.profiles.set(p.id, p));
    if (!state.profiles.has(uid)) state.profiles.set(uid, null);
    hydrateProfile(uid);
  } catch { return null; }
  return state.profiles.get(uid) || null;
}

const popState = { anchor: null, uid: null, side: "auto", guildId: null };
const profilePopOpen = () => !$("profile-pop").classList.contains("hidden");
function closeProfilePop() {
  $("profile-pop").classList.add("hidden");
  popState.anchor = null;
  popState.uid = null;
}

function profileRolesFor(uid, guildId) {
  const g = guildId != null ? state.guilds.find((x) => x.id === guildId) : null;
  const m = g && guildMembers(g.id).find((x) => x.id === uid);
  return m ? memberRoles(g, m) : [];
}
const profileStatusFor = (p, uid) => (uid === state.userId ? (state.me.status || "online") : p.status || "offline");

function profileActions(p, uid, { big = false, guildId = null } = {}) {
  const box = el("div", "flex flex-wrap gap-2");
  if (uid !== state.userId) {
    box.append(textButton("ph-chat-circle", "Message", () => {
      closeProfilePop();
      if ($("profile-view").open) $("profile-view").close();
      openDmWith({ user_id: uid });
    }));
    const f = state.friends;
    const known = [...f.friends, ...f.incoming, ...f.outgoing].some((u) => u.id === uid);
    if (!known && p.username) {
      box.append(textButton("ph-user-plus", "Ajouter en ami", async () => {
        try { await api("/friend-requests", "POST", { tag: `${p.username}#${p.discriminator}` }); loadFriends(); } catch { /* déjà ami, bloqué... */ }
      }));
    }
  } else {
    box.append(textButton("ph-pencil-simple", "Modifier le profil", () => {
      closeProfilePop();
      if ($("profile-view").open) $("profile-view").close();
      openProfileEditor();
    }));
  }
  if (!big) box.append(textButton("ph-arrows-out-simple", "Profil complet", () => { closeProfilePop(); openProfileView(uid, { guildId }); }));
  return box;
}

function statusPicker() {
  const list = el("div", "mt-3 space-y-0.5 border-t border-line pt-3");
  list.append(el("p", "px-2 pb-1 text-xs font-semibold uppercase text-muted", "Statut"));
  const current = (state.me && state.me.status) || "online";
  for (const [id, label] of STATUSES) {
    const on = current === id;
    const b = el("button", "flex w-full items-center gap-3 rounded px-2 py-1.5 text-left text-sm transition-colors hover:bg-hov2 " + (on ? "bg-hov text-hi" : ""));
    const dot = el("span", "status-dot h-3 w-3 shrink-0 rounded-full");
    dot.dataset.status = id;
    b.append(dot, el("span", "flex-1", label));
    if (id === "offline") b.title = "Tu apparais hors ligne pour les autres";
    if (id === "dnd") b.title = "Coupe tous les sons et les notifications du bureau";
    if (on) b.append(el("i", "ph ph-check"));
    b.onclick = () => setStatus(id);
    list.append(b);
  }
  return list;
}

function renderProfilePopContent() {
  const uid = popState.uid;
  const p = state.profiles.get(uid);
  if (!p) return;
  const body = el("div", "p-3");
  body.append(profileActions(p, uid, { guildId: popState.guildId }));
  if (uid === state.userId) body.append(statusPicker());
  $("profile-pop").replaceChildren(
    renderProfileCard(p, null, { status: profileStatusFor(p, uid), roles: profileRolesFor(uid, popState.guildId) }),
    body,
  );
}
function placePop(pop, anchor, side) {
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  if (side === "auto") side = r.left > innerWidth / 2 ? "left" : "right";
  let x = r.right + 8, y = r.top;
  if (side === "above") { x = r.left; y = r.top - h - 8; }
  else if (side === "left") { x = r.left - w - 8; y = r.top; }
  else if (side === "below") { x = r.left; y = r.bottom + 8; }
  pop.style.left = clamp(x, 8, innerWidth - w - 8) + "px";
  pop.style.top = clamp(y, 8, innerHeight - h - 8) + "px";
}
async function openProfilePopover(anchor, uid, { side = "auto", guildId = null } = {}) {
  if (profilePopOpen() && popState.anchor === anchor) { closeProfilePop(); return; }
  closeMenu();
  closeInbox();
  closeCtx();
  const p = await loadProfileNow(uid);
  if (!p) return;
  Object.assign(popState, { anchor, uid, side, guildId });
  renderProfilePopContent();
  const pop = $("profile-pop");
  pop.classList.remove("hidden");
  placePop(pop, anchor, side);
}

// clic sur un nom ou un avatar (membres, messages, panneau utilisateur) : carte de profil
document.addEventListener("click", (e) => {
  const opener = e.target && e.target.closest ? e.target.closest("[data-open-profile]") : null;
  if (opener) {
    const inGuild = !!opener.closest("#members-list, #messages");
    openProfilePopover(opener, Number(opener.dataset.openProfile), {
      side: opener.dataset.profileSide || "auto",
      guildId: inGuild ? state.guildId : null,
    });
    return;
  }
  if (!profilePopOpen()) return;
  if (e.composedPath().includes($("profile-pop"))) return;
  closeProfilePop();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeProfilePop(); });

/** Menu d'un utilisateur (clic droit sur un nom ou un avatar dans les messages, etc.). */
function userMenuItems(uid, guildId) {
  const p = state.profiles.get(uid);
  const me = uid === state.userId;
  const tag = p && p.username ? `${p.username}#${p.discriminator}` : null;
  const f = state.friends;
  const known = [...f.friends, ...f.incoming, ...f.outgoing].some((u) => u.id === uid);
  const items = [["Profil", "ph-user-circle", () => openProfileView(uid, { guildId })]];
  if (!me) items.push(["Envoyer un message", "ph-chat-circle", () => openDmWith({ user_id: uid })]);
  if (!me && !known && tag) items.push(["Ajouter en ami", "ph-user-plus", () => api("/friend-requests", "POST", { tag }).then(loadFriends).catch(() => {})]);
  if (tag) items.push(["Copier l'identifiant", "ph-copy", () => copyText(tag)]);
  return items;
}

// ----- Profil complet (menu « Profil ») : la carte en grand, avec un espace réservé aux widgets
async function openProfileView(uid, { guildId = null } = {}) {
  closeProfilePop();
  closeMenu();
  const p = await loadProfileNow(uid);
  if (!p) return;
  const body = $("pv-body");
  body.replaceChildren();
  const left = el("div", "w-[24rem] shrink-0 space-y-3");
  left.append(
    renderProfileCard(p, null, { big: true, status: profileStatusFor(p, uid), roles: profileRolesFor(uid, guildId) }),
    profileActions(p, uid, { big: true, guildId }),
  );
  const right = el("div", "min-w-0 flex-1");
  right.append(el("p", "mb-2 text-xs font-semibold uppercase text-muted", "Widgets"));
  const slot = el("div", "widgets-slot");
  slot.append(el("i", "ph ph-squares-four text-3xl"), el("p", "mt-2 text-sm", "Cet espace accueillera les widgets du profil."));
  right.append(slot);
  body.append(left, right);
  if (!$("profile-view").open) $("profile-view").showModal();
}
$("pv-close").addEventListener("click", () => $("profile-view").close());

// ---------- Mentions : mise en forme, liens vers les salons, suggestions ----------
const isLetter = (c) => !!c && /[\p{L}\p{N}]/u.test(c);
const boundaryBefore = (text, i) => i === 0 || !isLetter(text[i - 1]);
function boundaryAfter(text, j, sigil) {
  if (j >= text.length) return true;
  const c = text[j];
  return !(isLetter(c) || c === "_" || (sigil === "@" ? c === "#" : c === "-"));
}

/** Éléments mentionnables d'un serveur : @everyone, @here, membres (@pseudo#discriminant ou @pseudo) et salons (#nom). */
function mentionCandidates(g) {
  const out = [{ text: "@everyone", kind: "everyone" }, { text: "@here", kind: "here" }];
  for (const m of guildMembers(g.id)) {
    out.push({ text: `@${m.username}#${m.discriminator}`, kind: "user", id: m.id });
    out.push({ text: `@${m.username}`, kind: "user", id: m.id });
  }
  for (const c of g.channels) out.push({ text: `#${c.name}`, kind: "channel", id: c.id });
  out.sort((x, y) => y.text.length - x.text.length); // la correspondance la plus longue d'abord
  return out;
}

function mentionNode(hit, shown) {
  const s = el("span", "mention", shown);
  if (hit.kind === "user") {
    s.dataset.openProfile = String(hit.id);
    s.dataset.profileSide = "right";
    if (hit.id === state.userId) s.classList.add("mention-me");
  } else if (hit.kind === "channel") {
    s.dataset.channelLink = String(hit.id);
    s.title = "Aller dans ce salon";
  } else {
    s.classList.add("mention-me"); // @everyone et @here te concernent
  }
  return s;
}

/** Transforme le texte d'un message en nœuds : mentions et liens de salons mis en forme, le reste en texte brut. */
function renderContent(text, g) {
  const frag = document.createDocumentFragment();
  let mentionsMe = false;
  if (!g || !text) { frag.append(document.createTextNode(text || "")); return { frag, mentionsMe }; }
  const lower = text.toLowerCase();
  const cands = mentionCandidates(g);
  let buf = "";
  const flush = () => { if (buf) { frag.append(document.createTextNode(buf)); buf = ""; } };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if ((ch === "@" || ch === "#") && boundaryBefore(text, i)) {
      const hit = cands.find((c) => c.text[0] === ch && lower.startsWith(c.text.toLowerCase(), i) && boundaryAfter(text, i + c.text.length, ch));
      if (hit) {
        flush();
        frag.append(mentionNode(hit, text.slice(i, i + hit.text.length)));
        if (hit.kind === "everyone" || hit.kind === "here" || (hit.kind === "user" && hit.id === state.userId)) mentionsMe = true;
        i += hit.text.length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return { frag, mentionsMe };
}

// clic sur un lien de salon (#salon) dans un message
document.addEventListener("click", (e) => {
  const link = e.target && e.target.closest ? e.target.closest("[data-channel-link]") : null;
  if (!link) return;
  const id = Number(link.dataset.channelLink);
  const g = currentGuild();
  if (g && g.channels.some((c) => c.id === id)) {
    if (state.view !== "guild") setView("guild");
    selectChannel(id);
  }
});

// ----- Suggestions pendant la saisie : « @ » (membres, @everyone, @here) et « # » (salons)
const sug = { open: false, items: [], index: 0, tok: null };
function closeSuggest() {
  sug.open = false;
  sug.items = [];
  $("suggest").classList.add("hidden");
}
function suggestToken(input) {
  const caret = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
  const m = /(^|\s)([@#])([^\s@#]*)$/.exec(input.value.slice(0, caret));
  if (!m) return null;
  return { sigil: m[2], query: m[3], start: caret - m[3].length - 1, end: caret };
}
function buildSuggestions(tok, g) {
  const q = tok.query.toLowerCase();
  const rank = (name) => { const n = name.toLowerCase(); return n.startsWith(q) ? 0 : n.includes(q) ? 1 : -1; };
  if (tok.sigil === "#") {
    return g.channels
      .map((c) => ({ kind: "channel", label: `#${c.name}`, insert: `#${c.name}`, r: rank(c.name) }))
      .filter((x) => x.r >= 0)
      .sort((x, y) => x.r - y.r || x.label.localeCompare(y.label))
      .slice(0, 8);
  }
  const items = [];
  for (const [name, desc] of [["everyone", "Notifie tous les membres du salon"], ["here", "Notifie les membres du salon en ligne"]]) {
    if (!q || name.startsWith(q)) items.push({ kind: "special", label: `@${name}`, desc, insert: `@${name}`, r: -1 });
  }
  const members = guildMembers(g.id);
  const found = [];
  for (const m of members) {
    const ranks = [rank(m.username), rank(displayName(m.id, m.username))].filter((x) => x >= 0);
    if (!ranks.length) continue;
    const dup = members.filter((x) => x.username.toLowerCase() === m.username.toLowerCase()).length > 1;
    found.push({ kind: "user", member: m, label: displayName(m.id, m.username), sub: `${m.username}#${m.discriminator}`, insert: dup ? `@${m.username}#${m.discriminator}` : `@${m.username}`, r: Math.min(...ranks) });
  }
  found.sort((x, y) => x.r - y.r || x.label.localeCompare(y.label, undefined, { sensitivity: "base" }));
  return [...items, ...found].slice(0, 8);
}
function renderSuggest() {
  const box = $("suggest");
  box.replaceChildren();
  sug.items.forEach((it, i) => {
    const row = el("button", "suggest-row" + (i === sug.index ? " is-on" : ""));
    row.type = "button";
    if (it.kind === "user") row.append(avatar(it.member, "h-6 w-6", "border-menu"), el("span", "font-medium", it.label), el("span", "ml-1 text-xs text-muted", it.sub));
    else if (it.kind === "special") row.append(el("i", "ph ph-users text-xl"), el("span", "font-medium", it.label), el("span", "ml-1 text-xs text-muted", it.desc));
    else row.append(el("i", "ph ph-hash text-xl"), el("span", "font-medium", it.label.slice(1)));
    row.addEventListener("mousedown", (e) => { e.preventDefault(); acceptSuggestion(i); }); // mousedown : l'entrée garde le focus
    box.append(row);
  });
}
function updateSuggest() {
  const input = $("input");
  const g = currentGuild();
  const tok = g && !input.disabled ? suggestToken(input) : null;
  const items = tok ? buildSuggestions(tok, g) : [];
  if (!items.length) { closeSuggest(); return; }
  sug.tok = tok;
  sug.items = items;
  sug.index = clamp(sug.index, 0, items.length - 1);
  sug.open = true;
  $("suggest").classList.remove("hidden");
  renderSuggest();
}
function acceptSuggestion(i) {
  const it = sug.items[i];
  const tok = sug.tok;
  if (!it || !tok) return;
  const input = $("input");
  const insert = it.insert + " ";
  input.value = input.value.slice(0, tok.start) + insert + input.value.slice(tok.end);
  const pos = tok.start + insert.length;
  if (input.setSelectionRange) input.setSelectionRange(pos, pos);
  closeSuggest();
  input.focus();
}
$("input").addEventListener("input", () => { sug.index = 0; updateSuggest(); });
$("input").addEventListener("click", updateSuggest);
$("input").addEventListener("keyup", (e) => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) updateSuggest(); });
$("input").addEventListener("blur", () => setTimeout(closeSuggest, 120));
$("input").addEventListener("keydown", (e) => {
  if (!sug.open) return;
  if (e.key === "ArrowDown") { e.preventDefault(); sug.index = (sug.index + 1) % sug.items.length; renderSuggest(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); sug.index = (sug.index - 1 + sug.items.length) % sug.items.length; renderSuggest(); }
  else if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); acceptSuggestion(sug.index); }
  else if (e.key === "Escape") { e.preventDefault(); closeSuggest(); }
});

// ----- Modifier mon identifiant (pseudo + discriminant)
const ID_ERRORS = {
  400: "Pseudo (2 à 16 caractères, sans #) ou discriminant (3 à 5 lettres ou chiffres) invalide.",
  403: "Mot de passe incorrect.",
  409: "Cet identifiant est déjà pris.",
};
function openIdentityDialog() {
  if (!state.me) return;
  $("id-username").value = state.me.username;
  $("id-disc").value = "";
  $("id-disc").placeholder = state.me.discriminator;
  $("id-password").value = "";
  $("id-error").textContent = "";
  if ($("settings").open) $("settings").close();
  $("identity-dialog").showModal();
}
$("btn-edit-identity").addEventListener("click", openIdentityDialog);
$("id-cancel").addEventListener("click", () => $("identity-dialog").close());
$("identity-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = { username: $("id-username").value.trim(), discriminator: $("id-disc").value.trim(), password: $("id-password").value };
  try {
    const res = await api("/me/identity", "PUT", body);
    state.token = res.token; // le jeton contient le pseudo : on le renouvelle et on reconnecte le temps réel
    try { localStorage.setItem("token", res.token); } catch { /* ignoré */ }
    state.me.username = res.username;
    state.me.discriminator = res.discriminator;
    const old = ws;
    ws = null;
    if (old) old.close();
    connectWs();
    refreshOwnIdentityUi();
    state.profiles.delete(state.userId);
    ensureProfiles([state.userId]);
    $("identity-dialog").close();
  } catch (err) {
    $("id-error").textContent = ID_ERRORS[err.message] || "Impossible de modifier l'identifiant.";
  }
});

// ---------- Galerie : banque d'images publique (photos de profil et bannières) ----------
const gal = { tab: "avatar", data: { avatar: null, banner: null }, rendered: null };
const galOpen = () => $("gallery").open;
const GAL_ERRORS = {
  400: "Image ou cadrage invalide.",
  413: "Image trop lourde.",
  415: "Format non pris en charge (PNG, JPEG, WebP ou GIF).",
  429: "Tu as déjà partagé 40 images de ce type : supprime-en avant d'en ajouter.",
};
const setGalMsg = (text) => { $("gal-msg").textContent = text; };

async function loadGallery(kind) {
  try { gal.data[kind] = await api(`/gallery?kind=${kind}`); } catch { return; }
  if (galOpen() && gal.tab === kind) renderGallery();
}
function openGallery(tab) {
  if (tab) gal.tab = tab;
  setGalMsg("");
  renderGallery();
  if (!galOpen()) $("gallery").showModal();
  loadGallery(gal.tab);
}
function setGalleryTab(tab) {
  if (gal.tab === tab) return;
  gal.tab = tab;
  setGalMsg("");
  renderGallery();
  loadGallery(tab);
}

async function useGalleryItem(item) {
  try {
    const prof = await api(`/gallery/${item.id}/use`, "POST");
    state.profiles.set(prof.id, prof);
    hydrateProfile(prof.id);
    if (gal.data[item.kind]) gal.data[item.kind].using = item.id;
    if (pe.d) {
      // l'éditeur de profil est ouvert en dessous : son brouillon suit, pour ne pas écraser ce choix à l'enregistrement
      if (item.kind === "avatar") {
        pe.d.avatar = { url: prof.avatar, crop: prof.avatar_crop ? clone(prof.avatar_crop) : null, file: null, defaultName: null };
        pe.draw.avatar();
      } else {
        pe.d.banner = { url: prof.banner, crop: prof.banner_crop ? clone(prof.banner_crop) : null, file: null, removed: false };
        pe.draw.banner();
      }
      renderPreview();
    }
    setGalMsg("");
    renderGallery();
  } catch { setGalMsg("Impossible d'utiliser cette image."); }
}
async function deleteGalleryItem(item) {
  try { await api(`/gallery/${item.id}`, "DELETE"); } catch { setGalMsg("Suppression impossible."); }
  await loadGallery(item.kind);
}
async function addToGallery(kind, file) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { setGalMsg(GAL_ERRORS[415]); return; }
  let prep;
  try { prep = await prepareUpload(file); } catch { setGalMsg("Impossible de lire cette image."); return; }
  const limit = (kind === "avatar" ? 8 : 10) * 1024 * 1024;
  if (prep.blob.size > limit) { setGalMsg(`Image trop lourde (maximum ${limit / 1024 / 1024} Mo).`); return; }
  setGalMsg("Envoi…");
  try {
    await uploadBlob(`/gallery?kind=${kind}`, prep.blob);
    setGalMsg("");
  } catch (e) {
    setGalMsg(GAL_ERRORS[e.message] || "Impossible d'ajouter l'image.");
  }
  URL.revokeObjectURL(prep.url);
  await loadGallery(kind);
}

/** Bouton « Partager » de l'éditeur de profil : ajoute l'image (avec son cadrage) à la galerie, puis ouvre la galerie. */
async function shareToGallery(kind) {
  if (!pe.d) return;
  const slot = kind === "avatar" ? pe.d.avatar : pe.d.banner;
  const src = kind === "avatar" ? peAvatarSrc() : peBannerSrc();
  if (!src) return;
  setPeMsg("Partage dans la galerie…");
  try {
    const blob = slot.file ? slot.file.blob : await (await fetch(resolveUrl(src))).blob();
    const crop = slot.crop ? `&crop=${encodeURIComponent(JSON.stringify(slot.crop))}` : "";
    await uploadBlob(`/gallery?kind=${kind}${crop}`, blob);
    setPeMsg("");
    openGallery(kind);
  } catch (e) {
    setPeMsg(GAL_ERRORS[e.message] || "Impossible de partager l'image.", true);
  }
}

function galTile(item, mine) {
  const ar = item.kind === "avatar" ? 1 : 2.5;
  const using = !!(gal.data[item.kind] && gal.data[item.kind].using === item.id);
  const tile = el("div", "gal-tile" + (using ? " is-using" : ""));
  tile.style.aspectRatio = String(ar);
  const img = el("div", "gal-img");
  paintCropped(img, resolveUrl(item.url), item.crop, ar);
  const use = el("button", "gal-use", "Utiliser");
  use.type = "button";
  use.onclick = () => useGalleryItem(item);
  tile.append(img, use);
  if (mine) {
    const del = el("button", "gal-del");
    del.type = "button";
    del.title = "Supprimer cette image";
    del.append(el("i", "ph ph-x"));
    del.onclick = () => deleteGalleryItem(item);
    tile.append(del);
  }
  return tile;
}

function galHeader(kind, wide) {
  const row = el("div", "gal-head" + (wide ? " is-wide" : ""));
  row.append(el("h3", "gal-title", "Mes images"));
  const actions = el("div", "gal-actions");
  const delAll = el("button", "gal-btn gal-btn-red", "Tout supprimer");
  delAll.type = "button";
  delAll.disabled = !(gal.data[kind] && gal.data[kind].mine.length);
  delAll.onclick = () => ask({
    title: "Tout supprimer ?",
    text: kind === "avatar" ? "Toutes les photos de profil que tu as partagées seront retirées de la galerie." : "Toutes les bannières que tu as partagées seront retirées de la galerie.",
    input: false,
    ok: "Tout supprimer",
    onSubmit: async () => {
      try { await api(`/gallery?kind=${kind}`, "DELETE"); await loadGallery(kind); return null; }
      catch { return "Suppression impossible."; }
    },
  });
  const add = el("label", "gal-btn gal-btn-blue", "Ajouter");
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/png,image/jpeg,image/webp,image/gif";
  input.className = "hidden";
  input.onchange = () => { if (input.files && input.files[0]) addToGallery(kind, input.files[0]); input.value = ""; };
  add.append(input);
  actions.append(delAll, add);
  row.append(actions);
  return row;
}

function renderGallery() {
  const kind = gal.tab;
  $("gal-seg").dataset.tab = kind;
  $("gal-tab-avatar").classList.toggle("is-on", kind === "avatar");
  $("gal-tab-banner").classList.toggle("is-on", kind === "banner");
  const body = $("gal-body");
  // les positions de défilement sont conservées quand on se contente de rafraîchir la même page
  const saved = gal.rendered === kind
    ? [".gal-mine", ".gal-all", ".gal-top", ".gal-hscroll"].map((sel) => { const n = body.querySelector(sel); return n ? [sel, n.scrollTop, n.scrollLeft] : null; }).filter(Boolean)
    : [];
  const d = gal.data[kind];
  const mine = d ? d.mine : [];
  const all = d ? d.all : [];
  const empty = (text) => el("p", "gal-empty", d ? text : "Chargement…");

  const mineGrid = el("div", "gal-grid-mine");
  mine.forEach((it) => mineGrid.append(galTile(it, true)));
  if (!mine.length) mineGrid.append(empty("Tu n'as encore partagé aucune image."));

  body.replaceChildren();
  if (kind === "avatar") {
    // photos de profil : « Mes images » à gauche, galerie à droite avec défilement vertical
    const wrap = el("div", "gal-photos");
    const left = el("div", "gal-mine");
    left.append(galHeader(kind, false), mineGrid);
    const right = el("div", "gal-all");
    all.forEach((it) => right.append(galTile(it, false)));
    if (!all.length) right.append(empty("Aucune image partagée par les autres membres."));
    wrap.append(left, right);
    body.append(wrap);
  } else {
    // bannières : « Mes images » en haut, galerie en dessous avec défilement horizontal
    const wrap = el("div", "gal-banners");
    const top = el("div", "gal-top");
    top.append(galHeader(kind, true), mineGrid);
    const bottom = el("div", "gal-bottom");
    const scroller = el("div", "gal-hscroll");
    all.forEach((it) => scroller.append(galTile(it, false)));
    if (!all.length) scroller.append(empty("Aucune image partagée par les autres membres."));
    bottom.append(el("h3", "gal-title", "Galerie"), scroller);
    wrap.append(top, bottom);
    body.append(wrap);
  }
  saved.forEach(([sel, t, l]) => { const n = body.querySelector(sel); if (n) { n.scrollTop = t; n.scrollLeft = l; } });
  gal.rendered = kind;
}

$("gal-tab-avatar").addEventListener("click", () => setGalleryTab("avatar"));
$("gal-tab-banner").addEventListener("click", () => setGalleryTab("banner"));
$("gallery-close").addEventListener("click", () => $("gallery").close());
$("nav-gallery").addEventListener("click", () => openGallery());

// ---------- Création d'un serveur : nom, icône, rôles, salons et personnes à ajouter ----------
const gc = { name: "", icon: { file: null, crop: null }, roles: [], channels: ["général"], members: new Set(), filter: "", busy: false };
const GC_ERRORS = { 400: "Certaines valeurs sont invalides (nom, rôles ou salons).", 413: "Image trop lourde." };

/** Prépare l'image choisie pour l'icône d'un serveur (même traitement que les autres images : GIF conservé, autres réduites si besoin). */
async function prepareServerIcon(file, onError) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { onError("Format non pris en charge : PNG, JPEG, WebP ou GIF."); return null; }
  let prep;
  try { prep = await prepareUpload(file); } catch { onError("Impossible de lire cette image."); return null; }
  if (prep.blob.size > 8 * 1024 * 1024) { onError("Image trop lourde (maximum 8 Mo)."); return null; }
  return prep;
}

function openCreateGuild() {
  Object.assign(gc, { name: "", icon: { file: null, crop: null }, roles: [], channels: ["général"], members: new Set(), filter: "", busy: false });
  $("gc-error").textContent = "";
  $("gc-create").disabled = false;
  renderGuildCreate();
  $("guild-create").showModal();
}

function gcSection(title, hint, content) {
  const s = el("section", "mb-7");
  s.append(el("p", "text-xs font-semibold uppercase text-muted", title));
  if (hint) s.append(el("p", "mb-2 mt-0.5 text-xs text-muted", hint));
  s.append(content);
  return s;
}
const gcSwap = (list, i, j) => { if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]]; };

function gcNameAndIcon() {
  const wrap = el("div", "flex flex-wrap items-start gap-6");
  const iconBox = el("div", "w-48 shrink-0 space-y-2");
  const drawIcon = () => {
    iconBox.replaceChildren();
    const slot = gc.icon;
    if (slot.file && slot.crop) {
      iconBox.append(
        cropperBlock({ boxAr: 1, width: 176, url: slot.file.url, crop: slot.crop, onChange() {} }),
        textButton("ph-trash", "Retirer l'icône", () => { slot.file = null; slot.crop = null; drawIcon(); }),
      );
      return;
    }
    const drop = el("label", "gc-icon-drop");
    drop.append(el("i", "ph ph-camera text-3xl"), el("span", "text-xs", "Importer une icône"));
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp,image/gif";
    input.className = "hidden";
    input.onchange = async () => {
      const f = input.files && input.files[0];
      input.value = "";
      if (!f) return;
      const prep = await prepareServerIcon(f, (m) => { $("gc-error").textContent = m; });
      if (!prep) return;
      $("gc-error").textContent = "";
      slot.file = prep;
      slot.crop = { x: 0, y: 0, s: 1, r: 0, ar: prep.ar };
      drawIcon();
    };
    drop.append(input);
    iconBox.append(drop);
  };
  drawIcon();
  const nameCol = el("div", "min-w-[16rem] flex-1");
  const name = el("input", "field mt-1 w-full rounded-lg px-4 py-3 text-base outline-none");
  name.maxLength = 50;
  name.placeholder = "Nom du serveur";
  name.value = gc.name;
  name.oninput = () => { gc.name = name.value; };
  nameCol.append(el("p", "text-xs text-muted", "Nom du serveur"), name, el("p", "mt-2 text-xs text-muted", "L'icône est facultative : tu pourras la changer plus tard dans les paramètres du serveur."));
  wrap.append(iconBox, nameCol);
  return wrap;
}

function gcRolesSection() {
  const box = el("div", "space-y-2");
  const draw = () => {
    box.replaceChildren();
    if (!gc.roles.length) box.append(el("p", "text-sm text-muted", "Aucun rôle pour l'instant. Tu pourras en créer à tout moment dans les paramètres du serveur."));
    gc.roles.forEach((r, i) => {
      const row = el("div", "gc-row");
      const color = colorInput(r.color, (v) => { r.color = v; });
      const name = el("input", "field min-w-0 flex-1 rounded px-3 py-1.5 text-sm outline-none");
      name.placeholder = "Nom du rôle";
      name.maxLength = 32;
      name.value = r.name;
      name.oninput = () => { r.name = name.value; };
      const perms = el("div", "flex flex-wrap gap-1");
      for (const [bit, short, full] of [[PERM.CHANNELS, "Salons", "Gérer les salons"], [PERM.ROLES, "Rôles", "Gérer les rôles"], [PERM.GUILD, "Serveur", "Gérer le serveur"]]) {
        const b = el("button", "pill" + (r.permissions & bit ? " is-on" : ""), short);
        b.type = "button";
        b.title = full;
        b.onclick = () => { r.permissions ^= bit; b.classList.toggle("is-on"); };
        perms.append(b);
      }
      row.append(
        color, name, perms,
        smallBtn("ph-caret-up", "Monter", () => { gcSwap(gc.roles, i, i - 1); draw(); }, i === 0),
        smallBtn("ph-caret-down", "Descendre", () => { gcSwap(gc.roles, i, i + 1); draw(); }, i === gc.roles.length - 1),
        smallBtn("ph-trash", "Supprimer ce rôle", () => { gc.roles.splice(i, 1); draw(); }, false),
      );
      box.append(row);
    });
    const add = textButton("ph-plus", "Ajouter un rôle", () => {
      if (gc.roles.length >= 20) return;
      gc.roles.push({ name: "", color: ROLE_COLORS.find((c) => !gc.roles.some((r) => r.color === c)) || ROLE_COLORS[gc.roles.length % ROLE_COLORS.length], permissions: 0 });
      draw();
    });
    add.disabled = gc.roles.length >= 20;
    box.append(add);
  };
  draw();
  return box;
}

function gcChannelsSection() {
  const box = el("div", "space-y-2");
  const draw = () => {
    box.replaceChildren();
    gc.channels.forEach((c, i) => {
      const row = el("div", "gc-row");
      const name = el("input", "field min-w-0 flex-1 rounded px-3 py-1.5 text-sm outline-none");
      name.placeholder = "nom-du-salon";
      name.maxLength = 50;
      name.value = c;
      name.oninput = () => { gc.channels[i] = name.value; };
      row.append(
        el("i", "ph ph-hash shrink-0 text-xl text-muted"), name,
        smallBtn("ph-caret-up", "Monter", () => { gcSwap(gc.channels, i, i - 1); draw(); }, i === 0),
        smallBtn("ph-caret-down", "Descendre", () => { gcSwap(gc.channels, i, i + 1); draw(); }, i === gc.channels.length - 1),
        smallBtn("ph-trash", gc.channels.length <= 1 ? "Il faut au moins un salon" : "Supprimer ce salon", () => { gc.channels.splice(i, 1); draw(); }, gc.channels.length <= 1),
      );
      box.append(row);
    });
    const add = textButton("ph-plus", "Ajouter un salon", () => {
      if (gc.channels.length >= 30) return;
      gc.channels.push("");
      draw();
    });
    add.disabled = gc.channels.length >= 30;
    box.append(add);
  };
  draw();
  return box;
}

function gcMembersSection() {
  const box = el("div");
  const friends = state.friends.friends;
  if (!friends.length) {
    box.append(el("p", "text-sm text-muted", "Tu n'as pas encore d'amis à ajouter. Ajoute-en dans l'onglet Amis, ou invite des personnes avec un code une fois le serveur créé."));
    return box;
  }
  const search = el("input", "field mb-2 w-full rounded-lg px-4 py-2 text-sm outline-none");
  search.placeholder = "Rechercher un ami";
  const count = el("p", "mb-2 text-xs text-muted");
  const list = el("div", "gc-friends");
  const draw = () => {
    list.replaceChildren();
    const q = gc.filter.trim().toLowerCase();
    const shown = friends
      .filter((f) => !q || f.username.toLowerCase().includes(q) || displayName(f.id, f.username).toLowerCase().includes(q))
      .sort((x, y) => x.username.localeCompare(y.username, undefined, { sensitivity: "base" }));
    for (const f of shown) {
      const on = gc.members.has(f.id);
      const row = el("button", "gc-friend" + (on ? " is-on" : ""));
      row.type = "button";
      const check = el("span", "gc-check");
      if (on) check.append(el("i", "ph ph-check"));
      row.append(check, avatar(f, "h-8 w-8", "border-chat"), nameSpan(f.id, f.username, "font-medium"), el("span", "ml-2 text-xs text-muted", `${f.username}#${f.discriminator}`));
      row.onclick = () => { if (on) gc.members.delete(f.id); else gc.members.add(f.id); draw(); };
      list.append(row);
    }
    if (!shown.length) list.append(el("p", "p-3 text-sm text-muted", "Aucun ami trouvé."));
    count.textContent = gc.members.size ? `${gc.members.size} personne${gc.members.size > 1 ? "s" : ""} sélectionnée${gc.members.size > 1 ? "s" : ""}` : "Personne de sélectionné pour l'instant.";
  };
  search.oninput = () => { gc.filter = search.value; draw(); };
  draw();
  box.append(search, count, list);
  return box;
}

function renderGuildCreate() {
  $("gc-body").replaceChildren(
    gcSection("Nom et icône", "", gcNameAndIcon()),
    gcSection("Rôles à créer", "Le premier de la liste est le plus haut dans la hiérarchie. Les pastilles donnent des permissions au rôle.", gcRolesSection()),
    gcSection("Salons textuels à créer", "Les espaces deviennent des tirets ; les majuscules sont conservées.", gcChannelsSection()),
    gcSection("Personnes à ajouter", "Seuls tes amis peuvent être ajoutés directement ; les autres peuvent rejoindre avec un code d'invitation.", gcMembersSection()),
  );
}

async function createGuildFromDialog() {
  if (gc.busy) return;
  const name = gc.name.trim();
  const err = $("gc-error");
  if (!name) { err.textContent = "Donne un nom à ton serveur."; return; }
  gc.busy = true;
  $("gc-create").disabled = true;
  err.textContent = "Création du serveur…";
  try {
    let g = await api("/guilds", "POST", {
      name,
      roles: gc.roles.filter((r) => r.name.trim()).map((r) => ({ name: r.name.trim(), color: r.color, hoist: true, permissions: r.permissions })),
      channels: gc.channels.map((c) => c.trim()).filter(Boolean),
      members: [...gc.members],
    });
    if (gc.icon.file) {
      try { g = await uploadBlob(`/guilds/${g.id}/icon?crop=${encodeURIComponent(JSON.stringify(gc.icon.crop))}`, gc.icon.file.blob); }
      catch { /* le serveur est créé : l'icône pourra être ajoutée dans ses paramètres */ }
    }
    if (gc.icon.file) URL.revokeObjectURL(gc.icon.file.url);
    $("guild-create").close();
    addGuildToState(g);
  } catch (e) {
    err.textContent = GC_ERRORS[e.message] || "Impossible de créer le serveur.";
    gc.busy = false;
    $("gc-create").disabled = false;
  }
}
$("gc-close").addEventListener("click", () => $("guild-create").close());
$("gc-cancel").addEventListener("click", () => $("guild-create").close());
$("gc-create").addEventListener("click", createGuildFromDialog);
$("gc-join").addEventListener("click", () => { $("guild-create").close(); openJoinGuild(); });

/** Un autre utilisateur t'a ajouté à son serveur : il apparaît dans la barre de gauche. */
async function addOrRefreshGuild(gid) {
  let g;
  let isNew = false;
  try {
    g = normGuild(await api(`/guilds/${gid}`));
    const i = state.guilds.findIndex((x) => x.id === gid);
    if (i >= 0) state.guilds[i] = g; else { state.guilds.push(g); isNew = true; }
  } catch { return; }
  renderGuilds();
  if (isNew) {
    const text = `Tu as été ajouté au serveur « ${g.name} ».`;
    pushEvent(text);
    playNotifySound();
    notifyDesktop({ title: "Nouveau serveur", body: text, tag: `guild-${gid}` });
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
  let roleColor = "";
  if (box.id === "messages") {
    const g = currentGuild();
    const m = g && guildMembers(g.id).find((x) => x.id === authorId);
    roleColor = (m && nameColor(g, m)) || "";
  }
  if (authorId == null) return el("span", "font-medium text-hi mr-2", author);
  const span = nameSpan(authorId, author, "font-medium text-hi mr-2", roleColor);
  span.dataset.openProfile = String(authorId);
  span.dataset.profileSide = "right";
  return span;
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
  const name = nameSpan(m.id, m.username, "min-w-0 flex-1 truncate font-medium", nameColor(g, m));
  row.append(avatar(m, "h-8 w-8", "border-side"), name);
  if (m.id === g.owner_id) {
    const crown = el("i", "ph-fill ph-crown-simple shrink-0 text-sm");
    crown.style.color = "#f0b232";
    crown.title = "Propriétaire";
    row.append(crown);
  }
  row.dataset.memberId = String(m.id); // clic droit : menu du membre
  row.dataset.openProfile = String(m.id); // clic : carte de profil
  row.dataset.profileSide = "left";
  return row;
}

function memberMenuItems(g, m) {
  const me = m.id === state.userId;
  const f = state.friends;
  const known = [...f.friends, ...f.incoming, ...f.outgoing].some((u) => u.id === m.id);
  const tag = `${m.username}#${m.discriminator}`;
  const items = [["Profil", "ph-user-circle", () => openProfileView(m.id, { guildId: g.id })]];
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
    return;
  }
  const who = t.closest("[data-open-profile]");
  if (who) {
    const inGuild = !!who.closest("#messages");
    openMenuAt(e.clientX, e.clientY, userMenuItems(Number(who.dataset.openProfile), inGuild ? state.guildId : null));
  }
});
window.addEventListener("blur", closeMenu);

// ----- Paramètres du serveur : aperçu, rôles, membres -----
const gs = { gid: null, tab: "overview", roleId: null, draft: null, pickFor: null, msg: "", msgBad: false, icon: { gid: null, file: null, crop: null, removed: false } };
const gsOpen = () => $("guild-settings").open;

async function openGuildSettings(tab, g = currentGuild()) {
  if (!g) return;
  await ensureMembers(g.id); // nécessaire pour calculer la hiérarchie des rôles
  Object.assign(gs, { gid: g.id, tab: tab || (can(g, PERM.GUILD) ? "overview" : can(g, PERM.CHANNELS) ? "channels" : "roles"), roleId: null, draft: null, pickFor: null, msg: "", msgBad: false, icon: { gid: null, file: null, crop: null, removed: false } });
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

  // icône du serveur (importée, cadrable, ou retirée) ; enregistrée avec le nom
  if (gs.icon.gid !== g.id) gs.icon = { gid: g.id, file: null, crop: g.icon_crop ? clone(g.icon_crop) : null, removed: false };
  const slot = gs.icon;
  const url = slot.file ? slot.file.url : !slot.removed && g.icon ? g.icon : null;
  if (url && !slot.crop) {
    ensureCrop(slot, url).then(() => { if (gsOpen() && gs.gid === g.id && gs.tab === "overview") renderGuildSettings(); });
  }
  const iconBox = el("div", "mt-2 space-y-2");
  if (url && slot.crop) iconBox.append(cropperBlock({ boxAr: 1, width: 176, url: resolveUrl(url), crop: slot.crop, onChange() {} }));
  else if (!url) iconBox.append(el("div", "gc-icon-placeholder", initials(g.name)));
  const actions = el("div", "flex flex-wrap gap-2");
  actions.append(fileButton("Importer une image", "image/png,image/jpeg,image/webp,image/gif", async (file) => {
    const prep = await prepareServerIcon(file, (m) => { setGsMessage(m, true); renderGuildSettings(); });
    if (!prep) return;
    slot.file = prep;
    slot.crop = { x: 0, y: 0, s: 1, r: 0, ar: prep.ar };
    slot.removed = false;
    setGsMessage("");
    renderGuildSettings();
  }));
  if (url) actions.append(textButton("ph-trash", "Retirer l'icône", () => { slot.file = null; slot.crop = null; slot.removed = true; renderGuildSettings(); }));
  iconBox.append(actions);

  const save = el("button", "btn-primary mt-4 rounded bg-accent px-4 py-2 text-sm font-medium text-on", "Enregistrer");
  save.onclick = async () => {
    try {
      const name = input.value.trim();
      if (name !== g.name) await api(`/guilds/${g.id}`, "PATCH", { name });
      if (slot.file) await uploadBlob(`/guilds/${g.id}/icon?crop=${encodeURIComponent(JSON.stringify(slot.crop))}`, slot.file.blob);
      else if (slot.removed && g.icon) await api(`/guilds/${g.id}/icon`, "DELETE");
      else if (g.icon && slot.crop) await api(`/guilds/${g.id}`, "PATCH", { icon_crop: slot.crop });
      gs.icon = { gid: null, file: null, crop: null, removed: false };
      setGsMessage("Enregistré.");
      await refreshGuild(g.id);
    } catch {
      setGsMessage("Impossible d'enregistrer (nom ou image invalide, ou droits insuffisants).", true);
      renderGuildSettings();
    }
  };
  const owner = guildMembers(g.id).find((m) => m.id === g.owner_id);
  body.append(
    label,
    el("p", "mt-5 text-xs font-semibold uppercase text-muted", "Icône du serveur"),
    iconBox,
    save,
    gsMessage(),
    el("p", "mt-4 text-sm text-muted", `Propriétaire : ${owner ? `${owner.username}#${owner.discriminator}` : "—"}`),
  );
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
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeInbox(); closeMenu(); closeProfilePop(); } });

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
