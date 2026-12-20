import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  checkDefaultOn,
  DEFAULT_ON_DOC_FILE,
  formatDefaultOnIssues,
  GRANDFATHERED_DEFAULT_OFF,
  hasOffDefault,
  isKillSwitch,
  parseEnvVarRows,
  type EnvVarRow,
} from './default-on-guard.js';

function row(name: string, defaultValue: string, accepted: string, effect = 'Does a thing.'): EnvVarRow {
  return { name, defaultValue, accepted, effect, line: 1 };
}

function doc(...rows: string[]): string {
  return ['# Vars', '', '| Variable | Default | Accepted values | Effect |', '| --- | --- | --- | --- |', ...rows].join('\n');
}

const NONE: ReadonlySet<string> = new Set();

describe('parseEnvVarRows', () => {
  it('reads four-column KOOKR_ rows, honours escaped pipes, and skips other tables', () => {
    const md = doc(
      '| `KOOKR_A` | `off` | `on` \\| `off` | Turns A on. |',
      '| `KOOKR_RISK=true` | Two-column risk row. |',
      '| `OTHER_VAR` | unset | x | y |',
    );
    expect(parseEnvVarRows(md)).toEqual([
      { name: 'KOOKR_A', defaultValue: '`off`', accepted: '`on` | `off`', effect: 'Turns A on.', line: 5 },
    ]);
  });
});

describe('hasOffDefault', () => {
  it.each([
    ['`off`', 'x'],
    ['disabled', 'x'],
    ['unset (off)', 'x'],
    ['unset (disabled)', 'x'],
    ['`0` (disabled)', 'number'],
    ['unset', '`1` to enable'],
    ['unset', '`1`/`true` to opt in'],
    ['unset', 'Exact string `true` enables'],
    ['unset', '`1` = on'],
    ['`0`', '`1` to enable'],
    ['`false`', '`true`'],
  ])('default %s with accepted %s is off', (def, accepted) => {
    expect(hasOffDefault(row('KOOKR_X', def, accepted))).toBe(true);
  });

  it('treats an unset *_ENABLED switch as off', () => {
    expect(hasOffDefault(row('KOOKR_X_ENABLED', 'unset', '`true`, `1`, or `yes`'))).toBe(true);
  });

  // Issue #3942: phrasings that used to pass unflagged.
  it.each([
    ['unset', '`1`'],
    ['`0`', '`true`'],
    ['unset', '`1` / `true` / `yes` / `on`'],
    ['unset', '`true`, `1`, or `yes`'],
    ['not set', '`1` to enable'],
    ['Not set (off)', 'x'],
    ['**unset**', '`1`'],
  ])('default %s with only truthy accepted values %s is off', (def, accepted) => {
    expect(hasOffDefault(row('KOOKR_X', def, accepted))).toBe(true);
  });

  it.each(['unset', 'not set'])('treats a KOOKR_ENABLE_* switch with default %s as off', (def) => {
    expect(hasOffDefault(row('KOOKR_ENABLE_THING', def, 'Any non-empty value'))).toBe(true);
  });

  it.each([
    ['unset', '`on` / `off`'],
    ['unset', '`true` / `false`'],
    ['not set', '`yes` / `no`'],
    ['`0`', '`1` / `0`'],
    ['unset', '`1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off`'],
    ['unset', 'Boolean'],
    ['unset', '`true` / `false`.'],
    ['unset (set `true` to turn on)', '`true` / `false`'],
    ['unset (enable with `true`)', '`true` / `false`'],
    ['unset (off; set `true` to turn on)', '`true` / `false`'],
    ['unset (`true` to enable)', '`true` / `false`'],
    ['unset (enabled by setting `true`)', '`true` / `false`'],
    ['unset (on request)', '`on` / `off`'],
    ['unset (on first run only)', '`on` / `off`'],
  ])('default %s with boolean switch accepted values %s is off', (def, accepted) => {
    expect(hasOffDefault(row('KOOKR_X', def, accepted))).toBe(true);
  });

  it('keeps an opt-in switch whose unset default mentions turning it on as off', () => {
    expect(
      hasOffDefault(row('KOOKR_X', 'unset (set `true` to turn on)', '`true` / `false`', 'Opt-in. Turns the thing on.')),
    ).toBe(true);
    expect(
      hasOffDefault(row('KOOKR_X', 'unset (enable with `true`)', '`true` / `false`', 'Opt-in. Turns the thing on.')),
    ).toBe(true);
  });

  it.each(['unset', 'not set', '`0`'])(
    'treats a default %s as off when accepted values are boolean or presence-flag and Effect starts with Opt-in',
    (def) => {
      expect(hasOffDefault(row('KOOKR_X', def, '`on` / `off`', 'Opt-in. Turns the thing on.'))).toBe(true);
      expect(hasOffDefault(row('KOOKR_X', def, '`true` / `false` (case-insensitive)', 'Opt-in. Turns the thing on.'))).toBe(true);
      expect(hasOffDefault(row('KOOKR_X', def, 'Set to `1`', 'Opt-in. Turns the thing on.'))).toBe(true);
      expect(
        hasOffDefault(row('KOOKR_X', def, '`1` / `true` / `yes` / `on`; anything else is off', 'Opt-in. Turns the thing on.')),
      ).toBe(true);
      expect(hasOffDefault(row('KOOKR_X', def, 'Any non-empty value', 'Opt-in. Turns the thing on.'))).toBe(true);
    },
  );

  // Non-switch value-carrying rows (lists, caps, enums) must not be flagged as
  // off-by-default switches even when Default is unset and Effect starts with
  // "Opt-in" (regression for PR #4255 / KOOKR_LUCY_OPERATOR_PROVIDERS).
  it.each([
    [
      'KOOKR_LUCY_OPERATOR_PROVIDERS',
      'unset',
      'Comma-separated OpenRouter provider tags, or `any` (`auto` means the same)',
      'Opt-in override. Unset, `any` or `auto` sends no `provider` field.',
    ],
    [
      'KOOKR_LUCY_OPERATOR_PROVIDERS',
      'unset (no provider pinned)',
      'Comma-separated OpenRouter provider tags, or `any` (`auto` means the same)',
      'Opt-in override. Unset, `any` or `auto` sends no `provider` field.',
    ],
    ['KOOKR_X_PROVIDERS', 'unset', 'Comma-separated provider tags to enable', 'Opt-in override.'],
    ['KOOKR_X_MAX_COUNT', 'unset', 'Non-negative integer', 'Opt-in cap for archives.'],
    ['KOOKR_X_MODE', 'unset', '`auto` / `fast` / `off`', 'Opt-in mode override.'],
  ])('does not treat non-switch row %s (%s) as an off switch', (name, def, accepted, effect) => {
    expect(hasOffDefault(row(name, def, accepted, effect))).toBe(false);
  });

  it('does not read a later mention of opt-in, or one with a real default, as off', () => {
    expect(hasOffDefault(row('KOOKR_X', 'unset', 'Any non-empty value', 'Now redundant; existing opt-in configs keep working.'))).toBe(false);
    expect(hasOffDefault(row('KOOKR_X', '`86400000`', 'Positive integer ms', 'Opt-in ceiling for links.'))).toBe(false);
  });

  // The guard reaches switches only: a row that carries a value (credential,
  // URL, ID, number) is configuration, even when its Effect says "Enables".
  it.each([
    ['KOOKR_OPENROUTER_API_KEY', 'OpenRouter API key', 'Enables the OpenRouter provider.'],
    ['KOOKR_WEBHOOK_URL', 'Public HTTP or HTTPS URL', 'Enables outbound notifications.'],
    ['KOOKR_SIGNAL_CHAT_ID', 'Numeric Telegram chat ID', 'Enables Telegram delivery.'],
  ])('does not read the value-carrying row %s as an off switch', (name, accepted, effect) => {
    expect(hasOffDefault(row(name, 'unset', accepted, effect))).toBe(false);
  });

  it.each([
    ['on (interactive loopback)', '`0` to disable'],
    ['on for port 4800, off otherwise', '`1` to enable'],
    ['`1` (on when unset)', '`0` disables'],
    ['`4800`', 'Integer port'],
    ['unset', 'Secret string'],
    ['unset', '`true` to assert'],
    ['`0`', 'Non-negative integer cents'],
    ['`0`', '`0` disables, a positive number sets the limit'],
    ['unset', '`1` or a path'],
    ['unset', '`0`'],
    ['unset', '`0` / `false` / `off` / `no`'],
    ['unset (on)', '`on` / `off`'],
    ['unset (on by default)', '`on` / `off`'],
    ['unset (treated as on)', '`on` / `off`'],
    ['unset (defaults to on)', '`on` / `off`'],
    ['unset', '`0.1` to enable'],
    ['`1`', '`1` / `true`'],
    ['`0.5`', '`1`'],
    ['`00`', '`1` to enable'],
  ])('default %s with accepted %s is not off', (def, accepted) => {
    expect(hasOffDefault(row('KOOKR_X', def, accepted))).toBe(false);
  });
});

describe('isKillSwitch', () => {
  it.each(['KOOKR_NUDGE_DISABLED', 'KOOKR_AUTO_REFLECT_DISABLE', 'KOOKR_DISABLE_ORIGIN_GATE', 'KOOKR_X_DISABLE_LAUNCHES', 'KOOKR_X_DRY_RUN'])(
    '%s is a kill switch by name',
    (name) => {
      expect(isKillSwitch(row(name, 'unset', '`1` to enable'))).toBe(true);
    },
  );

  it('is a kill switch when the only accepted value turns something off', () => {
    expect(isKillSwitch(row('KOOKR_GROK_HALT', 'unset', '`true` to halt'))).toBe(true);
  });

  it('keeps a kill switch with a bare truthy accepted value out of the check', () => {
    const md = doc('| `KOOKR_THING_DISABLED` | unset | `1` | Turns the thing off. |');
    expect(checkDefaultOn(md, NONE).issues).toEqual([]);
  });

  it('is not a kill switch when the value enables the feature', () => {
    expect(isKillSwitch(row('KOOKR_FEATURE', 'unset', '`1` to enable, `0` to disable'))).toBe(false);
  });
});

describe('checkDefaultOn', () => {
  it('fails a new off-by-default feature switch with no reason', () => {
    const md = doc('| `KOOKR_NEW_FEATURE` | unset (off) | `1` to enable | Turns the new feature on. |');
    const result = checkDefaultOn(md, NONE);
    expect(result.issues).toEqual([{ name: 'KOOKR_NEW_FEATURE', line: 5, defaultValue: 'unset (off)' }]);
    expect(formatDefaultOnIssues(result)).toContain('KOOKR_NEW_FEATURE (line 5');
  });

  it.each([
    'Off by default: deletes or migrates data in the task store.',
    'Off by default: spends money on a paid speech API.',
    'Off by default: sends data to a third party (Telegram).',
    'off by default: needs a credential or service the host may not have.',
  ])('passes an off-by-default switch whose Effect says why: %s', (reason) => {
    const md = doc(`| \`KOOKR_NEW_FEATURE\` | unset (off) | \`1\` to enable | Turns it on. ${reason} |`);
    expect(checkDefaultOn(md, NONE).issues).toEqual([]);
  });

  it('does not accept a reason outside the four cases', () => {
    const md = doc('| `KOOKR_NEW_FEATURE` | unset (off) | `1` to enable | Off by default: needs more evaluation. |');
    expect(checkDefaultOn(md, NONE).issues).toHaveLength(1);
  });

  it('does not accept the reason phrase in a cell other than Effect', () => {
    const md = doc('| `KOOKR_NEW_FEATURE` | unset (off; off by default: spends money) | `1` to enable | Turns it on. |');
    expect(checkDefaultOn(md, NONE).issues).toHaveLength(1);
  });

  it('passes a list-valued unset opt-in var while still rejecting a real off-by-default switch', () => {
    const md = doc(
      '| `KOOKR_LUCY_OPERATOR_PROVIDERS` | unset | Comma-separated OpenRouter provider tags, or `any` (`auto` means the same) | Opt-in override. Unset sends no `provider` field. |',
      '| `KOOKR_NEW_SWITCH` | unset | `on` / `off` | Opt-in switch for the new feature. |',
      '| `KOOKR_OTHER_SWITCH` | unset | `true` / `false` | Turns the other feature on. |',
    );
    const result = checkDefaultOn(md, NONE);
    expect(result.issues).toEqual([
      { name: 'KOOKR_NEW_SWITCH', line: 6, defaultValue: 'unset' },
      { name: 'KOOKR_OTHER_SWITCH', line: 7, defaultValue: 'unset' },
    ]);
  });

  it('passes a kill switch and a default-on switch', () => {
    const md = doc(
      '| `KOOKR_THING_DISABLED` | unset | `1` to disable | Turns the thing off. |',
      '| `KOOKR_THING` | on | `0` to disable | Kill switch for the thing. |',
    );
    expect(checkDefaultOn(md, NONE).issues).toEqual([]);
  });

  it('passes a grandfathered switch and reports grandfathered names that are no longer off as stale', () => {
    const md = doc(
      '| `KOOKR_OLD_FEATURE` | unset (off) | `1` to enable | Old feature. |',
      '| `KOOKR_FLIPPED` | on | `0` to disable | Flipped on. |',
    );
    const result = checkDefaultOn(md, new Set(['KOOKR_OLD_FEATURE', 'KOOKR_FLIPPED', 'KOOKR_REMOVED']));
    expect(result.issues).toEqual([]);
    expect(result.stale).toEqual(['KOOKR_FLIPPED', 'KOOKR_REMOVED']);
  });

  // Stale grandfathered names are deliberately not asserted here: flipping a
  // switch on (issue #3937) must not fail this test.
  it('passes on the real environment-variables document', () => {
    const md = readFileSync(join(process.cwd(), DEFAULT_ON_DOC_FILE), 'utf8');
    expect(parseEnvVarRows(md).length).toBeGreaterThan(100);
    expect(checkDefaultOn(md).issues).toEqual([]);
  });

  it('flags the real off-by-default rows once grandfathering is removed', () => {
    const md = readFileSync(join(process.cwd(), DEFAULT_ON_DOC_FILE), 'utf8');
    const flagged = checkDefaultOn(md, NONE).issues.map((issue) => issue.name);
    // Switches that stay off are recognised as off-by-default features.
    expect(flagged).toEqual(expect.arrayContaining(['KOOKR_OPENCODE_ENABLED', 'KOOKR_HERMES_FLEET', 'KOOKR_STT_CORPUS']));
    expect(flagged.every((name) => GRANDFATHERED_DEFAULT_OFF.has(name))).toBe(true);
    // The ones issue #3937 turned on no longer read as off by default.
    for (const name of ['KOOKR_LUCY_OPERATOR', 'KOOKR_LUCY_LAUNCH', 'KOOKR_POST_RESUME_REFILL', 'KOOKR_RESOURCE_WATCHDOG']) {
      expect(flagged).not.toContain(name);
    }
    // Rows only the wider check of issue #3942 recognises.
    expect(flagged).toEqual(
      expect.arrayContaining([
        'KOOKR_OPENCODE_ALLOW_ANY_VERSION',
        'KOOKR_WEBHOOK_ALLOW_PRIVATE',
        'KOOKR_HOSTED_RELAY_OPS_GATES_MET',
        'KOOKR_RELAY_ALLOW_INSECURE_BIND',
      ]),
    );
    // Value-carrying rows (credentials, tokens, URLs, numeric caps) are configuration, not switches.
    for (const name of [
      'KOOKR_OPENROUTER_API_KEY',
      'KOOKR_TELEGRAM_BOT_TOKEN',
      'KOOKR_WEBHOOK_URL',
      'KOOKR_REMOTE_COMMAND_AUDIT_MAX_ARCHIVE_COUNT',
      'KOOKR_REMOTE_COMMAND_AUDIT_MAX_ARCHIVE_AGE_DAYS',
    ]) {
      expect(flagged).not.toContain(name);
    }
  });
});
