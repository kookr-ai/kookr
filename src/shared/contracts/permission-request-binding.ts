export const DEFAULT_PERMISSION_APPROVAL_TTL_MS = 5 * 60 * 1000;
/**
 * How long the buttons on Lucy's permission card answer their prompt (R7-F5). The card is shown for
 * as long as the prompt is open, and a press is accepted only while the task's latest permission
 * request is still that same prompt and the task is still blocked on it, so the age of the prompt is
 * not what protects against a press landing on another one. Remote approvals keep the five minutes.
 */
export const DASHBOARD_PERMISSION_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PERMISSION_APPROVAL_TTL_MS = 5 * 60 * 1000;

export interface PermissionRequestBinding {
  requestId: string;
  toolName: string;
  toolInputHash: string;
  detectedAt: string;
  ttlMs: number;
}

export type PermissionApprovalPayload = {
  keystroke?: unknown;
  permissionRequest?: unknown;
};

export type PermissionBindingValidation =
  | { ok: true; binding: PermissionRequestBinding }
  | { ok: false; reason: string };
