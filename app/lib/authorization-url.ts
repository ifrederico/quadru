/** Returns only absolute HTTPS provider-authorization URLs. */
export function authorizeUrlFrom(data: unknown): string | null {
  if (!data || typeof data !== "object" || !("authorizeUrl" in data)) {
    return null;
  }
  const authorizeUrl = (data as { authorizeUrl?: unknown }).authorizeUrl;
  if (typeof authorizeUrl !== "string") return null;

  try {
    return new URL(authorizeUrl).protocol === "https:" ? authorizeUrl : null;
  } catch {
    return null;
  }
}
