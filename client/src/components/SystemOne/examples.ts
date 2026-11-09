import type { TSystemOneQuestion } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

type Example = {
  record: TranslationKeys;
  instructions: TranslationKeys;
  /** `[name, description]` per row; a score level has no name. */
  rows: Array<[TranslationKeys | null, TranslationKeys]>;
};

/** Translation keys only, so an example is filled in the language the page is shown in. */
export const EXAMPLES: Record<TSystemOneQuestion['type'], Example> = {
  box: {
    record: 'com_system_one_example_box_record',
    instructions: 'com_system_one_example_box_question',
    rows: [],
  },
  choice: {
    record: 'com_system_one_example_choice_record',
    instructions: 'com_system_one_example_choice_question',
    rows: [
      ['com_system_one_example_choice_name_1', 'com_system_one_example_choice_desc_1'],
      ['com_system_one_example_choice_name_2', 'com_system_one_example_choice_desc_2'],
      ['com_system_one_example_choice_name_3', 'com_system_one_example_choice_desc_3'],
    ],
  },
  noul: {
    record: 'com_system_one_example_noul_record',
    instructions: 'com_system_one_example_noul_question',
    rows: [],
  },
  score: {
    record: 'com_system_one_example_score_record',
    instructions: 'com_system_one_example_score_question',
    rows: [
      [null, 'com_system_one_example_score_desc_1'],
      [null, 'com_system_one_example_score_desc_2'],
      [null, 'com_system_one_example_score_desc_3'],
    ],
  },
};
