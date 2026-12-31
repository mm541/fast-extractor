import React from 'react';

export type IconName =
  | 'film'
  | 'upload'
  | 'audio'
  | 'slides'
  | 'manifest'
  | 'mask'
  | 'play'
  | 'stop'
  | 'download'
  | 'archive'
  | 'refresh'
  | 'close'
  | 'chevronLeft'
  | 'chevronRight'
  | 'chevronDown'
  | 'minus'
  | 'plus'
  | 'check'
  | 'alert'
  | 'sun'
  | 'moon'
  | 'sliders'
  | 'copy';

interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
}

const STROKE_PROPS = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.85,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

export const Icon: React.FC<IconProps> = React.memo(({ name, size = 16, className }) => {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      aria-hidden="true"
      className={className}
      {...STROKE_PROPS}
    >
      {name === 'film' && (
        <>
          <rect x="3" y="5" width="18" height="14" rx="2.5" />
          <path d="M7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4" />
        </>
      )}
      {name === 'upload' && (
        <>
          <path d="M12 16V4" />
          <path d="M7.5 8.5L12 4l4.5 4.5" />
          <path d="M4 16.5v1A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5v-1" />
        </>
      )}
      {name === 'audio' && (
        <>
          <path d="M9 18V6l11-2v12" />
          <circle cx="6.5" cy="18" r="2.5" />
          <circle cx="17.5" cy="16" r="2.5" />
        </>
      )}
      {name === 'slides' && (
        <>
          <rect x="3" y="4.5" width="18" height="13" rx="2" />
          <path d="M8 20h8M12 17.5V20" />
          <path d="M7.5 13l3-3 2.5 2.5 2-2 2 2.5" />
        </>
      )}
      {name === 'manifest' && (
        <>
          <path d="M7 3.5h7l4 4V19a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19V5a1.5 1.5 0 0 1 1-1.5z" />
          <path d="M14 3.5V8h4M9.5 12h5M9.5 15.5h5" />
        </>
      )}
      {name === 'mask' && (
        <>
          <rect x="4" y="4" width="16" height="16" rx="2.5" />
          <path d="M4 10h16M4 14h16M10 4v16M14 4v16" />
        </>
      )}
      {name === 'play' && (
        <path d="M7.5 5.5l11 6.5-11 6.5V5.5z" fill="currentColor" stroke="none" />
      )}
      {name === 'stop' && (
        <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" stroke="none" />
      )}
      {name === 'download' && (
        <>
          <path d="M12 4v11" />
          <path d="M7 11l5 5 5-5" />
          <path d="M4 19h16" />
        </>
      )}
      {name === 'archive' && (
        <>
          <rect x="3" y="4" width="18" height="4.5" rx="1.2" />
          <path d="M5 8.5v9.5A2 2 0 0 0 7 20h10a2 2 0 0 0 2-2V8.5" />
          <path d="M10 13h4" />
        </>
      )}
      {name === 'refresh' && (
        <>
          <path d="M20 11a8 8 0 0 0-14.6-4.2L4 8.5" />
          <path d="M4 4v4.5h4.5" />
          <path d="M4 13a8 8 0 0 0 14.6 4.2L20 15.5" />
          <path d="M20 20v-4.5h-4.5" />
        </>
      )}
      {name === 'close' && (
        <>
          <path d="M6 6l12 12" />
          <path d="M18 6L6 18" />
        </>
      )}
      {name === 'chevronLeft' && <path d="M15 6l-6 6 6 6" />}
      {name === 'chevronRight' && <path d="M9 6l6 6-6 6" />}
      {name === 'chevronDown' && <path d="M6 9l6 6 6-6" />}
      {name === 'minus' && <path d="M6 12h12" />}
      {name === 'plus' && <path d="M12 6v12M6 12h12" />}
      {name === 'check' && <path d="M5 13l4 4L19 7" strokeWidth={2.2} />}
      {name === 'alert' && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4.5M12 16h.01" />
        </>
      )}
      {name === 'sun' && (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2.5v2M12 19.5v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2.5 12h2M19.5 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
        </>
      )}
      {name === 'moon' && (
        <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
      )}
      {name === 'sliders' && (
        <>
          <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="10" cy="17" r="2" />
        </>
      )}
      {name === 'copy' && (
        <>
          <rect x="9" y="9" width="11" height="11" rx="2" />
          <path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" />
        </>
      )}
    </svg>
  );
});
