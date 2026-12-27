/* GitHub Pages uses the shared Worker directly; Cloudflare Pages keeps its same-origin Functions proxy. Never put secrets here. */
const isGitHubPages = window.location.hostname === "toxinhub.github.io";
window.ROSTER_API_BASE = isGitHubPages
  ? "https://empty-block-84d1.toxinmoy.workers.dev"
  : window.location.origin;
