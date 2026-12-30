/**
 * Design-token guardrails for the triage-inbox overhaul (#3561 slice 1).
 *
 * The dashboard stylesheet grew without a scale (33 font sizes, text down to
 * 7 px, muted text at 3.3:1). These tests pin the rules from
 * docs/spikes/gui-proposals/34-overhaul-triage-inbox.html so the scale cannot
 * drift back one declaration at a time:
 *
 * - type: five sizes only (12, 13, 14, 16, 20 px), nothing under 12;
 * - contrast: three text tiers, each at 4.5:1 or better on every surface;
 * - radii: 4 px, 8 px, or a full pill/circle;
 * - state: five roles (amber = waiting on you, green = signaled complete,
 *   red = failed or stuck, teal = working/selected, neutral otherwise), each
 *   with its own shape.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { TASK_STUCK_REASONS, type TaskStuckReason } from '../shared/contracts/task-stuck-reason.js';
import { ANOMALY_TYPES } from '../shared/contracts/anomalies.js';
import { FINDING_KIND_CLASS, findingKindClass, type FindingKindClass } from './presentation.js';

const frontendDir = dirname(fileURLToPath(import.meta.url));

function read(rel: string): string {
  return readFileSync(join(frontendDir, rel), 'utf8');
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

const STYLESHEETS: Record<string, string> = {
  'styles.css': read('styles.css'),
  'critical.css': read('critical.css'),
  ...(existsSync(join(frontendDir, 'styles', 'tokens.css'))
    ? { 'styles/tokens.css': read('styles/tokens.css') }
    : {}),
  ...(existsSync(join(frontendDir, 'styles', 'primitives.css'))
    ? { 'styles/primitives.css': read('styles/primitives.css') }
    : {}),
  ...Object.fromEntries(
    readdirSync(join(frontendDir, 'components'))
      .filter((name) => name.endsWith('.css'))
      .map((name) => [`components/${name}`, read(`components/${name}`)]),
  ),
};

/** Collect `prop: value` declarations as `file:line value` strings. */
function declarations(prop: string): Array<{ where: string; value: string }> {
  const out: Array<{ where: string; value: string }> = [];
  const re = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;}]+)`, 'g');
  for (const [file, raw] of Object.entries(STYLESHEETS)) {
    const css = stripComments(raw);
    for (const match of css.matchAll(re)) {
      const line = css.slice(0, match.index).split('\n').length;
      out.push({ where: `${file}:${line}`, value: match[1].replace(/!important/, '').trim() });
    }
  }
  return out;
}

/**
 * Declarations per selector, in source order, from innermost `selector { body }`
 * blocks (a selector list is split so each selector gets the shared body).
 * `lookup` returns the LAST declared value of a property, which is what the
 * cascade applies for equal specificity — a later override must not hide
 * behind an earlier matching rule.
 */
function rules(css: string): { lookup: (selector: string, prop: string) => string | undefined } {
  const map = new Map<string, Array<[string, string]>>();
  for (const match of stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const decls = [...match[2].matchAll(/([\w-]+)\s*:\s*([^;]+)/g)].map(
      (d) => [d[1], d[2].replace(/!important/, '').trim()] as [string, string],
    );
    for (const selector of match[1].split(',')) {
      const key = selector.trim().replace(/\s+/g, ' ');
      map.set(key, [...(map.get(key) ?? []), ...decls]);
    }
  }
  return {
    lookup: (selector, prop) => map.get(selector)?.filter(([p]) => p === prop).at(-1)?.[1],
  };
}

function rootTokens(css: string): Record<string, string> {
  const body = stripComments(css).match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
  return Object.fromEntries(
    [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
  );
}

type Rgb = [number, number, number];

function parseColor(value: string, tokens: Record<string, string>): Rgb {
  const v = value.trim();
  const ref = v.match(/^var\((--[\w-]+)\)$/);
  if (ref) return parseColor(tokens[ref[1]], tokens);
  const hex = v.match(/^#([0-9a-f]{6})$/i);
  if (!hex) throw new Error(`unsupported colour ${value}`);
  return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)) as Rgb;
}

function luminance([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function mix(top: Rgb, alpha: number, under: Rgb): Rgb {
  return top.map((c, i) => Math.round(c * alpha + under[i] * (1 - alpha))) as Rgb;
}

/** Every colour a declaration block can render: hex, rgb(a), var() with fallbacks. */
function colorsIn(block: string, tokens: Record<string, string>, depth = 0): Rgb[] {
  const found: Rgb[] = [];
  for (const m of block.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const hex = m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1];
    found.push([0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb);
  }
  for (const m of block.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/gi)) {
    found.push([Number(m[1]), Number(m[2]), Number(m[3])]);
  }
  if (depth < 4) {
    for (const m of block.matchAll(/var\((--[\w-]+)/g)) {
      if (tokens[m[1]]) found.push(...colorsIn(tokens[m[1]], tokens, depth + 1));
    }
  }
  return found;
}

/** Clearly coloured (not a navy-grey surface) with a hue between cyan-blue and violet-blue (190-260 degrees). */
function isBlue([r, g, b]: Rgb): boolean {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  // The dark navy surfaces (#1b1f2e and kin) are bluish but nearly grey.
  if (chroma < 60 || chroma / max < 0.3) return false;
  let hue: number;
  if (max === r) hue = ((g - b) / chroma) % 6;
  else if (max === g) hue = (b - r) / chroma + 2;
  else hue = (r - g) / chroma + 4;
  hue = (hue * 60 + 360) % 360;
  return hue >= 190 && hue <= 260;
}

const TYPE_SCALE = new Set(['12px', '13px', '14px', '16px', '20px', '24px']);

function resolveVar(value: string, tokens: Record<string, string>): string {
  const trimmed = value.trim();
  const ref = trimmed.match(/^var\((--[\w-]+)\)$/);
  if (ref && tokens[ref[1]]) return resolveVar(tokens[ref[1]], tokens);
  return trimmed;
}

const V2_TOKENS = STYLESHEETS['styles/tokens.css']
  ? rootTokens(STYLESHEETS['styles/tokens.css'])
  : {};

describe('type scale', () => {
  test('every stylesheet font-size is one of 12, 13, 14, 16, 20 or 24 px', () => {
    const offScale = declarations('font-size')
      .map(({ where, value }) => ({ where, value: resolveVar(value, V2_TOKENS) }))
      .filter(({ value }) => value !== 'inherit' && !TYPE_SCALE.has(value))
      .map(({ where, value }) => `${where} ${value}`);
    expect(offScale).toEqual([]);
  });

  test('font shorthands use the same scale', () => {
    const offScale = declarations('font')
      .filter(({ value }) => value !== 'inherit')
      .filter(({ value }) => {
        const size = value.match(/(\d+(?:\.\d+)?)(px|rem|em)\b/);
        return size !== null && !TYPE_SCALE.has(`${size[1]}${size[2]}`);
      })
      .map(({ where, value }) => `${where} ${value}`);
    expect(offScale).toEqual([]);
  });

  test('inline React fontSize styles in components use the scale', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name)) {
          const src = readFileSync(path, 'utf8');
          // OnboardingLayoutDiagram.tsx is checked too: it is drawn at 1:1,
          // so its SVG user units are CSS pixels (issue #3619).
          // Style objects (fontSize: 11 / '11px' / '0.8em') and JSX attributes (fontSize="11").
          for (const m of src.matchAll(/fontSize\s*[:=]\s*\{?\s*['"`]?(\d+(?:\.\d+)?)(px|r?em)?\b/g)) {
            if (!TYPE_SCALE.has(`${m[1]}${m[2] ?? 'px'}`)) offenders.push(`${path}: fontSize ${m[0]}`);
          }
        }
      }
    };
    walk(frontendDir);
    expect(offenders).toEqual([]);
  });
});

describe('browser default sizes', () => {
  // h5/h6 default to 0.83em/0.67em and <small> to "smaller": inside 12-13 px
  // text they render at 8-11 px unless pinned (markdown renders ##/### as h5/h6).
  for (const file of ['styles.css', 'critical.css']) {
    test(`${file} pins h5, h6 and small to the scale`, () => {
      const css = rules(STYLESHEETS[file]);
      expect(css.lookup('h5', 'font-size')).toBe('13px');
      expect(css.lookup('h6', 'font-size')).toBe('12px');
      expect(css.lookup('small', 'font-size')).toBe('12px');
    });
  }
});

describe('radii', () => {
  test('corners are 4 px, 8 px, or a full pill or circle', () => {
    const allowed = new Set(['0', '4px', '8px', '999px', '50%', 'inherit']);
    const offScale = declarations('border-radius')
      .filter(({ value }) => !value.split(/\s+/).every((part) => allowed.has(resolveVar(part, V2_TOKENS))))
      .map(({ where, value }) => `${where} ${value}`);
    expect(offScale).toEqual([]);
  });
});

describe('text contrast', () => {
  const styles = rootTokens(STYLESHEETS['styles.css']);

  test('critical.css and styles.css declare identical :root tokens', () => {
    expect(rootTokens(STYLESHEETS['critical.css'])).toEqual(styles);
  });

  test('every text colour token used in the stylesheets is defined', () => {
    // An undefined var() makes `color` inherit from the parent, which is how
    // 24 rules using --text-primary silently rendered muted text.
    const used = new Set(
      [...(STYLESHEETS['styles.css'] + STYLESHEETS['critical.css']).matchAll(/var\((--text-[\w-]+)\s*\)/g)].map((m) => m[1]),
    );
    expect([...used].filter((name) => !(name in styles))).toEqual([]);
  });

  test('text resolves to exactly three tiers', () => {
    const tiers = new Set(
      ['--text-bright', '--text', '--text-secondary', '--text-muted', '--text-primary'].map((name) =>
        parseColor(styles[name], styles).join(','),
      ),
    );
    expect(tiers.size).toBe(3);
  });

  const surfaces: Array<[string, (t: Record<string, string>) => Rgb]> = [
    ['--bg', (t) => parseColor(t['--bg'], t)],
    ['--bg-panel', (t) => parseColor(t['--bg-panel'], t)],
    ['--bg-card', (t) => parseColor(t['--bg-card'], t)],
    ['--bg-card-hover', (t) => parseColor(t['--bg-card-hover'], t)],
    ['--bg-input', (t) => parseColor(t['--bg-input'], t)],
    // Selected rows: --bg-card-selected is teal at 10% over a card or panel.
    ['selected card', (t) => mix(parseColor(t['--teal'], t), 0.1, parseColor(t['--bg-card'], t))],
    ['selected over panel', (t) => mix(parseColor(t['--teal'], t), 0.1, parseColor(t['--bg-panel'], t))],
  ];
  // Selected/active chips (filters, role chips, cost chips) tint teal at 18%,
  // over a panel, a card or a hovered row (issue #3619). Secondary text falls
  // under 4.5:1 on the darker two, so chip text must be one of CHIP_TEXT.
  const chipSurfaces: Array<[string, (t: Record<string, string>) => Rgb]> = [
    ['selected chip', (t) => mix(parseColor(t['--teal'], t), 0.18, parseColor(t['--bg-panel'], t))],
    ['selected chip over card', (t) => mix(parseColor(t['--teal'], t), 0.18, parseColor(t['--bg-card'], t))],
    ['selected chip over hover', (t) => mix(parseColor(t['--teal'], t), 0.18, parseColor(t['--bg-card-hover'], t))],
  ];
  const CHIP_TEXT = ['--text-bright', '--text', '--text-primary'];

  test('every teal-tinted selected chip sets its own readable text colour', () => {
    // An inherited colour could be --text-secondary, which fails on a chip.
    const offenders: string[] = [];
    for (const file of ['styles.css', 'critical.css']) {
      for (const match of stripComments(STYLESHEETS[file]).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/background(-color)?\s*:\s*rgba\(\s*45,\s*212,\s*191,\s*0?\.18\s*\)/.test(match[2])) continue;
        const color = match[2].match(/(?<![\w-])color\s*:\s*var\((--[\w-]+)\)\s*(;|$)/)?.[1];
        if (!color || !CHIP_TEXT.includes(color)) {
          offenders.push(`${file} ${match[1].trim().replace(/\s+/g, ' ')} color ${color ?? '(inherited)'}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('text is never dimmed with partial opacity at rest', () => {
    // Opacity multiplies contrast down (--text-muted at 0.7 fell to 3.6:1),
    // and it applies to inherited colour too, so any partial opacity on a
    // text-bearing rule is suspect. Allowed: inactive states (disabled,
    // hover, stale, paused, locked, …), decorative separators, and the
    // icon-only elements listed below (glyph, emoji or aria-labelled icon
    // button; checked against their markup), which carry no running text.
    const inactive = /disabled|:hover|-sep\b|inactive|locked|is-revoked|is-expired|stale|muted|paused|blacklisted|drag-active|pending-deletion|snoozed/;
    const iconOnly = new Set([
      '.copy-explanation.btn-icon',
      '.task-id-copy-icon',
      '.btn-reply',
      '.playbook-pin-btn',
      '.btn-speak-finding-ring',
      '.btn-sound-toggle',
      '.btn-trophy',
      '.hook-inventory-lock',
    ]);
    const offenders: string[] = [];
    for (const file of ['styles.css', 'critical.css']) {
      const css = stripComments(STYLESHEETS[file]).replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
      for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = match[1].trim().replace(/\s+/g, ' ');
        const opacity = match[2].match(/(?<![\w-])opacity\s*:\s*(0?\.\d+)/);
        if (!opacity || Number(opacity[1]) === 0) continue;
        if (inactive.test(selector) || iconOnly.has(selector)) continue;
        offenders.push(`${file} ${selector} opacity ${opacity[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // State-coloured text (a red stalled count, an amber or teal pill) sits on
  // the plain surfaces or on a 10% tint of its own colour (issue #3619).
  for (const role of ['--state-need', '--state-done', '--state-bad', '--state-work']) {
    test(`${role} text reaches 4.5:1 on every surface and on its own 10% tint`, () => {
      const fg = parseColor(styles[role], styles);
      const failures = (['--bg', '--bg-panel', '--bg-card', '--bg-card-hover'] as const)
        .flatMap((name) => {
          const plain = parseColor(styles[name], styles);
          return [
            [name, contrast(fg, plain)] as const,
            [`${name} + 10% tint`, contrast(fg, mix(fg, 0.1, plain))] as const,
          ];
        })
        .filter(([, ratio]) => ratio < 4.5)
        .map(([name, ratio]) => `${name} ${ratio.toFixed(2)}:1`);
      expect(failures).toEqual([]);
    });
  }

  for (const tier of ['--text-bright', '--text', '--text-secondary', '--text-muted', '--text-primary']) {
    test(`${tier} reaches 4.5:1 on every surface`, () => {
      const failures = [...surfaces, ...(CHIP_TEXT.includes(tier) ? chipSurfaces : [])]
        .map(([name, surface]) => [name, contrast(parseColor(styles[tier], styles), surface(styles))] as const)
        .filter(([, ratio]) => ratio < 4.5)
        .map(([name, ratio]) => `${name} ${ratio.toFixed(2)}:1`);
      expect(failures).toEqual([]);
    });
  }
});

/**
 * State roles from the spike's shared rules table. Each state marker maps to
 * exactly one role colour, and each role has one shape on its marker.
 */
const ROLE_COLOR = {
  need: 'var(--state-need)',
  done: 'var(--state-done)',
  bad: 'var(--state-bad)',
  work: 'var(--state-work)',
  neutral: 'var(--state-neutral)',
} as const;
type Role = keyof typeof ROLE_COLOR;

/** Every finding wants the operator: completed turns are "done" (green), other waits are "need" (amber), failures are "bad" (red). */
const FINDING_KIND_ROLE: Record<FindingKindClass, Role> = {
  permission: 'need',
  input: 'need',
  'turn-complete': 'done',
  stuck: 'bad',
  error: 'bad',
};

const TURN_STATE_ROLE: Record<string, Role> = {
  waiting: 'need',
  blocked: 'need',
  running: 'work',
  complete: 'neutral',
};

/** `StuckReasonBadge` reasons shown on healthy rows (every contract value). */
const STUCK_REASON_ROLE: Record<TaskStuckReason, Role> = {
  awaiting_completion_ack: 'need',
  provider_paused: 'need',
  waiting_on_input: 'need',
  permission_blocked: 'need',
  hung_suspect: 'bad',
};

describe('state colours: five roles, one shape each', () => {
  test('selection is teal everywhere, including the project sidebar', () => {
    for (const file of ['styles.css', 'critical.css']) {
      expect(rules(STYLESHEETS[file]).lookup('.project-icon.selected', 'border-color'), file).toBe('var(--state-work)');
    }
  });

  test('no selected, active or pressed state is drawn in blue', () => {
    // Hue-based (issue #3619), so a new blue literal cannot slip past a list
    // of known values. `var(--accent, …)` counts as its fallback, because
    // --accent is not defined.
    const tokens = rootTokens(STYLESHEETS['styles.css']);
    const offenders: string[] = [];
    for (const file of ['styles.css', 'critical.css']) {
      for (const match of stripComments(STYLESHEETS[file]).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = match[1].trim().replace(/\s+/g, ' ');
        // `.selected`, `.active`, BEM `--active` / `-active` modifiers, aria state.
        if (!/[-.](selected|active)\b|\[aria-(pressed|selected)="true"\]/.test(selector)) continue;
        const blue = colorsIn(match[2], tokens).find(isBlue);
        if (blue) offenders.push(`${file} ${selector} rgb(${blue.join(',')})`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('the blue detector catches blues and spares teal, cyan-free greens and greys', () => {
    const tokens = rootTokens(STYLESHEETS['styles.css']);
    for (const value of ['var(--blue)', 'var(--accent, #4a8eff)', '#61dafb', 'rgba(64, 128, 255, 0.2)', '#00f', '#3b82f6']) {
      expect(colorsIn(`color: ${value};`, tokens).some(isBlue), value).toBe(true);
    }
    for (const value of ['var(--teal)', 'var(--state-work)', 'var(--green)', 'var(--text-secondary)', 'rgba(45, 212, 191, 0.18)']) {
      expect(colorsIn(`color: ${value};`, tokens).some(isBlue), value).toBe(false);
    }
  });

  test('a pending (queued) task is neutral everywhere, not amber', () => {
    expect(css.lookup('.detail-badge.pending', 'color')).toBe(ROLE_COLOR.neutral);
    expect(shapeOf('.detail-badge.pending::before')).toBe('neutral');
    expect(css.lookup('.pending-label', 'color')).toBe(ROLE_COLOR.neutral);
    expect(css.lookup('.pending-row', 'border-left')).toBe(`3px dashed ${ROLE_COLOR.neutral}`);
  });

  test('every rail row draws its selection in teal', () => {
    for (const row of ['.finding-card', '.healthy-row', '.pending-row', '.snoozed-row', '.completed-row']) {
      expect(css.lookup(`${row}.selected`, 'box-shadow'), row).toMatch(/^inset 4px 0 0 var\(--(teal|state-work)\)$/);
    }
  });

  const css = rules(STYLESHEETS['styles.css']);
  const tokens = rootTokens(STYLESHEETS['styles.css']);

  /** Which shape a `::before` marker draws (last declaration wins), or null if none/ambiguous. */
  function shapeOf(selector: string): Role | null {
    const get = (prop: string) => css.lookup(selector, prop);
    const matches: Role[] = [];
    const filled = get('background') === 'currentColor';
    if (get('border-radius') === '50%' && filled) matches.push('need'); // dot
    if (
      get('background') === 'transparent'
      && get('border-right') === '2px solid currentColor'
      && get('border-bottom') === '2px solid currentColor'
      && get('transform')?.startsWith('rotate(45deg)')
    ) matches.push('done'); // checkmark
    if (get('transform')?.startsWith('rotate(45deg)') && filled) matches.push('bad'); // diamond
    if (get('background') === 'transparent' && get('border') === '2px solid currentColor') matches.push('work'); // ring
    if (get('height') === '2px' && filled) matches.push('neutral'); // dash
    return matches.length === 1 ? matches[0] : null;
  }

  test('role tokens resolve to amber, green, red, teal and the neutral text tier', () => {
    expect(tokens['--state-need']).toBe('var(--amber)');
    expect(tokens['--state-done']).toBe('var(--green)');
    expect(tokens['--state-bad']).toBe('var(--red)');
    expect(tokens['--state-work']).toBe('var(--teal)');
    expect(tokens['--state-neutral']).toBe('var(--text-secondary)');
  });

  test('critical.css keeps turn-complete green and input/permission amber', () => {
    const critical = rules(STYLESHEETS['critical.css']);
    for (const selector of ['.finding-severity.turn-complete', '.detail-badge.turn-complete']) {
      expect(critical.lookup(selector, 'color'), selector).toBe(ROLE_COLOR.done);
      expect(critical.lookup(selector, 'background'), selector).toBe('rgba(52,211,153,0.12)');
    }
    for (const selector of ['.finding-severity.input', '.finding-severity.permission', '.detail-badge.input', '.detail-badge.permission']) {
      expect(critical.lookup(selector, 'color'), selector).toBe(ROLE_COLOR.need);
      expect(critical.lookup(selector, 'background'), selector).toBe('rgba(251,191,36,0.12)');
    }
  });

  test('overview waiting kind, turn-complete chip backgrounds and decision card distinguish turn-complete in green', () => {
    expect(css.lookup('.finding-severity.turn-complete', 'background')).toBe('rgba(52,211,153,0.12)');
    expect(css.lookup('.detail-badge.turn-complete', 'background')).toBe('rgba(52,211,153,0.12)');
    expect(css.lookup('.overview-waiting-kind--done', 'color')).toBe(ROLE_COLOR.done);
    expect(css.lookup('.decision-card--done', 'border-color')).toBe('color-mix(in srgb, var(--state-done) 35%, transparent)');
    expect(css.lookup('.decision-card--done', 'background')).toBe('color-mix(in srgb, var(--state-done) 6%, transparent)');
    expect(css.lookup('.decision-card--done .decision-card-head', 'color')).toBe(ROLE_COLOR.done);
    expect(shapeOf('.decision-card--done .decision-card-mark')).toBe('done');
  });

  test('the kind table covers exactly the anomaly types (no fallback needed)', () => {
    expect(Object.keys(FINDING_KIND_CLASS).sort()).toEqual([...ANOMALY_TYPES].sort());
  });

  test('the styled finding kinds are exactly the kinds the frontend emits', () => {
    const emitted = new Set(
      ANOMALY_TYPES.flatMap((type) => [findingKindClass(type, 'running'), findingKindClass(type, 'completed_turn')]),
    );
    expect([...emitted].sort()).toEqual(Object.keys(FINDING_KIND_ROLE).sort());
  });

  for (const [kind, role] of Object.entries(FINDING_KIND_ROLE)) {
    test(`finding kind "${kind}" is ${role}: card edge, label, detail badge and their shape`, () => {
      expect(css.lookup(`.finding-card.${kind}`, 'border-left-color')).toBe(ROLE_COLOR[role]);
      expect(css.lookup(`.finding-severity.${kind}`, 'color')).toBe(ROLE_COLOR[role]);
      expect(css.lookup(`.detail-badge.${kind}`, 'color')).toBe(ROLE_COLOR[role]);
      expect(css.lookup(`.finding-group.${kind}`, 'border-left-color')).toBe(ROLE_COLOR[role]);
      expect(shapeOf(`.finding-severity.${kind}::before`)).toBe(role);
      expect(shapeOf(`.detail-badge.${kind}::before`)).toBe(role);
    });
  }

  for (const [state, role] of Object.entries(TURN_STATE_ROLE)) {
    test(`turn state "${state}" is ${role} with its shape`, () => {
      expect(css.lookup(`.finding-turn-state.turn-state--${state}`, 'color')).toBe(ROLE_COLOR[role]);
      expect(shapeOf(`.finding-turn-state.turn-state--${state}::before`)).toBe(role);
    });
  }

  test('every stuck reason in the contract has a role', () => {
    expect(Object.keys(STUCK_REASON_ROLE).sort()).toEqual([...TASK_STUCK_REASONS].sort());
  });

  for (const [reason, role] of Object.entries(STUCK_REASON_ROLE)) {
    test(`stuck reason "${reason}" is ${role} with its shape`, () => {
      expect(css.lookup(`.stuck-reason-badge--${reason}`, 'color')).toBe(ROLE_COLOR[role]);
      expect(shapeOf(`.stuck-reason-badge--${reason}::before`)).toBe(role);
    });
  }

  test('project-drawer task status dots use the role colours and shapes', () => {
    expect(css.lookup('.task-status-dot.inProgress', 'border')).toBe(`2px solid ${ROLE_COLOR.work}`);
    expect(css.lookup('.task-status-dot.terminated', 'background')).toBe(ROLE_COLOR.bad);
    expect(css.lookup('.task-status-dot.terminated', 'transform')).toMatch(/^rotate\(45deg\)/);
    for (const status of ['completed', 'cancelled', 'pending', 'open']) {
      expect(css.lookup(`.task-status-dot.${status}`, 'background'), status).toBe(ROLE_COLOR.neutral);
      expect(css.lookup(`.task-status-dot.${status}`, 'height'), status).toBe('2px');
    }
  });

  test('dependency-rail dots use the state roles and shapes of the task status dot (#3617)', () => {
    expect(css.lookup('.dep-rail-dot.run', 'border')).toBe(`2px solid ${ROLE_COLOR.work}`);
    expect(css.lookup('.dep-rail-dot.run', 'background')).toBe('transparent');
    expect(css.lookup('.dep-rail-dot.failed', 'background')).toBe(ROLE_COLOR.bad);
    expect(css.lookup('.dep-rail-dot.failed', 'transform')).toMatch(/^rotate\(45deg\)/);
    for (const status of ['done', 'wait']) {
      expect(css.lookup(`.dep-rail-dot.${status}`, 'background'), status).toBe(ROLE_COLOR.neutral);
      expect(css.lookup(`.dep-rail-dot.${status}`, 'height'), status).toBe('2px');
    }
  });

  test('running and active markers are teal, not green', () => {
    expect(css.lookup('.project-icon-dot.active', 'background')).toBe(ROLE_COLOR.work);
    expect(css.lookup('.agent-provider-mark--running::after', 'border-top-color')).toBe(ROLE_COLOR.work);
    expect(rules(STYLESHEETS['critical.css']).lookup('.project-icon-dot.active', 'background')).toBe(ROLE_COLOR.work);
  });
});

describe('quiet chrome (issue #3561 slice 2)', () => {
  const styles = rules(STYLESHEETS['styles.css']);
  const redish = /var\(--(red|state-bad)\)|#f87171|rgba\(\s*248\s*,\s*113\s*,\s*113/i;

  test('the full-width bypass banner and the always-visible red Abort button are gone', () => {
    const css = stripComments(STYLESHEETS['styles.css']);
    expect(css).not.toMatch(/\.permission-bypass-banner\b/);
    expect(css).not.toMatch(/\.btn-abort-active\b/);
    expect(css).not.toMatch(/\.version-badge\b/);
  });

  test.each([
    ['.mode-chip'],
    ['.detail-badge.permission-bypassed'],
    ['.system-indicator'],
    ['.rail-actions-trigger'],
  ])('%s is drawn without red at rest', (selector) => {
    for (const prop of ['color', 'background', 'background-color', 'border', 'border-color']) {
      const value = styles.lookup(selector, prop) ?? '';
      expect(value, `${selector} ${prop}`).not.toMatch(redish);
    }
    // The selector must exist, or the assertion above proves nothing.
    expect(styles.lookup(selector, 'color')).toBeDefined();
  });

  test('the System panel stays on screen on a phone and shows the CPU/RAM detail inline', () => {
    // Right-anchored at 320 px wide, the panel ran off the left edge at 375 px.
    // On a full top bar it opens rightward from the indicator; right-anchored,
    // it ran off the left edge between 769 and ~1060 px.
    expect(styles.lookup('.system-popover', 'left')).toBe('0');
    expect(styles.lookup('.system-popover', 'right')).toBeUndefined();
    expect(styles.lookup('.topbar.compact .system-indicator-wrap', 'position')).toBe('static');
    expect(styles.lookup('.topbar.compact .system-popover', 'left')).toBe('16px');
    expect(styles.lookup('.topbar.compact .system-popover', 'right')).toBe('16px');
    expect(styles.lookup('.topbar.compact .system-popover', 'min-width')).toBe('0');
    // The resource detail opened upward from the old bottom bar; inside the
    // scrolling panel it would be clipped above the panel's top edge.
    expect(styles.lookup('.system-popover .resource-status-popover', 'position')).toBe('static');
  });

  test('the System attention dot uses the "waiting on you" role, not red', () => {
    expect(styles.lookup('.system-attention-dot', 'background')).toBe('var(--state-need)');
  });
});

describe('labelled navigation first paint (#3617)', () => {
  // critical.css loads before styles.css. Its 1280 px block must set up the
  // labelled navigation's geometry, with the values styles.css uses, so the
  // first frame is not a wide column of centred icons.
  const critical = stripComments(STYLESHEETS['critical.css']);
  const start = critical.indexOf('{', critical.indexOf('@media (min-width: 1280px)')) + 1;
  let end = start;
  for (let depth = 1; depth > 0; end++) {
    if (critical[end] === '{') depth++;
    if (critical[end] === '}') depth--;
  }
  const block = critical.slice(start, end - 1);
  const firstPaint = [...block.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const styles = rules(STYLESHEETS['styles.css']);

  test('names, rows and queues are laid out from the first paint', () => {
    const css = rules(block);
    expect(css.lookup('.project-sidebar.labelled', 'align-items')).toBe('stretch');
    expect(css.lookup('.project-sidebar.labelled .project-icon', 'justify-content')).toBe('flex-start');
    expect(css.lookup('.project-sidebar.labelled .project-nav-name', 'display')).toBe('block');
    expect(css.lookup('.project-sidebar.labelled .project-nav-queues', 'display')).toBe('flex');
    expect(css.lookup('.project-sidebar.labelled .project-icon-letter', 'display')).toBe('none');
    expect(css.lookup('.project-sidebar.labelled .project-nav-idle', 'display')).toBe('none');
  });

  test('every first-paint value matches styles.css', () => {
    expect(firstPaint.length).toBeGreaterThan(5);
    const css = rules(block);
    for (const [, selectors, body] of firstPaint) {
      for (const [, prop] of body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) {
        for (const selector of selectors.split(',').map((s) => s.trim().replace(/\s+/g, ' '))) {
          // styles.css draws the width from --nav-width-used (it also covers the
          // coordinator pane); critical.css reads --nav-width directly.
          if (selector === '.project-sidebar.labelled' && /width$/.test(prop)) continue;
          expect(styles.lookup(selector, prop), `${selector} ${prop}`).toBe(css.lookup(selector, prop));
        }
      }
    }
  });
});

describe('stacking scale (#4361)', () => {
  const css = stripComments(STYLESHEETS['styles.css']);
  const tokens = Object.fromEntries(
    [...css.matchAll(/(--z-[\w-]+)\s*:\s*(\d+)\s*;/g)].map((m) => [m[1], Number(m[2])]),
  );
  const z = (name: string): number => {
    expect(tokens[name], name).toBeDefined();
    return tokens[name];
  };

  test('global layers use --z-* tokens; only local stacking (0..5, auto) stays a literal', () => {
    // Anything above 5 is a cross-component layer and must come from the scale.
    const literals = declarations('z-index').filter(
      (d) => d.where.startsWith('styles.css') && /^-?\d+$/.test(d.value) && Number(d.value) > 5,
    );
    expect(literals).toEqual([]);
  });

  test('every z-index var() reference resolves to a defined token', () => {
    for (const d of declarations('z-index').filter((x) => x.where.startsWith('styles.css'))) {
      for (const m of d.value.matchAll(/var\((--z-[\w-]+)\)/g)) expect(tokens[m[1]], `${d.where} ${m[1]}`).toBeDefined();
    }
  });

  test('dock and bubbles < menus < modals < toasts < tooltips', () => {
    expect(z('--z-dock')).toBeLessThan(z('--z-bubble'));
    expect(z('--z-bubble-raised')).toBeLessThan(z('--z-modal'));
    expect(z('--z-menu')).toBeLessThan(z('--z-modal'));
    for (const modal of ['--z-modal', '--z-modal-raised', '--z-hint', '--z-fullscreen', '--z-fullscreen-raised']) {
      expect(z(modal), modal).toBeLessThan(z('--z-toast'));
      // The palette opens over any dialog (⌘K), so it must never hide under one.
      expect(z(modal), modal).toBeLessThan(z('--z-command-palette'));
    }
    expect(z('--z-command-palette')).toBeLessThan(z('--z-banner'));
    expect(z('--z-banner')).toBeLessThan(z('--z-banner-dialog'));
    expect(z('--z-banner-dialog')).toBeLessThan(z('--z-toast'));
    expect(z('--z-toast')).toBeLessThan(z('--z-tooltip'));
  });

  test('toasts, undo toasts and achievement toasts all sit on --z-toast', () => {
    const r = rules(css);
    expect(r.lookup('.toasts', 'z-index')).toBe('var(--z-toast)');
    expect(r.lookup('.achievement-toasts', 'z-index')).toBe('var(--z-toast)');
    expect(r.lookup('.destructive-undo-toasts', 'z-index')).toBeUndefined(); // shares .toasts in markup
    expect(r.lookup('.dialog-overlay', 'z-index')).toBe('var(--z-modal)');
    expect(r.lookup('.avatar-bubble', 'z-index')).toBe('var(--z-bubble)');
    expect(r.lookup('.avatar-dock', 'z-index')).toBe('var(--z-dock)');
  });

  test('the dead .clear-completed-confirm rules are gone', () => {
    expect(css).not.toMatch(/\.clear-completed-confirm|\.btn-clear-completed-(confirm|cancel)/);
  });
});

describe('cascade layers and v2 foundation (I-08)', () => {
  const LAYER_HEADER = '@layer reset, legacy, tokens, primitives, layouts, features;';

  test('critical.css and styles.css declare the strangler-fig @layer order', () => {
    expect(STYLESHEETS['critical.css']).toContain(LAYER_HEADER);
    expect(STYLESHEETS['styles.css']).toContain(LAYER_HEADER);
    expect(stripComments(STYLESHEETS['styles.css'])).toMatch(/@layer\s+legacy\s*\{/);
  });

  test('tokens.css defines the 7 canonical semantic z-index layers monotonically', () => {
    const tokensCss = stripComments(STYLESHEETS['styles/tokens.css']);
    const zTokens = Object.fromEntries(
      [...tokensCss.matchAll(/(--z-(?:base|sticky|popover|drawer|palette|modal|toast))\s*:\s*(\d+)\s*;/g)]
        .map((m) => [m[1], Number(m[2])]),
    );
    expect(zTokens).toEqual({
      '--z-base': 100,
      '--z-sticky': 200,
      '--z-popover': 300,
      '--z-drawer': 400,
      '--z-palette': 500,
      '--z-modal': 600,
      '--z-toast': 700,
    });
  });

  test('skip-link focus style meets >= 7:1 contrast in critical, styles, and primitives', () => {
    const tokens = {
      ...rootTokens(STYLESHEETS['styles.css']),
      ...rootTokens(STYLESHEETS['styles/tokens.css']),
    };
    for (const file of ['critical.css', 'styles.css', 'styles/primitives.css']) {
      const sheet = rules(STYLESHEETS[file]);
      const fg = sheet.lookup('.skip-link:focus-visible', 'color');
      const bg = sheet.lookup('.skip-link:focus-visible', 'background');
      expect(fg, `${file} skip-link fg`).toBeDefined();
      expect(bg, `${file} skip-link bg`).toBeDefined();
      expect(contrast(parseColor(fg!, tokens), parseColor(bg!, tokens)), file).toBeGreaterThanOrEqual(7);
    }
  });
});
