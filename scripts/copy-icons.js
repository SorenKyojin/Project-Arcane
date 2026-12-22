// Copie les feuilles de style et polices de Phosphor Icons (version Web) dans client/vendor/phosphor,
// pour que l'application (navigateur et Tauri) fonctionne sans connexion à un CDN.
const fs = require("fs");
const path = require("path");

const src = path.join(__dirname, "..", "node_modules", "@phosphor-icons", "web", "src");
const dst = path.join(__dirname, "..", "client", "vendor", "phosphor");

if (!fs.existsSync(src)) {
  console.warn("[icons] @phosphor-icons/web introuvable : lance « npm install » à la racine du projet.");
  process.exit(0);
}
for (const weight of ["regular", "fill"]) {
  const from = path.join(src, weight);
  if (!fs.existsSync(from)) {
    console.warn(`[icons] dossier manquant : ${from}`);
    continue;
  }
  fs.cpSync(from, path.join(dst, weight), { recursive: true });
  console.log(`[icons] style « ${weight} » copié dans client/vendor/phosphor/${weight}`);
}
