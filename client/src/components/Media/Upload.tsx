import { useRef } from 'react';
import { Button, Input } from '@librechat/client';
import type { InputProps } from '@librechat/client';
import type { RefObject } from 'react';

export default function Upload({
  buttonLabel,
  inputRef,
  ...props
}: Omit<InputProps, 'type' | 'className'> & {
  buttonLabel: string;
  inputRef?: RefObject<HTMLInputElement>;
}) {
  const internalRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? internalRef;
  return (
    <>
      <Input {...props} ref={ref} type="file" className="hidden" />
      <Button
        type="button"
        variant="outline"
        className="self-start"
        disabled={props.disabled}
        aria-describedby={props['aria-describedby']}
        onClick={() => ref.current?.click()}
      >
        {buttonLabel}
      </Button>
    </>
  );
}
