// Copie les polices Google Fonts utilisées par les styles de pseudonyme (Fontsource) dans client/vendor/fonts
// et génère client/vendor/fonts/fonts.css : l'application fonctionne ainsi sans connexion à Google.
const fs = require("fs");
const path = require("path");

const FONTS = [
  ["grenze-gotisch", "Grenze Gotisch", [400, 700]],
  ["pirata-one", "Pirata One", [400]],
  ["new-rocker", "New Rocker", [400]],
];
const RANGES = {
  latin: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+2074, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD",
  "latin-ext": "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF",
};

const dst = path.join(__dirname, "..", "client", "vendor", "fonts");
fs.mkdirSync(dst, { recursive: true });
let css = "/* Généré par scripts/copy-fonts.js (polices Google Fonts via Fontsource) */\n";
let copied = 0;

for (const [id, family, weights] of FONTS) {
  const filesDir = path.join(__dirname, "..", "node_modules", "@fontsource", id, "files");
  if (!fs.existsSync(filesDir)) {
    console.warn(`[fonts] @fontsource/${id} introuvable : lance « npm install » à la racine du projet.`);
    continue;
  }
  for (const file of fs.readdirSync(filesDir)) {
    const m = new RegExp(`^${id}-(latin|latin-ext)-(\\d+)-normal\\.woff2$`).exec(file);
    if (!m || !weights.includes(Number(m[2]))) continue;
    fs.copyFileSync(path.join(filesDir, file), path.join(dst, file));
    css += `@font-face { font-family: "${family}"; font-style: normal; font-weight: ${m[2]}; font-display: swap; src: url("${file}") format("woff2"); unicode-range: ${RANGES[m[1]]}; }\n`;
    copied++;
  }
}
fs.writeFileSync(path.join(dst, "fonts.css"), css);
console.log(`[fonts] ${copied} fichier(s) de police copié(s) dans client/vendor/fonts`);
