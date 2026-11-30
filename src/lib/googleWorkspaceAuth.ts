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

// Google OAuth access tokens are kept strictly in memory for the current tab lifetime
let cachedAccessToken: string | null = null;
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
    throw new Error('Google sign-in completed without returning a Gmail OAuth access token.');
  }
  notifyTokenChange();
  return { user: result.user, accessToken: cachedAccessToken };
}

export async function googleSignOut(): Promise<void> {
  cachedAccessToken = null;
  notifyTokenChange();
  await signOut(auth);
}

export function getGoogleAccessToken(): string | null {
  return cachedAccessToken;
}

export function clearGoogleAccessToken(): void {
  cachedAccessToken = null;
  notifyTokenChange();
}

export function getGoogleAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = extra ? { ...extra } : {};
  if (cachedAccessToken) {
    headers['X-Google-Access-Token'] = cachedAccessToken;
  }
  return headers;
}
