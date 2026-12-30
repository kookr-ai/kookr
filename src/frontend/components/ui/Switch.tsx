import React, { useId } from 'react';

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: React.ReactNode;
  description?: React.ReactNode;
  id?: string;
  disabled?: boolean;
  className?: string;
  /** Fallback accessible name when `label` is omitted. */
  ariaLabel?: string;
  'data-testid'?: string;
}

/**
 * Canonical pill toggle switch (I-08).
 *
 * Replaces inconsistent legacy controls (bare white dots next to teal pills)
 * with one accessible `role="switch"` track + thumb.
 */
export function Switch({
  checked,
  onChange,
  label,
  description,
  id,
  disabled = false,
  className,
  ariaLabel,
  'data-testid': testId,
}: SwitchProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const labelId = `${controlId}-label`;
  const descriptionId = `${controlId}-desc`;
  const hasLabel = label !== undefined && label !== null;
  const hasDescription = description !== undefined && description !== null;

  const button = (
    <button
      id={controlId}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={hasLabel ? labelId : undefined}
      aria-label={!hasLabel ? ariaLabel : undefined}
      aria-describedby={hasDescription ? descriptionId : undefined}
      disabled={disabled}
      className="ui-switch"
      data-testid={testId}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
    >
      <span className="ui-switch-thumb" aria-hidden="true" />
    </button>
  );

  if (!hasLabel && !hasDescription) {
    return className ? <span className={className}>{button}</span> : button;
  }

  return (
    <div className={['ui-switch-row', className].filter(Boolean).join(' ')}>
      {button}
      <div className="ui-switch-copy">
        {hasLabel && (
          <label id={labelId} htmlFor={controlId} className="ui-switch-label">
            {label}
          </label>
        )}
        {hasDescription && (
          <span id={descriptionId} className="ui-switch-description">
            {description}
          </span>
        )}
      </div>
    </div>
  );
}
