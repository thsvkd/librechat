function readCookie() {
  if (typeof document === 'undefined') {
    return undefined;
  }

  const prefix = 'lang=';
  return document.cookie
    .split(';')
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(prefix))
    ?.slice(prefix.length);
}

function readStoredLanguage() {
  if (typeof localStorage === 'undefined') {
    return undefined;
  }

  const raw = localStorage.getItem('lang');
  if (!raw) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' && parsed ? parsed : 'auto';
  } catch {
    return raw;
  }
}

/** Keep the user's choice separate from its resolved locale without initializing i18n. */
export function getLanguagePreference(): string {
  return readStoredLanguage() || readCookie() || 'auto';
}
