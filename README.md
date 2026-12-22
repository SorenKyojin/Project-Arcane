# Arcane

## Lancer en développement
1. `npm install` puis `npm run css`   (Tailwind, laisser tourner)
2. `cd server && cargo run`            (serveur sur http://localhost:3000)
3. Navigateur : ouvrir http://localhost:3000  (aussi utilisable en PWA sous Linux)
4. Tauri (Windows) : `cargo install tauri-cli --version "^2"`, puis
   `cargo tauri icon chemin/vers/logo.png` (une fois) et `cargo tauri dev`

Production : définir la variable d'environnement `JWT_SECRET`, mettre le serveur derrière HTTPS (wss).
