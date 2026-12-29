// Room sync over plain HTTP(S) polling: works on localhost, LAN and any host without extra servers.
import { api } from "./api";
import type { Action, Gallery, GameEvent, Snapshot, WeaponId } from "@/lib/game/rules";

export type Presence = { weapon: WeaponId; lat: number | null; lon: number | null; heading: number | null };

export function createLink(code: string, token: string, onSnapshot: (s: Snapshot) => void, onFatal: (msg: string) => void) {
  let queue: Action[] = [];
  let since = -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let stopped = false;
  let interval = 800;
  // Scanned appearance galleries are big, so the server sends each version only once.
  const galleries = new Map<number, Gallery>();
  const sigs: Record<string, number> = {};
  const listeners = new Set<(events: GameEvent[], snap: Snapshot) => void>();

  const link = {
    presence: { weapon: "pistol", lat: null, lon: null, heading: null } as Presence,
    onNotice: (() => {}) as (msg: string) => void,
    online: true,
    send(action: Action) {
      // Leaving must survive the screen closing, so it is sent on its own right away.
      if (action.t === "leave") {
        stopped = true;
        clearTimeout(timer);
        void api(`rooms/${code}/sync`, { token, since, actions: [action], ...link.presence }, true).catch(() => {});
        return;
      }
      queue.push(action);
      void flush();
    },
    subscribe(fn: (events: GameEvent[], snap: Snapshot) => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };

  async function flush() {
    if (busy || stopped) return;
    busy = true;
    clearTimeout(timer);
    const actions = queue;
    queue = [];
    try {
      const res = await api(`rooms/${code}/sync`, { token, since, actions, sigs, ...link.presence });
      const data = res.data;
      if (stopped) return;
      if (res.status === 401 || res.status === 404) {
        link.stop();
        onFatal(data.error);
      } else if (data.left) {
        link.stop();
      } else if (res.ok) {
        const snap = data as Snapshot;
        since = snap.cursor;
        for (const p of snap.players) {
          if (p.signature) {
            galleries.set(p.id, p.signature);
            sigs[p.id] = p.sigv;
          } else if (p.sigv) p.signature = galleries.get(p.id) ?? null;
        }
        link.online = true;
        interval = snap.room.status === "live" ? 140 : 800;
        onSnapshot(snap);
        if (snap.events.length) listeners.forEach((fn) => fn(snap.events, snap));
        if (snap.notice) link.onNotice(snap.notice);
      }
    } catch {
      link.online = false;
      // Retry one-off commands, but never replay combat from a dropped packet.
      queue = [...actions.filter((a) => a.t === "scan" || a.t === "start" || a.t === "lobby"), ...queue];
      interval = 1000;
    } finally {
      busy = false;
      if (!stopped) timer = setTimeout(flush, queue.length && link.online ? 0 : interval);
    }
  }

  void flush();
  return link;
}
export type Link = ReturnType<typeof createLink>;
