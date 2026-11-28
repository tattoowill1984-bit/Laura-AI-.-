import React from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'An unexpected UI error occurred.'
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.warn('[Larua UI Recovery Boundary]:', error?.message || error, info?.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#0E0F13] text-slate-100 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl bg-[#15171E] border border-white/10 p-6 space-y-4 shadow-2xl">
            <h2 className="text-lg font-semibold text-white">Recovered from an unexpected view error</h2>
            <p className="text-sm text-slate-300 leading-relaxed">
              Your saved conversations and memories remain intact.
            </p>
            <p className="text-xs text-slate-400 font-mono break-words">{this.state.message}</p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium cursor-pointer"
            >
              Return to Chat
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
