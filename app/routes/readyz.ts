import type { LoaderFunctionArgs } from "react-router";

import {
  buildReadinessReport,
  isTrustedReadinessCaller,
  publicReadinessBody,
} from "../.server/release";

// The deployment readiness probe (to-do.md P2-11.4). app/routes.ts is
// flatRoutes(), so this file is served at /readyz with no registration step.
//
// UNAUTHENTICATED BY DESIGN. It deliberately does NOT call authenticate.admin:
// the callers are the deploy script and the release workflow, neither of which
// has a Shopify session, and a probe that can only be answered from inside the
// embedded admin cannot gate a deploy. What would otherwise be an information
// leak is handled by the disclosure gate instead of by authentication, so an
// anonymous prober still gets a usable up/down answer without learning which
// commit or migration is live. See app/.server/release.ts.
//
// Loader only, no default export: React Router serves the raw Response as-is,
// with none of the document handling in entry.server.tsx.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  // Decided BEFORE the report is built, not after: the reporting-only counting
  // sections are the expensive part of the report and an untrusted caller never
  // sees them, so running them for that caller would be a database amplifier
  // reachable by anyone with the URL.
  const trusted = isTrustedReadinessCaller(request);
  const report = await buildReadinessReport({ includeCounters: trusted });
  const body = trusted ? report : publicReadinessBody(report);

  return new Response(JSON.stringify(body), {
    // Same status code for both audiences: redaction changes what the caller
    // learns, never whether the probe passed.
    status: report.status === "ready" ? 200 : 503,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      // A cached readiness answer is a lie by construction: it describes the
      // process that answered, minutes ago, possibly before a restart.
      "Cache-Control": "no-store",
    },
  });
};
