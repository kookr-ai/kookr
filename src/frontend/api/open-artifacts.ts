import { fetchResult, getJson, type ApiResult } from './client.js';
import type {
  OpenArtifactsActionError,
  OpenArtifactsActionRequest,
  OpenArtifactsActionResult,
  OpenArtifactsStatus,
} from '../../shared/contracts/open-artifacts.js';

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

export const OPEN_ARTIFACTS_UPDATED_EVENT = 'kookr:open-artifacts-updated';

/** Notify listeners (e.g. the install banner) after the wizard refreshes status. */
export function emitOpenArtifactsUpdated(status: OpenArtifactsStatus): void {
  try {
    window.dispatchEvent(
      new CustomEvent<OpenArtifactsStatus>(OPEN_ARTIFACTS_UPDATED_EVENT, { detail: status }),
    );
  } catch {
    // Non-browser test environments may omit CustomEvent.
  }
}

/** Read the detected Open Artifacts CLI, daemon, port, and harness status. */
export function getOpenArtifactsStatus(): Promise<OpenArtifactsStatus> {
  return getJson<OpenArtifactsStatus>('/api/open-artifacts/status');
}

/** Run one allow-listed Open Artifacts setup action from the wizard UI. */
export function runOpenArtifactsAction(
  req: OpenArtifactsActionRequest,
): Promise<ApiResult<OpenArtifactsActionResult | OpenArtifactsActionError | null>> {
  return fetchResult<OpenArtifactsActionResult | OpenArtifactsActionError>(
    '/api/open-artifacts/action',
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(req),
    },
  );
}
