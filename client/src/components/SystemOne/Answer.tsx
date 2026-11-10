import { useTranslation } from 'react-i18next';
import type { TSystemOneResponse } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import Box from './Box';

const percent = (value: number) => Math.round(value * 100);

export default function Answer({ answer, image }: { answer: TSystemOneResponse; image?: string }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const numbers = new Intl.NumberFormat(i18n.language);
  const yes = localize('com_ui_yes');
  const no = localize('com_ui_no');
  if (answer.type === 'box') {
    return <Box answer={answer} image={image} />;
  }

  const headline = {
    choice: answer.choice ?? '',
    noul: (answer.noul ?? 0) >= 0.5 ? yes : no,
    score: localize('com_system_one_score_value', {
      score: new Intl.NumberFormat(i18n.language, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(answer.score ?? 0),
    }),
  }[answer.type];

  const rows = Object.entries(answer.probabilities);
  if (answer.type === 'choice') {
    rows.sort(([, a], [, b]) => b - a);
  }
  const nameOf = (key: string) => {
    if (answer.type === 'noul') {
      return key === 'true' ? yes : no;
    }
    return answer.type === 'score' && answer.legend?.[key] ? `${key}: ${answer.legend[key]}` : key;
  };
  const notes: Record<Exclude<TSystemOneResponse['type'], 'box'>, TranslationKeys | null> = {
    choice: null,
    noul: 'com_system_one_result_noul',
    score: 'com_system_one_result_score',
  };
  const note = notes[answer.type];

  return (
    <div className="flex flex-col gap-4">
      <div>
        <p className="text-2xl font-semibold break-words">{headline}</p>
        <p className="text-text-secondary text-sm">
          {localize('com_system_one_confidence', { percent: percent(answer.confidence) })}
        </p>
        {note && <p className="text-text-secondary mt-1 text-xs">{localize(note)}</p>}
      </div>
      <ul aria-label={localize('com_system_one_probabilities')} className="flex flex-col gap-2">
        {rows.map(([key, value]) => (
          <li
            key={key}
            className="grid grid-cols-[minmax(0,1fr)_3rem] items-center gap-x-3 gap-y-2 text-sm sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_3rem]"
          >
            <span className="truncate" title={nameOf(key)}>
              {nameOf(key)}
            </span>
            <div
              className="bg-surface-tertiary order-3 col-span-2 h-2 overflow-hidden rounded-full sm:order-none sm:col-span-1"
              aria-hidden="true"
            >
              <div className="bg-surface-submit h-full" style={{ width: `${percent(value)}%` }} />
            </div>
            <span className="text-text-secondary text-end tabular-nums">{percent(value)}%</span>
          </li>
        ))}
      </ul>
      {answer.latency_ms != null && (
        <p className="text-text-secondary text-xs">
          {localize('com_system_one_meta', {
            tokens: numbers.format(answer.input_tokens ?? 0),
            ms: numbers.format(Math.round(answer.latency_ms)),
          })}
        </p>
      )}
    </div>
  );
}
