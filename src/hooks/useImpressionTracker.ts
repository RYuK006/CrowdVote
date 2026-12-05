import { useEffect, useRef, useCallback } from "react";
import { auth } from "../firebase";

export interface ImpressionPayload {
  requestId: string;
  pollId: string;
  rankPosition: number;
  experimentGroup: "control" | "treatment";
  sourceAlgo: string;
  latencyMs?: number;
  dwellMs?: number;
}

const SESSION_STORAGE_KEY = "cv_recsys_session_id";

/**
 * Generates or retrieves a persistent browser session ID for deterministic
 * 50/50 A/B assignment and closed-loop impression telemetry even pre-login.
 */
export function getOrCreateSessionId(): string {
  try {
    let existing = localStorage.getItem(SESSION_STORAGE_KEY);
    if (existing && existing.length >= 8) return existing;
    existing = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(SESSION_STORAGE_KEY, existing);
    return existing;
  } catch {
    return `sess_${Math.random().toString(36).slice(2, 12)}`;
  }
}

/**
 * Batched IntersectionObserver telemetry hook.
 * Logs an impression only after a poll stays >= 60% visible for at least 700ms,
 * preventing artificial inflation during rapid fast-scrolling.
 */
export function useImpressionTracker() {
  const queueRef = useRef<Map<string, ImpressionPayload>>(new Map());
  const sentKeysRef = useRef<Set<string>>(new Set());
  const visibleTimersRef = useRef<Map<string, { startedAt: number; payload: ImpressionPayload; timerId: number }>>(
    new Map()
  );
  const metaByElementRef = useRef<WeakMap<Element, ImpressionPayload>>(new WeakMap());
  const observerRef = useRef<IntersectionObserver | null>(null);

  const flush = useCallback(async () => {
    if (queueRef.current.size === 0) return;
    const batch = Array.from(queueRef.current.values());
    queueRef.current.clear();

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Session-Id": getOrCreateSessionId(),
      };
      if (auth.currentUser) {
        try {
          const token = await auth.currentUser.getIdToken();
          headers["Authorization"] = `Bearer ${token}`;
        } catch {
          // send anonymously if token fails
        }
      }

      await fetch("/api/events/impression", {
        method: "POST",
        headers,
        body: JSON.stringify({
          sessionId: getOrCreateSessionId(),
          impressions: batch,
        }),
        keepalive: true,
      });
    } catch {
      // Drop silently on transient network error so UX is never interrupted
    }
  }, []);

  useEffect(() => {
    const interval = window.setInterval(() => {
      flush();
    }, 2500);

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flush();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    observerRef.current = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const payload = metaByElementRef.current.get(entry.target);
          if (!payload) continue;
          const key = `${payload.requestId}:${payload.pollId}`;
          if (sentKeysRef.current.has(key)) continue;

          if (entry.isIntersecting) {
            if (!visibleTimersRef.current.has(key)) {
              const startedAt = performance.now();
              const timerId = window.setTimeout(() => {
                sentKeysRef.current.add(key);
                const dwellMs = Math.round(performance.now() - startedAt);
                queueRef.current.set(key, { ...payload, dwellMs });
                visibleTimersRef.current.delete(key);
              }, 700);
              visibleTimersRef.current.set(key, { startedAt, payload, timerId });
            }
          } else {
            const pending = visibleTimersRef.current.get(key);
            if (pending) {
              window.clearTimeout(pending.timerId);
              visibleTimersRef.current.delete(key);
            }
          }
        }
      },
      { threshold: 0.6 }
    );

    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      visibleTimersRef.current.forEach((v) => window.clearTimeout(v.timerId));
      visibleTimersRef.current.clear();
      observerRef.current?.disconnect();
      flush();
    };
  }, [flush]);

  const observePollElement = useCallback(
    (el: HTMLElement | null, payload: ImpressionPayload | null) => {
      if (!el || !payload || !observerRef.current) return;
      metaByElementRef.current.set(el, payload);
      observerRef.current.observe(el);
    },
    []
  );

  const trackImmediate = useCallback((payload: ImpressionPayload) => {
    const key = `${payload.requestId}:${payload.pollId}`;
    if (sentKeysRef.current.has(key)) return;
    sentKeysRef.current.add(key);
    queueRef.current.set(key, { ...payload, dwellMs: payload.dwellMs ?? 1000 });
  }, []);

  return { observePollElement, trackImmediate, flush };
}
