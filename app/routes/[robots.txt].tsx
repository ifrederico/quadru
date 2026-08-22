import type { LoaderFunctionArgs } from "react-router";

import { isAppHost } from "../.server/marketing";

// The embedded app and the marketing site share one origin, so robots.txt has
// to answer differently per hostname. The app hostname is not an install
// surface and must stay out of search results; the App Store listing is the
// only place a merchant should arrive from.
const DISALLOW_ALL = `User-agent: *
Disallow: /
`;

// /readyz and /livez are operational probes, not pages. They are reachable on
// both hostnames (the app host already disallows everything), and an indexed
// deployment probe is both useless to a searcher and an invitation to poke at
// it, so the marketing rules exclude them explicitly.
const MARKETING = `User-agent: *
Allow: /
Disallow: /app
Disallow: /auth
Disallow: /webhooks
Disallow: /readyz
Disallow: /livez
`;

export const loader = ({ request }: LoaderFunctionArgs) => {
  return new Response(isAppHost(request) ? DISALLOW_ALL : MARKETING, {
    headers: {
      "Content-Type": "text/plain",
      "Cache-Control": "public, max-age=3600",
    },
  });
};
