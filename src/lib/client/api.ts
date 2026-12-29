// Talks to the game server. If the page is served without one (static hosting or preview),
// the same engine runs inside the browser so solo training still works.
import { createRoom, GameError, joinRoom, listRooms, sync } from "@/lib/game/engine";
import type { SyncRequest } from "@/lib/game/rules";

let mode: Promise<"server" | "offline"> | undefined;

export function detectMode() {
  mode ??= fetch("./api/health", { cache: "no-store", signal: timeoutSignal(4000) })
    .then((r) => r.json())
    .then((d) => (d?.game === "ar-strike" ? ("server" as const) : ("offline" as const)))
    .catch(() => "offline" as const);
  return mode;
}

/** AbortSignal.timeout is missing on older phones. */
export function timeoutSignal(ms: number) {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApiResult = { ok: boolean; status: number; data: any };

export async function api(path: string, body?: object, keepalive = false): Promise<ApiResult> {
  if ((await detectMode()) === "offline") return local(path, body);
  const res = await fetch(`./api/${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: keepalive ? undefined : timeoutSignal(6000),
    keepalive,
  });
  return { ok: res.ok, status: res.status, data: await res.json() };
}

function local(path: string, body?: object): ApiResult {
  try {
    const input = (body ?? {}) as Record<string, unknown>;
    const [, code, verb] = path.split("/");
    let data: unknown;
    if (path === "rooms") {
      if (!body) data = { rooms: listRooms() };
      else if (input.mode !== "training") throw new GameError("Multiplayer needs the game server: run ./start.sh on your laptop.");
      else data = createRoom(input);
    } else if (verb === "join") data = joinRoom(code, input.playerName);
    else if (verb === "sync") data = sync(code, input as unknown as SyncRequest);
    else data = { urls: [] };
    return { ok: true, status: 200, data: structuredClone(data) };
  } catch (e) {
    const status = e instanceof GameError ? e.status : 500;
    return { ok: false, status, data: { error: e instanceof Error ? e.message : "Error" } };
  }
}
