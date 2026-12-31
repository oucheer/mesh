const STORAGE_KEY = "mesh.desktop-notifications";

export function desktopNotificationsSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

export function desktopNotificationPermission(): NotificationPermission | "unsupported" {
  if (!desktopNotificationsSupported()) return "unsupported";
  return Notification.permission;
}

export function isDesktopNotificationsEnabled(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(STORAGE_KEY) === "on";
}

export function setDesktopNotificationsEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORAGE_KEY, enabled ? "on" : "off");
}

/** 请求浏览器桌面通知权限；仅在授权成功后写入本地偏好。 */
export async function enableDesktopNotifications(): Promise<NotificationPermission | "unsupported"> {
  if (!desktopNotificationsSupported()) return "unsupported";
  const permission =
    Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
  if (permission === "granted") setDesktopNotificationsEnabled(true);
  return permission;
}

export function disableDesktopNotifications(): void {
  setDesktopNotificationsEnabled(false);
}

/** 在用户未关闭桌面通知且浏览器已授权时弹出系统通知。 */
export function showDesktopNotification(
  title: string,
  body?: string,
  options?: { tag?: string; onClick?: () => void },
): boolean {
  if (!desktopNotificationsSupported()) return false;
  if (!isDesktopNotificationsEnabled()) return false;
  if (Notification.permission !== "granted") return false;
  try {
    const notification = new Notification(title, { body, tag: options?.tag });
    notification.onclick = () => {
      window.focus();
      notification.close();
      options?.onClick?.();
    };
    return true;
  } catch {
    return false;
  }
}
