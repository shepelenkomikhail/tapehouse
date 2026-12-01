import type { GroupLibrary, InboxResponse, PlaylistOp, SearchResponse, SearchResult, Track } from "../../shared/types";
import { getWebApp } from "./telegram";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const headers: Record<string, string> = {};
  const initData = getWebApp()?.initData;
  if (initData) {
    headers.authorization = `tma ${initData}`; // every call proves who the Telegram user is
  }
  if (init?.body !== undefined) {
    headers["content-type"] = "application/json";
  }

  const response = await fetch(path, {
    method: init?.method ?? "GET",
    headers,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });

  const payload = (await response.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!response.ok) {
    throw new ApiError(response.status, payload.error ?? `Request failed (${response.status}).`, payload.code);
  }
  return payload;
}

export const api = {
  getInbox: (onlyInbox = false) => request<InboxResponse>(onlyInbox ? "/api/inbox?only=inbox" : "/api/inbox"),
  /** Prepares a track for Telegram's "share to chat" picker; returns the prepared message id. */
  prepareShare: (track: Track) =>
    request<{ id: string }>("/api/share", {
      method: "POST",
      body: { fileId: track.fileId, sig: track.sig, kind: track.kind, title: track.title },
    }),
  ackInbox: (trackIds: string[]) =>
    request<{ remaining: number }>("/api/inbox", { method: "POST", body: { trackIds } }),
  getGroup: (chatId: string) => request<GroupLibrary>(`/api/group?chat=${encodeURIComponent(chatId)}`),
  groupOp: (chatId: string, op: PlaylistOp) =>
    request<GroupLibrary>(`/api/group?chat=${encodeURIComponent(chatId)}`, { method: "POST", body: op }),
  importHistory: (chatId: string, from: number, misses: number) =>
    request<{
      next: number;
      misses: number;
      last: number | null;
      found: number;
      added: number;
      done: boolean;
      retryAfter: number;
    }>(`/api/import?chat=${encodeURIComponent(chatId)}`, { method: "POST", body: { from, misses } }),
  report: (event: string, detail: string, client: Record<string, string | number | boolean | null>) =>
    request<{ ok: boolean }>("/api/log", { method: "POST", body: { event, detail: detail.slice(0, 2000), client } }),
  searchMusic: (query: string) => request<SearchResponse>(`/api/search?q=${encodeURIComponent(query)}`),
  /** The bot sends the found track to the user's chat; the returned Track goes into the Inbox. */
  addFound: (result: Pick<SearchResult, "source" | "id">) =>
    request<{ track: Track }>("/api/search", { method: "POST", body: { source: result.source, id: result.id } }),
  sendToChat: (title: string, tracks: Track[]) =>
    request<{ sent: number }>("/api/send", {
      method: "POST",
      body: { title, tracks: tracks.map(({ fileId, sig, kind }) => ({ fileId, sig, kind })) },
    }),
};

export function streamUrl(track: Track) {
  return `/api/stream?f=${encodeURIComponent(track.fileId)}&s=${encodeURIComponent(track.sig)}`;
}
