import { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import Upload from '~/components/Media/Upload';
import { prepareImage } from './prepare';
import { useLocalize } from '~/hooks';

export default function Images({
  images,
  onChange,
  maxImages,
  maxImageBytes,
  disabled,
  onBusyChange,
}: {
  images: string[];
  onChange: (images: string[]) => void;
  maxImages: number;
  maxImageBytes: number;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const batch = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(
    () => () => {
      batch.current++;
    },
    [],
  );
  const attach = async (files: File[]) => {
    setError(false);
    if (files.length + images.length > maxImages) {
      setError(true);
      return;
    }
    const current = ++batch.current;
    setBusy(true);
    onBusyChange(true);
    try {
      const added = await Promise.all(files.map((file) => prepareImage(file, maxImageBytes)));
      if (current === batch.current) {
        onChange([...images, ...added]);
      }
    } catch {
      if (current === batch.current) {
        setError(true);
      }
    } finally {
      if (current === batch.current) {
        setBusy(false);
        onBusyChange(false);
      }
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-sm font-medium">
        {localize('com_system_one_images')}
      </label>
      <Upload
        id={id}
        buttonLabel={localize('com_ui_upload_files')}
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        disabled={disabled || busy || images.length >= maxImages}
        aria-describedby={`${id}-help`}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (files.length) {
            void attach(files);
          }
        }}
      />
      <p id={`${id}-help`} className="text-text-secondary text-xs">
        {localize('com_system_one_images_help', { count: maxImages })}
      </p>
      {busy && <Spinner className="size-4" />}
      {error && (
        <p role="alert" className="text-text-primary text-sm">
          {localize('com_system_one_images_error', { count: maxImages })}
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        {images.map((url, index) => (
          <figure key={`${index}-${url.slice(-32)}`} className="relative w-28">
            <img
              src={url}
              alt={localize('com_system_one_image_alt', { number: index + 1 })}
              className="border-border-light h-24 w-28 rounded-lg border object-contain"
              onError={() => {
                setError(true);
                onChange(images.filter((_, i) => i !== index));
              }}
            />
            <figcaption className="text-text-secondary text-xs">
              {localize('com_system_one_image_alt', { number: index + 1 })}
            </figcaption>
            <Button
              type="button"
              size="icon"
              variant="outline"
              className="absolute top-1 right-1 size-6"
              disabled={disabled || busy}
              aria-label={localize('com_system_one_image_remove', { number: index + 1 })}
              onClick={() => {
                setError(false);
                onChange(images.filter((_, i) => i !== index));
              }}
            >
              <X className="size-3" aria-hidden="true" />
            </Button>
          </figure>
        ))}
      </div>
    </div>
  );
}
