import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { CoachConversation, CoachConversationSummary, CoachMessage } from "./api";
import { CACHE_KEYS, getCached, invalidateCache, mutateCache, restoreCache, seedCache, useCached } from "./cache";

// Conversation history lives at the app level so the nav drawer and the coach
// view both read/drive the same state. Kept free of chat-runtime imports so
// the shell (Today / SignIn / NavDrawer) never pulls in the chat bundle.

export type CoachSession = { key: string; convId: string | null; messages: CoachMessage[]; loading: boolean };

/** Mirrors the worker's deriveConversationTitle so a new chat gets its title
 *  locally without refetching the whole conversation list after a turn. */
export function coachTitleFromText(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  if (!t) return "New chat";
  return t.length > 60 ? `${t.slice(0, 57)}…` : t;
}

export function useCoachHistory(email?: string | null) {
  const conversations = useCached<CoachConversationSummary[]>(CACHE_KEYS.coachSummaries) ?? [];
  // undefined = always enabled; null/"" waits until a signed-in email exists
  // so the cache scope has hydrated for that user before we seed it.
  const emailKey = email === undefined ? "any" : email ?? "";
  // Summary list is loaded lazily (coach view or nav drawer), never on Today
  // boot. Deep links wait on `loaded` before resolving the URL's id.
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loaded = emailKey !== "" && loadedKey === emailKey;
  const loadStartedRef = useRef<string | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const nonceRef = useRef(0);
  const openReqRef = useRef(0);
  const [session, setSession] = useState<CoachSession>({ key: "new-0", convId: null, messages: [], loading: false });

  // Reset lazy-load state when the signed-in identity changes (or signs out).
  useEffect(() => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    loadStartedRef.current = null;
    setLoadedKey(null);
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [emailKey]);

  const ensureLoaded = useCallback(() => {
    if (!emailKey || loadStartedRef.current === emailKey) return;
    loadStartedRef.current = emailKey;
    const controller = new AbortController();
    loadAbortRef.current?.abort();
    loadAbortRef.current = controller;
    api
      .listConversationSummaries(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) seedCache(CACHE_KEYS.coachSummaries, list);
      })
      .catch(() => {
        /* history is best-effort — keep whatever cache had */
      })
      .finally(() => {
        if (loadAbortRef.current !== controller) return;
        loadAbortRef.current = null;
        setLoadedKey(emailKey);
      });
  }, [emailKey]);

  const newChat = useCallback(() => {
    openReqRef.current += 1;
    nonceRef.current += 1;
    setSession({ key: `new-${nonceRef.current}`, convId: null, messages: [], loading: false });
  }, []);

  // Open a conversation from the summary list. The full message thread is
  // cached after first open and fetched lazily on demand.
  const openConversation = useCallback((conv: { id: string }) => {
    const req = ++openReqRef.current;
    const cached = getCached<CoachConversation>(CACHE_KEYS.conversation(conv.id));
    if (cached) {
      setSession({ key: cached.id, convId: cached.id, messages: cached.messages ?? [], loading: false });
      return;
    }
    setSession({ key: `load-${conv.id}`, convId: conv.id, messages: [], loading: true });
    api
      .getConversation(conv.id)
      .then((full) => {
        seedCache(CACHE_KEYS.conversation(full.id), full);
        if (req !== openReqRef.current) return;
        setSession({ key: full.id, convId: full.id, messages: full.messages ?? [], loading: false });
      })
      .catch(() => {
        if (req !== openReqRef.current) return;
        setSession({ key: conv.id, convId: conv.id, messages: [], loading: false });
      });
  }, []);

  // Open a conversation by id (URL deep links / Back-Forward). Looks in the
  // full summary list; false when the id is unknown so the caller can fall
  // back to a fresh chat.
  const openById = useCallback(
    (id: string) => {
      const conv = conversations.find((x) => x.id === id);
      if (conv) openConversation(conv);
      return conv !== undefined;
    },
    [conversations, openConversation],
  );

  // Called as a turn finishes / persists. Patch the summary list (title +
  // updatedAt, newest first) instead of refetching every conversation.
  const onPersisted = useCallback((id: string, firstUserText?: string) => {
    setSession((s) => (s.convId ? s : { ...s, convId: id }));
    const title = firstUserText ? coachTitleFromText(firstUserText) : undefined;
    const now = Date.now();
    mutateCache<CoachConversationSummary[]>(CACHE_KEYS.coachSummaries, (prev = []) => {
      const existing = prev.find((c) => c.id === id);
      if (existing) {
        return [
          {
            ...existing,
            title: existing.title || title || "New chat",
            updatedAt: now,
            messageCount: existing.messageCount + 2,
          },
          ...prev.filter((c) => c.id !== id),
        ];
      }
      return [{ id, title: title ?? "New chat", updatedAt: now, messageCount: 2 }, ...prev];
    });
    // The thread gained messages; the next open should fetch the saved copy.
    invalidateCache(CACHE_KEYS.conversation(id));
  }, []);

  const removeConversation = useCallback(
    async (id: string) => {
      const prev = getCached<CoachConversationSummary[]>(CACHE_KEYS.coachSummaries);
      if (prev) mutateCache<CoachConversationSummary[]>(CACHE_KEYS.coachSummaries, () => prev.filter((c) => c.id !== id));
      invalidateCache(CACHE_KEYS.conversation(id));
      if (session.convId === id) newChat();
      try {
        await api.deleteConversation(id);
      } catch {
        restoreCache(CACHE_KEYS.coachSummaries, prev);
      }
    },
    [session.convId, newChat],
  );

  return {
    conversations,
    activeId: session.convId,
    loaded,
    ensureLoaded,
    session,
    newChat,
    openConversation,
    openById,
    onPersisted,
    removeConversation,
  };
}

export type CoachHistory = ReturnType<typeof useCoachHistory>;
