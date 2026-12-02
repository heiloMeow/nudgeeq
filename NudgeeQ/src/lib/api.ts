const configuredBase = import.meta.env.VITE_API_BASE_URL;

export function apiUrl(path: `/${string}`, fallbackBase = "http://127.0.0.1:8000") {
  const base = (configuredBase ?? fallbackBase).replace(/\/+$/, "");
  const prefix = base.endsWith("/api") ? base : `${base}/api`;
  return `${prefix}${path}`;
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, detail?: string) {
    super(detail ? `HTTP ${status} - ${detail}` : `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
  }
}

export async function apiRequest(path: `/${string}`, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");

  const response = await fetch(apiUrl(path), { ...init, headers });
  if (!response.ok) {
    const body: { error?: unknown } | null = await response.json().catch(() => null);
    const detail = typeof body?.error === "string" ? body.error : undefined;
    throw new ApiError(response.status, detail);
  }
  return response;
}

export async function apiJson<T>(path: `/${string}`, init?: RequestInit, fallback?: T): Promise<T> {
  const response = await apiRequest(path, init);
  try {
    return await response.json() as T;
  } catch (error) {
    if (fallback !== undefined && error instanceof SyntaxError) return fallback;
    throw error;
  }
}
