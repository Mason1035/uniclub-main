export const readToken = (): string | null => {
  try { return localStorage.getItem('token') || sessionStorage.getItem('authToken') || localStorage.getItem('authToken'); }
  catch { return null; }
};

export const clearSession = (): void => {
  void fetch('/api/llm/session', { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
  for (const area of ['localStorage', 'sessionStorage'] as const) {
    try {
      for (const key of ['token', 'authToken', 'authUser', 'user', 'userProfileImage']) window[area].removeItem(key);
    } catch { /* A guest can still browse when browser storage is disabled. */ }
  }
  window.dispatchEvent(new Event('auth:changed'));
};

// Explicit logout is different from clearing stale state or switching accounts.
// Keep the marker until the server acknowledges revocation, so failure is retryable.
export async function logoutSession(): Promise<boolean> {
  const token = readToken();
  if (token) {
    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok && response.status !== 401) throw new Error();
    } catch {
      window.alert('未能确认退出登录，请检查网络后重新退出。');
      return false;
    }
  }
  if (token !== readToken()) return false;
  clearSession();
  return true;
}

export const authHeaders = (): Record<string, string> => {
  const token = readToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};
