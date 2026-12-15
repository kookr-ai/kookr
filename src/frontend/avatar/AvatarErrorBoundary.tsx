import React from 'react';
import { resetFailedLazyComponents } from '../lazy-with-reload.js';

interface Props {
  children: React.ReactNode;
  /**
   * Changes when the operator asks for the panel (a press on a dashboard row that opens Lucy). A panel that
   * failed is then tried once more instead of the press doing nothing; if it fails again it hides again.
   */
  retryKey?: number;
}

interface State {
  failed: boolean;
  /** The `retryKey` the failure happened under. */
  failedAt?: number;
}

/**
 * Keeps a failure in the optional avatar panel from taking the dashboard down.
 *
 * The panel is switched on by a saved preference and mounts at startup, so
 * without this an error while loading or rendering it (a missing chunk after
 * an update, a browser quirk in the 3D code) would reach the top-level error
 * screen on every page load, with the Settings switch that turns the panel off
 * out of reach. Here the panel simply disappears until the next reload, or until the operator asks
 * for it again (`retryKey`).
 *
 * Deliberately tiny and free of imports from the panel itself: it is part of
 * the main bundle, while the panel's code is fetched only when switched on.
 */
export class AvatarErrorBoundary extends React.Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    if (!state.failed) return state.failedAt === props.retryKey ? null : { failedAt: props.retryKey };
    if (state.failedAt === props.retryKey) return null;
    // A chunk that failed to download stays a cached rejection in React.lazy: let the next render fetch it again.
    resetFailedLazyComponents();
    return { failed: false, failedAt: props.retryKey };
  }

  componentDidCatch(error: unknown): void {
    console.warn('[kookr.avatar] the avatar panel failed and was hidden; the dashboard is unaffected', error);
  }

  render(): React.ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
