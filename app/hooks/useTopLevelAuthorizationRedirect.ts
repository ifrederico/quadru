import { useEffect } from "react";

import { authorizeUrlFrom } from "../lib/authorization-url";

/** Breaks out of the embedded-admin iframe for provider consent screens. */
export function useTopLevelAuthorizationRedirect(data: unknown): void {
  useEffect(() => {
    const authorizeUrl = authorizeUrlFrom(data);
    if (authorizeUrl) window.open(authorizeUrl, "_top");
  }, [data]);
}
