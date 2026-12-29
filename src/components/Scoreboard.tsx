import { Snapshot, TEAM_NAMES } from "@/lib/game/rules";

export default function Scoreboard({ snap, onClose }: { snap: Snapshot; onClose: () => void }) {
  const rows = [...snap.players].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div className="panel max-h-full w-full max-w-md overflow-y-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-xs uppercase text-amber-300">
          <tr>
            <th className="p-2">Operator</th>
            {snap.room.mode === "tdm" && <th>Team</th>}
            <th>Kills</th>
            <th className="pr-2">Deaths</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.id} className={p.id === snap.me.id ? "bg-amber-400/15" : ""}>
              <td className="px-2 py-1">{p.name}{!p.online && " (offline)"}</td>
              {snap.room.mode === "tdm" && <td>{TEAM_NAMES[p.team]}</td>}
              <td>{p.kills}</td>
              <td>{p.deaths}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </div>
  );
}
