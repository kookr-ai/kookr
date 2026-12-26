import { describe, expect, test } from 'vitest';
import { cliAuthHeaders } from './auth-headers.js';

describe('cliAuthHeaders (#4520)', () => {
  test('returns empty headers when neither token is set', () => {
    expect(cliAuthHeaders({})).toEqual({});
    expect(cliAuthHeaders({ KOOKR_SUPERVISOR_TOKEN: '  ', KOOKR_API_TOKEN: '' })).toEqual({});
  });

  test('sends Authorization bearer when only supervisor token is set', () => {
    expect(cliAuthHeaders({ KOOKR_SUPERVISOR_TOKEN: 'sup-tok' })).toEqual({
      Authorization: 'Bearer sup-tok',
    });
  });

  test('sends Authorization bearer when only API token is set', () => {
    expect(cliAuthHeaders({ KOOKR_API_TOKEN: 'api-tok' })).toEqual({
      Authorization: 'Bearer api-tok',
    });
  });

  test('sends both Authorization (supervisor) and X-Kookr-Api-Token when both are set', () => {
    expect(cliAuthHeaders({ KOOKR_SUPERVISOR_TOKEN: ' sup-tok ', KOOKR_API_TOKEN: ' api-tok ' })).toEqual({
      Authorization: 'Bearer sup-tok',
      'X-Kookr-Api-Token': 'api-tok',
    });
  });
});
