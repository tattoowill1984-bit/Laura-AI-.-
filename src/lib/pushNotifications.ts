import { getLaruaAuthHeaders } from './fetchWithRetry';

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

let subscriptionAttemptInFlight = false;

export async function syncPushSubscription(
  registration: ServiceWorkerRegistration,
  options: { promptPermission?: boolean } = {}
): Promise<boolean> {
  if (subscriptionAttemptInFlight) return false;
  if (
    typeof window === 'undefined' ||
    !('Notification' in window) ||
    !('PushManager' in window) ||
    !registration?.pushManager
  ) {
    return false;
  }

  subscriptionAttemptInFlight = true;
  try {
    let permission = Notification.permission;
    if (permission === 'denied') {
      return false;
    }
    if (permission === 'default') {
      if (!options.promptPermission) {
        return false;
      }
      permission = await Notification.requestPermission().catch(() => 'default' as NotificationPermission);
      if (permission !== 'granted') {
        return false;
      }
    }

    const keyRes = await fetch('/api/push/vapid-public-key', {
      credentials: 'include',
      headers: getLaruaAuthHeaders()
    });
    if (!keyRes.ok) {
      return false;
    }
    const keyData = await keyRes.json().catch(() => null);
    const publicKey = typeof keyData?.publicKey === 'string' ? keyData.publicKey.trim() : '';
    if (!publicKey) {
      return false;
    }

    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
    }

    const subJson = subscription.toJSON();
    if (!subJson?.endpoint || !subJson?.keys?.p256dh || !subJson?.keys?.auth) {
      return false;
    }

    const saveRes = await fetch('/api/push/subscribe', {
      method: 'POST',
      credentials: 'include',
      headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        subscription: subJson
      })
    });
    return saveRes.ok;
  } catch {
    return false;
  } finally {
    subscriptionAttemptInFlight = false;
  }
}

export async function initPushSubscription(registration: ServiceWorkerRegistration): Promise<void> {
  if (typeof window === 'undefined' || !('Notification' in window) || !('PushManager' in window)) {
    return;
  }

  // Try silently on load (succeeds immediately if permission was already granted or subscription exists)
  const synced = await syncPushSubscription(registration, { promptPermission: true });
  if (synced || Notification.permission !== 'default') {
    return;
  }

  // If browser requires a user gesture before showing notification permission prompt, retry once on first click
  const handleFirstGesture = () => {
    window.removeEventListener('pointerdown', handleFirstGesture, true);
    void syncPushSubscription(registration, { promptPermission: true });
  };
  window.addEventListener('pointerdown', handleFirstGesture, { capture: true, once: true });
}
