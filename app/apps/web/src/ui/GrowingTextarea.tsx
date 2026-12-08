import { useImperativeHandle, useRef, type Ref, type TextareaHTMLAttributes } from 'react';
import { useAutoGrow } from './useAutoGrow';

/** A multi-line field that grows with its text up to its CSS `max-height`, then scrolls, in every browser (#1668, `useAutoGrow`). */
export function GrowingTextarea({ ref, value, ...rest }: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value'> & { ref?: Ref<HTMLTextAreaElement>; value: string }) {
  const own = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => own.current as HTMLTextAreaElement);
  useAutoGrow(own, value);
  return <textarea ref={own} value={value} {...rest} />;
}
