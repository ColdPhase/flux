/**
 * Signal bars: `level` of four filled, the rest faint (the founder's calls mockup, 2026-12-08; C-88). The quiet sign of a weak connection,
 * drawn in the colour of the text it sits in. `label` is what a screen reader hears; without one the bars are decoration beside words.
 */
export function SignalBars({ size = 12, level = 1, label }: { size?: number; level?: 1 | 2 | 3 | 4; label?: string }) {
  return (
    <svg className="lv-signal" width={size} height={size} viewBox="0 0 16 16" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} data-level={level}>
      {[0, 1, 2, 3].map((index) => {
        const height = 4 + index * 3;
        return <rect key={index} x={1.25 + index * 3.6} y={14 - height} width="2.4" height={height} rx="1" fill="currentColor" opacity={index < level ? 1 : 0.32} />;
      })}
    </svg>
  );
}
