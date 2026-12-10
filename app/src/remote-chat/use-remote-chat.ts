/** Renderer-independent remote continuity: only refresh reads, never retry a command. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteChatProjection, MessageEntry } from "@orchestra/schemas/wire/remote-chat";
import { RemoteChatClient, RemoteChatFailure, type RemoteChatTarget } from "./client.js";

export type RemoteConnectionState = "unpaired" | "pairing" | "connecting" | "online" | "offline" | "expired" | "revoked" | "error";
export interface RemoteNotice { readonly text: string; readonly uncertain: boolean; readonly requestId?: string; }

/** Own ephemeral presentation and explicitly paired target; no work depends on a browser timer. */
export function useRemoteChat(client: RemoteChatClient, initialPairingToken?: string) {
  const [target, setTarget] = useState<RemoteChatTarget>();
  const [state, setState] = useState<RemoteConnectionState>("unpaired");
  const [projection, setProjection] = useState<RemoteChatProjection>();
  const [earlier, setEarlier] = useState<readonly MessageEntry[]>([]);
  const [historyBefore, setHistoryBefore] = useState<string>();
  const [notice, setNotice] = useState<RemoteNotice>();
  const [pending, setPending] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const generation = useRef(0);
  const readAbort = useRef<AbortController | undefined>(undefined);
  const commandBusy = useRef(false);
  const initial = useRef(initialPairingToken);

  const refresh = useCallback(async (): Promise<boolean> => {
    if (target === undefined) return false;
    if (target.expiresAt <= Date.now()) { client.forget(); setState("expired"); return false; }
    const current = ++generation.current;
    readAbort.current?.abort();
    const abort = new AbortController();
    readAbort.current = abort;
    if (!navigator.onLine || document.visibilityState === "hidden") {
      client.markOffline(); setState("offline"); return false;
    }
    try {
      const connection = await client.connection(abort.signal);
      if (abort.signal.aborted || current !== generation.current) return false;
      if (!connection.online) { setState("offline"); return false; }
      const snapshot = await client.snapshot(abort.signal);
      if (abort.signal.aborted || current !== generation.current) return false;
      setProjection(snapshot);
      setState("online");
      return true;
    } catch (error: unknown) {
      if (abort.signal.aborted || current !== generation.current) return false;
      client.markOffline();
      const code = error instanceof RemoteChatFailure ? error.code : "CONNECTION_UNAVAILABLE";
      if (code === "SESSION_EXPIRED") { setProjection(undefined); setEarlier([]); setState("expired"); }
      else if (/SESSION_(?:REVOKED|INVALID|UNAUTHORIZED)|UNAUTHORIZED/u.test(code)) { setProjection(undefined); setEarlier([]); setState("revoked"); }
      else if (/INVALID|MISMATCH/u.test(code)) { setState("error"); setNotice({ text: "The connection returned an invalid chat response. Reconnect from your computer.", uncertain: false }); }
      else setState("offline");
      return false;
    }
  }, [client, target]);

  const pair = useCallback(async (token: string) => {
    generation.current += 1;
    readAbort.current?.abort();
    setProjection(undefined); setEarlier([]); setHistoryBefore(undefined); setNotice(undefined); setState("pairing");
    try { setTarget(await client.pair(token)); setState("connecting"); }
    catch { setTarget(undefined); setState("unpaired"); setNotice({ text: "Pairing failed. Use a new link or code from your computer.", uncertain: false }); }
  }, [client]);

  useEffect(() => {
    const token = initial.current;
    initial.current = undefined;
    if (token !== undefined) void pair(token);
  }, [pair]);

  useEffect(() => {
    if (target === undefined) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await refresh();
      if (!disposed) timer = setTimeout(() => void tick(), 2500);
    };
    const unavailable = () => { client.markOffline(); readAbort.current?.abort(); setState("offline"); };
    const visible = () => {
      if (document.visibilityState === "hidden" || !navigator.onLine) unavailable();
      else { setState("connecting"); void refresh(); }
    };
    window.addEventListener("offline", unavailable);
    window.addEventListener("online", visible);
    document.addEventListener("visibilitychange", visible);
    void tick();
    return () => {
      disposed = true; clearTimeout(timer); readAbort.current?.abort();
      window.removeEventListener("offline", unavailable); window.removeEventListener("online", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [client, refresh, target]);

  const runCommand = async (operation: "send" | "question" | "decision" | "stop", payload: Record<string, unknown>): Promise<boolean> => {
    if (commandBusy.current || state !== "online" || notice?.uncertain || !projection?.active) return false;
    commandBusy.current = true; setPending(true); setNotice(undefined);
    try {
      await client.command(operation, payload);
      // An accepted receipt is not a completed action: only the next projection changes the transcript/cards.
      await refresh();
      return true;
    } catch (error: unknown) {
      const failure = error instanceof RemoteChatFailure ? error : undefined;
      setNotice(failure?.uncertain
        ? { text: "The outcome is unknown. Check the latest chat before continuing. This command will not be replayed.", uncertain: true, requestId: failure.requestId }
        : { text: failure?.code === "COMPUTER_OFFLINE" ? "Your computer is offline. Nothing was queued."
          : "The command was refused. Refresh the chat before trying a new action.", uncertain: false });
      client.markOffline(); setState("offline");
      return false;
    } finally { commandBusy.current = false; setPending(false); }
  };

  const loadEarlier = async () => {
    const before = historyBefore ?? projection?.committedHistory?.before;
    if (state !== "online" || before === undefined || loadingHistory) return;
    setLoadingHistory(true);
    try {
      const page = await client.history(before);
      if (page.messages.some((message) => message.channelId !== projection?.selectedChannelId)) throw new Error("HISTORY_SCOPE_MISMATCH");
      setEarlier((previous) => [...page.messages, ...previous.filter((message) => !page.messages.some((entry) => entry.eventId === message.eventId))]);
      setHistoryBefore(page.history.hasEarlier ? page.history.before : "");
    } catch { setNotice({ text: "Earlier messages could not be loaded. Try again when connected.", uncertain: false }); }
    finally { setLoadingHistory(false); }
  };

  const disconnect = async () => {
    generation.current += 1; readAbort.current?.abort();
    setTarget(undefined); setProjection(undefined); setEarlier([]); setHistoryBefore(undefined); setState("unpaired");
    try { await client.disconnect(); setNotice(undefined); }
    catch { setNotice({ text: "Disconnected in this browser. Revoke the session on your computer if it could not be reached.", uncertain: false }); }
  };

  const entries = projection === undefined ? [] : [
    ...earlier.filter((message) => !projection.committed.some((entry) => entry.eventId === message.eventId)), ...projection.committed,
  ];
  return { target, state, projection, entries, notice, pending, loadingHistory,
    canSubmit: state === "online" && projection?.active === true && !pending && !notice?.uncertain,
    hasEarlier: historyBefore === "" ? false : historyBefore !== undefined || projection?.committedHistory?.hasEarlier === true,
    pair, refresh, runCommand, loadEarlier, disconnect, dismissNotice: () => setNotice(undefined) };
}
