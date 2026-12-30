import { Component, type ErrorInfo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/button';

function Failed({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="alert" className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
      <div className="space-y-1">
        <p className="text-sm font-medium text-strong">{t('common.pageFailed')}</p>
        <p className="max-w-md text-sm break-words text-muted-foreground">{error.message}</p>
      </div>
      <Button variant="outline" onClick={onRetry}>{t('common.tryAgain')}</Button>
    </div>
  );
}

/** Holds a page that failed to render, so the navigation around it stays
 *  usable. `page` names what is shown: another page starts afresh. */
export class PageBoundary extends Component<
  { page: string; children: ReactNode },
  { error: Error | null; page: string }
> {
  state = { error: null as Error | null, page: this.props.page };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: { page: string }, state: { page: string }) {
    return props.page === state.page ? null : { error: null, page: props.page };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('Page failed to render', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return <Failed error={this.state.error} onRetry={() => this.setState({ error: null })} />;
  }
}
