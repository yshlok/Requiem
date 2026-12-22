import { useLayoutEffect, useRef, useState } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

interface SegmentedControlProps<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (val: T) => void;
  variant?: 'primary' | 'subtle';
  disabled?: boolean;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  variant = 'primary',
  disabled = false,
}: SegmentedControlProps<T>) {
  const trackRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [thumb, setThumb] = useState<{ x: number; w: number; ready: boolean }>({
    x: 0,
    w: 0,
    ready: false,
  });

  useLayoutEffect(() => {
    const update = () => {
      const btn = itemRefs.current[value];
      if (!btn) return;
      setThumb({
        x: btn.offsetLeft,
        w: btn.offsetWidth,
        ready: true,
      });
    };

    update();
    const track = trackRef.current;
    if (!track) return;
    const ro = new ResizeObserver(update);
    ro.observe(track);
    return () => ro.disconnect();
  }, [value, options]);

  return (
    <div
      ref={trackRef}
      className={`rq-seg-track ${variant === 'subtle' ? 'subtle' : ''}`}
      role="tablist"
    >
      {thumb.ready && (
        <span
          className="rq-seg-thumb"
          style={{
            width: `${thumb.w}px`,
            transform: `translate3d(${thumb.x}px, 0, 0)`,
          }}
        />
      )}
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              itemRefs.current[opt.value] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={disabled}
            className={`rq-seg-btn ${active ? 'active' : ''}`}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
