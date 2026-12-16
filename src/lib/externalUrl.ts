/** Undo chat escaping only in the scheme and hostname. Never rewrite signed query strings. */
export function normalizeExternalUrl(value: string): string {
  return value.trim().replace(
    /^(https?)\\?:\/\/([^/?#\s]+)/i,
    (_, scheme: string, host: string) => scheme + "://" + host.replace(/\\\./g, ".")
  );
}

export function isValidExternalUrl(value: string): boolean {
  if (!/^https?:\/\/[^/\\\s]/i.test(value) || /\s|\\/.test(value)) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}
