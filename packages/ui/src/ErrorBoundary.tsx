import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from './Button.js';
import { useUiLocale } from './i18n.js';

export interface ErrorBoundaryProps {
  children: ReactNode;
  /**
   * Clears a caught error when it changes. Pass the router's `location.key`,
   * so following a link out of a broken page renders the next page rather
   * than the same error.
   */
  resetKey?: unknown;
  /** Called once per caught error, after the fallback is on screen. */
  onError?(error: unknown): void;
  /** `page` fills the viewport; `section` sits inside the console shell. */
  layout?: 'page' | 'section';
}

interface State {
  error: unknown;
  /** `resetKey` when the error was caught. */
  key: unknown;
}

/**
 * Catches a render error or a failed lazy page, and offers a reload in its
 * place. Without one, React unmounts the whole tree and the reader is left
 * with a white page.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  override state: State = { error: null, key: undefined };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error ?? new Error('Unknown error') };
  }

  static getDerivedStateFromProps(props: ErrorBoundaryProps, state: State): Partial<State> | null {
    if (state.error === null) return { key: props.resetKey };
    if (props.resetKey !== state.key) return { error: null, key: props.resetKey };
    return null;
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('Page render failed', error, info.componentStack);
    this.props.onError?.(error);
  }

  override render() {
    if (this.state.error === null) return this.props.children;
    return <ErrorFallback error={this.state.error} layout={this.props.layout ?? 'section'} />;
  }
}

function ErrorFallback({ error, layout }: { error: unknown; layout: 'page' | 'section' }) {
  const { t } = useUiLocale();
  const detail = error instanceof Error ? error.message : String(error);
  return (
    <div
      className={
        layout === 'page'
          ? 'flex min-h-dvh items-center justify-center bg-bg px-4'
          : 'py-8'
      }
    >
      <div role="alert" className="max-w-xl rounded-panel border border-danger/35 bg-danger-soft px-4 py-3">
        <p className="font-semibold text-danger">{t('ui.error.title')}</p>
        <p className="mt-1 text-ink">{t('ui.error.reload_hint')}</p>
        {detail && (
          <p className="mt-2 break-words font-mono text-sm text-muted">{detail}</p>
        )}
        <div className="mt-3">
          <Button size="sm" onClick={() => window.location.reload()}>
            {t('ui.error.reload')}
          </Button>
        </div>
      </div>
    </div>
  );
}
