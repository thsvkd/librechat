import { useEffect } from 'react';
import Cookies from 'js-cookie';
import { useRecoilValue, useSetRecoilState } from 'recoil';
import i18n, { changeLanguageSafely, normalizeLocale } from '~/locales/i18n';
import store from '~/store';

export default function LanguageSync() {
  const lang = useRecoilValue(store.lang);
  const setLanguageLoading = useSetRecoilState(store.languageLoading);

  useEffect(() => {
    let isCurrentRequest = true;
    let requestId = 0;
    Cookies.set('lang', lang, { expires: 365 });

    const synchronize = () => {
      const currentRequest = ++requestId;
      setLanguageLoading(i18n.language !== normalizeLocale(lang));
      void changeLanguageSafely(lang)
        .catch((error) => {
          console.error('[i18n] Failed to change language', error);
        })
        .finally(() => {
          if (isCurrentRequest && currentRequest === requestId) {
            setLanguageLoading(false);
          }
        });
    };

    synchronize();
    if (lang === 'auto') {
      window.addEventListener('languagechange', synchronize);
    }

    return () => {
      isCurrentRequest = false;
      window.removeEventListener('languagechange', synchronize);
    };
  }, [lang, setLanguageLoading]);

  return null;
}
