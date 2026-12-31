use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use argon2::{
    password_hash::{
        rand_core::{OsRng, RngCore},
        PasswordHash, PasswordHasher, PasswordVerifier, SaltString,
    },
    Argon2,
};
use axum::{
    async_trait,
    body::Bytes,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, FromRequestParts, Path, Query, State,
    },
    http::{header, request::Parts, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqlitePoolOptions, Row, SqlitePool};
use tokio::sync::broadcast;
use tower_http::{cors::CorsLayer, services::ServeDir, set_header::SetResponseHeaderLayer};

// ---------- Types ----------

/// À qui un événement temps réel est destiné.
#[derive(Clone)]
enum Audience {
    Guild(i64),      // tous les membres d'un serveur
    Users(Vec<i64>), // des utilisateurs précis (amis, messages privés...)
    All,             // tous les utilisateurs connectés
}

#[derive(Clone)]
struct Event {
    audience: Audience,
    json: String,
}

#[derive(Clone)]
struct AppState {
    db: SqlitePool,
    tx: broadcast::Sender<Event>,
    secret: Arc<String>,
    /// Nombre de connexions WebSocket ouvertes par utilisateur (présence en ligne).
    online: Arc<Mutex<HashMap<i64, usize>>>,
    /// Statut choisi (online | idle | dnd | busy | offline) des utilisateurs connectés.
    statuses: Arc<Mutex<HashMap<i64, String>>>,
}

#[derive(Serialize, Deserialize)]
struct Claims {
    sub: i64,
    name: String,
    exp: usize,
}

#[derive(Deserialize)]
struct Creds {
    username: String, // « pseudo » ou « pseudo#discriminant »
    password: String,
}

#[derive(Deserialize)]
struct RegisterBody {
    username: String,
    discriminator: Option<String>,
    password: String,
}

#[derive(Serialize)]
struct AuthResp {
    token: String,
    username: String,
    discriminator: String,
}

#[derive(Deserialize)]
struct WsParams {
    token: String,
}

#[derive(Deserialize)]
struct NameBody {
    name: String,
}

#[derive(Deserialize)]
struct TagBody {
    tag: String,
}

#[derive(Deserialize)]
struct OpenDmBody {
    user_id: Option<i64>,
    tag: Option<String>,
}

#[derive(Serialize)]
struct ChannelDto {
    id: i64,
    name: String,
}

// Permissions des rôles (masque de bits)
const PERM_CHANNELS: i64 = 1; // gérer les salons
const PERM_ROLES: i64 = 2; // gérer les rôles
const PERM_GUILD: i64 = 4; // gérer le serveur (nom, paramètres)
const PERM_ALL: i64 = PERM_CHANNELS | PERM_ROLES | PERM_GUILD;

#[derive(Serialize)]
struct RoleDto {
    id: i64,
    name: String,
    color: String, // « #rrggbb » ou vide
    hoist: bool,   // afficher les membres de ce rôle séparément dans la liste des membres
    permissions: i64,
    position: i64, // plus grand = plus haut dans la hiérarchie
}

#[derive(Serialize)]
struct GuildDto {
    id: i64,
    name: String,
    owner_id: i64,
    channels: Vec<ChannelDto>,
    roles: Vec<RoleDto>,
    permissions: i64, // permissions de l'utilisateur qui consulte
    icon: Option<String>,    // icône du serveur (chemin relatif au serveur)
    icon_crop: Option<Crop>, // cadrage de l'icône
}

#[derive(Deserialize)]
struct RoleBody {
    name: Option<String>,
    color: Option<String>,
    hoist: Option<bool>,
    permissions: Option<i64>,
}

#[derive(Deserialize)]
struct MoveBody {
    delta: i64, // +1 : monter d'un cran, -1 : descendre
}

#[derive(Deserialize)]
struct GuildPatch {
    name: Option<String>,
    icon_crop: Option<Crop>,
}

#[derive(Deserialize)]
struct NewRole {
    name: String,
    color: Option<String>,
    hoist: Option<bool>,
    permissions: Option<i64>,
}

/// Création d'un serveur : nom, rôles, salons et personnes à ajouter (l'icône est envoyée ensuite).
#[derive(Deserialize)]
struct CreateGuildBody {
    name: String,
    roles: Option<Vec<NewRole>>,
    channels: Option<Vec<String>>,
    members: Option<Vec<i64>>,
}

#[derive(Deserialize)]
struct CropQuery {
    crop: Option<String>,
}

#[derive(Deserialize)]
struct ChannelPatch {
    name: String,
}

#[derive(Deserialize)]
struct ChannelOrder {
    ids: Vec<i64>, // tous les salons du serveur, dans le nouvel ordre d'affichage
}

/// Version de l'API : le client l'affiche et prévient si le serveur lancé n'est pas à jour.
const API_VERSION: i64 = 14;

async fn version() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "version": API_VERSION }))
}

#[derive(Serialize)]
struct UserDto {
    id: i64,
    username: String,
    discriminator: String,
    online: bool,   // vrai pour tout statut sauf « offline » (déconnecté ou invisible)
    status: String, // statut visible par les autres
}

#[derive(Serialize)]
struct DmDto {
    id: i64,
    user: UserDto,
    unread: i64,
    last_ts: i64,
}

// ---------- Utilitaires ----------

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64
}

fn ise<E>(_: E) -> StatusCode {
    StatusCode::INTERNAL_SERVER_ERROR
}

fn verify_token(secret: &str, token: &str) -> Option<Claims> {
    decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &Validation::default(),
    )
    .ok()
    .map(|d| d.claims)
}

fn issue_token(s: &AppState, id: i64, name: &str, disc: &str) -> Result<Json<AuthResp>, StatusCode> {
    let claims = Claims {
        sub: id,
        name: name.to_string(),
        exp: (now() + 60 * 60 * 24 * 30) as usize,
    };
    let token = encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(s.secret.as_bytes()),
    )
    .map_err(ise)?;
    Ok(Json(AuthResp {
        token,
        username: name.to_string(),
        discriminator: disc.to_string(),
    }))
}

fn new_code() -> String {
    const A: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    let mut b = [0u8; 8];
    OsRng.fill_bytes(&mut b);
    b.iter().map(|x| A[*x as usize % A.len()] as char).collect()
}

fn clean_channel_name(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|c| if c.is_whitespace() { '-' } else { c })
        .collect()
}

/// Discriminant valide : 3 à 5 caractères alphanumériques (sans espace ni caractère spécial).
fn valid_disc(d: &str) -> bool {
    let n = d.chars().count();
    (3..=5).contains(&n) && d.chars().all(|c| c.is_ascii_alphanumeric())
}

/// « pseudo#DISCRIM » -> (pseudo, DISCRIM)
fn parse_tag(input: &str) -> Option<(String, String)> {
    let (name, disc) = input.trim().rsplit_once('#')?;
    let (name, disc) = (name.trim(), disc.trim());
    if name.is_empty() || !valid_disc(disc) {
        return None;
    }
    Some((name.to_string(), disc.to_string()))
}

fn random_disc() -> String {
    format!("{:04}", OsRng.next_u32() % 10000)
}

/// Un couple d'utilisateurs est toujours stocké dans l'ordre (plus petit id, plus grand id).
fn pair(a: i64, b: i64) -> (i64, i64) {
    if a < b { (a, b) } else { (b, a) }
}

fn publish_guild(tx: &broadcast::Sender<Event>, guild_id: i64, v: serde_json::Value) {
    let _ = tx.send(Event { audience: Audience::Guild(guild_id), json: v.to_string() });
}

fn publish_all(tx: &broadcast::Sender<Event>, v: serde_json::Value) {
    let _ = tx.send(Event { audience: Audience::All, json: v.to_string() });
}

fn publish_users(tx: &broadcast::Sender<Event>, ids: Vec<i64>, v: serde_json::Value) {
    let _ = tx.send(Event { audience: Audience::Users(ids), json: v.to_string() });
}

fn is_online(s: &AppState, id: i64) -> bool {
    s.online.lock().unwrap().get(&id).copied().unwrap_or(0) > 0
}

/// Statut visible par les autres : « offline » si l'utilisateur est déconnecté ou s'est mis hors ligne.
fn status_of(s: &AppState, id: i64) -> String {
    if !is_online(s, id) {
        return "offline".to_string();
    }
    s.statuses.lock().unwrap().get(&id).cloned().unwrap_or_else(|| "online".to_string())
}

const STATUSES: [&str; 5] = ["online", "idle", "dnd", "busy", "offline"];

/// Statut choisi par l'utilisateur (enregistré, conservé d'une session à l'autre).
async fn chosen_status(db: &SqlitePool, uid: i64) -> String {
    sqlx::query("SELECT status FROM profiles WHERE user_id = ?")
        .bind(uid)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .map(|r| r.get::<String, _>("status"))
        .filter(|st| STATUSES.contains(&st.as_str()))
        .unwrap_or_else(|| "online".to_string())
}

async fn is_member(db: &SqlitePool, guild_id: i64, user_id: i64) -> bool {
    sqlx::query("SELECT 1 FROM members WHERE guild_id = ? AND user_id = ?")
        .bind(guild_id)
        .bind(user_id)
        .fetch_optional(db)
        .await
        .map(|r| r.is_some())
        .unwrap_or(false)
}

async fn guild_of_channel(db: &SqlitePool, channel_id: i64) -> Result<i64, StatusCode> {
    let row = sqlx::query("SELECT guild_id FROM channels WHERE id = ?")
        .bind(channel_id)
        .fetch_optional(db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(row.get::<i64, _>("guild_id"))
}

async fn load_guild(db: &SqlitePool, id: i64, uid: i64) -> Result<GuildDto, StatusCode> {
    let g = sqlx::query("SELECT id, name, owner_id, icon, icon_crop FROM guilds WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let rows = sqlx::query("SELECT id, name FROM channels WHERE guild_id = ? ORDER BY position, id")
        .bind(id)
        .fetch_all(db)
        .await
        .map_err(ise)?;
    Ok(GuildDto {
        id: g.get("id"),
        name: g.get("name"),
        owner_id: g.get("owner_id"),
        channels: rows
            .iter()
            .map(|r| ChannelDto { id: r.get("id"), name: r.get("name") })
            .collect(),
        roles: load_roles(db, id).await?,
        permissions: my_perms(db, id, uid).await?,
        icon: g.get::<Option<String>, _>("icon").map(|n| format!("/uploads/{n}")),
        icon_crop: g.get::<Option<String>, _>("icon_crop").and_then(|t| serde_json::from_str(&t).ok()),
    })
}

async fn user_dto(s: &AppState, id: i64) -> Result<UserDto, StatusCode> {
    let r = sqlx::query("SELECT username, discriminator FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(&s.db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let status = status_of(s, id);
    Ok(UserDto {
        id,
        username: r.get("username"),
        discriminator: r.get("discriminator"),
        online: status != "offline",
        status,
    })
}

async fn find_user(db: &SqlitePool, name: &str, disc: &str) -> Result<Option<i64>, StatusCode> {
    let row = sqlx::query("SELECT id FROM users WHERE username = ? AND discriminator = ?")
        .bind(name)
        .bind(disc)
        .fetch_optional(db)
        .await
        .map_err(ise)?;
    Ok(row.map(|r| r.get::<i64, _>("id")))
}

async fn is_blocked(db: &SqlitePool, a: i64, b: i64) -> bool {
    let (x, y) = pair(a, b);
    sqlx::query("SELECT 1 FROM friendships WHERE user_a = ? AND user_b = ? AND status = 'blocked'")
        .bind(x)
        .bind(y)
        .fetch_optional(db)
        .await
        .map(|r| r.is_some())
        .unwrap_or(false)
}

async fn are_friends(db: &SqlitePool, a: i64, b: i64) -> bool {
    let (x, y) = pair(a, b);
    sqlx::query("SELECT 1 FROM friendships WHERE user_a = ? AND user_b = ? AND status = 'accepted'")
        .bind(x)
        .bind(y)
        .fetch_optional(db)
        .await
        .map(|r| r.is_some())
        .unwrap_or(false)
}

async fn share_guild(db: &SqlitePool, a: i64, b: i64) -> bool {
    sqlx::query(
        "SELECT 1 FROM members x JOIN members y ON x.guild_id = y.guild_id \
         WHERE x.user_id = ? AND y.user_id = ? LIMIT 1",
    )
    .bind(a)
    .bind(b)
    .fetch_optional(db)
    .await
    .map(|r| r.is_some())
    .unwrap_or(false)
}

/// Amis et correspondants en messages privés d'un utilisateur (pour diffuser sa présence).
async fn presence_audience(db: &SqlitePool, uid: i64) -> Vec<i64> {
    let rows = sqlx::query(
        "SELECT CASE WHEN user_a = ? THEN user_b ELSE user_a END AS fid FROM friendships \
         WHERE status = 'accepted' AND (user_a = ? OR user_b = ?) \
         UNION \
         SELECT CASE WHEN user_a = ? THEN user_b ELSE user_a END AS fid FROM dm_channels \
         WHERE user_a = ? OR user_b = ? \
         UNION \
         SELECT m2.user_id AS fid FROM members m1 JOIN members m2 ON m1.guild_id = m2.guild_id \
         WHERE m1.user_id = ? AND m2.user_id != ?",
    )
    .bind(uid)
    .bind(uid)
    .bind(uid)
    .bind(uid)
    .bind(uid)
    .bind(uid)
    .bind(uid)
    .bind(uid)
    .fetch_all(db)
    .await
    .unwrap_or_default();
    rows.iter().map(|r| r.get::<i64, _>("fid")).collect()
}

async fn broadcast_presence(s: &AppState, uid: i64) {
    let mut ids = presence_audience(&s.db, uid).await;
    ids.push(uid); // les autres appareils de l'utilisateur voient aussi le changement
    let status = status_of(s, uid);
    publish_users(
        &s.tx,
        ids,
        serde_json::json!({ "type": "presence", "user_id": uid, "online": status != "offline", "status": status }),
    );
}

// ---------- Extracteur d'authentification (en-tête Authorization: Bearer ...) ----------

struct AuthUser {
    id: i64,
}

#[async_trait]
impl FromRequestParts<AppState> for AuthUser {
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let header = parts
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .ok_or(StatusCode::UNAUTHORIZED)?;
        let token = header.strip_prefix("Bearer ").ok_or(StatusCode::UNAUTHORIZED)?;
        let claims = verify_token(&state.secret, token).ok_or(StatusCode::UNAUTHORIZED)?;
        Ok(AuthUser { id: claims.sub })
    }
}

// ---------- Comptes ----------

async fn insert_user(db: &SqlitePool, name: &str, disc: &str, hash: &str) -> Result<i64, sqlx::Error> {
    let res = sqlx::query("INSERT INTO users (username, discriminator, password_hash) VALUES (?, ?, ?)")
        .bind(name)
        .bind(disc)
        .bind(hash)
        .execute(db)
        .await?;
    Ok(res.last_insert_rowid())
}

async fn register(
    State(s): State<AppState>,
    Json(b): Json<RegisterBody>,
) -> Result<Json<AuthResp>, StatusCode> {
    let name = b.username.trim().to_string();
    let n = name.chars().count();
    if !(2..=16).contains(&n)
        || name.contains('#')
        || name.chars().any(|c| c.is_control())
        || b.password.len() < 8
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Discriminant facultatif : vide => attribué au hasard (4 chiffres)
    let wanted = b
        .discriminator
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(str::to_string);
    if let Some(d) = &wanted {
        if !valid_disc(d) {
            return Err(StatusCode::BAD_REQUEST);
        }
    }

    let salt = SaltString::generate(&mut OsRng);
    let hash = Argon2::default()
        .hash_password(b.password.as_bytes(), &salt)
        .map_err(ise)?
        .to_string();

    let (id, disc) = match wanted {
        Some(d) => {
            // le couple pseudo + discriminant doit être unique
            let id = insert_user(&s.db, &name, &d, &hash)
                .await
                .map_err(|_| StatusCode::CONFLICT)?;
            (id, d)
        }
        None => {
            let mut found = None;
            for _ in 0..200 {
                let d = random_disc();
                if let Ok(id) = insert_user(&s.db, &name, &d, &hash).await {
                    found = Some((id, d));
                    break;
                }
            }
            found.ok_or(StatusCode::CONFLICT)?
        }
    };
    // photo de profil par défaut, tirée au hasard parmi celles du dossier df_pfp
    let default_av = format!("df:{}", DEFAULT_AVATARS[(OsRng.next_u32() as usize) % DEFAULT_AVATARS.len()]);
    let _ = sqlx::query("INSERT OR IGNORE INTO profiles (user_id, avatar) VALUES (?, ?)")
        .bind(id)
        .bind(default_av)
        .execute(&s.db)
        .await;
    issue_token(&s, id, &name, &disc)
}

async fn login(
    State(s): State<AppState>,
    Json(c): Json<Creds>,
) -> Result<Json<AuthResp>, StatusCode> {
    let input = c.username.trim();
    // « pseudo#discriminant » : compte précis. « pseudo » seul : accepté s'il n'est pas ambigu.
    let rows = match parse_tag(input) {
        Some((name, disc)) => {
            sqlx::query(
                "SELECT id, username, discriminator, password_hash FROM users \
                 WHERE username = ? AND discriminator = ?",
            )
            .bind(name)
            .bind(disc)
            .fetch_all(&s.db)
            .await
        }
        None => {
            sqlx::query(
                "SELECT id, username, discriminator, password_hash FROM users WHERE username = ?",
            )
            .bind(input)
            .fetch_all(&s.db)
            .await
        }
    }
    .map_err(ise)?;
    if rows.is_empty() {
        return Err(StatusCode::UNAUTHORIZED);
    }
    if rows.len() > 1 {
        return Err(StatusCode::CONFLICT); // plusieurs comptes portent ce pseudo
    }
    let row = &rows[0];
    let id: i64 = row.get("id");
    let name: String = row.get("username");
    let disc: String = row.get("discriminator");
    let hash: String = row.get("password_hash");
    let parsed = PasswordHash::new(&hash).map_err(ise)?;
    Argon2::default()
        .verify_password(c.password.as_bytes(), &parsed)
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    issue_token(&s, id, &name, &disc)
}

async fn me(user: AuthUser, State(s): State<AppState>) -> Result<Json<UserDto>, StatusCode> {
    let mut dto = user_dto(&s, user.id)
        .await
        .map_err(|e| if e == StatusCode::NOT_FOUND { StatusCode::UNAUTHORIZED } else { e })?;
    let chosen = chosen_status(&s.db, user.id).await;
    dto.online = chosen != "offline";
    dto.status = chosen;
    Ok(Json(dto))
}

// ---------- Serveurs (guildes), salons, invitations ----------

async fn list_guilds(
    user: AuthUser,
    State(s): State<AppState>,
) -> Result<Json<Vec<GuildDto>>, StatusCode> {
    let rows = sqlx::query(
        "SELECT g.id AS id FROM guilds g JOIN members m ON m.guild_id = g.id \
         WHERE m.user_id = ? ORDER BY g.id",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await
    .map_err(ise)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(load_guild(&s.db, r.get::<i64, _>("id"), user.id).await?);
    }
    Ok(Json(out))
}

async fn create_guild(
    user: AuthUser,
    State(s): State<AppState>,
    Json(b): Json<CreateGuildBody>,
) -> Result<Json<GuildDto>, StatusCode> {
    let name = b.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 50 {
        return Err(StatusCode::BAD_REQUEST);
    }

    // salons : un salon « général » par défaut si aucun n'est demandé
    let mut channels: Vec<String> = b
        .channels
        .unwrap_or_default()
        .iter()
        .map(|c| clean_channel_name(c))
        .filter(|c| !c.is_empty())
        .collect();
    if channels.is_empty() {
        channels.push("général".to_string());
    }
    if channels.len() > 30 || channels.iter().any(|c| c.chars().count() > 50) {
        return Err(StatusCode::BAD_REQUEST);
    }

    // rôles : le premier de la liste est le plus haut dans la hiérarchie
    let wanted_roles = b.roles.unwrap_or_default();
    if wanted_roles.len() > 20 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut roles: Vec<(String, String, bool, i64)> = Vec::new();
    for r in &wanted_roles {
        let rn = r.name.trim().to_string();
        if rn.is_empty() {
            continue;
        }
        let color = r.color.clone().unwrap_or_default();
        if !valid_role_name(&rn) || !valid_color(&color) {
            return Err(StatusCode::BAD_REQUEST);
        }
        roles.push((rn, color, r.hoist.unwrap_or(true), r.permissions.unwrap_or(0) & PERM_ALL));
    }

    // personnes à ajouter : uniquement des amis du créateur
    let mut members: Vec<i64> = Vec::new();
    for id in b.members.unwrap_or_default().into_iter().take(200) {
        if id == user.id || members.contains(&id) {
            continue;
        }
        if are_friends(&s.db, user.id, id).await {
            members.push(id);
        }
    }

    let gid = sqlx::query("INSERT INTO guilds (name, owner_id, created_at) VALUES (?, ?, ?)")
        .bind(&name)
        .bind(user.id)
        .bind(now())
        .execute(&s.db)
        .await
        .map_err(ise)?
        .last_insert_rowid();
    sqlx::query("INSERT INTO members (guild_id, user_id) VALUES (?, ?)")
        .bind(gid)
        .bind(user.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    for (i, ch) in channels.iter().enumerate() {
        sqlx::query("INSERT INTO channels (guild_id, name, position) VALUES (?, ?, ?)")
            .bind(gid)
            .bind(ch)
            .bind(i as i64 + 1)
            .execute(&s.db)
            .await
            .map_err(ise)?;
    }
    let n = roles.len() as i64;
    for (i, (rn, color, hoist, perms)) in roles.iter().enumerate() {
        sqlx::query(
            "INSERT INTO roles (guild_id, name, color, hoist, permissions, position) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(gid)
        .bind(rn)
        .bind(color)
        .bind(*hoist as i64)
        .bind(*perms)
        .bind(n - 1 - i as i64)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    }
    for m in &members {
        sqlx::query("INSERT OR IGNORE INTO members (guild_id, user_id) VALUES (?, ?)")
            .bind(gid)
            .bind(*m)
            .execute(&s.db)
            .await
            .map_err(ise)?;
    }
    if !members.is_empty() {
        // les personnes ajoutées voient le serveur apparaître tout de suite
        publish_users(&s.tx, members, serde_json::json!({ "type": "guild_added", "guild_id": gid }));
    }
    Ok(Json(load_guild(&s.db, gid, user.id).await?))
}

async fn create_channel(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
    Json(b): Json<NameBody>,
) -> Result<Json<ChannelDto>, StatusCode> {
    if my_perms(&s.db, gid, user.id).await? & PERM_CHANNELS == 0 {
        return Err(StatusCode::FORBIDDEN); // propriétaire ou rôle « gérer les salons » requis
    }
    let name = clean_channel_name(&b.name);
    if name.is_empty() || name.chars().count() > 50 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let cid = sqlx::query(
        "INSERT INTO channels (guild_id, name, position) \
         VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM channels WHERE guild_id = ?))",
    )
    .bind(gid)
    .bind(&name)
    .bind(gid)
        .execute(&s.db)
        .await
        .map_err(ise)?
        .last_insert_rowid();
    publish_guild(
        &s.tx,
        gid,
        serde_json::json!({
            "type": "channel_created", "guild_id": gid,
            "channel": { "id": cid, "name": name }
        }),
    );
    Ok(Json(ChannelDto { id: cid, name }))
}

async fn create_invite(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !is_member(&s.db, gid, user.id).await {
        return Err(StatusCode::FORBIDDEN);
    }
    let code = new_code();
    sqlx::query("INSERT INTO invites (code, guild_id, created_by, created_at) VALUES (?, ?, ?, ?)")
        .bind(&code)
        .bind(gid)
        .bind(user.id)
        .bind(now())
        .execute(&s.db)
        .await
        .map_err(ise)?;
    Ok(Json(serde_json::json!({ "code": code })))
}

async fn join_invite(
    user: AuthUser,
    State(s): State<AppState>,
    Path(code): Path<String>,
) -> Result<Json<GuildDto>, StatusCode> {
    let row = sqlx::query("SELECT guild_id FROM invites WHERE code = ?")
        .bind(code.trim().to_lowercase())
        .fetch_optional(&s.db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let gid: i64 = row.get("guild_id");
    let res = sqlx::query("INSERT OR IGNORE INTO members (guild_id, user_id) VALUES (?, ?)")
        .bind(gid)
        .bind(user.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    if res.rows_affected() > 0 {
        publish_guild(&s.tx, gid, serde_json::json!({ "type": "members_changed", "guild_id": gid }));
    }
    Ok(Json(load_guild(&s.db, gid, user.id).await?))
}

async fn channel_messages(
    user: AuthUser,
    State(s): State<AppState>,
    Path(cid): Path<i64>,
) -> Result<Json<Vec<serde_json::Value>>, StatusCode> {
    let gid = guild_of_channel(&s.db, cid).await?;
    if !is_member(&s.db, gid, user.id).await {
        return Err(StatusCode::FORBIDDEN);
    }
    let rows = sqlx::query(
        "SELECT id, author_id, author, content, created_at FROM \
         (SELECT * FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT 50) ORDER BY id ASC",
    )
    .bind(cid)
    .fetch_all(&s.db)
    .await
    .map_err(ise)?;
    let out = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "type": "message", "channel_id": cid,
                "id": r.get::<i64, _>("id"),
                "author_id": r.get::<i64, _>("author_id"),
                "author": r.get::<String, _>("author"),
                "content": r.get::<String, _>("content"),
                "ts": r.get::<i64, _>("created_at"),
            })
        })
        .collect();
    Ok(Json(out))
}

// ---------- Amis ----------

fn friends_changed(s: &AppState, ids: Vec<i64>) {
    publish_users(&s.tx, ids, serde_json::json!({ "type": "friends_changed" }));
}

async fn list_friends(
    user: AuthUser,
    State(s): State<AppState>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let rows = sqlx::query(
        "SELECT f.requester_id AS requester_id, f.status AS status, \
                u.id AS uid, u.username AS username, u.discriminator AS disc \
         FROM friendships f \
         JOIN users u ON u.id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END \
         WHERE f.user_a = ? OR f.user_b = ?",
    )
    .bind(user.id)
    .bind(user.id)
    .bind(user.id)
    .fetch_all(&s.db)
    .await
    .map_err(ise)?;

    let mut friends: Vec<UserDto> = Vec::new();
    let mut incoming: Vec<UserDto> = Vec::new();
    let mut outgoing: Vec<UserDto> = Vec::new();
    let mut blocked: Vec<UserDto> = Vec::new();
    for r in rows {
        let status: String = r.get("status");
        let requester: i64 = r.get("requester_id");
        let uid: i64 = r.get("uid");
        let mut u = UserDto {
            id: uid,
            username: r.get("username"),
            discriminator: r.get("disc"),
            online: false,
            status: "offline".to_string(),
        };
        match status.as_str() {
            "accepted" => {
                u.status = status_of(&s, uid);
                u.online = u.status != "offline";
                friends.push(u);
            }
            "pending" if requester == user.id => outgoing.push(u),
            "pending" => incoming.push(u),
            "blocked" if requester == user.id => blocked.push(u), // les blocages subis restent invisibles
            _ => {}
        }
    }
    Ok(Json(serde_json::json!({
        "friends": friends, "incoming": incoming, "outgoing": outgoing, "blocked": blocked
    })))
}

async fn friend_request(
    user: AuthUser,
    State(s): State<AppState>,
    Json(b): Json<TagBody>,
) -> Result<StatusCode, StatusCode> {
    let (name, disc) = parse_tag(&b.tag).ok_or(StatusCode::BAD_REQUEST)?;
    let target = find_user(&s.db, &name, &disc).await?.ok_or(StatusCode::NOT_FOUND)?;
    if target == user.id {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (a, bb) = pair(user.id, target);
    let existing = sqlx::query("SELECT status, requester_id FROM friendships WHERE user_a = ? AND user_b = ?")
        .bind(a)
        .bind(bb)
        .fetch_optional(&s.db)
        .await
        .map_err(ise)?;
    match existing {
        Some(row) => {
            let status: String = row.get("status");
            let requester: i64 = row.get("requester_id");
            match status.as_str() {
                "accepted" => return Err(StatusCode::CONFLICT),
                "pending" if requester == user.id => return Err(StatusCode::CONFLICT),
                "pending" => {
                    // la personne t'avait déjà envoyé une demande : on l'accepte
                    sqlx::query("UPDATE friendships SET status = 'accepted' WHERE user_a = ? AND user_b = ?")
                        .bind(a)
                        .bind(bb)
                        .execute(&s.db)
                        .await
                        .map_err(ise)?;
                }
                _ => {
                    // blocage : tu l'as bloqué (403) ou c'est elle qui t'a bloqué (introuvable)
                    return Err(if requester == user.id { StatusCode::FORBIDDEN } else { StatusCode::NOT_FOUND });
                }
            }
        }
        None => {
            sqlx::query(
                "INSERT INTO friendships (user_a, user_b, requester_id, status, created_at) \
                 VALUES (?, ?, ?, 'pending', ?)",
            )
            .bind(a)
            .bind(bb)
            .bind(user.id)
            .bind(now())
            .execute(&s.db)
            .await
            .map_err(ise)?;
        }
    }
    friends_changed(&s, vec![user.id, target]);
    Ok(StatusCode::NO_CONTENT)
}

async fn friend_accept(
    user: AuthUser,
    State(s): State<AppState>,
    Path(other): Path<i64>,
) -> Result<StatusCode, StatusCode> {
    let (a, b) = pair(user.id, other);
    let res = sqlx::query(
        "UPDATE friendships SET status = 'accepted' \
         WHERE user_a = ? AND user_b = ? AND status = 'pending' AND requester_id != ?",
    )
    .bind(a)
    .bind(b)
    .bind(user.id)
    .execute(&s.db)
    .await
    .map_err(ise)?;
    if res.rows_affected() == 0 {
        return Err(StatusCode::NOT_FOUND);
    }
    friends_changed(&s, vec![user.id, other]);
    Ok(StatusCode::NO_CONTENT)
}

/// Retire un ami, refuse ou annule une demande, ou débloque (seulement par celui qui a bloqué).
async fn friend_remove(
    user: AuthUser,
    State(s): State<AppState>,
    Path(other): Path<i64>,
) -> Result<StatusCode, StatusCode> {
    let (a, b) = pair(user.id, other);
    let res = sqlx::query(
        "DELETE FROM friendships WHERE user_a = ? AND user_b = ? \
         AND (status != 'blocked' OR requester_id = ?)",
    )
    .bind(a)
    .bind(b)
    .bind(user.id)
    .execute(&s.db)
    .await
    .map_err(ise)?;
    if res.rows_affected() == 0 {
        return Err(StatusCode::NOT_FOUND);
    }
    friends_changed(&s, vec![user.id, other]);
    Ok(StatusCode::NO_CONTENT)
}

async fn friend_block(
    user: AuthUser,
    State(s): State<AppState>,
    Path(other): Path<i64>,
) -> Result<StatusCode, StatusCode> {
    if other == user.id {
        return Err(StatusCode::BAD_REQUEST);
    }
    user_dto(&s, other).await?; // 404 si l'utilisateur n'existe pas
    let (a, b) = pair(user.id, other);
    sqlx::query(
        "INSERT INTO friendships (user_a, user_b, requester_id, status, created_at) \
         VALUES (?, ?, ?, 'blocked', ?) \
         ON CONFLICT (user_a, user_b) DO UPDATE SET status = 'blocked', requester_id = excluded.requester_id",
    )
    .bind(a)
    .bind(b)
    .bind(user.id)
    .bind(now())
    .execute(&s.db)
    .await
    .map_err(ise)?;
    friends_changed(&s, vec![user.id, other]);
    Ok(StatusCode::NO_CONTENT)
}

// ---------- Messages privés ----------

async fn dm_participants(db: &SqlitePool, dm_id: i64) -> Result<(i64, i64), StatusCode> {
    let r = sqlx::query("SELECT user_a, user_b FROM dm_channels WHERE id = ?")
        .bind(dm_id)
        .fetch_optional(db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok((r.get("user_a"), r.get("user_b")))
}

/// Conversations de `me` (ou une seule si `only` est renseigné), les plus récentes d'abord.
async fn list_dm_rows(s: &AppState, me: i64, only: Option<i64>) -> Result<Vec<DmDto>, StatusCode> {
    let rows = sqlx::query(
        "SELECT d.id AS id, u.id AS uid, u.username AS username, u.discriminator AS disc, \
            COALESCE((SELECT MAX(m.created_at) FROM dm_messages m WHERE m.dm_id = d.id), d.created_at) AS last_ts, \
            (SELECT COUNT(*) FROM dm_messages m WHERE m.dm_id = d.id AND m.author_id != ? \
               AND m.id > COALESCE((SELECT r.last_read_id FROM dm_reads r WHERE r.dm_id = d.id AND r.user_id = ?), 0)) AS unread \
         FROM dm_channels d \
         JOIN users u ON u.id = CASE WHEN d.user_a = ? THEN d.user_b ELSE d.user_a END \
         WHERE (d.user_a = ? OR d.user_b = ?) AND (? IS NULL OR d.id = ?) \
         ORDER BY last_ts DESC, d.id DESC",
    )
    .bind(me)
    .bind(me)
    .bind(me)
    .bind(me)
    .bind(me)
    .bind(only)
    .bind(only)
    .fetch_all(&s.db)
    .await
    .map_err(ise)?;
    Ok(rows
        .iter()
        .map(|r| {
            let uid: i64 = r.get("uid");
            DmDto {
                id: r.get("id"),
                user: UserDto {
                    id: uid,
                    username: r.get("username"),
                    discriminator: r.get("disc"),
                    online: status_of(s, uid) != "offline",
                    status: status_of(s, uid),
                },
                unread: r.get("unread"),
                last_ts: r.get("last_ts"),
            }
        })
        .collect())
}

async fn list_dms(user: AuthUser, State(s): State<AppState>) -> Result<Json<Vec<DmDto>>, StatusCode> {
    Ok(Json(list_dm_rows(&s, user.id, None).await?))
}

/// Ouvre (ou crée) une conversation avec un utilisateur, désigné par son id ou son identifiant pseudo#discriminant.
/// Autorisé si les deux personnes sont amies ou partagent un serveur, et si aucune n'a bloqué l'autre.
async fn open_dm(
    user: AuthUser,
    State(s): State<AppState>,
    Json(b): Json<OpenDmBody>,
) -> Result<Json<DmDto>, StatusCode> {
    let other = if let Some(id) = b.user_id {
        id
    } else if let Some(tag) = b.tag {
        let (name, disc) = parse_tag(&tag).ok_or(StatusCode::BAD_REQUEST)?;
        find_user(&s.db, &name, &disc).await?.ok_or(StatusCode::NOT_FOUND)?
    } else {
        return Err(StatusCode::BAD_REQUEST);
    };
    if other == user.id {
        return Err(StatusCode::BAD_REQUEST);
    }
    user_dto(&s, other).await?; // 404 si inconnu
    if is_blocked(&s.db, user.id, other).await
        || !(are_friends(&s.db, user.id, other).await || share_guild(&s.db, user.id, other).await)
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let (a, b2) = pair(user.id, other);
    sqlx::query("INSERT OR IGNORE INTO dm_channels (user_a, user_b, created_at) VALUES (?, ?, ?)")
        .bind(a)
        .bind(b2)
        .bind(now())
        .execute(&s.db)
        .await
        .map_err(ise)?;
    let row = sqlx::query("SELECT id FROM dm_channels WHERE user_a = ? AND user_b = ?")
        .bind(a)
        .bind(b2)
        .fetch_one(&s.db)
        .await
        .map_err(ise)?;
    let dm_id: i64 = row.get("id");
    list_dm_rows(&s, user.id, Some(dm_id))
        .await?
        .into_iter()
        .next()
        .map(Json)
        .ok_or(StatusCode::NOT_FOUND)
}

async fn dm_messages(
    user: AuthUser,
    State(s): State<AppState>,
    Path(dm_id): Path<i64>,
) -> Result<Json<Vec<serde_json::Value>>, StatusCode> {
    let (a, b) = dm_participants(&s.db, dm_id).await?;
    if user.id != a && user.id != b {
        return Err(StatusCode::FORBIDDEN);
    }
    let rows = sqlx::query(
        "SELECT m.id AS id, m.author_id AS author_id, u.username AS author, \
                m.content AS content, m.created_at AS created_at \
         FROM (SELECT * FROM dm_messages WHERE dm_id = ? ORDER BY id DESC LIMIT 50) m \
         JOIN users u ON u.id = m.author_id ORDER BY m.id ASC",
    )
    .bind(dm_id)
    .fetch_all(&s.db)
    .await
    .map_err(ise)?;
    let out = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "type": "dm_message", "dm_id": dm_id,
                "id": r.get::<i64, _>("id"),
                "author_id": r.get::<i64, _>("author_id"),
                "author": r.get::<String, _>("author"),
                "content": r.get::<String, _>("content"),
                "ts": r.get::<i64, _>("created_at"),
            })
        })
        .collect();
    Ok(Json(out))
}

async fn dm_read(
    user: AuthUser,
    State(s): State<AppState>,
    Path(dm_id): Path<i64>,
) -> Result<StatusCode, StatusCode> {
    let (a, b) = dm_participants(&s.db, dm_id).await?;
    if user.id != a && user.id != b {
        return Err(StatusCode::FORBIDDEN);
    }
    sqlx::query(
        "INSERT INTO dm_reads (dm_id, user_id, last_read_id) \
         VALUES (?, ?, COALESCE((SELECT MAX(id) FROM dm_messages WHERE dm_id = ?), 0)) \
         ON CONFLICT (dm_id, user_id) DO UPDATE SET last_read_id = excluded.last_read_id",
    )
    .bind(dm_id)
    .bind(user.id)
    .bind(dm_id)
    .execute(&s.db)
    .await
    .map_err(ise)?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------- Rôles, membres, paramètres du serveur ----------

async fn guild_owner(db: &SqlitePool, gid: i64) -> Result<i64, StatusCode> {
    let r = sqlx::query("SELECT owner_id FROM guilds WHERE id = ?")
        .bind(gid)
        .fetch_optional(db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(r.get::<i64, _>("owner_id"))
}

/// Permissions d'un utilisateur dans un serveur : le propriétaire a tout, les autres cumulent leurs rôles.
async fn my_perms(db: &SqlitePool, gid: i64, uid: i64) -> Result<i64, StatusCode> {
    if guild_owner(db, gid).await? == uid {
        return Ok(PERM_ALL);
    }
    let rows = sqlx::query(
        "SELECT r.permissions AS p FROM member_roles mr JOIN roles r ON r.id = mr.role_id \
         WHERE r.guild_id = ? AND mr.user_id = ?",
    )
    .bind(gid)
    .bind(uid)
    .fetch_all(db)
    .await
    .map_err(ise)?;
    Ok(rows.iter().fold(0i64, |acc, r| acc | r.get::<i64, _>("p")))
}

/// Position du rôle le plus haut d'un utilisateur (le propriétaire est au-dessus de tout).
async fn my_top(db: &SqlitePool, gid: i64, uid: i64) -> Result<i64, StatusCode> {
    if guild_owner(db, gid).await? == uid {
        return Ok(i64::MAX);
    }
    let r = sqlx::query(
        "SELECT MAX(r.position) AS top FROM member_roles mr JOIN roles r ON r.id = mr.role_id \
         WHERE r.guild_id = ? AND mr.user_id = ?",
    )
    .bind(gid)
    .bind(uid)
    .fetch_one(db)
    .await
    .map_err(ise)?;
    Ok(r.try_get::<Option<i64>, _>("top").ok().flatten().unwrap_or(i64::MIN))
}

fn role_from_row(r: &sqlx::sqlite::SqliteRow) -> RoleDto {
    RoleDto {
        id: r.get("id"),
        name: r.get("name"),
        color: r.get("color"),
        hoist: r.get::<i64, _>("hoist") != 0,
        permissions: r.get("permissions"),
        position: r.get("position"),
    }
}

async fn load_roles(db: &SqlitePool, gid: i64) -> Result<Vec<RoleDto>, StatusCode> {
    let rows = sqlx::query(
        "SELECT id, name, color, hoist, permissions, position FROM roles \
         WHERE guild_id = ? ORDER BY position DESC, id",
    )
    .bind(gid)
    .fetch_all(db)
    .await
    .map_err(ise)?;
    Ok(rows.iter().map(role_from_row).collect())
}

async fn load_role(db: &SqlitePool, gid: i64, rid: i64) -> Result<RoleDto, StatusCode> {
    let r = sqlx::query(
        "SELECT id, name, color, hoist, permissions, position FROM roles WHERE id = ? AND guild_id = ?",
    )
    .bind(rid)
    .bind(gid)
    .fetch_optional(db)
    .await
    .map_err(ise)?
    .ok_or(StatusCode::NOT_FOUND)?;
    Ok(role_from_row(&r))
}

fn valid_color(c: &str) -> bool {
    c.is_empty() || (c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|x| x.is_ascii_hexdigit()))
}

fn valid_role_name(n: &str) -> bool {
    let len = n.chars().count();
    (1..=32).contains(&len)
}

fn roles_changed(s: &AppState, gid: i64) {
    publish_guild(&s.tx, gid, serde_json::json!({ "type": "roles_changed", "guild_id": gid }));
}

async fn get_guild(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
) -> Result<Json<GuildDto>, StatusCode> {
    if !is_member(&s.db, gid, user.id).await {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(Json(load_guild(&s.db, gid, user.id).await?))
}

async fn update_guild(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
    Json(b): Json<GuildPatch>,
) -> Result<Json<GuildDto>, StatusCode> {
    if my_perms(&s.db, gid, user.id).await? & PERM_GUILD == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(name) = b.name {
        let name = name.trim().to_string();
        if name.is_empty() || name.chars().count() > 50 {
            return Err(StatusCode::BAD_REQUEST);
        }
        sqlx::query("UPDATE guilds SET name = ? WHERE id = ?")
            .bind(&name)
            .bind(gid)
            .execute(&s.db)
            .await
            .map_err(ise)?;
        publish_guild(&s.tx, gid, serde_json::json!({ "type": "guild_updated", "guild_id": gid }));
    }
    if let Some(c) = &b.icon_crop {
        if !valid_crop(c) {
            return Err(StatusCode::BAD_REQUEST);
        }
        sqlx::query("UPDATE guilds SET icon_crop = ? WHERE id = ?")
            .bind(serde_json::to_string(c).ok())
            .bind(gid)
            .execute(&s.db)
            .await
            .map_err(ise)?;
        publish_guild(&s.tx, gid, serde_json::json!({ "type": "guild_updated", "guild_id": gid }));
    }
    Ok(Json(load_guild(&s.db, gid, user.id).await?))
}

/// Remplace l'icône du serveur (octets de l'image dans le corps ; cadrage éventuel dans `crop`).
async fn upload_guild_icon(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
    Query(q): Query<CropQuery>,
    body: Bytes,
) -> Result<Json<GuildDto>, StatusCode> {
    if my_perms(&s.db, gid, user.id).await? & PERM_GUILD == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let crop: Option<Crop> = match q.crop.as_deref() {
        Some(t) if !t.is_empty() => {
            let c: Crop = serde_json::from_str(t).map_err(|_| StatusCode::BAD_REQUEST)?;
            if !valid_crop(&c) {
                return Err(StatusCode::BAD_REQUEST);
            }
            Some(c)
        }
        _ => None,
    };
    let file = store_image(user.id, &format!("guild-{gid}"), &body, 8 * 1024 * 1024).await?;
    let old: Option<String> = sqlx::query("SELECT icon FROM guilds WHERE id = ?")
        .bind(gid)
        .fetch_optional(&s.db)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.get::<Option<String>, _>("icon"));
    sqlx::query("UPDATE guilds SET icon = ?, icon_crop = ? WHERE id = ?")
        .bind(&file)
        .bind(crop.as_ref().and_then(|c| serde_json::to_string(c).ok()))
        .bind(gid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    if let Some(n) = old {
        remove_upload_file(&n);
    }
    publish_guild(&s.tx, gid, serde_json::json!({ "type": "guild_updated", "guild_id": gid }));
    Ok(Json(load_guild(&s.db, gid, user.id).await?))
}

async fn delete_guild_icon(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
) -> Result<Json<GuildDto>, StatusCode> {
    if my_perms(&s.db, gid, user.id).await? & PERM_GUILD == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let old: Option<String> = sqlx::query("SELECT icon FROM guilds WHERE id = ?")
        .bind(gid)
        .fetch_optional(&s.db)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.get::<Option<String>, _>("icon"));
    sqlx::query("UPDATE guilds SET icon = NULL, icon_crop = NULL WHERE id = ?")
        .bind(gid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    if let Some(n) = old {
        remove_upload_file(&n);
    }
    publish_guild(&s.tx, gid, serde_json::json!({ "type": "guild_updated", "guild_id": gid }));
    Ok(Json(load_guild(&s.db, gid, user.id).await?))
}

async fn list_members(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
) -> Result<Json<Vec<serde_json::Value>>, StatusCode> {
    if !is_member(&s.db, gid, user.id).await {
        return Err(StatusCode::FORBIDDEN);
    }
    let rows = sqlx::query(
        "SELECT u.id AS uid, u.username AS username, u.discriminator AS disc \
         FROM members m JOIN users u ON u.id = m.user_id WHERE m.guild_id = ?",
    )
    .bind(gid)
    .fetch_all(&s.db)
    .await
    .map_err(ise)?;
    let role_rows = sqlx::query(
        "SELECT mr.user_id AS uid, mr.role_id AS rid FROM member_roles mr \
         JOIN roles r ON r.id = mr.role_id WHERE r.guild_id = ?",
    )
    .bind(gid)
    .fetch_all(&s.db)
    .await
    .map_err(ise)?;
    let mut by_user: HashMap<i64, Vec<i64>> = HashMap::new();
    for r in &role_rows {
        by_user.entry(r.get::<i64, _>("uid")).or_default().push(r.get::<i64, _>("rid"));
    }
    let out = rows
        .iter()
        .map(|r| {
            let uid: i64 = r.get("uid");
            serde_json::json!({
                "id": uid,
                "username": r.get::<String, _>("username"),
                "discriminator": r.get::<String, _>("disc"),
                "online": status_of(&s, uid) != "offline",
                "status": status_of(&s, uid),
                "role_ids": by_user.get(&uid).cloned().unwrap_or_default(),
            })
        })
        .collect();
    Ok(Json(out))
}

async fn create_role(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
    Json(b): Json<RoleBody>,
) -> Result<Json<RoleDto>, StatusCode> {
    let perms = my_perms(&s.db, gid, user.id).await?;
    if perms & PERM_ROLES == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let name = b.name.unwrap_or_else(|| "nouveau rôle".to_string()).trim().to_string();
    let color = b.color.unwrap_or_default();
    if !valid_role_name(&name) || !valid_color(&color) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let wanted = b.permissions.unwrap_or(0) & PERM_ALL;
    if wanted & !perms != 0 {
        return Err(StatusCode::FORBIDDEN); // on ne peut pas accorder ce qu'on n'a pas
    }
    // un nouveau rôle se place tout en bas de la hiérarchie
    let pos = sqlx::query("SELECT COALESCE(MIN(position), 1) - 1 AS p FROM roles WHERE guild_id = ?")
        .bind(gid)
        .fetch_one(&s.db)
        .await
        .map_err(ise)?
        .get::<i64, _>("p");
    let rid = sqlx::query(
        "INSERT INTO roles (guild_id, name, color, hoist, permissions, position) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(gid)
    .bind(&name)
    .bind(&color)
    .bind(b.hoist.unwrap_or(true) as i64)
    .bind(wanted)
    .bind(pos)
    .execute(&s.db)
    .await
    .map_err(ise)?
    .last_insert_rowid();
    roles_changed(&s, gid);
    Ok(Json(load_role(&s.db, gid, rid).await?))
}

async fn update_role(
    user: AuthUser,
    State(s): State<AppState>,
    Path((gid, rid)): Path<(i64, i64)>,
    Json(b): Json<RoleBody>,
) -> Result<Json<RoleDto>, StatusCode> {
    let perms = my_perms(&s.db, gid, user.id).await?;
    if perms & PERM_ROLES == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let top = my_top(&s.db, gid, user.id).await?;
    let role = load_role(&s.db, gid, rid).await?;
    if role.position >= top {
        return Err(StatusCode::FORBIDDEN); // on ne modifie que les rôles situés sous son propre rôle
    }
    let name = match &b.name {
        Some(n) => n.trim().to_string(),
        None => role.name.clone(),
    };
    let color = b.color.clone().unwrap_or_else(|| role.color.clone());
    if !valid_role_name(&name) || !valid_color(&color) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let hoist = b.hoist.unwrap_or(role.hoist);
    let new_perms = b.permissions.map(|p| p & PERM_ALL).unwrap_or(role.permissions);
    if (new_perms & !role.permissions) & !perms != 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    sqlx::query("UPDATE roles SET name = ?, color = ?, hoist = ?, permissions = ? WHERE id = ? AND guild_id = ?")
        .bind(&name)
        .bind(&color)
        .bind(hoist as i64)
        .bind(new_perms)
        .bind(rid)
        .bind(gid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    roles_changed(&s, gid);
    Ok(Json(load_role(&s.db, gid, rid).await?))
}

async fn delete_role(
    user: AuthUser,
    State(s): State<AppState>,
    Path((gid, rid)): Path<(i64, i64)>,
) -> Result<StatusCode, StatusCode> {
    if my_perms(&s.db, gid, user.id).await? & PERM_ROLES == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let top = my_top(&s.db, gid, user.id).await?;
    let role = load_role(&s.db, gid, rid).await?;
    if role.position >= top {
        return Err(StatusCode::FORBIDDEN);
    }
    sqlx::query("DELETE FROM member_roles WHERE role_id = ?")
        .bind(rid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    sqlx::query("DELETE FROM roles WHERE id = ? AND guild_id = ?")
        .bind(rid)
        .bind(gid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    roles_changed(&s, gid);
    Ok(StatusCode::NO_CONTENT)
}

/// Monte ou descend un rôle d'un cran en l'échangeant avec son voisin.
async fn move_role(
    user: AuthUser,
    State(s): State<AppState>,
    Path((gid, rid)): Path<(i64, i64)>,
    Json(b): Json<MoveBody>,
) -> Result<StatusCode, StatusCode> {
    if my_perms(&s.db, gid, user.id).await? & PERM_ROLES == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let top = my_top(&s.db, gid, user.id).await?;
    let roles = load_roles(&s.db, gid).await?; // du plus haut au plus bas
    let idx = roles.iter().position(|r| r.id == rid).ok_or(StatusCode::NOT_FOUND)?;
    let target = idx as i64 - b.delta.signum();
    if target < 0 || target >= roles.len() as i64 {
        return Ok(StatusCode::NO_CONTENT); // déjà tout en haut ou tout en bas
    }
    let (a, other) = (&roles[idx], &roles[target as usize]);
    if a.position >= top || other.position >= top {
        return Err(StatusCode::FORBIDDEN);
    }
    sqlx::query("UPDATE roles SET position = ? WHERE id = ?")
        .bind(other.position)
        .bind(a.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    sqlx::query("UPDATE roles SET position = ? WHERE id = ?")
        .bind(a.position)
        .bind(other.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    roles_changed(&s, gid);
    Ok(StatusCode::NO_CONTENT)
}

/// Vérifie qu'on peut donner ou retirer ce rôle à ce membre (permission + hiérarchie).
async fn check_role_assignment(
    s: &AppState,
    gid: i64,
    caller: i64,
    target: i64,
    rid: i64,
) -> Result<(), StatusCode> {
    if my_perms(&s.db, gid, caller).await? & PERM_ROLES == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    if !is_member(&s.db, gid, target).await {
        return Err(StatusCode::NOT_FOUND);
    }
    let role = load_role(&s.db, gid, rid).await?;
    let top = my_top(&s.db, gid, caller).await?;
    if role.position >= top {
        return Err(StatusCode::FORBIDDEN);
    }
    let caller_is_owner = guild_owner(&s.db, gid).await? == caller;
    if !caller_is_owner && my_top(&s.db, gid, target).await? >= top {
        return Err(StatusCode::FORBIDDEN); // on ne touche pas aux membres de rang égal ou supérieur
    }
    Ok(())
}

async fn assign_role(
    user: AuthUser,
    State(s): State<AppState>,
    Path((gid, uid, rid)): Path<(i64, i64, i64)>,
) -> Result<StatusCode, StatusCode> {
    check_role_assignment(&s, gid, user.id, uid, rid).await?;
    sqlx::query("INSERT OR IGNORE INTO member_roles (role_id, user_id) VALUES (?, ?)")
        .bind(rid)
        .bind(uid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    roles_changed(&s, gid);
    Ok(StatusCode::NO_CONTENT)
}

async fn unassign_role(
    user: AuthUser,
    State(s): State<AppState>,
    Path((gid, uid, rid)): Path<(i64, i64, i64)>,
) -> Result<StatusCode, StatusCode> {
    check_role_assignment(&s, gid, user.id, uid, rid).await?;
    sqlx::query("DELETE FROM member_roles WHERE role_id = ? AND user_id = ?")
        .bind(rid)
        .bind(uid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    roles_changed(&s, gid);
    Ok(StatusCode::NO_CONTENT)
}

// ---------- Gestion des salons (paramètres du serveur) ----------

async fn rename_channel(
    user: AuthUser,
    State(s): State<AppState>,
    Path(cid): Path<i64>,
    Json(b): Json<ChannelPatch>,
) -> Result<StatusCode, StatusCode> {
    let gid = guild_of_channel(&s.db, cid).await?;
    if my_perms(&s.db, gid, user.id).await? & PERM_CHANNELS == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let name = clean_channel_name(&b.name);
    if name.is_empty() || name.chars().count() > 50 {
        return Err(StatusCode::BAD_REQUEST);
    }
    sqlx::query("UPDATE channels SET name = ? WHERE id = ?")
        .bind(&name)
        .bind(cid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    publish_guild(&s.tx, gid, serde_json::json!({ "type": "channels_changed", "guild_id": gid }));
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_channel(
    user: AuthUser,
    State(s): State<AppState>,
    Path(cid): Path<i64>,
) -> Result<StatusCode, StatusCode> {
    let gid = guild_of_channel(&s.db, cid).await?;
    if my_perms(&s.db, gid, user.id).await? & PERM_CHANNELS == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let count: i64 = sqlx::query("SELECT COUNT(*) AS n FROM channels WHERE guild_id = ?")
        .bind(gid)
        .fetch_one(&s.db)
        .await
        .map_err(ise)?
        .get("n");
    if count <= 1 {
        return Err(StatusCode::BAD_REQUEST); // un serveur garde au moins un salon
    }
    sqlx::query("DELETE FROM message_mentions WHERE message_id IN (SELECT id FROM messages WHERE channel_id = ?)")
        .bind(cid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    sqlx::query("DELETE FROM messages WHERE channel_id = ?")
        .bind(cid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    sqlx::query("DELETE FROM channels WHERE id = ?")
        .bind(cid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    publish_guild(&s.tx, gid, serde_json::json!({ "type": "channels_changed", "guild_id": gid }));
    Ok(StatusCode::NO_CONTENT)
}

/// Enregistre le nouvel ordre d'affichage des salons (glisser-déposer dans les paramètres du serveur).
async fn reorder_channels(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
    Json(b): Json<ChannelOrder>,
) -> Result<StatusCode, StatusCode> {
    if my_perms(&s.db, gid, user.id).await? & PERM_CHANNELS == 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let rows = sqlx::query("SELECT id FROM channels WHERE guild_id = ?")
        .bind(gid)
        .fetch_all(&s.db)
        .await
        .map_err(ise)?;
    let mut existing: Vec<i64> = rows.iter().map(|r| r.get::<i64, _>("id")).collect();
    let mut wanted = b.ids.clone();
    existing.sort();
    wanted.sort();
    if existing != wanted {
        return Err(StatusCode::BAD_REQUEST); // la liste doit contenir exactement les salons du serveur
    }
    for (i, id) in b.ids.iter().enumerate() {
        sqlx::query("UPDATE channels SET position = ? WHERE id = ? AND guild_id = ?")
            .bind(i as i64)
            .bind(*id)
            .bind(gid)
            .execute(&s.db)
            .await
            .map_err(ise)?;
    }
    publish_guild(&s.tx, gid, serde_json::json!({ "type": "channels_changed", "guild_id": gid }));
    Ok(StatusCode::NO_CONTENT)
}

// ---------- Profils : avatar, bannière, fond, pseudonyme d'affichage ----------

/// Photos de profil par défaut (fichiers du dossier df_pfp, à la racine du projet).
const DEFAULT_AVATARS: [&str; 5] = ["blobby1.png", "blobby2.png", "blobby3.png", "blobby4.png", "blobby5.png"];
const NAME_FONTS: [&str; 11] = [
    "default", "serif", "mono", "rounded", "script", "display", "elegant", "tech", "gothic", "doom", "metal",
];

#[derive(Serialize, Deserialize, Clone)]
struct Stop {
    color: String, // « #rrggbb »
    pos: f64,      // 0 à 100
}

#[derive(Serialize, Deserialize, Clone)]
struct BgStyle {
    kind: String, // solid | gradient
    angle: f64,
    stops: Vec<Stop>,
}

#[derive(Serialize, Deserialize, Clone)]
struct NameStyle {
    font: String,
    kind: String, // solid | gradient | animated | prism | beacon
    angle: f64,
    stops: Vec<Stop>,
    effect: String, // none | glow | shadow
    /// Direction de l'animation (prisme, phare) : right | left | up | down | ne | nw | se | sw.
    #[serde(default = "default_dir")]
    dir: String,
}

fn default_dir() -> String {
    "right".to_string()
}

/// Cadrage d'une image : décalage (en fraction de la boîte), zoom, rotation (degrés) et rapport largeur/hauteur de l'image.
#[derive(Serialize, Deserialize, Clone)]
struct Crop {
    x: f64,
    y: f64,
    s: f64,
    r: f64,
    ar: f64,
}

#[derive(Deserialize)]
struct ProfileBody {
    display_name: String,
    avatar_crop: Option<Crop>,
    banner_crop: Option<Crop>,
    bg: Option<BgStyle>,
    name_style: Option<NameStyle>,
}

#[derive(Deserialize)]
struct IdentityBody {
    username: String,
    discriminator: Option<String>,
    password: String,
}

#[derive(Deserialize)]
struct StatusBody {
    status: String,
}

#[derive(Deserialize)]
struct DefaultAvatarBody {
    name: String,
}

#[derive(Deserialize)]
struct IdsQuery {
    ids: String,
}

#[derive(Serialize)]
struct ProfileDto {
    id: i64,
    username: String,
    discriminator: String,
    status: String,
    display_name: String,
    avatar: String, // chemin relatif au serveur
    avatar_crop: Option<Crop>,
    banner: Option<String>,
    banner_crop: Option<Crop>,
    bg: Option<BgStyle>,
    name_style: Option<NameStyle>,
}

fn valid_hex(c: &str) -> bool {
    c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|x| x.is_ascii_hexdigit())
}

fn in_range(v: f64, lo: f64, hi: f64) -> bool {
    v.is_finite() && v >= lo && v <= hi
}

fn valid_stops(stops: &[Stop]) -> bool {
    (1..=4).contains(&stops.len()) && stops.iter().all(|s| valid_hex(&s.color) && in_range(s.pos, 0.0, 100.0))
}

fn valid_crop(c: &Crop) -> bool {
    in_range(c.x, -5.0, 5.0)
        && in_range(c.y, -5.0, 5.0)
        && in_range(c.s, 0.1, 10.0)
        && in_range(c.r, -360.0, 360.0)
        && in_range(c.ar, 0.05, 20.0)
}

fn valid_bg(b: &BgStyle) -> bool {
    ["solid", "gradient"].contains(&b.kind.as_str()) && in_range(b.angle, 0.0, 360.0) && valid_stops(&b.stops)
}

fn valid_name_style(n: &NameStyle) -> bool {
    NAME_FONTS.contains(&n.font.as_str())
        && ["solid", "gradient", "animated", "prism", "beacon"].contains(&n.kind.as_str())
        && ["right", "left", "up", "down", "ne", "nw", "se", "sw"].contains(&n.dir.as_str())
        && ["none", "glow", "shadow"].contains(&n.effect.as_str())
        && in_range(n.angle, 0.0, 360.0)
        && valid_stops(&n.stops)
}

fn default_avatar_for(uid: i64) -> String {
    format!("df:{}", DEFAULT_AVATARS[uid.rem_euclid(DEFAULT_AVATARS.len() as i64) as usize])
}

fn avatar_url(v: &str) -> String {
    if let Some(n) = v.strip_prefix("df:") {
        format!("/df_pfp/{n}")
    } else if let Some(n) = v.strip_prefix("up:") {
        format!("/uploads/{n}")
    } else {
        String::new()
    }
}

/// Reconnaît le vrai type d'une image d'après ses premiers octets (on ne se fie pas à l'en-tête envoyé).
fn sniff_image(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("png")
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("gif")
    } else if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

fn remove_upload_file(name: &str) {
    // on ne supprime que des noms sûrs, dans le dossier uploads
    if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') {
        let _ = std::fs::remove_file(format!("uploads/{name}"));
    }
}

async fn ensure_profile_row(db: &SqlitePool, uid: i64) -> Result<(), StatusCode> {
    sqlx::query("INSERT OR IGNORE INTO profiles (user_id, avatar) VALUES (?, ?)")
        .bind(uid)
        .bind(default_avatar_for(uid))
        .execute(db)
        .await
        .map_err(ise)?;
    Ok(())
}

async fn load_profile(s: &AppState, uid: i64) -> Option<ProfileDto> {
    let db = &s.db;
    let urow = sqlx::query("SELECT username, discriminator FROM users WHERE id = ?")
        .bind(uid)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()?;
    let username: String = urow.get("username");
    let discriminator: String = urow.get("discriminator");
    let status = status_of(s, uid);
    let row = sqlx::query(
        "SELECT display_name, avatar, avatar_crop, banner, banner_crop, bg, name_style FROM profiles WHERE user_id = ?",
    )
    .bind(uid)
    .fetch_optional(db)
    .await
    .ok()
    .flatten();
    let Some(r) = row else {
        // compte sans profil enregistré : avatar par défaut déterminé par l'identifiant
        return Some(ProfileDto {
            id: uid,
            username,
            discriminator,
            status,
            display_name: String::new(),
            avatar: avatar_url(&default_avatar_for(uid)),
            avatar_crop: None,
            banner: None,
            banner_crop: None,
            bg: None,
            name_style: None,
        });
    };
    let stored: String = r.get("avatar");
    let avatar = if stored.is_empty() { default_avatar_for(uid) } else { stored };
    Some(ProfileDto {
        id: uid,
        username,
        discriminator,
        status,
        display_name: r.get("display_name"),
        avatar: avatar_url(&avatar),
        avatar_crop: r.get::<Option<String>, _>("avatar_crop").and_then(|t| serde_json::from_str(&t).ok()),
        banner: r.get::<Option<String>, _>("banner").map(|n| format!("/uploads/{n}")),
        banner_crop: r.get::<Option<String>, _>("banner_crop").and_then(|t| serde_json::from_str(&t).ok()),
        bg: r.get::<Option<String>, _>("bg").and_then(|t| serde_json::from_str(&t).ok()),
        name_style: r.get::<Option<String>, _>("name_style").and_then(|t| serde_json::from_str(&t).ok()),
    })
}

/// Un profil est visible par son propriétaire, ses amis, les demandes d'ami en cours, ses correspondants et les membres des serveurs communs.
async fn can_see_profile(db: &SqlitePool, me: i64, other: i64) -> bool {
    if me == other {
        return true;
    }
    let (a, b) = pair(me, other);
    let related = sqlx::query("SELECT 1 FROM friendships WHERE user_a = ? AND user_b = ? AND status != 'blocked'")
        .bind(a)
        .bind(b)
        .fetch_optional(db)
        .await
        .map(|r| r.is_some())
        .unwrap_or(false);
    if related || share_guild(db, me, other).await {
        return true;
    }
    sqlx::query("SELECT 1 FROM dm_channels WHERE user_a = ? AND user_b = ?")
        .bind(a)
        .bind(b)
        .fetch_optional(db)
        .await
        .map(|r| r.is_some())
        .unwrap_or(false)
}

async fn notify_profile(s: &AppState, uid: i64) {
    let mut ids = presence_audience(&s.db, uid).await;
    ids.push(uid);
    publish_users(&s.tx, ids, serde_json::json!({ "type": "profile_updated", "user_id": uid }));
}

async fn try_set_identity(db: &SqlitePool, uid: i64, name: &str, disc: &str) -> bool {
    sqlx::query("UPDATE users SET username = ?, discriminator = ? WHERE id = ?")
        .bind(name)
        .bind(disc)
        .bind(uid)
        .execute(db)
        .await
        .is_ok()
}

/// Change le pseudo et/ou le discriminant, après confirmation par le mot de passe.
/// Discriminant vide : on garde l'actuel, ou on en attribue un nouveau s'il est déjà pris avec ce pseudo.
async fn change_identity(
    user: AuthUser,
    State(s): State<AppState>,
    Json(b): Json<IdentityBody>,
) -> Result<Json<AuthResp>, StatusCode> {
    let row = sqlx::query("SELECT discriminator, password_hash FROM users WHERE id = ?")
        .bind(user.id)
        .fetch_optional(&s.db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let current_disc: String = row.get("discriminator");
    let hash: String = row.get("password_hash");
    let parsed = PasswordHash::new(&hash).map_err(ise)?;
    Argon2::default()
        .verify_password(b.password.as_bytes(), &parsed)
        .map_err(|_| StatusCode::FORBIDDEN)?; // 403 et non 401 : le client ne doit pas se déconnecter

    let name = b.username.trim().to_string();
    let n = name.chars().count();
    if !(2..=16).contains(&n) || name.contains('#') || name.chars().any(|c| c.is_control()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let wanted = b
        .discriminator
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(str::to_string);
    let disc = match wanted {
        Some(d) => {
            if !valid_disc(&d) {
                return Err(StatusCode::BAD_REQUEST);
            }
            if !try_set_identity(&s.db, user.id, &name, &d).await {
                return Err(StatusCode::CONFLICT);
            }
            d
        }
        None => {
            if try_set_identity(&s.db, user.id, &name, &current_disc).await {
                current_disc
            } else {
                let mut found = None;
                for _ in 0..200 {
                    let d = random_disc();
                    if try_set_identity(&s.db, user.id, &name, &d).await {
                        found = Some(d);
                        break;
                    }
                }
                found.ok_or(StatusCode::CONFLICT)?
            }
        }
    };
    notify_profile(&s, user.id).await;
    issue_token(&s, user.id, &name, &disc)
}

/// Change le statut (En ligne, Inactif, Indisponible, Occupé, Hors ligne). Il est conservé d'une session à l'autre.
async fn set_status(
    user: AuthUser,
    State(s): State<AppState>,
    Json(b): Json<StatusBody>,
) -> Result<StatusCode, StatusCode> {
    if !STATUSES.contains(&b.status.as_str()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    ensure_profile_row(&s.db, user.id).await?;
    sqlx::query("UPDATE profiles SET status = ? WHERE user_id = ?")
        .bind(&b.status)
        .bind(user.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    s.statuses.lock().unwrap().insert(user.id, b.status.clone());
    broadcast_presence(&s, user.id).await;
    Ok(StatusCode::NO_CONTENT)
}

async fn get_profiles(
    user: AuthUser,
    State(s): State<AppState>,
    Query(q): Query<IdsQuery>,
) -> Result<Json<Vec<ProfileDto>>, StatusCode> {
    let mut out = Vec::new();
    for part in q.ids.split(',').take(100) {
        let Ok(id) = part.trim().parse::<i64>() else { continue };
        if !can_see_profile(&s.db, user.id, id).await {
            continue;
        }
        if let Some(p) = load_profile(&s, id).await {
            out.push(p);
        }
    }
    Ok(Json(out))
}

async fn update_profile(
    user: AuthUser,
    State(s): State<AppState>,
    Json(b): Json<ProfileBody>,
) -> Result<Json<ProfileDto>, StatusCode> {
    let name = b.display_name.trim().to_string();
    if name.chars().count() > 32 || name.chars().any(|c| c.is_control()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    if b.avatar_crop.as_ref().map_or(false, |c| !valid_crop(c))
        || b.banner_crop.as_ref().map_or(false, |c| !valid_crop(c))
        || b.bg.as_ref().map_or(false, |x| !valid_bg(x))
        || b.name_style.as_ref().map_or(false, |x| !valid_name_style(x))
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    ensure_profile_row(&s.db, user.id).await?;
    let to_json = |v: Option<String>| v;
    let avatar_crop = to_json(b.avatar_crop.as_ref().and_then(|c| serde_json::to_string(c).ok()));
    let banner_crop = to_json(b.banner_crop.as_ref().and_then(|c| serde_json::to_string(c).ok()));
    let bg = to_json(b.bg.as_ref().and_then(|c| serde_json::to_string(c).ok()));
    let name_style = to_json(b.name_style.as_ref().and_then(|c| serde_json::to_string(c).ok()));
    sqlx::query(
        "UPDATE profiles SET display_name = ?, avatar_crop = ?, banner_crop = ?, bg = ?, name_style = ? WHERE user_id = ?",
    )
    .bind(&name)
    .bind(avatar_crop)
    .bind(banner_crop)
    .bind(bg)
    .bind(name_style)
    .bind(user.id)
    .execute(&s.db)
    .await
    .map_err(ise)?;
    notify_profile(&s, user.id).await;
    load_profile(&s, user.id).await.map(Json).ok_or(StatusCode::NOT_FOUND)
}

/// Enregistre une image envoyée par l'utilisateur dans le dossier uploads et renvoie le nom du fichier.
async fn store_image(uid: i64, kind: &str, bytes: &[u8], max: usize) -> Result<String, StatusCode> {
    if bytes.is_empty() || bytes.len() > max {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let ext = sniff_image(bytes).ok_or(StatusCode::UNSUPPORTED_MEDIA_TYPE)?;
    let mut rnd = [0u8; 8];
    OsRng.fill_bytes(&mut rnd);
    let hex: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    let name = format!("{kind}-{uid}-{hex}.{ext}");
    tokio::fs::write(format!("uploads/{name}"), bytes).await.map_err(ise)?;
    Ok(name)
}

async fn current_column(db: &SqlitePool, uid: i64, column: &str) -> Option<String> {
    let sql = format!("SELECT {column} AS v FROM profiles WHERE user_id = ?");
    sqlx::query(&sql)
        .bind(uid)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.get::<Option<String>, _>("v"))
}

async fn upload_avatar(
    user: AuthUser,
    State(s): State<AppState>,
    body: Bytes,
) -> Result<Json<ProfileDto>, StatusCode> {
    let file = store_image(user.id, "avatar", &body, 8 * 1024 * 1024).await?;
    ensure_profile_row(&s.db, user.id).await?;
    let old = current_column(&s.db, user.id, "avatar").await;
    sqlx::query("UPDATE profiles SET avatar = ?, avatar_crop = NULL, avatar_gallery = NULL WHERE user_id = ?")
        .bind(format!("up:{file}"))
        .bind(user.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    if let Some(n) = old.as_deref().and_then(|o| o.strip_prefix("up:")) {
        remove_upload_file(n);
    }
    notify_profile(&s, user.id).await;
    load_profile(&s, user.id).await.map(Json).ok_or(StatusCode::NOT_FOUND)
}

async fn set_default_avatar(
    user: AuthUser,
    State(s): State<AppState>,
    Json(b): Json<DefaultAvatarBody>,
) -> Result<Json<ProfileDto>, StatusCode> {
    if !DEFAULT_AVATARS.contains(&b.name.as_str()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    ensure_profile_row(&s.db, user.id).await?;
    let old = current_column(&s.db, user.id, "avatar").await;
    sqlx::query("UPDATE profiles SET avatar = ?, avatar_crop = NULL, avatar_gallery = NULL WHERE user_id = ?")
        .bind(format!("df:{}", b.name))
        .bind(user.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    if let Some(n) = old.as_deref().and_then(|o| o.strip_prefix("up:")) {
        remove_upload_file(n);
    }
    notify_profile(&s, user.id).await;
    load_profile(&s, user.id).await.map(Json).ok_or(StatusCode::NOT_FOUND)
}

async fn upload_banner(
    user: AuthUser,
    State(s): State<AppState>,
    body: Bytes,
) -> Result<Json<ProfileDto>, StatusCode> {
    let file = store_image(user.id, "banner", &body, 10 * 1024 * 1024).await?;
    ensure_profile_row(&s.db, user.id).await?;
    let old = current_column(&s.db, user.id, "banner").await;
    sqlx::query("UPDATE profiles SET banner = ?, banner_crop = NULL, banner_gallery = NULL WHERE user_id = ?")
        .bind(&file)
        .bind(user.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    if let Some(n) = old {
        remove_upload_file(&n);
    }
    notify_profile(&s, user.id).await;
    load_profile(&s, user.id).await.map(Json).ok_or(StatusCode::NOT_FOUND)
}

async fn delete_banner(user: AuthUser, State(s): State<AppState>) -> Result<Json<ProfileDto>, StatusCode> {
    ensure_profile_row(&s.db, user.id).await?;
    let old = current_column(&s.db, user.id, "banner").await;
    sqlx::query("UPDATE profiles SET banner = NULL, banner_crop = NULL, banner_gallery = NULL WHERE user_id = ?")
        .bind(user.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    if let Some(n) = old {
        remove_upload_file(&n);
    }
    notify_profile(&s, user.id).await;
    load_profile(&s, user.id).await.map(Json).ok_or(StatusCode::NOT_FOUND)
}

// ---------- Galerie : banque d'images publique (photos de profil et bannières) ----------

#[derive(Deserialize)]
struct GalleryQuery {
    kind: String,         // avatar | banner
    crop: Option<String>, // cadrage (JSON) conservé avec l'image partagée
}

#[derive(Serialize)]
struct GalleryItem {
    id: i64,
    kind: String,
    owner_id: i64,
    url: String,
    crop: Option<Crop>,
    created_at: i64,
}

#[derive(Serialize)]
struct GalleryResp {
    mine: Vec<GalleryItem>, // images partagées par l'utilisateur
    all: Vec<GalleryItem>,  // images partagées par les autres membres
    using: Option<i64>,     // image de la galerie actuellement utilisée par l'utilisateur
}

fn gallery_kind_ok(k: &str) -> bool {
    k == "avatar" || k == "banner"
}

fn rand_hex() -> String {
    let mut b = [0u8; 8];
    OsRng.fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn gallery_item(r: &sqlx::sqlite::SqliteRow) -> GalleryItem {
    GalleryItem {
        id: r.get("id"),
        kind: r.get("kind"),
        owner_id: r.get("owner_id"),
        url: format!("/uploads/{}", r.get::<String, _>("file")),
        crop: r.get::<Option<String>, _>("crop").and_then(|t| serde_json::from_str(&t).ok()),
        created_at: r.get("created_at"),
    }
}

async fn get_gallery(
    user: AuthUser,
    State(s): State<AppState>,
    Query(q): Query<GalleryQuery>,
) -> Result<Json<GalleryResp>, StatusCode> {
    if !gallery_kind_ok(&q.kind) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let rows = sqlx::query(
        "SELECT id, kind, owner_id, file, crop, created_at FROM gallery WHERE kind = ? ORDER BY id DESC LIMIT 400",
    )
    .bind(&q.kind)
    .fetch_all(&s.db)
    .await
    .map_err(ise)?;
    let mut mine = Vec::new();
    let mut all = Vec::new();
    for r in &rows {
        let it = gallery_item(r);
        if it.owner_id == user.id {
            mine.push(it);
        } else {
            all.push(it);
        }
    }
    let column = if q.kind == "avatar" { "avatar_gallery" } else { "banner_gallery" };
    let sql = format!("SELECT {column} AS g FROM profiles WHERE user_id = ?");
    let using = sqlx::query(&sql)
        .bind(user.id)
        .fetch_optional(&s.db)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.get::<Option<i64>, _>("g"));
    Ok(Json(GalleryResp { mine, all, using }))
}

/// Ajoute une image à la galerie (octets de l'image dans le corps ; le cadrage éventuel dans `crop`).
async fn gallery_add(
    user: AuthUser,
    State(s): State<AppState>,
    Query(q): Query<GalleryQuery>,
    body: Bytes,
) -> Result<Json<GalleryItem>, StatusCode> {
    if !gallery_kind_ok(&q.kind) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let crop: Option<Crop> = match q.crop.as_deref() {
        Some(t) if !t.is_empty() => {
            let c: Crop = serde_json::from_str(t).map_err(|_| StatusCode::BAD_REQUEST)?;
            if !valid_crop(&c) {
                return Err(StatusCode::BAD_REQUEST);
            }
            Some(c)
        }
        _ => None,
    };
    let count: i64 = sqlx::query("SELECT COUNT(*) AS n FROM gallery WHERE owner_id = ? AND kind = ?")
        .bind(user.id)
        .bind(&q.kind)
        .fetch_one(&s.db)
        .await
        .map_err(ise)?
        .get("n");
    if count >= 40 {
        return Err(StatusCode::TOO_MANY_REQUESTS); // 40 images partagées au maximum par type
    }
    let max: usize = (if q.kind == "avatar" { 8 } else { 10 }) * 1024 * 1024;
    let file = store_image(user.id, &format!("gal-{}", q.kind), &body, max).await?;
    let crop_json = crop.as_ref().and_then(|c| serde_json::to_string(c).ok());
    let id = sqlx::query("INSERT INTO gallery (kind, owner_id, file, crop, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(&q.kind)
        .bind(user.id)
        .bind(&file)
        .bind(crop_json)
        .bind(now())
        .execute(&s.db)
        .await
        .map_err(ise)?
        .last_insert_rowid();
    publish_all(&s.tx, serde_json::json!({ "type": "gallery_changed", "kind": q.kind }));
    let row = sqlx::query("SELECT id, kind, owner_id, file, crop, created_at FROM gallery WHERE id = ?")
        .bind(id)
        .fetch_one(&s.db)
        .await
        .map_err(ise)?;
    Ok(Json(gallery_item(&row)))
}

async fn forget_gallery_links(db: &SqlitePool, gallery_id: i64) {
    let _ = sqlx::query("UPDATE profiles SET avatar_gallery = NULL WHERE avatar_gallery = ?")
        .bind(gallery_id)
        .execute(db)
        .await;
    let _ = sqlx::query("UPDATE profiles SET banner_gallery = NULL WHERE banner_gallery = ?")
        .bind(gallery_id)
        .execute(db)
        .await;
}

async fn gallery_delete(
    user: AuthUser,
    State(s): State<AppState>,
    Path(id): Path<i64>,
) -> Result<StatusCode, StatusCode> {
    let row = sqlx::query("SELECT owner_id, file, kind FROM gallery WHERE id = ?")
        .bind(id)
        .fetch_optional(&s.db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    if row.get::<i64, _>("owner_id") != user.id {
        return Err(StatusCode::FORBIDDEN); // on ne supprime que ses propres images
    }
    sqlx::query("DELETE FROM gallery WHERE id = ?")
        .bind(id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    remove_upload_file(&row.get::<String, _>("file"));
    forget_gallery_links(&s.db, id).await;
    publish_all(&s.tx, serde_json::json!({ "type": "gallery_changed", "kind": row.get::<String, _>("kind") }));
    Ok(StatusCode::NO_CONTENT)
}

/// « Tout supprimer » : retire toutes les images partagées par l'utilisateur pour ce type.
async fn gallery_delete_mine(
    user: AuthUser,
    State(s): State<AppState>,
    Query(q): Query<GalleryQuery>,
) -> Result<StatusCode, StatusCode> {
    if !gallery_kind_ok(&q.kind) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let rows = sqlx::query("SELECT id, file FROM gallery WHERE owner_id = ? AND kind = ?")
        .bind(user.id)
        .bind(&q.kind)
        .fetch_all(&s.db)
        .await
        .map_err(ise)?;
    for r in &rows {
        let id: i64 = r.get("id");
        remove_upload_file(&r.get::<String, _>("file"));
        forget_gallery_links(&s.db, id).await;
    }
    sqlx::query("DELETE FROM gallery WHERE owner_id = ? AND kind = ?")
        .bind(user.id)
        .bind(&q.kind)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    publish_all(&s.tx, serde_json::json!({ "type": "gallery_changed", "kind": q.kind }));
    Ok(StatusCode::NO_CONTENT)
}

/// « Utiliser » : l'image de la galerie devient la photo de profil (ou la bannière) de l'utilisateur.
/// Le fichier est copié : il appartient désormais à l'utilisateur et survit à la suppression de l'image de la galerie.
async fn gallery_use(
    user: AuthUser,
    State(s): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<ProfileDto>, StatusCode> {
    let row = sqlx::query("SELECT kind, file, crop FROM gallery WHERE id = ?")
        .bind(id)
        .fetch_optional(&s.db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let kind: String = row.get("kind");
    let file: String = row.get("file");
    let crop: Option<String> = row.get("crop");
    let ext = file.rsplit('.').next().unwrap_or("");
    if !["png", "jpg", "gif", "webp"].contains(&ext) {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let new_name = format!("{}-{}-{}.{}", kind, user.id, rand_hex(), ext);
    tokio::fs::copy(format!("uploads/{file}"), format!("uploads/{new_name}"))
        .await
        .map_err(ise)?;
    ensure_profile_row(&s.db, user.id).await?;
    if kind == "avatar" {
        let old = current_column(&s.db, user.id, "avatar").await;
        sqlx::query("UPDATE profiles SET avatar = ?, avatar_crop = ?, avatar_gallery = ? WHERE user_id = ?")
            .bind(format!("up:{new_name}"))
            .bind(crop)
            .bind(id)
            .bind(user.id)
            .execute(&s.db)
            .await
            .map_err(ise)?;
        if let Some(n) = old.as_deref().and_then(|o| o.strip_prefix("up:")) {
            remove_upload_file(n);
        }
    } else {
        let old = current_column(&s.db, user.id, "banner").await;
        sqlx::query("UPDATE profiles SET banner = ?, banner_crop = ?, banner_gallery = ? WHERE user_id = ?")
            .bind(&new_name)
            .bind(crop)
            .bind(id)
            .bind(user.id)
            .execute(&s.db)
            .await
            .map_err(ise)?;
        if let Some(n) = old {
            remove_upload_file(&n);
        }
    }
    notify_profile(&s, user.id).await;
    load_profile(&s, user.id).await.map(Json).ok_or(StatusCode::NOT_FOUND)
}

// ---------- Mentions ----------

/// Cherche `needle` (déjà en minuscules) dans `hay` en exigeant des limites de mot :
/// pas de lettre avant le « @ », et ni lettre, ni chiffre, ni « # » juste après.
fn has_mention(hay: &str, needle: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = hay[start..].find(needle) {
        let i = start + pos;
        let before_ok = hay[..i].chars().next_back().map_or(true, |c| !c.is_alphanumeric());
        let after_ok = hay[i + needle.len()..]
            .chars()
            .next()
            .map_or(true, |c| !(c.is_alphanumeric() || c == '#' || c == '_'));
        if before_ok && after_ok {
            return true;
        }
        start = i + needle.len();
    }
    false
}

/// Membres du serveur mentionnés dans un message : « @pseudo » ou « @pseudo#discriminant ».
async fn find_mentions(s: &AppState, gid: i64, author: i64, content: &str) -> Vec<i64> {
    if !content.contains('@') {
        return Vec::new();
    }
    let rows = sqlx::query(
        "SELECT u.id AS uid, u.username AS username, u.discriminator AS disc \
         FROM members m JOIN users u ON u.id = m.user_id WHERE m.guild_id = ? AND u.id != ?",
    )
    .bind(gid)
    .bind(author)
    .fetch_all(&s.db)
    .await
    .unwrap_or_default();
    let hay = content.to_lowercase();
    // tous les membres ont accès à tous les salons du serveur
    let everyone = has_mention(&hay, "@everyone");
    let here = has_mention(&hay, "@here");
    rows.iter()
        .filter(|r| {
            let uid = r.get::<i64, _>("uid");
            if everyone || (here && status_of(s, uid) != "offline") {
                return true;
            }
            let name = r.get::<String, _>("username").to_lowercase();
            let disc = r.get::<String, _>("disc").to_lowercase();
            has_mention(&hay, &format!("@{name}#{disc}")) || has_mention(&hay, &format!("@{name}"))
        })
        .map(|r| r.get::<i64, _>("uid"))
        .collect()
}

/// Les 10 dernières mentions de l'utilisateur.
async fn list_mentions(
    user: AuthUser,
    State(s): State<AppState>,
) -> Result<Json<Vec<serde_json::Value>>, StatusCode> {
    let rows = sqlx::query(
        "SELECT m.id AS id, m.channel_id AS channel_id, c.guild_id AS guild_id, g.name AS guild_name, \
                c.name AS channel_name, m.author_id AS author_id, m.author AS author, \
                m.content AS content, m.created_at AS created_at \
         FROM message_mentions mm \
         JOIN messages m ON m.id = mm.message_id \
         JOIN channels c ON c.id = m.channel_id \
         JOIN guilds g ON g.id = c.guild_id \
         JOIN members mb ON mb.guild_id = c.guild_id AND mb.user_id = mm.user_id \
         WHERE mm.user_id = ? ORDER BY m.id DESC LIMIT 10",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await
    .map_err(ise)?;
    let out = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.get::<i64, _>("id"),
                "channel_id": r.get::<i64, _>("channel_id"),
                "guild_id": r.get::<i64, _>("guild_id"),
                "guild_name": r.get::<String, _>("guild_name"),
                "channel_name": r.get::<String, _>("channel_name"),
                "author_id": r.get::<i64, _>("author_id"),
                "author": r.get::<String, _>("author"),
                "content": r.get::<String, _>("content"),
                "ts": r.get::<i64, _>("created_at"),
            })
        })
        .collect();
    Ok(Json(out))
}

// ---------- WebSocket ----------

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(p): Query<WsParams>,
    State(s): State<AppState>,
) -> Response {
    let Some(claims) = verify_token(&s.secret, &p.token) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    ws.on_upgrade(move |socket| handle_socket(socket, s, claims))
}

async fn handle_socket(socket: WebSocket, s: AppState, claims: Claims) {
    let (mut sender, mut receiver) = socket.split();
    let uid = claims.sub;

    // Statut choisi (conservé d'une session à l'autre), puis présence : en ligne dès la première connexion ouverte
    let chosen = chosen_status(&s.db, uid).await;
    s.statuses.lock().unwrap().insert(uid, chosen);
    let first = {
        let mut m = s.online.lock().unwrap();
        let c = m.entry(uid).or_insert(0);
        *c += 1;
        *c == 1
    };
    if first {
        broadcast_presence(&s, uid).await;
    }

    // Diffusion : chaque événement n'est transmis qu'à son public (membres d'un serveur ou utilisateurs précis)
    let mut rx = s.tx.subscribe();
    let db_send = s.db.clone();
    let mut send_task = tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    let allowed = match &ev.audience {
                        Audience::Guild(g) => is_member(&db_send, *g, uid).await,
                        Audience::Users(v) => v.contains(&uid),
                        Audience::All => true,
                    };
                    if !allowed {
                        continue;
                    }
                    if sender.send(Message::Text(ev.json)).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    });

    // Réception :
    //   {"channel_id": 1, "content": "..."}  message dans un salon
    //   {"dm_id": 3, "content": "..."}       message privé
    let tx = s.tx.clone();
    let db = s.db.clone();
    let author = claims.name.clone();
    let st = s.clone();
    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = receiver.next().await {
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
            let content = v["content"].as_str().unwrap_or("").trim().to_string();
            if content.is_empty() || content.len() > 4000 {
                continue;
            }

            if let Some(dm_id) = v["dm_id"].as_i64() {
                let Ok((a, b)) = dm_participants(&db, dm_id).await else { continue };
                if uid != a && uid != b {
                    continue;
                }
                let other = if uid == a { b } else { a };
                if is_blocked(&db, uid, other).await {
                    continue;
                }
                let ts = now();
                let Ok(res) = sqlx::query(
                    "INSERT INTO dm_messages (dm_id, author_id, content, created_at) VALUES (?, ?, ?, ?)",
                )
                .bind(dm_id)
                .bind(uid)
                .bind(&content)
                .bind(ts)
                .execute(&db)
                .await
                else {
                    continue;
                };
                publish_users(
                    &tx,
                    vec![a, b],
                    serde_json::json!({
                        "type": "dm_message", "dm_id": dm_id, "id": res.last_insert_rowid(),
                        "author_id": uid, "author": author, "content": content, "ts": ts
                    }),
                );
                continue;
            }

            let Some(cid) = v["channel_id"].as_i64() else { continue };
            let Ok(gid) = guild_of_channel(&db, cid).await else { continue };
            if !is_member(&db, gid, uid).await {
                continue;
            }
            let ts = now();
            let Ok(res) = sqlx::query(
                "INSERT INTO messages (channel_id, author_id, author, content, created_at) \
                 VALUES (?, ?, ?, ?, ?)",
            )
            .bind(cid)
            .bind(uid)
            .bind(&author)
            .bind(&content)
            .bind(ts)
            .execute(&db)
            .await
            else {
                continue;
            };
            let mid = res.last_insert_rowid();
            let mention_ids = find_mentions(&st, gid, uid, &content).await;
            for m in &mention_ids {
                let _ = sqlx::query("INSERT OR IGNORE INTO message_mentions (message_id, user_id) VALUES (?, ?)")
                    .bind(mid)
                    .bind(*m)
                    .execute(&db)
                    .await;
            }
            publish_guild(
                &tx,
                gid,
                serde_json::json!({
                    "type": "message", "id": mid, "guild_id": gid, "channel_id": cid,
                    "author_id": uid, "author": author, "content": content, "ts": ts,
                    "mention_ids": mention_ids
                }),
            );
        }
    });

    tokio::select! {
        _ = &mut send_task => recv_task.abort(),
        _ = &mut recv_task => send_task.abort(),
    }

    // Présence : hors ligne quand la dernière connexion se ferme
    let last = {
        let mut m = s.online.lock().unwrap();
        let remaining = m.get_mut(&uid).map(|c| {
            *c = c.saturating_sub(1);
            *c
        });
        if remaining == Some(0) {
            m.remove(&uid);
            true
        } else {
            false
        }
    };
    if last {
        broadcast_presence(&s, uid).await;
    }
}

// ---------- Démarrage ----------

#[tokio::main]
async fn main() {
    let db = SqlitePoolOptions::new()
        .max_connections(5)
        .connect("sqlite://data.db?mode=rwc")
        .await
        .expect("impossible d'ouvrir la base");

    // Migration 1 : l'ancienne table messages (sans salons) est mise de côté.
    let messages_exists = sqlx::query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    let has_channel = sqlx::query("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'channel_id'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    if messages_exists && !has_channel {
        sqlx::query("ALTER TABLE messages RENAME TO messages_legacy")
            .execute(&db)
            .await
            .unwrap();
    }

    // Migration 2 : comptes existants -> pseudo + discriminant (4 chiffres aléatoires).
    // L'ancien schéma imposait un pseudo unique : le couple pseudo + discriminant est donc unique d'office.
    let users_exists = sqlx::query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    let has_disc = sqlx::query("SELECT 1 FROM pragma_table_info('users') WHERE name = 'discriminator'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    if users_exists && !has_disc {
        println!("Migration : attribution d'un discriminant aux comptes existants");
        let mut mig = db.begin().await.unwrap();
        for q in [
            "CREATE TABLE users_new (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL COLLATE NOCASE,
                discriminator TEXT NOT NULL COLLATE NOCASE,
                password_hash TEXT NOT NULL,
                UNIQUE (username, discriminator))",
            "INSERT INTO users_new (id, username, discriminator, password_hash)
                SELECT id, username, printf('%04d', (random() % 10000 + 10000) % 10000), password_hash FROM users",
            "DROP TABLE users",
            "ALTER TABLE users_new RENAME TO users",
        ] {
            sqlx::query(q).execute(&mut *mig).await.unwrap();
        }
        mig.commit().await.unwrap();
    }

    // Migration 3 : ordre d'affichage des salons (les salons existants gardent leur ordre de création)
    let channels_exists = sqlx::query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channels'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    let has_position = sqlx::query("SELECT 1 FROM pragma_table_info('channels') WHERE name = 'position'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    if channels_exists && !has_position {
        sqlx::query("ALTER TABLE channels ADD COLUMN position INTEGER NOT NULL DEFAULT 0")
            .execute(&db)
            .await
            .unwrap();
        sqlx::query("UPDATE channels SET position = id")
            .execute(&db)
            .await
            .unwrap();
    }

    // Migration 4 : statut choisi par l'utilisateur
    let profiles_exists = sqlx::query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profiles'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    let has_status = sqlx::query("SELECT 1 FROM pragma_table_info('profiles') WHERE name = 'status'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    if profiles_exists && !has_status {
        sqlx::query("ALTER TABLE profiles ADD COLUMN status TEXT NOT NULL DEFAULT 'online'")
            .execute(&db)
            .await
            .unwrap();
    }

    // Migration 5 : lien entre le profil et l'image de la galerie utilisée
    let has_gallery_link = sqlx::query("SELECT 1 FROM pragma_table_info('profiles') WHERE name = 'avatar_gallery'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    let profiles_now = sqlx::query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profiles'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    if profiles_now && !has_gallery_link {
        for q in [
            "ALTER TABLE profiles ADD COLUMN avatar_gallery INTEGER",
            "ALTER TABLE profiles ADD COLUMN banner_gallery INTEGER",
        ] {
            sqlx::query(q).execute(&db).await.unwrap();
        }
    }

    // Migration 6 : icône des serveurs
    let guilds_exists = sqlx::query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'guilds'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    let has_icon = sqlx::query("SELECT 1 FROM pragma_table_info('guilds') WHERE name = 'icon'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    if guilds_exists && !has_icon {
        for q in ["ALTER TABLE guilds ADD COLUMN icon TEXT", "ALTER TABLE guilds ADD COLUMN icon_crop TEXT"] {
            sqlx::query(q).execute(&db).await.unwrap();
        }
    }

    for q in [
        "CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL COLLATE NOCASE,
            discriminator TEXT NOT NULL COLLATE NOCASE,
            password_hash TEXT NOT NULL,
            UNIQUE (username, discriminator))",
        "CREATE TABLE IF NOT EXISTS guilds (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            owner_id INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            icon TEXT,
            icon_crop TEXT)",
        "CREATE TABLE IF NOT EXISTS members (
            guild_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id))",
        "CREATE TABLE IF NOT EXISTS channels (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            guild_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            position INTEGER NOT NULL DEFAULT 0)",
        "CREATE TABLE IF NOT EXISTS invites (
            code TEXT PRIMARY KEY,
            guild_id INTEGER NOT NULL,
            created_by INTEGER NOT NULL,
            created_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            channel_id INTEGER NOT NULL,
            author_id INTEGER NOT NULL,
            author TEXT NOT NULL,
            content TEXT NOT NULL,
            created_at INTEGER NOT NULL)",
        "CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages (channel_id, id)",
        // amis : user_a < user_b ; status = pending | accepted | blocked ; requester_id = qui a envoyé la demande / bloqué
        "CREATE TABLE IF NOT EXISTS friendships (
            user_a INTEGER NOT NULL,
            user_b INTEGER NOT NULL,
            requester_id INTEGER NOT NULL,
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (user_a, user_b))",
        "CREATE TABLE IF NOT EXISTS dm_channels (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_a INTEGER NOT NULL,
            user_b INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            UNIQUE (user_a, user_b))",
        "CREATE TABLE IF NOT EXISTS dm_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            dm_id INTEGER NOT NULL,
            author_id INTEGER NOT NULL,
            content TEXT NOT NULL,
            created_at INTEGER NOT NULL)",
        "CREATE INDEX IF NOT EXISTS idx_dm_messages ON dm_messages (dm_id, id)",
        "CREATE TABLE IF NOT EXISTS roles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            guild_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            color TEXT NOT NULL DEFAULT '',
            hoist INTEGER NOT NULL DEFAULT 1,
            permissions INTEGER NOT NULL DEFAULT 0,
            position INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS member_roles (
            role_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            PRIMARY KEY (role_id, user_id))",
        "CREATE TABLE IF NOT EXISTS message_mentions (
            message_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            PRIMARY KEY (message_id, user_id))",
        "CREATE INDEX IF NOT EXISTS idx_mentions_user ON message_mentions (user_id, message_id)",
        "CREATE TABLE IF NOT EXISTS profiles (
            user_id INTEGER PRIMARY KEY,
            display_name TEXT NOT NULL DEFAULT '',
            avatar TEXT NOT NULL DEFAULT '',
            avatar_crop TEXT,
            banner TEXT,
            banner_crop TEXT,
            bg TEXT,
            name_style TEXT,
            status TEXT NOT NULL DEFAULT 'online',
            avatar_gallery INTEGER,
            banner_gallery INTEGER)",
        "CREATE TABLE IF NOT EXISTS gallery (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL,
            owner_id INTEGER NOT NULL,
            file TEXT NOT NULL,
            crop TEXT,
            created_at INTEGER NOT NULL)",
        "CREATE INDEX IF NOT EXISTS idx_gallery_kind ON gallery (kind, id DESC)",
        "CREATE TABLE IF NOT EXISTS dm_reads (
            dm_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            last_read_id INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (dm_id, user_id))",
    ] {
        sqlx::query(q).execute(&db).await.unwrap();
    }

    // images envoyées par les utilisateurs (avatars, bannières)
    std::fs::create_dir_all("uploads").expect("impossible de créer le dossier uploads");

    let secret = std::env::var("JWT_SECRET").unwrap_or_else(|_| {
        eprintln!("JWT_SECRET absent : secret de dev utilisé, à changer en production");
        "dev-secret-change-me".into()
    });

    let (tx, _) = broadcast::channel(256);
    let state = AppState {
        db,
        tx,
        secret: Arc::new(secret),
        online: Arc::new(Mutex::new(HashMap::new())),
        statuses: Arc::new(Mutex::new(HashMap::new())),
    };

    let app = Router::new()
        .route("/api/register", post(register))
        .route("/api/login", post(login))
        .route("/api/me", get(me))
        .route("/api/guilds", get(list_guilds).post(create_guild))
        .route("/api/guilds/:id", get(get_guild).patch(update_guild))
        .route("/api/guilds/:id/members", get(list_members))
        .route("/api/guilds/:id/icon", post(upload_guild_icon).delete(delete_guild_icon))
        .route("/api/guilds/:id/roles", post(create_role))
        .route("/api/guilds/:id/roles/:role_id", patch(update_role).delete(delete_role))
        .route("/api/guilds/:id/roles/:role_id/move", post(move_role))
        .route(
            "/api/guilds/:id/members/:user_id/roles/:role_id",
            put(assign_role).delete(unassign_role),
        )
        .route("/api/mentions", get(list_mentions))
        .route("/api/version", get(version))
        .route("/api/gallery", get(get_gallery).post(gallery_add).delete(gallery_delete_mine))
        .route("/api/gallery/:id", delete(gallery_delete))
        .route("/api/gallery/:id/use", post(gallery_use))
        .route("/api/profiles", get(get_profiles))
        .route("/api/me/profile", put(update_profile))
        .route("/api/me/status", put(set_status))
        .route("/api/me/identity", put(change_identity))
        .route("/api/me/avatar", post(upload_avatar))
        .route("/api/me/avatar/default", put(set_default_avatar))
        .route("/api/me/banner", post(upload_banner).delete(delete_banner))
        .route("/api/channels/:id", patch(rename_channel).delete(delete_channel))
        .route("/api/guilds/:id/channels", post(create_channel))
        .route("/api/guilds/:id/channels/order", put(reorder_channels))
        .route("/api/guilds/:id/invites", post(create_invite))
        .route("/api/invites/:code/join", post(join_invite))
        .route("/api/channels/:id/messages", get(channel_messages))
        .route("/api/friends", get(list_friends))
        .route("/api/friend-requests", post(friend_request))
        .route("/api/friends/:id/accept", post(friend_accept))
        .route("/api/friends/:id/block", post(friend_block))
        .route("/api/friends/:id", delete(friend_remove))
        .route("/api/dms", get(list_dms).post(open_dm))
        .route("/api/dms/:id/messages", get(dm_messages))
        .route("/api/dms/:id/read", post(dm_read))
        .route("/ws", get(ws_handler))
        .nest_service("/uploads", ServeDir::new("uploads"))
        .nest_service("/df_pfp", ServeDir::new("../df_pfp"))
        .fallback_service(ServeDir::new("../client"))
        // le navigateur revérifie les fichiers à chaque chargement (plus d'ancien app.js servi depuis le cache)
        .layer(SetResponseHeaderLayer::overriding(header::CACHE_CONTROL, HeaderValue::from_static("no-cache")))
        .layer(DefaultBodyLimit::max(12 * 1024 * 1024)) // images jusqu'à 10 Mo
        .layer(CorsLayer::permissive()) // nécessaire pour la coque Tauri ; à restreindre plus tard
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await.unwrap();
    println!("Serveur sur http://localhost:3000");
    axum::serve(listener, app).await.unwrap();
}
