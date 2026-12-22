import React from 'react';
import { getInMemorySessionId } from '../lib/authSession';

export interface ClientErrorTelemetryPayload {
  name?: string;
  message: string;
  stack?: string;
  componentStack?: string;
  component?: string;
  context?: string;
  url?: string;
}

const RECENT_CLIENT_ERROR_WINDOW_MS = 60_000;
const recentClientErrorTimestamps = new Map<string, number>();
let listenersInstalled = false;

function isBenignDevHmrError(message: string, stack?: string): boolean {
  const s = String(stack || '');
  const m = String(message || '');
  const isViteClient = /\/@vite\/client\b|vite\/dist\/client/i.test(s) || /\[vite\]/i.test(m);
  const isHmrSocketClose = /websocket closed without opened|failed to connect to websocket|hmr/i.test(m);
  return isViteClient && isHmrSocketClose;
}

export function reportClientError(payload: ClientErrorTelemetryPayload): void {
  try {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return;
    const message = String(payload?.message || '').trim().slice(0, 500);
    if (!message) return;
    if (isBenignDevHmrError(message, payload?.stack)) return;

    const component = String(payload?.component || 'BrowserUI').trim().slice(0, 100);
    const dedupKey = `${component}|${message.slice(0, 160)}`;
    const now = Date.now();
    const lastSent = recentClientErrorTimestamps.get(dedupKey);
    if (lastSent && now - lastSent < RECENT_CLIENT_ERROR_WINDOW_MS) {
      return;
    }
    recentClientErrorTimestamps.set(dedupKey, now);
    if (recentClientErrorTimestamps.size > 50) {
      const oldestKey = recentClientErrorTimestamps.keys().next().value;
      if (oldestKey) recentClientErrorTimestamps.delete(oldestKey);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'LaruaUI'
    };
    const token = getInMemorySessionId();
    if (token) {
      headers['x-larua-session'] = token;
    }

    const body = JSON.stringify({
      name: String(payload?.name || 'ClientError').slice(0, 80),
      message,
      stack: typeof payload?.stack === 'string' ? payload.stack.slice(0, 2500) : '',
      componentStack:
        typeof payload?.componentStack === 'string' ? payload.componentStack.slice(0, 1500) : undefined,
      component,
      context: String(payload?.context || 'browser_ui').slice(0, 160),
      url: String(payload?.url || window.location?.pathname || '/').slice(0, 200)
    });

    void fetch('/api/telemetry/client-error', {
      method: 'POST',
      credentials: 'include',
      headers,
      body,
      keepalive: true
    }).catch(() => {});
  } catch {
    // Never cascade telemetry failures inside an error path
  }
}

export function installGlobalClientErrorListeners(): void {
  if (typeof window === 'undefined' || listenersInstalled) return;
  listenersInstalled = true;

  window.addEventListener('error', (event: ErrorEvent) => {
    const errObj = event.error instanceof Error ? event.error : null;
    const message = errObj?.message || event.message || 'Uncaught window error';
    reportClientError({
      name: errObj?.name || 'WindowError',
      message,
      stack: errObj?.stack || (event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : ''),
      component: event.filename ? event.filename.split('/').pop() || 'Window' : 'Window',
      context: 'window.onerror',
      url: window.location?.pathname
    });
  });

  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const isErr = reason instanceof Error;
    const message = isErr
      ? reason.message
      : typeof reason === 'string'
      ? reason
      : 'Unhandled promise rejection';
    reportClientError({
      name: isErr ? reason.name : 'UnhandledRejection',
      message,
      stack: isErr ? reason.stack : '',
      component: 'AsyncPromise',
      context: 'window.unhandledrejection',
      url: window.location?.pathname
    });
  });
}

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
    reportClientError({
      name: error?.name || 'ReactRenderError',
      message: error?.message || 'React ErrorBoundary caught an unexpected UI error.',
      stack: error?.stack,
      componentStack: info?.componentStack || undefined,
      component: 'ReactErrorBoundary',
      context: 'react.componentDidCatch',
      url: typeof window !== 'undefined' ? window.location?.pathname : '/'
    });
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#0E0F13] text-slate-100 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl bg-[#15171E] border border-white/10 p-6 space-y-4 shadow-2xl">
            <h2 className="text-lg font-semibold text-white">Recovered from an unexpected view error</h2>
            <p className="text-sm text-slate-300 leading-relaxed">
              Your saved conversations and memories remain intact. Larua has recorded this incident for diagnostics and recovery.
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
