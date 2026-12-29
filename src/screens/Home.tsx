import { useEffect, useState } from "react";
import { api, detectMode } from "@/lib/client/api";
import { asset, goImmersive } from "@/lib/client/device";

type OpenRoom = { code: string; name: string; mode: string; status: string; count: number };

export default function HomePage() {
  const [offline, setOffline] = useState(false);
  const [name, setName] = useState("");
  const [roomName, setRoomName] = useState("");
  const [mode, setMode] = useState("ffa");
  const [killLimit, setKillLimit] = useState(10);
  const [code, setCode] = useState("");
  const [open, setOpen] = useState<OpenRoom[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // localStorage is only readable after mount.
    setName(localStorage.getItem("arstrike:name") ?? "");
    void detectMode().then((m) => setOffline(m === "offline"));
    const load = () => api("rooms").then((r) => setOpen(r.data.rooms ?? [])).catch(() => {});
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, []);

  const openRoom = (target: string) => {
    location.hash = `#/room/${encodeURIComponent(target)}`;
  };

  async function enter(path: string, body: object) {
    void goImmersive();
    setBusy(true);
    setError("");
    try {
      const res = await api(path, body);
      if (!res.ok) throw new Error(res.data.error);
      localStorage.setItem("arstrike:name", name);
      localStorage.setItem(`arstrike:${res.data.code}`, res.data.token);
      openRoom(res.data.code);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
      setBusy(false);
    }
  }

  function join(target: string) {
    if (!target.trim()) return setError("Enter a room code");
    if (localStorage.getItem(`arstrike:${target}`)) return openRoom(target);
    if (!name.trim()) return setError("Enter your callsign first");
    void enter(`rooms/${encodeURIComponent(target)}/join`, { playerName: name });
  }

  const create = (m: string) => {
    if (!name.trim()) return setError("Enter your callsign first");
    void enter("rooms", { playerName: name, roomName, mode: m, killLimit });
  };

  return (
    <main className="page !p-0">
      <div
        className="relative flex min-h-[38vh] items-end bg-zinc-900 bg-cover bg-center pb-3"
        style={{ backgroundImage: `linear-gradient(to bottom, rgba(5,7,10,.1), #05070a), url(${asset("images/hero.jpg")})` }}
      >
        <div className="safe-x mx-auto w-full max-w-4xl">
          <p className="text-[10px] font-bold uppercase tracking-[0.4em] text-teal-300 sm:text-xs">Mixed-reality multiplayer shooter</p>
          <h1 className="font-display text-5xl font-black leading-none sm:text-7xl">AR<span className="text-amber-400">STRIKE</span></h1>
        </div>
      </div>

      <div className="safe-x mx-auto grid max-w-4xl gap-3 py-3 sm:grid-cols-2">
        {offline && (
          <p className="panel border-amber-400/60 p-3 text-sm text-amber-200 sm:col-span-2">
            No game server found, so only solo training works here. For multiplayer, run <code>./start.sh</code> on your laptop and open the address it prints.
          </p>
        )}
        <section className="panel space-y-2.5 p-4">
          <label className="block text-xs font-bold uppercase text-zinc-400">
            Callsign
            <input className="input mt-1" value={name} onChange={(e) => setName(e.target.value)} maxLength={18} placeholder="e.g. Raven" />
          </label>
          <h2 className="pt-2 font-bold text-amber-300">CREATE ROOM</h2>
          <input className="input" value={roomName} onChange={(e) => setRoomName(e.target.value)} maxLength={18} placeholder="Room name (optional)" />
          <div className="grid grid-cols-2 gap-2">
            <select className="input" value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Game mode">
              <option value="ffa">Free for all</option>
              <option value="tdm">Team deathmatch</option>
            </select>
            <select className="input" value={killLimit} onChange={(e) => setKillLimit(Number(e.target.value))} aria-label="Kill goal">
              {[5, 10, 20, 30].map((n) => (
                <option key={n} value={n}>First to {n}</option>
              ))}
            </select>
          </div>
          <button disabled={busy} onClick={() => create(mode)} className="btn-primary w-full">CREATE ROOM</button>
          <button disabled={busy} onClick={() => create("training")} className="btn-ghost w-full">Solo training range (holographic targets)</button>
        </section>

        <section className="panel space-y-2.5 p-4">
          <h2 className="font-bold text-amber-300">JOIN ROOM</h2>
          <form className="flex gap-2" onSubmit={(e) => (e.preventDefault(), join(code.trim().toUpperCase()))}>
            <input className="input font-mono uppercase tracking-widest" value={code} onChange={(e) => setCode(e.target.value)} maxLength={5} placeholder="CODE" />
            <button disabled={busy} className="btn-primary">JOIN</button>
          </form>
          {error && <p className="text-sm text-red-400">{error}</p>}
          <h3 className="pt-1 text-xs font-bold uppercase text-zinc-400">Active rooms</h3>
          {open.length === 0 && <p className="text-sm text-zinc-500">No rooms yet. Create the first one.</p>}
          <ul className="space-y-2">
            {open.map((r) => (
              <li key={r.code}>
                <button onClick={() => join(r.code)} disabled={busy} className="btn-ghost flex w-full items-center justify-between !text-left">
                  <span>
                    <b>{r.name}</b>
                    <span className="block text-xs text-zinc-400">{r.mode === "tdm" ? "Teams" : "FFA"} · {r.status === "live" ? "In match" : "Lobby"} · {r.code}</span>
                  </span>
                  <span className="text-amber-300">{r.count} ▶</span>
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section className="panel p-4 text-sm text-zinc-300 sm:col-span-2">
          <h2 className="mb-2 font-bold text-amber-300">HOW TO PLAY</h2>
          <ol className="list-decimal space-y-1 pl-5">
            <li>Hold your phone sideways. Create a room; friends join by code or QR. Every room is completely separate.</li>
            <li>Scan each other in the lobby so phones recognise who is who.</li>
            <li>Aim your camera at an opponent and fire. Kills resupply ammo; 3 kills charge a one-time Recon Pulse.</li>
            <li>Laptop keys: Space fire · R reload · Q aim · 1-4 weapons · G frag · T smoke · H bandage · F inspect · E recon · Tab score.</li>
          </ol>
          <p className="mt-2 text-xs text-zinc-500">Camera needs HTTPS (or localhost). No Bluetooth required. Play in a safe open space and only with people who agreed to play.</p>
        </section>
      </div>
    </main>
  );
}
