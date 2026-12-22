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
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        FromRequestParts, Path, Query, State,
    },
    http::{request::Parts, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqlitePoolOptions, Row, SqlitePool};
use tokio::sync::broadcast;
use tower_http::{cors::CorsLayer, services::ServeDir};

// ---------- Types ----------

/// À qui un événement temps réel est destiné.
#[derive(Clone)]
enum Audience {
    Guild(i64),      // tous les membres d'un serveur
    Users(Vec<i64>), // des utilisateurs précis (amis, messages privés...)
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

#[derive(Serialize)]
struct GuildDto {
    id: i64,
    name: String,
    owner_id: i64,
    channels: Vec<ChannelDto>,
}

#[derive(Serialize)]
struct UserDto {
    id: i64,
    username: String,
    discriminator: String,
    online: bool,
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
        .to_lowercase()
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

fn publish_users(tx: &broadcast::Sender<Event>, ids: Vec<i64>, v: serde_json::Value) {
    let _ = tx.send(Event { audience: Audience::Users(ids), json: v.to_string() });
}

fn is_online(s: &AppState, id: i64) -> bool {
    s.online.lock().unwrap().get(&id).copied().unwrap_or(0) > 0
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

async fn load_guild(db: &SqlitePool, id: i64) -> Result<GuildDto, StatusCode> {
    let g = sqlx::query("SELECT id, name, owner_id FROM guilds WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let rows = sqlx::query("SELECT id, name FROM channels WHERE guild_id = ? ORDER BY id")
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
    })
}

async fn user_dto(s: &AppState, id: i64) -> Result<UserDto, StatusCode> {
    let r = sqlx::query("SELECT username, discriminator FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(&s.db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(UserDto {
        id,
        username: r.get("username"),
        discriminator: r.get("discriminator"),
        online: is_online(s, id),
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
         WHERE user_a = ? OR user_b = ?",
    )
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

async fn broadcast_presence(s: &AppState, uid: i64, online: bool) {
    let ids = presence_audience(&s.db, uid).await;
    if !ids.is_empty() {
        publish_users(
            &s.tx,
            ids,
            serde_json::json!({ "type": "presence", "user_id": uid, "online": online }),
        );
    }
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
    if !(2..=32).contains(&n)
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
    user_dto(&s, user.id)
        .await
        .map(Json)
        .map_err(|e| if e == StatusCode::NOT_FOUND { StatusCode::UNAUTHORIZED } else { e })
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
        out.push(load_guild(&s.db, r.get::<i64, _>("id")).await?);
    }
    Ok(Json(out))
}

async fn create_guild(
    user: AuthUser,
    State(s): State<AppState>,
    Json(b): Json<NameBody>,
) -> Result<Json<GuildDto>, StatusCode> {
    let name = b.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 50 {
        return Err(StatusCode::BAD_REQUEST);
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
    sqlx::query("INSERT INTO channels (guild_id, name) VALUES (?, 'général')")
        .bind(gid)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    Ok(Json(load_guild(&s.db, gid).await?))
}

async fn create_channel(
    user: AuthUser,
    State(s): State<AppState>,
    Path(gid): Path<i64>,
    Json(b): Json<NameBody>,
) -> Result<Json<ChannelDto>, StatusCode> {
    let row = sqlx::query("SELECT owner_id FROM guilds WHERE id = ?")
        .bind(gid)
        .fetch_optional(&s.db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::NOT_FOUND)?;
    if row.get::<i64, _>("owner_id") != user.id {
        return Err(StatusCode::FORBIDDEN); // seul le propriétaire crée des salons (pour l'instant)
    }
    let name = clean_channel_name(&b.name);
    if name.is_empty() || name.chars().count() > 50 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let cid = sqlx::query("INSERT INTO channels (guild_id, name) VALUES (?, ?)")
        .bind(gid)
        .bind(&name)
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
    sqlx::query("INSERT OR IGNORE INTO members (guild_id, user_id) VALUES (?, ?)")
        .bind(gid)
        .bind(user.id)
        .execute(&s.db)
        .await
        .map_err(ise)?;
    Ok(Json(load_guild(&s.db, gid).await?))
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
        "SELECT author_id, author, content, created_at FROM \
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
        };
        match status.as_str() {
            "accepted" => {
                u.online = is_online(&s, uid);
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
                    online: is_online(s, uid),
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

    // Présence : en ligne dès la première connexion ouverte
    let first = {
        let mut m = s.online.lock().unwrap();
        let c = m.entry(uid).or_insert(0);
        *c += 1;
        *c == 1
    };
    if first {
        broadcast_presence(&s, uid, true).await;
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
            let _ = sqlx::query(
                "INSERT INTO messages (channel_id, author_id, author, content, created_at) \
                 VALUES (?, ?, ?, ?, ?)",
            )
            .bind(cid)
            .bind(uid)
            .bind(&author)
            .bind(&content)
            .bind(ts)
            .execute(&db)
            .await;
            publish_guild(
                &tx,
                gid,
                serde_json::json!({
                    "type": "message", "guild_id": gid, "channel_id": cid,
                    "author_id": uid, "author": author, "content": content, "ts": ts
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
        broadcast_presence(&s, uid, false).await;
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
            created_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS members (
            guild_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id))",
        "CREATE TABLE IF NOT EXISTS channels (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            guild_id INTEGER NOT NULL,
            name TEXT NOT NULL)",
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
        "CREATE TABLE IF NOT EXISTS dm_reads (
            dm_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            last_read_id INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (dm_id, user_id))",
    ] {
        sqlx::query(q).execute(&db).await.unwrap();
    }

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
    };

    let app = Router::new()
        .route("/api/register", post(register))
        .route("/api/login", post(login))
        .route("/api/me", get(me))
        .route("/api/guilds", get(list_guilds).post(create_guild))
        .route("/api/guilds/:id/channels", post(create_channel))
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
        .fallback_service(ServeDir::new("../client"))
        .layer(CorsLayer::permissive()) // nécessaire pour la coque Tauri ; à restreindre plus tard
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await.unwrap();
    println!("Serveur sur http://localhost:3000");
    axum::serve(listener, app).await.unwrap();
}
