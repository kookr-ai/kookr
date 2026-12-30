import React from 'react';

/**
 * Canonical inline SVG icon set for Kookr Design System v2 (I-08).
 *
 * Replaces OS-rendered emojis so glyphs render crisply, inherit `currentColor`,
 * stay aligned to 16px/20px slots, and never shift height across platforms.
 */
export const ICON_NAMES = [
  'search',
  'lock',
  'shield',
  'check',
  'warning',
  'error',
  'terminal',
  'git-branch',
  'inbox',
  'tasks',
  'calendar',
  'chart',
  'activity',
  'settings',
  'plus',
  'more',
  'close',
  'chevron-right',
  'chevron-down',
  'thumbs-up',
  'thumbs-down',
  'clock',
  'pin',
  'filter',
  'sparkles',
  'focus',
  'eye',
] as const;

export type IconName = (typeof ICON_NAMES)[number];

const ICON_PATHS: Record<IconName, React.ReactNode> = {
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" />
      <path d="m9.5 12 1.8 1.8L15 10" />
    </>
  ),
  check: <path d="m5 12.5 4.2 4.2L19 7" />,
  warning: (
    <>
      <path d="M12 4 3 19h18L12 4Z" />
      <path d="M12 10v4" />
      <circle cx="12" cy="16.5" r="0.6" fill="currentColor" stroke="none" />
    </>
  ),
  error: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m15 9-6 6" />
      <path d="m9 9 6 6" />
    </>
  ),
  terminal: (
    <>
      <path d="m5 7 5 5-5 5" />
      <path d="M12 17h7" />
    </>
  ),
  'git-branch': (
    <>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="6" cy="18" r="2.5" />
      <circle cx="18" cy="7" r="2.5" />
      <path d="M6 8.5v7" />
      <path d="M18 9.5a6.5 6.5 0 0 1-6.5 6.5H8.5" />
    </>
  ),
  inbox: (
    <>
      <path d="M4 13V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7" />
      <path d="M4 13h4.5l1.5 2.5h4L15.5 13H20v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-5Z" />
    </>
  ),
  tasks: (
    <>
      <path d="M9 6h11" />
      <path d="M9 12h11" />
      <path d="M9 18h11" />
      <path d="m4 6 1.2 1.2L7 5" />
      <path d="m4 12 1.2 1.2L7 11" />
      <path d="m4 18 1.2 1.2L7 17" />
    </>
  ),
  calendar: (
    <>
      <rect x="3.5" y="5" width="17" height="15.5" rx="2" />
      <path d="M3.5 9.5h17" />
      <path d="M8 3v4" />
      <path d="M16 3v4" />
    </>
  ),
  chart: (
    <>
      <path d="M4 19h16" />
      <path d="M7 16v-5" />
      <path d="M12 16V8" />
      <path d="M17 16v-3" />
    </>
  ),
  activity: <path d="M3 12h4l2.5-7 5 14L17 12h4" />,
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.6 1.6 0 0 0-1.4 1Z" />
    </>
  ),
  plus: (
    <>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </>
  ),
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </>
  ),
  close: (
    <>
      <path d="m18 6-12 12" />
      <path d="m6 6 12 12" />
    </>
  ),
  'chevron-right': <path d="m9 6 6 6-6 6" />,
  'chevron-down': <path d="m6 9 6 6 6-6" />,
  'thumbs-up': (
    <>
      <path d="M7 11v9H4v-9h3Z" />
      <path d="M7 11 11 4a2 2 0 0 1 2 2v3h5.5a2 2 0 0 1 1.9 2.5l-1.5 6A2 2 0 0 1 17 19H7" />
    </>
  ),
  'thumbs-down': (
    <>
      <path d="M17 13V4h3v9h-3Z" />
      <path d="m17 13-4 7a2 2 0 0 1-2-2v-3H5.5a2 2 0 0 1-1.9-2.5l1.5-6A2 2 0 0 1 7 5h10" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.5 2" />
    </>
  ),
  pin: (
    <>
      <path d="m15 4 5 5-3.5 1.5L13 14l-1 5-3-3-4 4 4-4-3-3 5-1 3.5-3.5L15 4Z" />
    </>
  ),
  filter: <path d="M4 5h16l-6 7.5V19l-4-2v-4.5L4 5Z" />,
  sparkles: (
    <>
      <path d="M12 3 13.8 8.2 19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z" />
      <path d="M18.5 15.5 19.3 18l2.2.7-2.2.8-.8 2-.8-2-2.2-.8 2.2-.7.8-2.5Z" />
    </>
  ),
  focus: (
    <>
      <path d="M4 9V5a1 1 0 0 1 1-1h4" />
      <path d="M20 9V5a1 1 0 0 0-1-1h-4" />
      <path d="M4 15v4a1 1 0 0 0 1 1h4" />
      <path d="M20 15v4a1 1 0 0 1-1 1h-4" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  eye: (
    <>
      <path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
};

export interface IconProps {
  name: IconName;
  /** Icon edge size in CSS pixels. Use 16 (default) or 20 for canonical slots. */
  size?: 16 | 20 | number;
  className?: string;
  /** Provide an accessible label when the icon stands alone without adjacent text. */
  title?: string;
}

export function Icon({ name, size = 16, className, title }: IconProps) {
  const classes = ['ui-icon', size === 20 ? 'ui-icon--md' : undefined, className]
    .filter(Boolean)
    .join(' ');
  const labeled = typeof title === 'string' && title.length > 0;

  return (
    <svg
      className={classes}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={labeled ? undefined : true}
      aria-label={labeled ? title : undefined}
      role={labeled ? 'img' : undefined}
    >
      {ICON_PATHS[name]}
    </svg>
  );
}
