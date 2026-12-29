import { useEffect, useRef, useState } from "react";
import { createVision, loadVision, switchToProcessor, Vision } from "@/lib/client/vision";
import { openCamera } from "@/lib/client/sensors";
import { drawPerson } from "@/lib/client/overlay";
import { encodeEmbedding, Gallery } from "@/lib/game/rules";

const STAGES = [
  { label: "FRONT", hint: "facing you" },
  { label: "LEFT SIDE", hint: "turned sideways" },
  { label: "BACK", hint: "facing away" },
  { label: "RIGHT SIDE", hint: "turned to the other side" },
];
const PER_VIEW = 2; // sightings averaged into one stored view
const PER_STAGE = PER_VIEW * 2;

type Sample = { emb: Float32Array; color: number[] };

function toView(samples: Sample[]) {
  const emb = new Float32Array(samples[0].emb.length);
  for (const s of samples) s.emb.forEach((v, i) => (emb[i] += v));
  const length = Math.hypot(...emb) || 1;
  const color = samples[0].color.map((_, i) => Math.round((samples.reduce((sum, s) => sum + s.color[i], 0) / samples.length) * 1000) / 1000);
  return { e: encodeEmbedding(emb.map((v) => v / length)), c: color };
}

/** Records how a player looks from all sides, so phones in this room can tell exactly who is who. */
export default function Scanner({ name, onDone, onClose }: { name: string; onDone: (gallery: Gallery) => void; onClose: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState("Starting camera…");
  const [stage, setStage] = useState(0);
  const [progress, setProgress] = useState(0);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [info, setInfo] = useState("");
  const views = useRef<Gallery>([]);
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    let alive = true;
    let stopCam: (() => void) | undefined;
    let vision: Vision | undefined;
    let raf = 0;
    let current = 0, lastSample = 0, pauseUntil = 0;
    let samples: Sample[] = [];
    views.current = [];
    let engine = "";
    setFailed(false);
    setStage(0);
    setProgress(0);
    setInfo("");

    (async () => {
      try {
        const stop = await openCamera(videoRef.current!);
        if (!alive) return stop();
        stopCam = stop;
        setStatus("Loading AI tracker (large download the first time)…");
        engine = await loadVision((m) => alive && setStatus(m));
        if (!alive) return;
        vision = createVision();
        pauseUntil = performance.now() + 800;

        const frame = (t: number) => {
          raf = requestAnimationFrame(frame);
          const video = videoRef.current!, canvas = canvasRef.current!;
          const people = vision!.update(video, [], []);
          const error = vision!.error();
          if (error) {
            setStatus(error);
            setFailed(true);
            cancelAnimationFrame(raf);
            return;
          }
          // Shows that the AI is alive even while nobody is in view.
          setInfo(`AI ${engine} · ${vision!.rate().toFixed(1)} passes/s · ${people.length} in view`);
          const w = canvas.clientWidth, h = canvas.clientHeight;
          if (canvas.width !== w || canvas.height !== h) (canvas.width = w), (canvas.height = h);
          const ctx = canvas.getContext("2d")!;
          ctx.clearRect(0, 0, w, h);
          const view = { w, h, vw: video.videoWidth || w, vh: video.videoHeight || h, zoom: 1 };
          for (const p of people) drawPerson(ctx, view, p, { ally: false, recon: false, focused: false, time: t });

          // The subject is the biggest person, clearly bigger than anyone else in shot.
          const size = (p: (typeof people)[number]) => (p.box.y1 - p.box.y0) * (p.box.x1 - p.box.x0);
          const [subject, other] = [...people].sort((a, b) => size(b) - size(a));
          if (t < pauseUntil) return;
          const stageName = STAGES[current];
          if (!subject) setStatus(`No one detected yet. Point at ${name}: ${stageName.hint}, 2–4 m away`);
          else if (subject.box.y1 - subject.box.y0 < 0.4) setStatus(`${name} is too far away. Move closer (2–4 m)`);
          else if (other && size(other) > size(subject) * 0.6) setStatus("Only one person in frame, please");
          else if (!subject.parts.torso) setStatus("Step back: chest AND hips must be in the picture");
          else {
            setStatus(`Hold steady… ${name} ${stageName.hint}`);
            if (subject.sample && subject.sample.at > lastSample) {
              lastSample = subject.sample.at;
              samples.push(subject.sample);
              setProgress(samples.length / PER_STAGE);
              if (samples.length >= PER_STAGE) {
                views.current.push(toView(samples.slice(0, PER_VIEW)), toView(samples.slice(PER_VIEW)));
                samples = [];
                current += 1;
                navigator.vibrate?.(120);
                if (current === STAGES.length) {
                  cancelAnimationFrame(raf);
                  done.current(views.current);
                  return;
                }
                setStage(current);
                setProgress(0);
                setStatus(`✓ Now ask ${name} to show their ${STAGES[current].label}`);
                pauseUntil = t + 2500;
              }
            }
          }
        };
        raf = requestAnimationFrame(frame);
      } catch (e) {
        if (!alive) return;
        setStatus(e instanceof Error ? e.message : "Camera unavailable");
        setFailed(true);
      }
    })();

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      stopCam?.();
      vision?.close();
    };
  }, [name, attempt]);

  return (
    <div className="fixed inset-0 z-40 bg-black text-white">
      <video ref={videoRef} playsInline muted className="h-full w-full object-cover" />
      <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />
      <div className="safe-x absolute inset-x-0 bottom-0 flex items-center gap-3 bg-black/75 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <div className="min-w-0 flex-1 text-center">
          <p className={`mb-1 text-sm ${failed ? "text-red-400" : ""}`}>{status}</p>
          {info && <p className="mb-1 text-[10px] text-zinc-400">{info}</p>}
          <div className="mx-auto flex max-w-md gap-1">
            {STAGES.map((s, i) => (
              <div key={s.label} className="flex-1">
                <div className="h-2 bg-white/20">
                  <div className="h-full bg-amber-400 transition-all" style={{ width: `${i < stage ? 100 : i === stage ? progress * 100 : 0}%` }} />
                </div>
                <span className={`text-[9px] ${i === stage ? "font-bold text-amber-300" : "text-zinc-400"}`}>{s.label}</span>
              </div>
            ))}
          </div>
        </div>
        {info.startsWith("AI GPU") && !failed && (
          <button
            onClick={() => {
              switchToProcessor();
              setAttempt((n) => n + 1);
            }}
            className="btn-ghost"
          >
            Use CPU mode
          </button>
        )}
        {failed && (
          <button onClick={() => setAttempt((n) => n + 1)} className="btn-ghost !border-amber-400">
            Retry
          </button>
        )}
        {stage > 0 && (
          <button onClick={() => done.current(views.current)} className="btn-ghost !text-emerald-300">
            Save now
          </button>
        )}
        <button onClick={onClose} className="btn-ghost">Cancel</button>
      </div>
    </div>
  );
}
