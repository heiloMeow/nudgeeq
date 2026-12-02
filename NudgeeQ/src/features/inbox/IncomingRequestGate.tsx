// src/features/inbox/IncomingRequestGate.tsx
import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "../../app/store";
import { apiJson, apiRequest } from "../../lib/api";
import { useEventStream, type PushMessage } from "./useEventStream";
import { IncomingModal } from "./IncomingModal";
import { useToasts } from "./useToasts";

const REPLY_SORRY = "Sorry, I can’t help right now.";
const REPLY_SURE  = "Sure.";

// 离线拉取时用到的宽松类型
type MsgKind = "request" | "response";
type AnyMsg = {
  id: string;
  fromRoleId: string;
  toRoleId: string;
  text: string;
  createdAt: string;
  kind?: MsgKind;
  inReplyTo?: string;
  fromRoleName?: string;
  fromTableId?: string;
  fromSeatId?: number;
};

type RoleMeta = {
  id: string;
  name: string;
  tableId?: string;
  seatId?: number;
};

type RoleMetaResponse = {
  name?: unknown;
  tableId?: unknown;
  tableID?: unknown;
  table?: { id?: unknown };
  seatId?: unknown;
  seat?: { id?: unknown };
};

export default function IncomingRequestGate() {
  const { user } = useApp();
  const myRoleId = user?.id || "";

  const [queue, setQueue] = useState<PushMessage[]>([]);
  const [sending, setSending] = useState(false);
  const { addToast, renderer: ToastRenderer } = useToasts();
  const [roleMeta, setRoleMeta] = useState<Record<string, RoleMeta>>({});
  const roleMetaRef = useRef<Record<string, RoleMeta>>({});
  const roleFetchPendingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    roleMetaRef.current = roleMeta;
  }, [roleMeta]);

  const ensureRoleMeta = useCallback(
    (roleId: string | undefined, hint?: Partial<RoleMeta>) => {
      const id = (roleId ?? "").trim();
      if (!id) return;

      const current = roleMetaRef.current[id];
      let merged = current;

      if (hint) {
        const candidate: RoleMeta = {
          id,
          name: toRoleName(hint.name, current?.name, id),
          tableId: toTableId(hint.tableId ?? current?.tableId),
          seatId: toSeatId(hint.seatId ?? current?.seatId),
        };
        if (
          !current ||
          current.name !== candidate.name ||
          current.tableId !== candidate.tableId ||
          current.seatId !== candidate.seatId
        ) {
          merged = candidate;
          setRoleMeta((prev) => ({ ...prev, [id]: candidate }));
        }
      }

      const latest = merged ?? roleMetaRef.current[id];
      const needsName = !latest?.name || latest.name === id;
      const needsTable = !latest?.tableId;
      if ((!needsName && !needsTable) || roleFetchPendingRef.current.has(id)) {
        return;
      }

      roleFetchPendingRef.current.add(id);
      (async () => {
        try {
          const data = await apiJson<RoleMetaResponse>(`/roles/${encodeURIComponent(id)}`);

          const info: RoleMeta = {
            id,
            name: toRoleName(data.name, latest?.name, id),
            tableId: toTableId(
              data.tableId ?? data.table?.id ?? data.tableID ?? latest?.tableId
            ),
            seatId: toSeatId(data.seatId ?? data.seat?.id ?? latest?.seatId),
          };
          setRoleMeta((prev) => ({ ...prev, [id]: info }));
        } catch {
          // keep at least a readable fallback
          setRoleMeta((prev) => {
            if (prev[id]) return prev;
            return {
              ...prev,
              [id]: {
                id,
                name: toRoleName(hint?.name, undefined, id),
                tableId: toTableId(hint?.tableId),
                seatId: toSeatId(hint?.seatId),
              },
            };
          });
        } finally {
          roleFetchPendingRef.current.delete(id);
        }
      })();
    },
    [setRoleMeta]
  );

  /* ---------------- 实时推送 ---------------- */
  const onPush = useCallback(
    (m: PushMessage) => {
      if (!myRoleId || m.toRoleId !== myRoleId) return;

      if ((m.kind ?? "request") === "request") {
        ensureRoleMeta(m.fromRoleId, {
          name: m.fromRoleName,
          tableId: toTableId(m.fromTableId),
          seatId: toSeatId(m.fromSeatId),
        });
        setQueue((q) => (q.some((x) => x.id === m.id) ? q : [...q, m]));
        bumpLastSeen(myRoleId, m.createdAt);
      } else {
        addToast({ text: m.text, fromRoleId: m.fromRoleId });
      }
    },
    [myRoleId, addToast, ensureRoleMeta]
  );

  useEventStream(myRoleId, onPush);

  /* ---------------- 离线补拉：登录/刷新时补齐未处理请求 ---------------- */
  useEffect(() => {
    if (!myRoleId) return;

    (async () => {
      try {
        const last = getLastSeen(myRoleId);

        const [recvJson, sentJson] = await Promise.all([
          apiJson(`/roles/${encodeURIComponent(myRoleId)}/messages/received?limit=200`),
          apiJson(`/roles/${encodeURIComponent(myRoleId)}/messages/sent?limit=200`),
        ]);

        const recv: AnyMsg[] = asArray<RawMsg>(recvJson).map((m) => normalizeReceived(m, myRoleId));
        const sent: AnyMsg[] = asArray<RawMsg>(sentJson).map((m) => normalizeSent(m, myRoleId));

        // 我已回复的请求集合（sent 中的 response 带 inReplyTo）
        const responded = new Set<string>(
          sent
            .filter((m) => (m.kind ?? "request") === "response" && !!m.inReplyTo)
            .map((m) => m.inReplyTo!) // 已过滤，非空断言安全
        );

        // 仅保留：请求 + 未被我回复 + 比 lastSeen 新
        const backlog: AnyMsg[] = recv
          .filter(
            (m) =>
              (m.kind ?? "request") === "request" &&
              !responded.has(m.id) &&
              newerThan(m.createdAt, last)
          )
          .sort((a, b) => toMs(a.createdAt) - toMs(b.createdAt));

        if (backlog.length > 0) {
          // 转成 PushMessage 再入队（需要 dir 字段）
          const pushes: PushMessage[] = backlog.map((m) => {
            ensureRoleMeta(m.fromRoleId, {
              name: m.fromRoleName,
              tableId: toTableId(m.fromTableId),
              seatId: toSeatId(m.fromSeatId),
            });
            return toPushMessage(m, myRoleId);
          });
          setQueue((q) => dedupeById<PushMessage>([...q, ...pushes]));
          bumpLastSeen(myRoleId, backlog[backlog.length - 1].createdAt);
        }
      } catch {
        // 静默失败：最多只是登录后不弹历史
      }
    })();
  }, [myRoleId, ensureRoleMeta]);

  /* ---------------- 快捷回复 ---------------- */
  async function reply(text: string, inReplyTo: string, toRoleId: string, createdAt?: string) {
    if (!myRoleId || sending) return;
    setSending(true);
    try {
      await apiRequest("/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromRoleId: myRoleId,
          toRoleId,
          text: text.trim(),
          kind: "response",
          inReplyTo,
        }),
      });
      setQueue((q) => q.slice(1));
      bumpLastSeen(myRoleId, createdAt ?? new Date().toISOString());
    } catch (e: unknown) {
      addToast({ text: e instanceof Error ? e.message : "Failed to send reply.", fromRoleId: myRoleId });
    } finally {
      setSending(false);
    }
  }

  const cur = queue[0] ?? null;
  const senderMeta = cur ? roleMeta[cur.fromRoleId] : undefined;
  const senderName =
    (senderMeta?.name && senderMeta.name.trim()) ||
    (typeof cur?.fromRoleName === "string" && cur.fromRoleName.trim()
      ? cur.fromRoleName.trim()
      : undefined) ||
    (cur?.fromRoleId ?? "");
  const locationLabel = senderMeta?.tableId
    ? `Table ${senderMeta.tableId}${
        senderMeta.seatId && Number.isFinite(senderMeta.seatId) ? ` · Seat ${senderMeta.seatId}` : ""
      }`
    : undefined;
  const fallbackTableId = cur ? toTableId(cur.fromTableId) : undefined;
  const fallbackSeatId = cur ? toSeatId(cur.fromSeatId) : undefined;

  return (
    <>
      <IncomingModal
        open={!!cur}
        item={
          cur && {
            id: cur.id,
            text: cur.text,
            createdAt: cur.createdAt,
            from: {
              id: cur.fromRoleId,
              name: senderName,
              tableId: senderMeta?.tableId ?? fallbackTableId,
              seatId: senderMeta?.seatId ?? fallbackSeatId,
            },
          }
        }
        tableLabel={locationLabel ?? "New Request"}
        onSorry={() => cur && reply(REPLY_SORRY, cur.id, cur.fromRoleId, cur.createdAt)}
        onSure={() => cur && reply(REPLY_SURE, cur.id, cur.fromRoleId, cur.createdAt)}
        onIgnore={() => {
          if (cur) bumpLastSeen(myRoleId, cur.createdAt);
          setQueue((q) => q.slice(1));
        }}
      />
      <ToastRenderer />
    </>
  );
}

/* ---------------- helpers ---------------- */

// 将宽松的 AnyMsg 转换为 PushMessage（补齐 dir）
function toPushMessage(m: AnyMsg, me: string): PushMessage {
  return {
    id: m.id,
    fromRoleId: m.fromRoleId,
    toRoleId: m.toRoleId,
    text: m.text,
    createdAt: m.createdAt,
    kind: (m.kind ?? "request") as "request" | "response",
    inReplyTo: m.inReplyTo,
    dir: m.fromRoleId === me ? "out" : "in",
    fromRoleName: m.fromRoleName,
    fromTableId: m.fromTableId,
    fromSeatId: m.fromSeatId,
  };
}

type RawRef = {
  id?: unknown;
  name?: unknown;
  tableId?: unknown;
  tableID?: unknown;
  table?: { id?: unknown };
  seatId?: unknown;
  seat?: { id?: unknown };
};

type RawMsg = {
  id?: unknown;
  from?: RawRef | string;
  to?: RawRef | string;
  fromRoleId?: unknown;
  toRoleId?: unknown;
  fromName?: unknown;
  tableId?: unknown;
  table?: { id?: unknown };
  seatId?: unknown;
  seat?: { id?: unknown };
  text?: unknown;
  createdAt?: unknown;
  kind?: unknown;
  inReplyTo?: unknown;
};

// 服务器可能返回数组，或 {items:[]} / {data:[]}
function asArray<T = unknown>(j: unknown): T[] {
  if (Array.isArray(j)) return j as T[];
  if (j && typeof j === "object") {
    const record = j as { items?: unknown; data?: unknown };
    if (Array.isArray(record.items)) return record.items as T[];
    if (Array.isArray(record.data)) return record.data as T[];
  }
  return [];
}

// /received -> { id, from:{id,name}, text, createdAt, kind?, inReplyTo? }
function normalizeReceived(raw: RawMsg, me: string): AnyMsg {
  const fromObj = raw.from && typeof raw.from === "object" ? raw.from : undefined;
  return {
    id: String(raw.id ?? ""),
    fromRoleId: String(fromObj?.id ?? raw.fromRoleId ?? (typeof raw.from === "string" ? raw.from : "")),
    toRoleId: me,
    text: String(raw.text ?? ""),
    createdAt: String(raw.createdAt ?? new Date().toISOString()),
    kind: raw.kind === "response" ? "response" : "request",
    inReplyTo: typeof raw.inReplyTo === "string" ? raw.inReplyTo : undefined,
    fromRoleName:
      typeof fromObj?.name === "string" && fromObj.name.trim()
        ? fromObj.name
        : typeof raw.fromName === "string" && raw.fromName.trim()
        ? raw.fromName
        : undefined,
    fromTableId: toTableId(
      fromObj?.tableId ??
        raw.tableId ??
        fromObj?.table?.id ??
        fromObj?.tableID ??
        raw.table?.id
    ),
    fromSeatId: toSeatId(fromObj?.seatId ?? raw.seatId ?? fromObj?.seat?.id ?? raw.seat?.id),
  };
}

// /sent -> { id, to:{id,name}, text, createdAt, kind?, inReplyTo? }
function normalizeSent(raw: RawMsg, me: string): AnyMsg {
  const toObj = raw.to && typeof raw.to === "object" ? raw.to : undefined;
  return {
    id: String(raw.id ?? ""),
    fromRoleId: me,
    toRoleId: String(toObj?.id ?? raw.toRoleId ?? (typeof raw.to === "string" ? raw.to : "")),
    text: String(raw.text ?? ""),
    createdAt: String(raw.createdAt ?? new Date().toISOString()),
    kind: raw.kind === "response" ? "response" : "request",
    inReplyTo: typeof raw.inReplyTo === "string" ? raw.inReplyTo : undefined,
  };
}

function toRoleName(hint: unknown, existing: string | undefined, fallback: string): string {
  if (typeof hint === "string") {
    const trimmed = hint.trim();
    if (trimmed) return trimmed;
  }
  if (typeof existing === "string") {
    const trimmed = existing.trim();
    if (trimmed) return trimmed;
  }
  return fallback;
}

function toTableId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function toSeatId(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

function toMs(s: string): number {
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}
function newerThan(createdAt: string, lastSeenISO: string | 0): boolean {
  if (!lastSeenISO) return true;
  return toMs(createdAt) > toMs(String(lastSeenISO));
}

function dedupeById<T extends { id: string }>(list: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of list) {
    if (seen.has(x.id)) continue;
    seen.add(x.id);
    out.push(x);
  }
  return out;
}

// 以 roleId 为维度记录“最后看过”的时间戳（ISO）
function lastSeenKey(roleId: string) {
  return `inbox:lastSeen:${roleId}`;
}
function getLastSeen(roleId: string): string | 0 {
  try {
    const v = localStorage.getItem(lastSeenKey(roleId));
    return v || 0;
  } catch {
    return 0;
  }
}
function bumpLastSeen(roleId: string, iso: string) {
  try {
    const cur = getLastSeen(roleId);
    if (!cur || toMs(iso) > toMs(String(cur))) {
      localStorage.setItem(lastSeenKey(roleId), iso);
    }
  } catch {
    // ignore
  }
}
