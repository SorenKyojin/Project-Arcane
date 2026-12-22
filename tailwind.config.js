// Les couleurs viennent de variables CSS définies par thème dans client/style.css.
const rgb = (name) => `rgb(var(--${name}) / <alpha-value>)`;

module.exports = {
  content: ["./client/**/*.{html,js}"],
  theme: {
    extend: {
      colors: {
        rail: rgb("c-rail"),
        side: rgb("c-side"),
        chat: rgb("c-chat"),
        field: rgb("c-field"),
        input: rgb("c-input"),
        panel: rgb("c-panel"),
        menu: rgb("c-menu"),
        accent: rgb("c-accent"),
        on: rgb("c-on"),       // texte posé sur une couleur d'accent
        text: rgb("c-text"),
        hi: rgb("c-hi"),       // texte mis en valeur (titres, noms)
        muted: rgb("c-muted"),
        link: rgb("c-link"),
        ok: rgb("c-ok"),
        bad: rgb("c-bad"),
        hov: "var(--c-hov)",   // élément sélectionné / séparateurs
        hov2: "var(--c-hov2)", // survol léger
        line: "var(--c-line)", // bordures
      },
      fontFamily: { sans: ["Inter", "Segoe UI", "system-ui", "sans-serif"] },
    },
  },
  plugins: [],
};
