/* Use the deployment's own Cloudflare Pages API proxy.
   Legacy GitHub Pages visitors continue using the production Pages endpoint.
   Never put passwords, tokens, or session secrets in this file. */
const host = window.location.hostname;
const isRosterPagesHost =
  host === "roster-bps.pages.dev" || host.endsWith(".roster-bps.pages.dev");
window.ROSTER_API_BASE = isRosterPagesHost
  ? window.location.origin
  : "https://roster-bps.pages.dev";
