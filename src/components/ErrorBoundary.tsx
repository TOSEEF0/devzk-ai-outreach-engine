import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
  isFirestorePermissionError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      message: '',
      isFirestorePermissionError: false,
    };
  }

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    const raw = error?.message || 'An unexpected application error occurred.';
    let friendly = raw;
    let isPerm = false;

    try {
      const parsed = JSON.parse(raw) as { error?: string; operationType?: string; path?: string };
      if (parsed && parsed.operationType) {
        isPerm = /permission|insufficient/i.test(parsed.error || '');
        friendly = isPerm
          ? `Firestore denied ${parsed.operationType} access to "${parsed.path ?? 'database'}". Ensure you are signed in with a verified Google account.`
          : parsed.error || raw;
      }
    } catch {
      // Non-JSON error message
    }

    return {
      hasError: true,
      message: friendly,
      isFirestorePermissionError: isPerm,
    };
  }

  public componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Application ErrorBoundary caught error:', error, info);
  }

  public render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-white text-neutral-900 flex items-center justify-center p-6">
          <div className="max-w-lg w-full border border-neutral-200 rounded-md p-6 space-y-4">
            <h1 className="text-base font-semibold text-neutral-900">
              {this.state.isFirestorePermissionError
                ? 'Firebase Access Error'
                : 'Something went wrong'}
            </h1>
            <p className="text-sm text-neutral-600 leading-relaxed">{this.state.message}</p>
            <div className="flex items-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, message: '', isFirestorePermissionError: false })}
                className="px-4 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800"
              >
                Try Again
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="px-4 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50"
              >
                Reload Workspace
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
