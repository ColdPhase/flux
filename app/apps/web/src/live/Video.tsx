import { useEffect, useRef, type CSSProperties, type VideoHTMLAttributes } from 'react';
import type { VideoRef } from './media';

/** A muted, inline video bound to one live track; it detaches when it leaves the page. */
export function LiveVideo({ video, className, style, onDimensions, second = false, ...rest }: {
  video: VideoRef;
  className?: string;
  style?: CSSProperties;
  onDimensions?: (width: number, height: number) => void;
  /** Your own camera shown a second time while it plays elsewhere (the Camera choice): see the retry below. */
  second?: boolean;
} & Omit<VideoHTMLAttributes<HTMLVideoElement>, 'style'>) {
  const ref = useRef<HTMLVideoElement>(null);
  const attach = useRef(video.attach);
  const onDims = useRef(onDimensions);
  useEffect(() => { attach.current = video.attach; onDims.current = onDimensions; });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let detach = attach.current(element);
    const report = () => { if (element.videoWidth) onDims.current?.(element.videoWidth, element.videoHeight); };
    element.addEventListener('loadedmetadata', report);
    element.addEventListener('resize', report);
    // WebKit can leave a second element of your own camera, which already plays elsewhere, without a single frame (the Camera sheet over
    // the preview on a phone, #1742: readyState 0 while the preview plays): attaching it once more starts it. Only for that element: a
    // remote picture may rightly wait for its first frame.
    const retry = second ? window.setTimeout(() => { if (element.readyState === 0) { detach(); detach = attach.current(element); } }, 1500) : 0;
    return () => { window.clearTimeout(retry); element.removeEventListener('loadedmetadata', report); element.removeEventListener('resize', report); detach(); };
  // A track published again (another screen mode) replaces the picture in the same element.
  }, [video.key, video.trackSid, second]);
  return <video ref={ref} className={className} style={style} muted playsInline autoPlay disablePictureInPicture {...rest} />;
}
