use std::{
    sync::Arc,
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
    routing::{get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqlitePoolOptions, Row, SqlitePool};
use tokio::sync::broadcast;
use tower_http::{cors::CorsLayer, services::ServeDir};

// ---------- Types ----------

/// Événement diffusé en temps réel ; seuls les membres du serveur (guilde) le reçoivent.
#[derive(Clone)]
struct Event {
    guild_id: i64,
    json: String,
}

#[derive(Clone)]
struct AppState {
    db: SqlitePool,
    tx: broadcast::Sender<Event>,
    secret: Arc<String>,
}

#[derive(Serialize, Deserialize)]
struct Claims {
    sub: i64,
    name: String,
    exp: usize,
}

#[derive(Deserialize)]
struct Creds {
    username: String,
    password: String,
}

#[derive(Serialize)]
struct AuthResp {
    token: String,
    username: String,
}

#[derive(Deserialize)]
struct WsParams {
    token: String,
}

#[derive(Deserialize)]
struct NameBody {
    name: String,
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

fn issue_token(s: &AppState, id: i64, name: &str) -> Result<Json<AuthResp>, StatusCode> {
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
    Ok(Json(AuthResp { token, username: name.to_string() }))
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

fn publish(tx: &broadcast::Sender<Event>, guild_id: i64, v: serde_json::Value) {
    let _ = tx.send(Event { guild_id, json: v.to_string() });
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

async fn register(
    State(s): State<AppState>,
    Json(c): Json<Creds>,
) -> Result<Json<AuthResp>, StatusCode> {
    let name = c.username.trim().to_string();
    if name.len() < 2 || name.len() > 32 || c.password.len() < 8 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let salt = SaltString::generate(&mut OsRng);
    let hash = Argon2::default()
        .hash_password(c.password.as_bytes(), &salt)
        .map_err(ise)?
        .to_string();
    let res = sqlx::query("INSERT INTO users (username, password_hash) VALUES (?, ?)")
        .bind(&name)
        .bind(hash)
        .execute(&s.db)
        .await
        .map_err(|_| StatusCode::CONFLICT)?; // nom déjà pris
    issue_token(&s, res.last_insert_rowid(), &name)
}

async fn login(
    State(s): State<AppState>,
    Json(c): Json<Creds>,
) -> Result<Json<AuthResp>, StatusCode> {
    let name = c.username.trim().to_string();
    let row = sqlx::query("SELECT id, password_hash FROM users WHERE username = ?")
        .bind(&name)
        .fetch_optional(&s.db)
        .await
        .map_err(ise)?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let id: i64 = row.get("id");
    let hash: String = row.get("password_hash");
    let parsed = PasswordHash::new(&hash).map_err(ise)?;
    Argon2::default()
        .verify_password(c.password.as_bytes(), &parsed)
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    issue_token(&s, id, &name)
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
    publish(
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
        "SELECT author, content, created_at FROM \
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

    // Diffusion : chaque événement n'est transmis qu'aux membres du serveur concerné.
    let mut rx = s.tx.subscribe();
    let db_send = s.db.clone();
    let mut send_task = tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    if !is_member(&db_send, ev.guild_id, uid).await {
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

    // Réception : {"channel_id": 1, "content": "..."}
    let tx = s.tx.clone();
    let db = s.db.clone();
    let author = claims.name.clone();
    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = receiver.next().await {
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
            let Some(cid) = v["channel_id"].as_i64() else { continue };
            let content = v["content"].as_str().unwrap_or("").trim().to_string();
            if content.is_empty() || content.len() > 4000 {
                continue;
            }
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
            publish(
                &tx,
                gid,
                serde_json::json!({
                    "type": "message", "guild_id": gid, "channel_id": cid,
                    "author": author, "content": content, "ts": ts
                }),
            );
        }
    });

    tokio::select! {
        _ = &mut send_task => recv_task.abort(),
        _ = &mut recv_task => send_task.abort(),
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

    // Migration : l'ancienne table messages (sans salons) est mise de côté, les comptes sont conservés.
    let exists = sqlx::query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    let has_channel = sqlx::query("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'channel_id'")
        .fetch_optional(&db)
        .await
        .unwrap()
        .is_some();
    if exists && !has_channel {
        sqlx::query("ALTER TABLE messages RENAME TO messages_legacy")
            .execute(&db)
            .await
            .unwrap();
    }

    for q in [
        "CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL)",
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
    ] {
        sqlx::query(q).execute(&db).await.unwrap();
    }

    let secret = std::env::var("JWT_SECRET").unwrap_or_else(|_| {
        eprintln!("JWT_SECRET absent : secret de dev utilisé, à changer en production");
        "dev-secret-change-me".into()
    });

    let (tx, _) = broadcast::channel(256);
    let state = AppState { db, tx, secret: Arc::new(secret) };

    let app = Router::new()
        .route("/api/register", post(register))
        .route("/api/login", post(login))
        .route("/api/guilds", get(list_guilds).post(create_guild))
        .route("/api/guilds/:id/channels", post(create_channel))
        .route("/api/guilds/:id/invites", post(create_invite))
        .route("/api/invites/:code/join", post(join_invite))
        .route("/api/channels/:id/messages", get(channel_messages))
        .route("/ws", get(ws_handler))
        .fallback_service(ServeDir::new("../client"))
        .layer(CorsLayer::permissive()) // nécessaire pour la coque Tauri ; à restreindre plus tard
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await.unwrap();
    println!("Serveur sur http://localhost:3000");
    axum::serve(listener, app).await.unwrap();
}
