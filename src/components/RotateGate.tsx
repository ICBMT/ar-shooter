import { goImmersive } from "@/lib/client/device";

/** Visible only on touch devices held in portrait (see .rotate-gate in index.css). */
export default function RotateGate() {
  return (
    <div className="rotate-gate fixed inset-0 z-50 flex-col items-center justify-center gap-5 bg-[#05070a] p-8 text-center">
      <div className="rotate-phone flex h-28 w-16 items-center justify-center rounded-xl border-4 border-amber-400 text-2xl text-amber-400">⌖</div>
      <h2 className="font-display text-3xl font-black tracking-widest text-amber-400">ROTATE YOUR PHONE</h2>
      <p className="max-w-xs text-sm text-zinc-300">AR Strike is played in landscape. If nothing happens, turn off your phone's rotation lock.</p>
      <button className="btn-primary" onClick={() => void goImmersive()}>Go fullscreen</button>
    </div>
  );
}
