import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const GMAIL_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.modify'
] as const;

const TOKEN_STORAGE_KEY = 'larua_google_oauth_session';

function loadStoredAccessToken(): string | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null;
    const raw = window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.expiresAt === 'number' &&
      Date.now() < parsed.expiresAt
    ) {
      return parsed.token;
    }
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
  return null;
}

function saveStoredAccessToken(token: string | null): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    if (!token) {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      return;
    }
    // Google OAuth access tokens typically last 60m; store for 50m in sessionStorage
    window.sessionStorage.setItem(
      TOKEN_STORAGE_KEY,
      JSON.stringify({ token, expiresAt: Date.now() + 50 * 60 * 1000 })
    );
  } catch {
    // ignore storage errors
  }
}

let cachedAccessToken: string | null = loadStoredAccessToken();
const tokenListeners = new Set<(token: string | null) => void>();

function notifyTokenChange() {
  for (const listener of tokenListeners) {
    try {
      listener(cachedAccessToken);
    } catch {
      // ignore listener errors
    }
  }
}

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);

export function initGoogleAuth(
  onUserChange: (user: User | null, token: string | null) => void
): () => void {
  let hasResolvedInitialAuth = false;
  const unsubscribeAuth = onAuthStateChanged(auth, (user) => {
    if (!user && hasResolvedInitialAuth) {
      cachedAccessToken = null;
      saveStoredAccessToken(null);
      notifyTokenChange();
    } else if (user && !cachedAccessToken) {
      cachedAccessToken = loadStoredAccessToken();
    }
    hasResolvedInitialAuth = true;
    onUserChange(user, cachedAccessToken);
  });

  const listener = () => {
    onUserChange(auth.currentUser, cachedAccessToken);
  };
  tokenListeners.add(listener);

  return () => {
    unsubscribeAuth();
    tokenListeners.delete(listener);
  };
}

export async function googleSignIn(): Promise<{ user: User; accessToken: string }> {
  const provider = new GoogleAuthProvider();
  for (const scope of GMAIL_OAUTH_SCOPES) {
    provider.addScope(scope);
  }
  provider.setCustomParameters({ prompt: 'select_account' });
  const result = await signInWithPopup(auth, provider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  cachedAccessToken = credential?.accessToken ?? null;
  if (!cachedAccessToken) {
    throw new Error('Google sign-in completed without returning a Gmail OAuth access token.');
  }
  saveStoredAccessToken(cachedAccessToken);
  notifyTokenChange();
  return { user: result.user, accessToken: cachedAccessToken };
}

export async function googleSignOut(): Promise<void> {
  cachedAccessToken = null;
  saveStoredAccessToken(null);
  notifyTokenChange();
  await signOut(auth);
}

export function getGoogleAccessToken(): string | null {
  return cachedAccessToken;
}

export function clearGoogleAccessToken(): void {
  cachedAccessToken = null;
  saveStoredAccessToken(null);
  notifyTokenChange();
}

export function getGoogleAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = extra ? { ...extra } : {};
  if (cachedAccessToken) {
    headers['X-Google-Access-Token'] = cachedAccessToken;
  }
  return headers;
}
