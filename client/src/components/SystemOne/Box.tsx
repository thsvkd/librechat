import type { TSystemOneResponse } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

export default function Box({
  answer,
  image,
}: {
  answer: Extract<TSystemOneResponse, { type: 'box' }>;
  image?: string;
}) {
  const localize = useLocalize();
  const { left, top, right, bottom } = answer.box;
  return (
    <div className="flex flex-col gap-3">
      <p className="font-medium">
        {localize(answer.found ? 'com_system_one_box_found' : 'com_system_one_box_missing')}
      </p>
      {image && (
        <div className="relative w-full self-start">
          <img
            src={image}
            alt={localize('com_system_one_box_image')}
            className="block h-auto w-full rounded-lg"
          />
          {answer.found && (
            <div
              aria-hidden="true"
              className="border-text-primary ring-surface-primary absolute border-2 ring-2"
              style={{
                left: `${left * 100}%`,
                top: `${top * 100}%`,
                width: `${(right - left) * 100}%`,
                height: `${(bottom - top) * 100}%`,
              }}
            />
          )}
        </div>
      )}
      {answer.found && (
        <p className="text-text-secondary text-sm">
          {localize('com_system_one_box_coordinates', {
            left: Math.round(left * 100),
            top: Math.round(top * 100),
            right: Math.round(right * 100),
            bottom: Math.round(bottom * 100),
          })}
        </p>
      )}
      <p className="text-text-secondary text-sm">
        {localize('com_system_one_confidence', { percent: Math.round(answer.confidence * 100) })}
      </p>
    </div>
  );
}
