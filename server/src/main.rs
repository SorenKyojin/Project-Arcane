use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::StatusCode,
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

#[derive(Clone)]
struct AppState {
    db: SqlitePool,
    tx: broadcast::Sender<String>,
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

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64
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
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(AuthResp { token, username: name.to_string() }))
}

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
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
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
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let id: i64 = row.get("id");
    let hash: String = row.get("password_hash");
    let parsed = PasswordHash::new(&hash).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Argon2::default()
        .verify_password(c.password.as_bytes(), &parsed)
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    issue_token(&s, id, &name)
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(p): Query<WsParams>,
    State(s): State<AppState>,
) -> Response {
    let claims = match decode::<Claims>(
        &p.token,
        &DecodingKey::from_secret(s.secret.as_bytes()),
        &Validation::default(),
    ) {
        Ok(d) => d.claims,
        Err(_) => return StatusCode::UNAUTHORIZED.into_response(),
    };
    ws.on_upgrade(move |socket| handle_socket(socket, s, claims))
}

async fn handle_socket(socket: WebSocket, s: AppState, claims: Claims) {
    let (mut sender, mut receiver) = socket.split();

    // Historique : les 50 derniers messages
    let rows = sqlx::query(
        "SELECT author, content, created_at FROM \
         (SELECT * FROM messages ORDER BY id DESC LIMIT 50) ORDER BY id ASC",
    )
    .fetch_all(&s.db)
    .await
    .unwrap_or_default();
    for r in rows {
        let m = serde_json::json!({
            "type": "message",
            "author": r.get::<String, _>("author"),
            "content": r.get::<String, _>("content"),
            "ts": r.get::<i64, _>("created_at"),
        });
        if sender.send(Message::Text(m.to_string())).await.is_err() {
            return;
        }
    }

    // Diffusion : tout message publié est renvoyé à tous les clients connectés
    let mut rx = s.tx.subscribe();
    let mut send_task = tokio::spawn(async move {
        while let Ok(m) = rx.recv().await {
            if sender.send(Message::Text(m)).await.is_err() {
                break;
            }
        }
    });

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
            let ts = now();
            let _ = sqlx::query("INSERT INTO messages (author, content, created_at) VALUES (?, ?, ?)")
                .bind(&author)
                .bind(&content)
                .bind(ts)
                .execute(&db)
                .await;
            let out = serde_json::json!({
                "type": "message", "author": author, "content": content, "ts": ts
            });
            let _ = tx.send(out.to_string());
        }
    });

    tokio::select! {
        _ = &mut send_task => recv_task.abort(),
        _ = &mut recv_task => send_task.abort(),
    }
}

#[tokio::main]
async fn main() {
    let db = SqlitePoolOptions::new()
        .max_connections(5)
        .connect("sqlite://data.db?mode=rwc")
        .await
        .expect("impossible d'ouvrir la base");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL)",
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            author TEXT NOT NULL,
            content TEXT NOT NULL,
            created_at INTEGER NOT NULL)",
    )
    .execute(&db)
    .await
    .unwrap();

    let secret = std::env::var("JWT_SECRET").unwrap_or_else(|_| {
        eprintln!("JWT_SECRET absent : secret de dev utilisé, à changer en production");
        "dev-secret-change-me".into()
    });

    let (tx, _) = broadcast::channel(256);
    let state = AppState { db, tx, secret: Arc::new(secret) };

    let app = Router::new()
        .route("/api/register", post(register))
        .route("/api/login", post(login))
        .route("/ws", get(ws_handler))
        .fallback_service(ServeDir::new("../client")) // sert le client web (PWA)
        .layer(CorsLayer::permissive()) // nécessaire pour la coque Tauri ; à restreindre plus tard
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await.unwrap();
    println!("Serveur sur http://localhost:3000");
    axum::serve(listener, app).await.unwrap();
}
