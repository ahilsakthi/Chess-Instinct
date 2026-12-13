// A screen that throws must never blank the whole app: show a plain message and keep the tab bar working.
import { Component, type ReactNode } from 'react';

export class ScreenImportError extends Error {}
interface State { failed: boolean; importFailed: boolean; retriedImport: boolean }
/** Exception messages and stacks can contain imported names or moves; report a fixed name only. */
export function safeRenderErrorName(error: unknown): string {
  const allowed = new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError','URIError','EvalError']);
  return error instanceof Error && allowed.has(error.name) ? error.name : 'Error';
}
export class ScreenGuard extends Component<{ children: ReactNode; onError?(error: unknown): void; onReload?: () => void }, State> {
  override state: State = { failed: false, importFailed: false, retriedImport: false };
  static getDerivedStateFromError(error: unknown): Partial<State> { return { failed: true, importFailed: error instanceof ScreenImportError }; }
  override componentDidCatch(error: unknown) { try { this.props.onError?.(error); } catch { /* Reporting must not replace the recovery screen. */ } }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="screen" role="alert">
        <div className="card card-warn"><p><strong>This page could not open.</strong></p><p className="muted">Pick another tab below, then come back. Your data is safe.</p>
          <button type="button" className="btn" onClick={() => this.setState({ failed: false, retriedImport: this.state.importFailed })}>Try again</button>
          {this.state.importFailed && this.state.retriedImport && this.props.onReload && <>
            <p className="muted">If the app was updated, reload to get the latest version.</p>
            <button type="button" className="btn" onClick={this.props.onReload}>Reload app</button>
          </>}
        </div>
      </section>
    );
  }
}
