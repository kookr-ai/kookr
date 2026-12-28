import type { PlaybookParameter, PlaybookParameterOption } from '../../shared/contracts/playbook.js';

interface MergeParamDefaultsOptions {
  /** Relaunch should preserve the original launch values, including resolved defaults. */
  preserveDefaultFromSnapshot?: boolean;
  /**
   * Already-resolved dynamic options keyed by parameter name. When a sourced
   * select parameter has a non-empty resolved option list here, a remembered
   * value outside that list is reset to the parameter default (if valid) or `''`
   * so an unavailable agent or project is never submitted silently.
   */
  resolvedOptions?: Record<string, PlaybookParameterOption[]>;
}

function validSourcedOptionValue(
  value: string,
  options: readonly PlaybookParameterOption[],
  fallback: string | undefined,
): string {
  if (options.some((opt) => opt.value === value)) return value;
  if (fallback != null && options.some((opt) => opt.value === fallback)) return fallback;
  return '';
}

/** Merge last-used values with current playbook parameter defaults. */
export function mergeParamDefaults(
  parameters: PlaybookParameter[],
  snapshot: Record<string, string> | null,
  options: MergeParamDefaultsOptions = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const param of parameters) {
    const stored = snapshot?.[param.name];
    if (param.defaultFrom && !options.preserveDefaultFromSnapshot) {
      result[param.name] = param.default ?? '';
    } else if (param.type === 'select' && param.options && !param.source && stored != null) {
      // Only validate stored value against static options when there's no dynamic source.
      // Params with `source` resolve options at render time — stored values may be valid
      // against the resolved set even if they're not in the static fallback list.
      const valid = param.options.some((opt) => opt.value === stored);
      result[param.name] = valid ? stored : (param.default ?? '');
    } else if (param.type === 'select' && param.source && stored != null) {
      const resolved = options.resolvedOptions?.[param.name];
      result[param.name] = resolved && resolved.length > 0
        ? validSourcedOptionValue(stored, resolved, param.default)
        : stored;
    } else {
      result[param.name] = stored ?? param.default ?? '';
    }
  }
  return result;
}

/**
 * Reset any sourced select value that is no longer present in the server's
 * resolved options (for example, a remembered agent that was blacklisted after
 * the last launch). Returns `values` unchanged (same object reference) when no
 * parameter needs resetting so callers can pass it directly to `setState`.
 */
export function pruneInvalidSourcedParamValues(
  parameters: readonly PlaybookParameter[],
  values: Record<string, string>,
  resolvedOptions: Record<string, PlaybookParameterOption[]>,
): Record<string, string> {
  let next: Record<string, string> | null = null;
  for (const param of parameters) {
    if (param.type !== 'select' || !param.source) continue;
    const resolved = resolvedOptions[param.name];
    if (!resolved || resolved.length === 0) continue;
    const current = values[param.name];
    if (current == null || current === '') continue;
    const valid = validSourcedOptionValue(current, resolved, param.default);
    if (valid !== current) {
      next ??= { ...values };
      next[param.name] = valid;
    }
  }
  return next ?? values;
}
