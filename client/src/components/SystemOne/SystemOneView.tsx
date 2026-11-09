import { useId, useMemo, useRef, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { ListChecks, Plus, X } from 'lucide-react';
import { SYSTEM_ONE_MAX_OPTIONS } from 'librechat-data-provider';
import { Button, EmptyState, Input, Radio, Spinner, Textarea } from '@librechat/client';
import type { TSystemOneQuestion, TSystemOneErrorCode } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { Form, Row } from './build';
import { useGetStartupConfig, useSystemOneDecision } from '~/data-provider';
import DeviceSelect from '~/components/Media/DeviceSelect';
import { useDocumentTitle, useLocalize } from '~/hooks';
import Workspace from '~/components/Media/Workspace';
import { buildRequest } from './build';
import { EXAMPLES } from './examples';
import Answer from './Answer';
import Images from './Images';

const QUESTION_TYPES: Array<{
  value: TSystemOneQuestion['type'];
  labelKey: TranslationKeys;
  helpKey: TranslationKeys;
}> = [
  {
    value: 'choice',
    labelKey: 'com_system_one_type_choice',
    helpKey: 'com_system_one_type_choice_help',
  },
  { value: 'noul', labelKey: 'com_system_one_type_noul', helpKey: 'com_system_one_type_noul_help' },
  {
    value: 'score',
    labelKey: 'com_system_one_type_score',
    helpKey: 'com_system_one_type_score_help',
  },
  { value: 'box', labelKey: 'com_system_one_type_box', helpKey: 'com_system_one_type_box_help' },
];

const ERROR_KEYS: Record<TSystemOneErrorCode, TranslationKeys> = {
  invalid_request: 'com_system_one_error_invalid_request',
  too_long: 'com_system_one_error_too_long',
  disabled: 'com_system_one_error_disabled',
  busy: 'com_system_one_error_busy',
  timeout: 'com_system_one_error_timeout',
  unavailable: 'com_system_one_error_unavailable',
};

const isErrorCode = (code: unknown): code is TSystemOneErrorCode =>
  typeof code === 'string' && code in ERROR_KEYS;

/** The stable code the server sends; anything else reads as the service being unavailable. */
function errorCode(error: unknown): TSystemOneErrorCode {
  const code = (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return isErrorCode(code) ? code : 'unavailable';
}

const emptyRow = (id: number): Row => ({ id, name: '', description: '' });

export default function SystemOneView() {
  const localize = useLocalize();
  const formId = useId();
  const nextRowId = useRef(2);
  const { data: startupConfig, isLoading: configLoading } = useGetStartupConfig();
  const decision = useSystemOneDecision();
  const [form, setForm] = useState<Form>({
    record: '',
    type: 'choice',
    instructions: '',
    rows: [emptyRow(0), emptyRow(1)],
    images: [],
    device: 'cpu',
  });
  const [preparingImages, setPreparingImages] = useState(false);
  const [submittedImage, setSubmittedImage] = useState<string>();
  const devices = startupConfig?.systemOneDevices ?? ['cpu'];
  const device = devices.includes(form.device ?? 'cpu') ? (form.device ?? 'cpu') : devices[0];
  const request = useMemo(() => buildRequest({ ...form, device }), [form, device]);
  useDocumentTitle(`${localize('com_system_one_title')} | LibreChat`);

  if (configLoading) {
    return (
      <div className="bg-surface-primary-alt flex h-full w-full items-center justify-center">
        <Spinner className="size-5" />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }
  if (startupConfig?.systemOneEnabled !== true) {
    return <Navigate to="/c/new" replace />;
  }

  const { record, type, instructions, rows } = form;
  const descriptionKey =
    type === 'choice' ? 'com_system_one_option_description' : 'com_system_one_level_description';
  const updateRow = (id: number, patch: Partial<Row>) =>
    setForm((prev) => ({
      ...prev,
      rows: prev.rows.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    }));
  const removeRow = (id: number) =>
    setForm((prev) => ({ ...prev, rows: prev.rows.filter((row) => row.id !== id) }));
  const addRow = () =>
    setForm((prev) => ({ ...prev, rows: [...prev.rows, emptyRow(nextRowId.current++)] }));
  const isBlank = !record && !instructions && rows.every((row) => !row.name && !row.description);
  const fillExample = () => {
    const example = EXAMPLES[type];
    setForm((prev) => ({
      ...prev,
      record: localize(example.record),
      instructions: localize(example.instructions),
      rows: example.rows.length
        ? example.rows.map(([name, description]) => ({
            id: nextRowId.current++,
            name: name ? localize(name) : '',
            description: localize(description),
          }))
        : prev.rows,
    }));
  };

  const submit = () => {
    if (request && !decision.isLoading && !preparingImages) {
      setSubmittedImage(form.images?.[0]);
      decision.mutate(request);
    }
  };

  const renderResult = () => {
    if (decision.isLoading) {
      return (
        <div role="status" className="text-text-secondary flex items-center gap-2 py-8 text-sm">
          <Spinner className="size-4" />
          {localize('com_system_one_asking')}
        </div>
      );
    }
    if (decision.isError) {
      return (
        <div role="alert" className="flex flex-col items-start gap-3 text-sm">
          <p>{localize(ERROR_KEYS[errorCode(decision.error)])}</p>
          <Button type="button" variant="outline" disabled={!request} onClick={submit}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      );
    }
    if (decision.data) {
      return <Answer answer={decision.data} image={submittedImage} />;
    }
    return <EmptyState icon={ListChecks} description={localize('com_system_one_empty')} />;
  };

  return (
    <Workspace
      title={localize('com_system_one_title')}
      description={localize('com_system_one_description')}
    >
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <form
          className="border-border-light bg-surface-primary flex min-w-0 flex-col gap-6 rounded-xl border p-4 sm:p-6"
          aria-busy={decision.isLoading}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-col gap-2">
            <label htmlFor={`${formId}-device`} className="text-sm font-medium">
              {localize('com_media_device')}
            </label>
            <DeviceSelect
              id={`${formId}-device`}
              value={device}
              devices={devices}
              disabled={decision.isLoading}
              onChange={(value) => setForm((previous) => ({ ...previous, device: value }))}
            />
            <p className="text-text-secondary text-xs">{localize('com_system_one_device_help')}</p>
          </div>
          <div className="flex flex-col gap-2">
            <label htmlFor={`${formId}-record`} className="text-sm font-medium">
              {localize('com_system_one_record')}
            </label>
            <Textarea
              id={`${formId}-record`}
              rows={8}
              value={record}
              placeholder={localize('com_system_one_record_placeholder')}
              aria-describedby={`${formId}-record-hint`}
              onChange={(event) => setForm((prev) => ({ ...prev, record: event.target.value }))}
            />
            <p id={`${formId}-record-hint`} className="text-text-secondary text-xs">
              {localize('com_system_one_record_context_hint')}
            </p>
          </div>

          <Images
            images={form.images ?? []}
            onChange={(images) => setForm((previous) => ({ ...previous, images }))}
            maxImages={startupConfig?.systemOneImageLimits?.maxImages ?? 4}
            maxImageBytes={startupConfig?.systemOneImageLimits?.maxImageBytes ?? 393216}
            disabled={decision.isLoading}
            onBusyChange={setPreparingImages}
          />

          <fieldset className="flex flex-col gap-2">
            <legend id={`${formId}-type-label`} className="mb-2 text-sm font-medium">
              {localize('com_system_one_question_type')}
            </legend>
            <Radio
              aria-labelledby={`${formId}-type-label`}
              value={type}
              options={QUESTION_TYPES.map(({ value, labelKey }) => ({
                value,
                label: localize(labelKey),
              }))}
              wrap
              disabled={decision.isLoading}
              onChange={(value) => {
                const selected = QUESTION_TYPES.find((item) => item.value === value);
                if (selected) {
                  setForm((prev) => ({ ...prev, type: selected.value }));
                }
              }}
            />
            <p className="text-text-secondary text-xs">
              {localize(
                (QUESTION_TYPES.find((item) => item.value === type) ?? QUESTION_TYPES[0]).helpKey,
              )}
            </p>
            {isBlank && (
              <Button type="button" variant="outline" className="self-start" onClick={fillExample}>
                {localize('com_system_one_example_load')}
              </Button>
            )}
          </fieldset>

          <div className="flex flex-col gap-2">
            <label htmlFor={`${formId}-instructions`} className="text-sm font-medium">
              {localize('com_system_one_instructions')}
            </label>
            <Input
              id={`${formId}-instructions`}
              value={instructions}
              placeholder={localize('com_system_one_instructions_placeholder')}
              aria-describedby={`${formId}-instructions-hint`}
              onChange={(event) =>
                setForm((prev) => ({ ...prev, instructions: event.target.value }))
              }
            />
            <p id={`${formId}-instructions-hint`} className="text-text-secondary text-xs">
              {localize('com_system_one_instructions_hint')}
            </p>
          </div>

          {(type === 'choice' || type === 'score') && (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-sm font-medium">
                {localize(type === 'choice' ? 'com_system_one_options' : 'com_system_one_levels')}
              </legend>
              <p className="text-text-secondary text-xs">
                {localize(
                  type === 'choice' ? 'com_system_one_options_hint' : 'com_system_one_levels_hint',
                )}
              </p>
              {rows.map((row, index) => (
                <div
                  key={row.id}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 sm:flex sm:items-center"
                >
                  {type === 'choice' && (
                    <Input
                      className="min-w-0 sm:w-1/3"
                      value={row.name}
                      aria-label={localize('com_system_one_option_name', { number: index + 1 })}
                      placeholder={localize('com_system_one_option_name', { number: index + 1 })}
                      onChange={(event) => updateRow(row.id, { name: event.target.value })}
                    />
                  )}
                  <Input
                    className="col-start-1 min-w-0 flex-1"
                    value={row.description}
                    aria-label={localize(descriptionKey, { number: index + 1 })}
                    placeholder={localize(descriptionKey, { number: index + 1 })}
                    onChange={(event) => updateRow(row.id, { description: event.target.value })}
                  />
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="col-start-2 row-start-1"
                    disabled={rows.length <= 2}
                    aria-label={localize(
                      type === 'choice'
                        ? 'com_system_one_remove_option'
                        : 'com_system_one_remove_level',
                      { number: index + 1 },
                    )}
                    onClick={() => removeRow(row.id)}
                  >
                    <X className="size-4" aria-hidden="true" />
                  </Button>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                className="self-start"
                disabled={rows.length >= SYSTEM_ONE_MAX_OPTIONS}
                onClick={addRow}
              >
                <Plus className="size-4" aria-hidden="true" />
                {localize(
                  type === 'choice' ? 'com_system_one_add_option' : 'com_system_one_add_level',
                )}
              </Button>
            </fieldset>
          )}

          <Button
            type="submit"
            variant="submit"
            className="self-start"
            disabled={!request || preparingImages || decision.isLoading}
          >
            {decision.isLoading ? (
              <>
                <Spinner className="size-4" />
                {localize('com_system_one_asking')}
              </>
            ) : (
              localize('com_system_one_ask')
            )}
          </Button>
        </form>

        <section
          aria-live="polite"
          aria-labelledby={`${formId}-answer`}
          className="border-border-light bg-surface-primary min-w-0 self-start rounded-xl border p-4 sm:p-6 lg:sticky lg:top-0"
        >
          <h2 id={`${formId}-answer`} className="mb-3 text-sm font-medium">
            {localize('com_system_one_answer')}
          </h2>
          {renderResult()}
        </section>
      </div>
    </Workspace>
  );
}
