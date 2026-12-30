import React from 'react';
import {
  TRUTH_TIER_META,
  type TruthShape,
  type TruthTier,
} from '../../design-system/truth-contract.js';
import { Icon, type IconName } from './Icon.js';

export type BadgeStatus = 'verified' | 'unverified' | 'required' | 'optional' | 'neutral';

export interface BadgeProps {
  /** Semantic truth-contract tier. */
  tone?: TruthTier;
  /** Policy / receipt status variant. */
  status?: BadgeStatus;
  /** Override the default SVG icon, or pass `false` to show the geometric shape cue. */
  icon?: IconName | false;
  /** Override the geometric shape indicator when `icon={false}` or no icon maps. */
  shape?: TruthShape;
  className?: string;
  children: React.ReactNode;
  'data-testid'?: string;
}

const DEFAULT_TONE_ICONS: Partial<Record<TruthTier, IconName>> = {
  ok: 'check',
  degraded: 'warning',
  critical: 'error',
};

const DEFAULT_STATUS_ICONS: Partial<Record<BadgeStatus, IconName>> = {
  verified: 'check',
  unverified: 'warning',
  required: 'lock',
};

const DEFAULT_STATUS_SHAPES: Record<BadgeStatus, TruthShape> = {
  verified: 'dot',
  unverified: 'triangle',
  required: 'square',
  optional: 'diamond',
  neutral: 'dot',
};

/**
 * Semantic badge pairing color with an SVG icon or geometric shape so status
 * is never communicated by hue alone (I-08).
 */
export function Badge({
  tone,
  status,
  icon,
  shape,
  className,
  children,
  'data-testid': testId,
}: BadgeProps) {
  const modifier = tone ?? status ?? 'neutral';
  const defaultIcon = tone
    ? DEFAULT_TONE_ICONS[tone]
    : status
      ? DEFAULT_STATUS_ICONS[status]
      : undefined;
  const resolvedIcon = icon === false ? undefined : (icon ?? defaultIcon);
  const resolvedShape =
    shape
    ?? (tone ? TRUTH_TIER_META[tone].shape : DEFAULT_STATUS_SHAPES[status ?? 'neutral']);

  const classes = ['ui-badge', `ui-badge--${modifier}`, className].filter(Boolean).join(' ');

  return (
    <span className={classes} data-testid={testId} data-badge-tone={modifier}>
      {resolvedIcon ? (
        <Icon name={resolvedIcon} size={16} />
      ) : (
        <span className={`ui-badge-shape ui-badge-shape--${resolvedShape}`} aria-hidden="true" />
      )}
      <span>{children}</span>
    </span>
  );
}
