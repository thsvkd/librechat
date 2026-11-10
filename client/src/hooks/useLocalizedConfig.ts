import { useRecoilValue } from 'recoil';
import { useTranslation } from 'react-i18next';
import { normalizeLocale } from '~/locales/i18n';
import store from '~/store';

type LocalizedValue = string | Record<string, string> | undefined;

/**
 * Hook to resolve localized config values based on current user language.
 * Automatically retrieves the current language from Recoil state.
 *
 * @returns A function to resolve localized values
 */
export default function useLocalizedConfig() {
  const lang = useRecoilValue(store.lang);
  const { i18n } = useTranslation();
  const browserLanguage =
    (typeof navigator !== 'undefined' && (navigator.language || navigator.languages?.[0])) ||
    i18n.language;
  const automaticLanguage =
    normalizeLocale(browserLanguage) === normalizeLocale(i18n.language)
      ? browserLanguage
      : i18n.language;
  const resolvedLanguage = lang === 'auto' ? automaticLanguage : lang;

  /**
   * Resolves a localized config value.
   * @param value - Either a string or object with language codes as keys
   * @param fallback - Fallback value if config is undefined or language not found
   * @returns The resolved string value
   */
  return (value: LocalizedValue, fallback: string): string => {
    if (value === undefined) {
      return fallback;
    }
    if (typeof value === 'string') {
      return value;
    }
    // Extract base language code (e.g., 'de' from 'de-DE')
    const normalized = normalizeLocale(resolvedLanguage);
    const baseLang = normalized.split('-')[0];

    // Try exact locale (de-DE), then base language (de), then 'en', then first available
    return (
      value[resolvedLanguage] ||
      value[normalized] ||
      value[baseLang] ||
      value['en'] ||
      Object.values(value)[0] ||
      fallback
    );
  };
}
