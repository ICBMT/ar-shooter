import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { api, detectMode } from "@/lib/client/api";
import { goImmersive } from "@/lib/client/device";
import { createLink, Link as RoomLink } from "@/lib/client/net";
import { loadVision } from "@/lib/client/vision";
import { MELEE, MeleeId, Snapshot, TEAM_NAMES } from "@/lib/game/rules";
import Game from "./Game";
import Scanner from "./Scanner";
import Scoreboard from "./Scoreboard";

export default function RoomClient({ code }: { code: string }) {
  const [token, setToken] = useState<string | null>(null);
  const [needName, setNeedName] = useState(false);
  const [name, setName] = useState("");
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [scanning, setScanning] = useState<{ id: number; name: string } | null>(null);
  const [melee, setMelee] = useState<MeleeId>("katana");
  const [invite, setInvite] = useState({ url: "", qr: "" });
  const linkRef = useRef<RoomLink | null>(null);
  const [link, setLink] = useState<RoomLink | null>(null);
  const storageKey = `arstrike:${code}`;

  useEffect(() => {
    // Warm up the AI tracker while people are still in the lobby, so scanning and deploying are quick.
    void loadVision().catch(() => {});
  }, []);

  useEffect(() => {
    // localStorage is only readable after mount.
    const saved = localStorage.getItem(storageKey);
    setName(localStorage.getItem("arstrike:name") ?? "");
    if (saved) setToken(saved);
    else setNeedName(true);
  }, [storageKey]);

  useEffect(() => {
    if (!token) return;
    const l = createLink(code, token, setSnap, (msg) => {
      localStorage.removeItem(storageKey);
      setError(msg);
      setSnap(null);
    });
    l.onNotice = (m) => {
      setNotice(m);
      setTimeout(() => setNotice(""), 6000);
    };
    linkRef.current = l;
    setLink(l);
    return () => l.stop();
  }, [token, code, storageKey]);

  useEffect(() => {
    (async () => {
      if ((await detectMode()) === "offline") return;
      let base = window.location.href.split("#")[0];
      if (/\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(base)) {
        const info = await api("netinfo").catch(() => null);
        if (info?.data.urls?.[0]) base = `${info.data.urls[0]}/`;
      }
      const url = `${base}#/room/${code}`;
      setInvite({ url, qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }) });
    })();
  }, [code]);

  async function join(e: React.FormEvent) {
    e.preventDefault();
    const res = await api(`rooms/${code}/join`, { playerName: name }).catch(() => null);
    if (!res) return setError("Cannot reach the game server");
    if (!res.ok) return setError(res.data.error);
    const data = res.data;
    localStorage.setItem("arstrike:name", name);
    localStorage.setItem(storageKey, data.token);
    setNeedName(false);
    setError("");
    setToken(data.token);
  }

  function leave() {
    linkRef.current?.send({ t: "leave" });
    localStorage.removeItem(storageKey);
    location.hash = "#/";
  }

  if (error) {
    return (
      <main className="page flex flex-col items-center justify-center gap-4">
        <p className="text-lg text-red-400">{error}</p>
        <a href="#/" className="btn-primary">Back to base</a>
      </main>
    );
  }
  if (needName) {
    return (
      <main className="page flex items-center justify-center">
        <form onSubmit={join} className="panel w-full max-w-sm space-y-3 p-4">
          <h1 className="font-display text-2xl font-black text-amber-400">JOIN ROOM {code}</h1>
          <input className="input" placeholder="Your callsign" value={name} onChange={(e) => setName(e.target.value)} maxLength={18} required />
          <button className="btn-primary w-full">JOIN</button>
        </form>
      </main>
    );
  }
  if (!snap || !link) return <main className="page flex items-center justify-center text-zinc-400">Connecting to room {code}…</main>;

  const { room, me, players } = snap;
  if (room.status === "live") return <Game link={link} snap={snap} melee={melee} onLeave={leave} />;

  const isHost = room.hostId === me.id;
  const unscanned = players.filter((p) => !p.isBot && !p.signature);

  return (
    <main className="page">
      {scanning && (
        <Scanner
          name={scanning.name}
          onClose={() => setScanning(null)}
          onDone={(signature) => {
            link.send({ t: "scan", target: scanning.id, signature });
            setScanning(null);
          }}
        />
      )}
      <div className="mx-auto max-w-3xl space-y-3">
        <header className="flex items-center justify-between">
          <div>
            <p className="text-xs uppercase tracking-[0.3em] text-zinc-400">{room.mode === "tdm" ? "Team deathmatch" : room.mode === "training" ? "Training range" : "Free for all"} · first to {room.killLimit}</p>
            <h1 className="font-display text-3xl font-black">{room.name}</h1>
          </div>
          <button onClick={leave} className="btn-ghost">Leave</button>
        </header>

        {room.status === "ended" && (
          <section className="panel p-4">
            <h2 className="font-display text-center text-2xl font-black text-amber-400">{room.winner === "DRAW" ? "DRAW" : `${room.winner} WINS — BOOYAH!`}</h2>
            <div className="relative h-56"><Scoreboard snap={snap} onClose={() => {}} /></div>
          </section>
        )}

        {notice && <div className="panel border-amber-400 p-3 text-sm text-amber-200">{notice}</div>}

        <div className={`grid gap-3 ${room.mode === "training" ? "" : "sm:grid-cols-[1fr_220px]"}`}>
          <section className="panel p-4">
            <h2 className="mb-1 font-bold text-amber-300">SQUAD ({players.length})</h2>
            {room.mode !== "training" && (
              <p className="mb-3 text-xs text-zinc-400">Scan every player once (a friend points their phone at them while they turn around) so phones know who is who. Different-looking outfits work best.</p>
            )}
            <ul className="divide-y divide-white/10">
              {players.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-2 py-2">
                  <span className="min-w-0 truncate">
                    <span className={p.online ? "text-emerald-400" : "text-zinc-600"}>● </span>
                    {p.name} {p.id === me.id && <em className="text-xs text-zinc-400">(you)</em>} {p.id === room.hostId && <em className="text-xs text-amber-300">HOST</em>}
                    {room.mode === "tdm" && <span className="ml-2 text-xs text-cyan-300">{TEAM_NAMES[p.team]}</span>}
                  </span>
                  {p.isBot ? (
                    <span className="text-xs text-zinc-500">hologram</span>
                  ) : (
                    <button onClick={() => {
                      void goImmersive();
                      setScanning({ id: p.id, name: p.name });
                    }} className={p.signature ? "btn-ghost !text-emerald-300" : "btn-ghost !border-amber-400"}>
                      {p.signature ? "✓ Rescan" : "Scan"}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {room.mode === "tdm" && (
              <button onClick={() => link.send({ t: "team", team: me.team ? 0 : 1 })} className="btn-ghost mt-2">Switch to {TEAM_NAMES[me.team ? 0 : 1]}</button>
            )}
          </section>

          {room.mode !== "training" && invite.url && (
            <section className="panel flex flex-col items-center gap-2 p-4 text-center">
              <h2 className="font-bold text-amber-300">INVITE</h2>
              <div className="font-display text-4xl font-black tracking-[0.25em]">{code}</div>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {invite.qr && <img src={invite.qr} alt="QR code to join" className="w-44 rounded" />}
              <p className="break-all text-[11px] text-zinc-400">{invite.url}</p>
            </section>
          )}
        </div>

        <section className="panel p-4">
          <h2 className="mb-2 font-bold text-amber-300">YOUR BLADE</h2>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(Object.keys(MELEE) as MeleeId[]).map((id) => (
              <button key={id} onClick={() => setMelee(id)} className={`btn-ghost ${melee === id ? "!border-amber-400 !bg-amber-400/15" : ""}`}>
                {MELEE[id].name} · {MELEE[id].damage} dmg
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-zinc-400">Every operator also carries the 7.62 rifle, pistol, auto sidearm, 2 frags, 1 smoke and 3 bandages.</p>
        </section>

        {isHost ? (
          <div className="space-y-2">
            {room.status === "ended" && <button onClick={() => link.send({ t: "lobby" })} className="btn-ghost w-full">Back to lobby</button>}
            <button onClick={() => {
              void goImmersive();
              link.send({ t: "start" });
            }} disabled={players.length < 2} className="btn-primary w-full py-4 text-xl">
              {players.length < 2 ? "WAITING FOR PLAYERS…" : room.status === "ended" ? "PLAY AGAIN" : "START MATCH"}
            </button>
            {unscanned.length > 0 && <p className="text-center text-xs text-amber-300">Not scanned yet (they cannot be hit): {unscanned.map((p) => p.name).join(", ")}</p>}
          </div>
        ) : (
          <p className="text-center text-zinc-400">Waiting for the host to start…</p>
        )}
      </div>
    </main>
  );
}
