import type { ReactNode } from "react";
import { Link } from "react-router";

export const SUPPORT_URL = "https://github.com/ifrederico/quadru/issues";
export const SOURCE_URL = "https://github.com/ifrederico/quadru";

/** The embedded app's own hostname. Pre-launch it renders this marketing
 *  site; once the App Store listing is live, the loader on / redirects it
 *  there — so "Get started" needs no updating at launch. */
const APP_URL = "https://app.quadruapp.com";

/** Masthead, colophon, and the `marketing` body class the stylesheet hangs
 *  off. Shared by the landing page and the legal pages. Demo and FAQ are
 *  sections of the landing page, so their links lead with / to work from
 *  anywhere; the legal pages live in the footer only. */
export function MarketingShell({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="masthead">
        <div className="pill">
          <Link to="/" className="wordmark">
            <span className="mark" aria-hidden="true" />
            Quadru
          </Link>
          <nav>
            <a href="/#demo">Demo</a>
            <a href="/#faq">FAQ</a>
            <Link to="/changelog">Changelog</Link>
            <a href={SOURCE_URL}>GitHub</a>
          </nav>
          <div className="pill-action">
            <a href={APP_URL}>Get started</a>
          </div>
        </div>
      </header>

      {children}

      <footer className="wrap colophon">
        <span>Quadru · Square Item Library for Shopify</span>
        <nav>
          <Link to="/privacy">Privacy</Link>
          <Link to="/terms">Terms</Link>
          <Link to="/changelog">Changelog</Link>
          <a href={SUPPORT_URL}>Support</a>
          <a href={SOURCE_URL}>AGPL-3.0</a>
        </nav>
      </footer>
    </>
  );
}
