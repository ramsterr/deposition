import React from 'react';

function base(size, className, strokeWidth) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 64 64',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    className,
    'aria-hidden': true,
  };
}

/** Balance scales — the brand emblem and the "weigh the evidence" motif. */
export function ScalesIcon({ size = 24, className = '', strokeWidth = 2.4 }) {
  return (
    <svg {...base(size, className, strokeWidth)}>
      <circle cx="32" cy="7.5" r="2.6" fill="currentColor" stroke="none" />
      <path d="M32 10v34" />
      <path d="M12 16h40" />
      <path d="M12 16 6 30M12 16l6 14" />
      <path d="M52 16 46 30M52 16l6 14" />
      <path d="M5 30h14a7 7 0 0 1-14 0Z" />
      <path d="M45 30h14a7 7 0 0 1-14 0Z" />
      <path d="M23 52h18" />
      <path d="M27 57h10" />
      <path d="M32 44v8" />
    </svg>
  );
}

/** Gavel and sound block. */
export function GavelIcon({ size = 24, className = '', strokeWidth = 2.4 }) {
  return (
    <svg {...base(size, className, strokeWidth)}>
      <g transform="rotate(-38 28 28)">
        <rect x="10" y="19" width="26" height="13" rx="2.5" />
        <path d="M17 19v13M29 19v13" />
        <path d="M36 25.5h17" />
      </g>
      <path d="M15 48h28" />
      <path d="M21 54h16" />
      <path d="M29 48v6M35 48v6" strokeWidth="1.2" />
    </svg>
  );
}

/** Closed law book with a ribbon — used for transcripts and reading. */
export function LawBookIcon({ size = 24, className = '', strokeWidth = 2.4 }) {
  return (
    <svg {...base(size, className, strokeWidth)}>
      <path d="M9 13c7-2.6 14-2.6 21 0v37c-7-2.6-14-2.6-21 0Z" />
      <path d="M55 13c-7-2.6-14-2.6-21 0v37c7-2.6 14-2.6 21 0Z" />
      <path d="M32 11v38" />
      <path d="M34 15v12l4-2.6 4 2.6V15" />
    </svg>
  );
}

/** Docket / archive ledger. */
export function DocketIcon({ size = 24, className = '', strokeWidth = 2.4 }) {
  return (
    <svg {...base(size, className, strokeWidth)}>
      <path d="M14 10h28l10 10v34H14Z" />
      <path d="M42 10v10h10" />
      <path d="M22 28h20M22 36h20M22 44h12" />
      <circle cx="42" cy="46" r="6" />
      <path d="M42 43v6M39.5 46h5" strokeWidth="1.6" />
    </svg>
  );
}

/** Court column + pediment, used to frame section headings. */
export function CourtColumnIcon({ size = 24, className = '', strokeWidth = 2.2 }) {
  return (
    <svg {...base(size, className, strokeWidth)}>
      <path d="M8 16 32 7l24 9Z" />
      <path d="M12 22h40" />
      <path d="M17 26v24M27 26v24M37 26v24M47 26v24" />
      <path d="M13 55h38" />
    </svg>
  );
}

/** Small brass rule with a centered diamond — a section divider. */
export function OrnamentRule({ className = '' }) {
  return (
    <svg
      viewBox="0 0 240 12"
      width="240"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      className={className}
      aria-hidden="true"
      preserveAspectRatio="none"
    >
      <path d="M0 6h92M148 6h92" />
      <path d="m120 1 5 5-5 5-5-5Z" fill="currentColor" stroke="none" />
      <circle cx="108" cy="6" r="1.8" fill="currentColor" stroke="none" />
      <circle cx="132" cy="6" r="1.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Paper seal used on the hero and archive empty state. */
export function SealIcon({ size = 120, className = '', strokeWidth = 1.6 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 120"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <circle cx="60" cy="60" r="54" stroke="currentColor" strokeWidth={strokeWidth} />
      <circle cx="60" cy="60" r="47" stroke="currentColor" strokeWidth="0.8" strokeDasharray="1.5 4" />
      <circle cx="60" cy="60" r="38" stroke="currentColor" strokeWidth="0.8" />
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="60" cy="36" r="2.2" fill="currentColor" stroke="none" />
        <path d="M60 38v34M45 45h30M45 45l-5 12M45 45l5 12M75 45l-5 12M75 45l5 12" />
        <path d="M39 57h12a6 6 0 0 1-12 0ZM69 57h12a6 6 0 0 1-12 0Z" />
        <path d="M52 80h16M55 85h10" />
      </g>
      <path d="M60 8v4M60 108v4M8 60h4M108 60h4" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}
