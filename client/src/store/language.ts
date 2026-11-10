import { atom } from 'recoil';
import { getLanguagePreference } from '~/locales/preference';
import { atomWithLocalStorage } from './utils';

const lang = atomWithLocalStorage('lang', getLanguagePreference(), (value) =>
  typeof value === 'string' && value ? value : 'auto',
);
const languageLoading = atom<boolean>({
  key: 'languageLoading',
  default: false,
});

export default { lang, languageLoading };
