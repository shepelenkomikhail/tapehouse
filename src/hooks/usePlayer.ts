import { useCallback, useEffect, useRef, useState } from "react";
import { smartShuffle } from "../../shared/playlist-ops";
import type { Playlist, Track } from "../../shared/types";
import { streamUrl } from "../lib/api";
import { loadSetting, saveSetting } from "../lib/cloud-storage";

export type PlaylistRef =
  | { kind: "personal"; playlistId: string }
  | { kind: "group"; chatId: string; playlistId: string }
  /** "All music": every song from every playlist, once. Read-only, built on the fly. */
  | { kind: "all"; playlistId: "all" };

export const ALL_REF: PlaylistRef = { kind: "all", playlistId: "all" };

export function sameRef(a: PlaylistRef | null, b: PlaylistRef | null) {
  return (
    !!a &&
    !!b &&
    a.kind === b.kind &&
    a.playlistId === b.playlistId &&
    (a.kind !== "group" || a.chatId === (b as { chatId: string }).chatId)
  );
}

/** One entry of the play queue. `key` is unique even when the same track is queued twice. */
export interface QueueItem {
  key: string;
  track: Track;
}

export interface PlayerState {
  /** The playlist the music came from (for "playing here" marks); the queue may differ from it. */
  source: PlaylistRef | null;
  track: Track | null;
  playing: boolean;
  buffering: boolean;
  time: number;
  duration: number;
  error: string | null;
  /** Plays in a random order for this session only; the playlist's saved order is untouched. */
  shuffle: boolean;
  /** What plays, in order: tracks before `currentKey` were played, the ones after are up next. */
  queue: QueueItem[];
  currentKey: string | null;
}

/** Where listening stopped, so reopening the app shows the player ready to continue. */
interface ResumePoint {
  source: PlaylistRef;
  trackId: string;
  time: number;
  shuffle?: boolean;
  /** When it was saved (ms), so the newer of the device copy and the synced copy wins. */
  at: number;
}

// Not "tapehouse:…": that prefix is the browser fallback for CloudStorage, whose cleanup would remove it.
const LOCAL_RESUME_KEY = "tapehouse.resume";
const CLOUD_SAVE_EVERY_MS = 20_000;

function parseResume(raw: string | null | undefined): ResumePoint | null {
  if (!raw) {
    return null;
  }
  try {
    const value = JSON.parse(raw) as ResumePoint;
    return value && value.source && typeof value.trackId === "string" ? value : null;
  } catch {
    return null;
  }
}

function readLocalResume() {
  try {
    return parseResume(localStorage.getItem(LOCAL_RESUME_KEY));
  } catch {
    return null;
  }
}

function writeLocalResume(value: ResumePoint | null) {
  try {
    if (value) {
      localStorage.setItem(LOCAL_RESUME_KEY, JSON.stringify(value));
    } else {
      localStorage.removeItem(LOCAL_RESUME_KEY);
    }
  } catch {
    // storage blocked: resume just won't survive a restart on this device
  }
}

/** Queue items for a playlist's tracks; their key is the track id, so they can be matched later. */
const itemsOf = (tracks: Track[]): QueueItem[] => tracks.map((track) => ({ key: track.id, track }));

/** Smart-shuffles queue items (no artist twice in a row when avoidable). */
function shuffleItems(items: QueueItem[]) {
  const byTrack = new Map<Track, QueueItem[]>();
  for (const item of items) {
    byTrack.set(item.track, [...(byTrack.get(item.track) ?? []), item]);
  }
  return smartShuffle(items.map((item) => item.track)).map((track) => byTrack.get(track)!.shift()!);
}

const sameItems = (a: QueueItem[], b: QueueItem[]) =>
  a.length === b.length && a.every((item, index) => item.key === b[index].key && item.track === b[index].track);

let extraCounter = 0;
/** Key for a track added by hand (Play next), unique even if that track is already queued. */
const extraKey = () => `next:${(extraCounter += 1)}`; // track ids never contain ":"

/**
 * Plays a queue of tracks with a single <audio> element.
 *
 * Starting a playlist fills the queue from it (or from the search results it was started from).
 * Until the queue is edited by hand it follows its playlist, so reordering the playlist or tracks
 * that are still loading change what plays next. After a hand edit (reorder, Play next, remove)
 * the queue keeps its own order, and only tracks newly added to the playlist are appended.
 */
export function usePlayer(resolve: (ref: PlaylistRef) => Playlist | undefined) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;

  const [state, setStateRaw] = useState<PlayerState>({
    source: null,
    track: null,
    playing: false,
    buffering: false,
    time: 0,
    duration: 0,
    error: null,
    shuffle: false,
    queue: [],
    currentKey: null,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  /** Updates state and the ref at once, so several calls in a row see each other's changes. */
  const setState = useCallback((update: (current: PlayerState) => PlayerState) => {
    stateRef.current = update(stateRef.current);
    setStateRaw(stateRef.current);
  }, []);

  /** The playlist the queue follows (null for a queue of search results), and whether it was edited. */
  const followRef = useRef<{ source: PlaylistRef | null; edited: boolean }>({ source: null, edited: false });
  /** The queue in its unshuffled order, so turning shuffle off restores it. */
  const baseRef = useRef<QueueItem[]>([]);
  /** A saved spot waiting for its playlist to load (group playlists arrive after startup). */
  const pendingResumeRef = useRef<ResumePoint | null>(null);
  /** Position to jump to once the restored track's audio is loaded. */
  const pendingSeekRef = useRef<number | null>(null);
  /** Set once the user does anything with the player; until then a restored spot isn't re-saved. */
  const interactedRef = useRef(false);

  const getAudio = useCallback(() => {
    if (!audioRef.current) {
      audioRef.current = new Audio();
      audioRef.current.preload = "auto";
    }
    return audioRef.current;
  }, []);

  /** Fills the queue for starting `track` from `tracks` (shuffled if shuffle is on). */
  const fillQueue = useCallback((tracks: Track[], track: Track) => {
    let base = itemsOf(tracks);
    if (!base.some((item) => item.key === track.id)) {
      base = [{ key: track.id, track }, ...base];
    }
    baseRef.current = base;
    if (!stateRef.current.shuffle) {
      return base;
    }
    const first = base.find((item) => item.key === track.id)!;
    return [first, ...shuffleItems(base.filter((item) => item !== first))];
  }, []);

  /** Loads and plays one queue item; the queue itself is left as it is. */
  const start = useCallback(
    (item: QueueItem) => {
      interactedRef.current = true;
      pendingResumeRef.current = null;
      pendingSeekRef.current = null;
      const audio = getAudio();
      const url = streamUrl(item.track);
      if (!audio.src.endsWith(url)) {
        audio.src = url;
      }
      setState((current) => ({
        ...current,
        track: item.track,
        currentKey: item.key,
        time: 0,
        duration: item.track.durationSec,
        buffering: true,
        error: null,
      }));
      audio.play().catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") {
          return; // superseded by another play() call
        }
        setState((current) => ({ ...current, playing: false, buffering: false }));
      });
    },
    [getAudio, setState],
  );

  /**
   * Plays `track` from a playlist. With `tracks` (e.g. the search results it was picked from) the
   * queue is exactly those tracks; otherwise it's the whole playlist and follows it.
   */
  const play = useCallback(
    (source: PlaylistRef, track: Track, options?: { tracks?: Track[] }) => {
      const tracks = options?.tracks ?? resolveRef.current(source)?.tracks ?? [track];
      followRef.current = { source: options?.tracks ? null : source, edited: false };
      const queue = fillQueue(tracks, track);
      setState((current) => ({ ...current, source, queue }));
      start(queue.find((item) => item.key === track.id)!);
    },
    [fillQueue, setState, start],
  );

  const indexOfCurrent = () => {
    const { queue, currentKey } = stateRef.current;
    return queue.findIndex((item) => item.key === currentKey);
  };

  const step = useCallback(
    (offset: 1 | -1) => {
      const { queue } = stateRef.current;
      const next = queue[indexOfCurrent() + offset];
      if (next) {
        start(next);
      } else if (offset === 1) {
        getAudio().pause();
      }
    },
    [getAudio, start],
  );

  /** Plays a queue item right away (tapped in the queue list), keeping the queue as it is. */
  const jumpTo = useCallback(
    (key: string) => {
      const item = stateRef.current.queue.find((entry) => entry.key === key);
      if (item) {
        start(item);
      }
    },
    [start],
  );

  /** Puts a track right after the one playing now. Returns false when nothing is playing. */
  const playNext = useCallback(
    (track: Track) => {
      const { queue, currentKey } = stateRef.current;
      if (!currentKey) {
        return false;
      }
      interactedRef.current = true;
      const item = { key: extraKey(), track };
      const insertAfter = (items: QueueItem[]) => {
        const index = items.findIndex((entry) => entry.key === currentKey);
        return index < 0 ? [...items, item] : [...items.slice(0, index + 1), item, ...items.slice(index + 1)];
      };
      baseRef.current = insertAfter(baseRef.current);
      followRef.current = { ...followRef.current, edited: true };
      setState((current) => ({ ...current, queue: insertAfter(queue) }));
      return true;
    },
    [setState],
  );

  /** New queue order from the queue list (drag and drop); the same keys, rearranged. */
  const reorderQueue = useCallback(
    (keys: string[]) => {
      const byKey = new Map(stateRef.current.queue.map((item) => [item.key, item]));
      const queue = keys.map((key) => byKey.get(key)).filter((item): item is QueueItem => Boolean(item));
      if (queue.length !== byKey.size) {
        return;
      }
      interactedRef.current = true;
      baseRef.current = queue; // a hand-made order is kept when shuffle is turned off
      followRef.current = { ...followRef.current, edited: true };
      setState((current) => ({ ...current, queue }));
    },
    [setState],
  );

  const removeFromQueue = useCallback(
    (key: string) => {
      if (key === stateRef.current.currentKey) {
        return;
      }
      interactedRef.current = true;
      baseRef.current = baseRef.current.filter((item) => item.key !== key);
      followRef.current = { ...followRef.current, edited: true };
      setState((current) => ({ ...current, queue: current.queue.filter((item) => item.key !== key) }));
    },
    [setState],
  );

  const toggleShuffle = useCallback(() => {
    const { shuffle, queue, currentKey } = stateRef.current;
    interactedRef.current = true;
    if (shuffle) {
      // Back to the playlist's (or the hand-made) order, from the track playing now.
      setState((current) => ({ ...current, shuffle: false, queue: baseRef.current.length ? baseRef.current : queue }));
      return;
    }
    const currentItem = queue.find((item) => item.key === currentKey);
    const others = queue.filter((item) => item !== currentItem);
    setState((current) => ({
      ...current,
      shuffle: true,
      queue: currentItem ? [currentItem, ...shuffleItems(others)] : shuffleItems(queue),
    }));
  }, [setState]);

  /** Picks where "Play" on a whole playlist starts: a random track when shuffle is on. */
  const firstTrack = useCallback((playlist: Playlist) => {
    if (!stateRef.current.shuffle || playlist.tracks.length === 0) {
      return playlist.tracks[0];
    }
    return playlist.tracks[Math.floor(Math.random() * playlist.tracks.length)];
  }, []);

  /** Plays a playlist in a fresh random order (session only), starting from a random track. */
  const playShuffled = useCallback(
    (source: PlaylistRef) => {
      const playlist = resolveRef.current(source);
      if (!playlist || playlist.tracks.length === 0) {
        return;
      }
      const first = playlist.tracks[Math.floor(Math.random() * playlist.tracks.length)];
      setState((current) => ({ ...current, shuffle: true }));
      play(source, first);
    },
    [play, setState],
  );

  const toggle = useCallback(() => {
    const audio = getAudio();
    const { track } = stateRef.current;
    if (!track) {
      return;
    }
    interactedRef.current = true;
    if (!audio.getAttribute("src")) {
      // A restored track: load it only now, then jump to where listening stopped.
      audio.src = streamUrl(track);
      setState((current) => ({ ...current, buffering: true, error: null }));
    }
    if (audio.paused) {
      void audio.play().catch(() => undefined);
    } else {
      audio.pause();
    }
  }, [getAudio, setState]);

  const seek = useCallback(
    (seconds: number) => {
      interactedRef.current = true;
      const audio = getAudio();
      if (audio.getAttribute("src") && pendingSeekRef.current === null) {
        audio.currentTime = seconds;
      } else {
        pendingSeekRef.current = seconds; // restored track not loaded yet
      }
      setState((current) => ({ ...current, time: seconds }));
    },
    [getAudio, setState],
  );

  const previous = useCallback(() => {
    if (stateRef.current.time > 4) {
      seek(0);
    } else {
      step(-1);
    }
  }, [seek, step]);

  const stop = useCallback(() => {
    const audio = getAudio();
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    followRef.current = { source: null, edited: false };
    baseRef.current = [];
    interactedRef.current = true;
    pendingResumeRef.current = null;
    pendingSeekRef.current = null;
    setState((current) => ({
      ...current,
      source: null,
      track: null,
      playing: false,
      time: 0,
      queue: [],
      currentKey: null,
    }));
  }, [getAudio, setState]);

  // ---------- Keep the queue in step with its playlist ----------

  useEffect(() => {
    const { source, edited } = followRef.current;
    const { queue, currentKey, shuffle } = stateRef.current;
    const playlist = source ? resolve(source) : undefined;
    if (!playlist || !currentKey) {
      return;
    }
    const fresh = itemsOf(playlist.tracks);
    const known = new Set(queue.map((item) => item.key));
    const added = fresh.filter((item) => !known.has(item.key));
    let next: QueueItem[];
    if (edited || shuffle) {
      // Keep the queue's order; refresh changed tracks, drop removed ones, append new ones.
      const byKey = new Map(fresh.map((item) => [item.key, item]));
      const kept = queue
        .map((item) => (item.key.startsWith("next:") || item.key === currentKey ? item : byKey.get(item.key)))
        .filter((item): item is QueueItem => Boolean(item));
      next = [...kept, ...(shuffle ? shuffleItems(added) : added)];
      baseRef.current = [
        ...baseRef.current
          .map((item) => (item.key.startsWith("next:") || item.key === currentKey ? item : byKey.get(item.key)))
          .filter((item): item is QueueItem => Boolean(item)),
        ...added,
      ];
    } else {
      next = fresh;
      if (!fresh.some((item) => item.key === currentKey)) {
        // The playing track left the playlist: keep it where it was, so Next still works.
        const old = queue.findIndex((item) => item.key === currentKey);
        if (old >= 0) {
          next = [...fresh.slice(0, old), queue[old], ...fresh.slice(old)];
        }
      }
      baseRef.current = next;
    }
    if (!sameItems(next, queue)) {
      setState((current) => ({ ...current, queue: next }));
    }
  }, [resolve, setState]);

  // ---------- Remember where listening stopped ----------

  /** Shows the saved track in the player, paused at the saved spot, once its playlist is loaded. */
  const tryRestore = useCallback(() => {
    const saved = pendingResumeRef.current;
    if (!saved) {
      return;
    }
    if (interactedRef.current) {
      pendingResumeRef.current = null; // the user already started something else
      return;
    }
    const playlist = resolveRef.current(saved.source);
    const track = playlist?.tracks.find((item) => item.id === saved.trackId);
    if (!playlist || !track) {
      return; // not loaded yet (or gone); try again when playlists change
    }
    pendingResumeRef.current = null;
    pendingSeekRef.current = saved.time > 0 ? saved.time : null;
    followRef.current = { source: saved.source, edited: false };
    stateRef.current = { ...stateRef.current, shuffle: Boolean(saved.shuffle) };
    const queue = fillQueue(playlist.tracks, track);
    setState((current) => ({
      ...current,
      source: saved.source,
      track,
      currentKey: track.id,
      queue,
      playing: false,
      buffering: false,
      time: saved.time,
      duration: track.durationSec,
      error: null,
      shuffle: Boolean(saved.shuffle),
    }));
  }, [fillQueue, setState]);

  // Load the saved spot: this device's copy right away, the synced one (other devices) when it arrives.
  useEffect(() => {
    const local = readLocalResume();
    pendingResumeRef.current = local;
    tryRestore();
    let cancelled = false;
    loadSetting("resume")
      .then((raw) => {
        const synced = parseResume(raw);
        if (cancelled || !synced || interactedRef.current || (local && local.at >= synced.at)) {
          return;
        }
        pendingResumeRef.current = synced; // newer, e.g. from listening on another device
        tryRestore();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tryRestore]);

  // Group playlists load after startup: retry whenever the playlists change.
  useEffect(() => {
    tryRestore();
  }, [resolve, tryRestore]);

  const lastLocalSave = useRef(0);
  const lastCloudSave = useRef(0);
  const saveResume = useCallback((toCloud: boolean) => {
    const { source, track, time, shuffle } = stateRef.current;
    if (!interactedRef.current) {
      return; // nothing new since the saved spot was restored (or it's still loading)
    }
    const value: ResumePoint | null =
      source && track ? { source, trackId: track.id, time: Math.floor(time), shuffle: shuffle || undefined, at: Date.now() } : null;
    writeLocalResume(value);
    lastLocalSave.current = Date.now();
    if (toCloud) {
      lastCloudSave.current = Date.now();
      void saveSetting("resume", value ? JSON.stringify(value) : "").catch(() => undefined);
    }
  }, []);

  // Save on every track/playlist/shuffle/pause change, and while playing every few seconds
  // (device) or every 20 s (synced), so closing the app at any moment loses almost nothing.
  useEffect(() => {
    saveResume(true);
  }, [state.track?.id, state.source, state.shuffle, state.playing, saveResume]);

  useEffect(() => {
    if (!state.playing) {
      return;
    }
    const now = Date.now();
    if (now - lastLocalSave.current >= 3000) {
      saveResume(now - lastCloudSave.current >= CLOUD_SAVE_EVERY_MS);
    }
  }, [state.time, state.playing, saveResume]);

  useEffect(() => {
    const flush = () => {
      if (document.visibilityState === "hidden" || !document.visibilityState) {
        saveResume(true);
      }
    };
    document.addEventListener("visibilitychange", flush);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", flush);
      window.removeEventListener("pagehide", flush);
    };
  }, [saveResume]);

  useEffect(() => {
    const audio = getAudio();
    const update = (patch: Partial<PlayerState>) => setState((current) => ({ ...current, ...patch }));

    const handlers: Record<string, () => void> = {
      play: () => update({ playing: true }),
      playing: () => update({ playing: true, buffering: false }),
      pause: () => update({ playing: false }),
      waiting: () => update({ buffering: true }),
      canplay: () => update({ buffering: false }),
      timeupdate: () => {
        if (pendingSeekRef.current === null) {
          update({ time: audio.currentTime });
        }
      },
      loadedmetadata: () => {
        if (pendingSeekRef.current !== null) {
          audio.currentTime = pendingSeekRef.current; // continue a restored track where it stopped
          pendingSeekRef.current = null;
        }
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          update({ duration: audio.duration });
        }
      },
      ended: () => step(1),
      error: () => {
        if (!audio.getAttribute("src")) {
          return;
        }
        update({
          playing: false,
          buffering: false,
          error: "stream", // translated by the UI
        });
      },
    };

    for (const [event, handler] of Object.entries(handlers)) {
      audio.addEventListener(event, handler);
    }
    return () => {
      for (const [event, handler] of Object.entries(handlers)) {
        audio.removeEventListener(event, handler);
      }
    };
  }, [getAudio, setState, step]);

  // Lock-screen / headphone controls.
  useEffect(() => {
    if (!("mediaSession" in navigator) || !state.track) {
      return;
    }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: state.track.title,
      artist: state.track.performer,
      album: state.source ? resolveRef.current(state.source)?.title : undefined,
    });
    navigator.mediaSession.setActionHandler("play", toggle);
    navigator.mediaSession.setActionHandler("pause", toggle);
    navigator.mediaSession.setActionHandler("nexttrack", () => step(1));
    navigator.mediaSession.setActionHandler("previoustrack", previous);
    navigator.mediaSession.setActionHandler("seekto", (details) => {
      if (details.seekTime !== undefined) {
        seek(details.seekTime);
      }
    });
  }, [state.track, state.source, toggle, step, previous, seek]);

  return {
    state,
    play,
    toggle,
    next: () => step(1),
    previous,
    seek,
    stop,
    toggleShuffle,
    playShuffled,
    firstTrack,
    playNext,
    jumpTo,
    reorderQueue,
    removeFromQueue,
    clearError: () => setState((current) => ({ ...current, error: null })),
  };
}
