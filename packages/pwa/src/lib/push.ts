import { isIOS, isStandalonePwa } from "./format.ts";
import type { DaemonRpcClient } from "./rpc.ts";

export type PushSupportState =
  | "unsupported"
  | "ios-needs-install"
  | "denied"
  | "prompt"
  | "enabled";

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replaceAll("-", "+").replaceAll("_", "/");
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export async function getPushSupportState(): Promise<PushSupportState> {
  if (typeof window === "undefined") return "unsupported";
  if (isIOS() && !isStandalonePwa()) {
    return "ios-needs-install";
  }
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return "unsupported";
  }
  if (Notification.permission === "denied") {
    return "denied";
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration("/sw.js");
    const sub = await reg?.pushManager.getSubscription();
    if (sub && Notification.permission === "granted") {
      return "enabled";
    }
  } catch {
    // Ignore registration query failures.
  }
  return "prompt";
}

export async function enableWebPush(rpc: DaemonRpcClient): Promise<PushSupportState> {
  if (isIOS() && !isStandalonePwa()) {
    return "ios-needs-install";
  }
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    throw new Error("Push notifications are not supported in this browser.");
  }

  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    return permission === "denied" ? "denied" : "prompt";
  }

  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;

  const { publicKey } = await rpc.call<{ publicKey: string }>("push.key", {});
  if (!publicKey) {
    throw new Error("Daemon did not return a push key.");
  }

  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }

  const json = subscription.toJSON();
  const endpoint = json.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!endpoint || !p256dh || !auth) {
    throw new Error("Browser returned an incomplete push subscription.");
  }

  await rpc.call("push.subscribe", {
    subscription: {
      endpoint,
      keys: { p256dh, auth },
    },
  });

  return "enabled";
}

export async function disableWebPush(rpc: DaemonRpcClient): Promise<PushSupportState> {
  if (!("serviceWorker" in navigator)) return "unsupported";
  const registration = await navigator.serviceWorker.getRegistration("/sw.js");
  const subscription = await registration?.pushManager.getSubscription();
  if (subscription) {
    try {
      await rpc.call("push.unsubscribe", { endpoint: subscription.endpoint });
    } catch {
      // Unsubscribe locally even if the daemon rejects.
    }
    await subscription.unsubscribe();
  }
  return "prompt";
}
