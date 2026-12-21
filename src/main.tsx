import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary, installGlobalClientErrorListeners } from './components/ErrorBoundary.tsx';
import './index.css';

import { getInMemorySessionId, setInMemorySessionId } from './lib/authSession';
import { initPushSubscription } from './lib/pushNotifications';

installGlobalClientErrorListeners();

interface AuthSessionDetail {
  authenticated: boolean;
  role?: string;
  needsFirstRunClaim?: boolean;
  envPasscodeConfigured?: boolean;
  ownerClaimed?: boolean;
}

function syncSessionEvent(detail: AuthSessionDetail) {
  window.dispatchEvent(
    new CustomEvent('larua-session-changed', {
      detail
    })
  );
}

fetch('/api/auth/session', {
  credentials: 'include',
  headers: { 'X-Requested-With': 'LaruaUI' }
})
  .then(async (res) => {
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.authenticated) {
      if (typeof data?.sessionId === 'string' && data.sessionId) {
        setInMemorySessionId(data.sessionId);
      }
      syncSessionEvent({
        authenticated: true,
        role: data.role,
        needsFirstRunClaim: Boolean(data.needsFirstRunClaim),
        envPasscodeConfigured: Boolean(data.envPasscodeConfigured),
        ownerClaimed: Boolean(data.ownerClaimed)
      });
    } else {
      setInMemorySessionId('');
      syncSessionEvent({
        authenticated: false,
        needsFirstRunClaim: Boolean(data?.needsFirstRunClaim),
        envPasscodeConfigured: Boolean(data?.envPasscodeConfigured),
        ownerClaimed: Boolean(data?.ownerClaimed)
      });
    }
  })
  .catch(() => {});

// Safely wrap fetch for API credentials and CSRF/session headers if permitted by the host environment
try {
  const originalFetch = typeof window !== 'undefined' && window.fetch ? window.fetch.bind(window) : undefined;
  if (originalFetch) {
    const wrappedFetch: typeof window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const customInit: RequestInit = init ? { ...init } : {};
      const url = typeof input === 'string' ? input : (input instanceof Request ? input.url : input.toString());
      if (url.startsWith('/api/') || url.includes('/api/')) {
        if (!customInit.credentials) {
          customInit.credentials = 'include';
        }
        const headers = new Headers(customInit.headers || {});
        if (!headers.has('X-Requested-With')) {
          headers.set('X-Requested-With', 'LaruaUI');
        }
        const currentToken = getInMemorySessionId();
        if (currentToken && !headers.has('x-larua-session')) {
          headers.set('x-larua-session', currentToken);
        }
        customInit.headers = headers;
      }
      return originalFetch(input, customInit);
    };

    let patched = false;
    try {
      Object.defineProperty(window, 'fetch', {
        value: wrappedFetch,
        configurable: true,
        writable: true,
        enumerable: true
      });
      patched = true;
    } catch {
      // Object.defineProperty not permitted on window.fetch in this host
    }

    if (!patched) {
      try {
        (window as any).fetch = wrappedFetch;
      } catch {
        // window.fetch has only a getter and cannot be re-assigned
      }
    }
  }
} catch (e) {
  console.warn('[Larua] Could not wrap window.fetch:', e);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then(registration => {
      console.log('[Larua Frontend] Service Worker registered:', registration.scope);
      void initPushSubscription(registration);
    }).catch(error => {
      console.error('[Larua Frontend] Service Worker registration failed:', error);
    });
  });
}
