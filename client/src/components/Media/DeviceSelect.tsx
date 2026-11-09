import { useId } from 'react';
import type { TVoiceDevice } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

export default function DeviceSelect({
  value,
  onChange,
  disabled,
  id,
  devices = ['cpu', 'gpu'],
}: {
  value: TVoiceDevice;
  onChange: (value: TVoiceDevice) => void;
  disabled?: boolean;
  id?: string;
  devices?: readonly TVoiceDevice[];
}) {
  const localize = useLocalize();
  const generatedId = useId();
  return (
    <select
      id={id ?? generatedId}
      aria-label={id ? undefined : localize('com_media_device')}
      value={value}
      onChange={(event) => {
        if (event.target.value === 'cpu' || event.target.value === 'gpu') {
          onChange(event.target.value);
        }
      }}
      disabled={disabled}
      className="border-border-light bg-surface-primary text-text-primary focus-visible:ring-text-primary rounded-lg border py-2 ps-3 pe-8 focus-visible:ring-2 focus-visible:outline-none"
    >
      {devices.includes('cpu') && <option value="cpu">{localize('com_media_cpu')}</option>}
      {devices.includes('gpu') && <option value="gpu">{localize('com_media_gpu')}</option>}
    </select>
  );
}
