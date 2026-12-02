// src/features/inbox/useEventStream.ts
import { useEffect, useRef } from "react";
import { apiUrl } from "../../lib/api";

export type PushMessage = {
  id: string;
  fromRoleId: string;
  toRoleId: string;
  text: string;
  kind: "request" | "response";
  inReplyTo?: string;
  createdAt: string;
  dir: "in" | "out"; // server-attached direction
  // Optional metadata (if server includes them)
  fromRoleName?: string;
  fromTableId?: string | number;
  fromSeatId?: number | string;
};

type Listener = (message: PushMessage) => void;

type Stream = {
  source: EventSource;
  listeners: Set<Listener>;
};

const streams = new Map<string, Stream>();

function openStream(roleId: string): Stream {
  const base = import.meta.env.VITE_SSE_URL ?? apiUrl("/events", window.location.origin);
  const url = new URL(base, window.location.href);
  url.searchParams.set("roleId", roleId);
  const source = new EventSource(url.toString());
  const listeners = new Set<Listener>();

  source.onmessage = (event) => {
    let message: PushMessage;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;

    for (const listener of listeners) {
      try {
        listener(message);
      } catch (error) {
        console.error("SSE message listener failed", error);
      }
    }
  };

  const stream = { source, listeners };
  streams.set(roleId, stream);
  return stream;
}

export function useEventStream(
  roleId: string | undefined,
  onMessage: Listener
) {
  // keep a stable callback without re-opening the stream
  const onMessageRef = useRef(onMessage);
  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);

  useEffect(() => {
    if (!roleId) return;

    let stream: Stream;
    try {
      stream = streams.get(roleId) ?? openStream(roleId);
    } catch {
      return;
    }

    const listener: Listener = (message) => onMessageRef.current(message);
    stream.listeners.add(listener);

    return () => {
      stream.listeners.delete(listener);
      if (stream.listeners.size === 0) {
        stream.source.onmessage = null;
        stream.source.close();
        streams.delete(roleId);
      }
    };
  }, [roleId]);
}
