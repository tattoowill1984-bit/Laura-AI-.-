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

// Google OAuth access tokens are kept strictly in memory for the current tab lifetime.
// Note: Preview environments use ephemeral origins and forbid server-side OAuth redirect flows/client secrets,
// so silent expiry checks surface when re-authorization via popup is needed.
const GOOGLE_TOKEN_APPROX_TTL_MS = 55 * 60 * 1000;
let cachedAccessToken: string | null = null;
let cachedTokenAcquiredAt = 0;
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
      cachedTokenAcquiredAt = 0;
      notifyTokenChange();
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
    cachedTokenAcquiredAt = 0;
    throw new Error('Google sign-in completed without returning a Gmail OAuth access token.');
  }
  cachedTokenAcquiredAt = Date.now();
  notifyTokenChange();
  return { user: result.user, accessToken: cachedAccessToken };
}

export async function googleSignOut(): Promise<void> {
  cachedAccessToken = null;
  cachedTokenAcquiredAt = 0;
  notifyTokenChange();
  await signOut(auth);
}

export function getGoogleAccessToken(): string | null {
  return cachedAccessToken;
}

export function getGoogleTokenRemainingMs(nowMs = Date.now()): number {
  if (!cachedAccessToken || !cachedTokenAcquiredAt) return 0;
  return Math.max(0, GOOGLE_TOKEN_APPROX_TTL_MS - Math.max(0, nowMs - cachedTokenAcquiredAt));
}

export function isGoogleTokenNearExpiry(thresholdMs = 5 * 60 * 1000, nowMs = Date.now()): boolean {
  if (!cachedAccessToken) return true;
  return getGoogleTokenRemainingMs(nowMs) <= thresholdMs;
}

export function clearGoogleAccessToken(): void {
  cachedAccessToken = null;
  cachedTokenAcquiredAt = 0;
  notifyTokenChange();
}

export function getGoogleAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = extra ? { ...extra } : {};
  if (cachedAccessToken) {
    headers['X-Google-Access-Token'] = cachedAccessToken;
  }
  return headers;
}
