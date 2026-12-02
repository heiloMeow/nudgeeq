import { apiJson } from "../lib/api";

export async function fetchMyRoleDetail(userId: string) {
  const info = await apiJson<Record<string, unknown>>(`/roles/${encodeURIComponent(userId)}`);
  const rawSignals: unknown[] = Array.isArray(info?.signals) ? info.signals : [];
  return {
    id: String(info?.id ?? userId),
    name: info?.name ? String(info.name) : "",
    tableId: info?.tableId ? String(info.tableId) : undefined,
    seatId: info?.seatId ? String(info.seatId) : undefined,
    avatar: ensureAvatar(info?.avatar),
    signals: rawSignals.map((s) => String(s ?? "")),
  };
}

export function ensureAvatar(v: unknown) {
  const s = (typeof v === "string" ? v : "")?.trim?.() ?? "";
  if (!s) return "/avatars/white-smile.png";
  if (s.startsWith("/") || s.startsWith("http")) return s;
  return `/avatars/${s}`;
}
