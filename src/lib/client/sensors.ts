// GPS, compass and gyro. All optional: the game degrades gracefully without them (e.g. laptops).
export type Sensors = {
  lat: number | null;
  lon: number | null;
  heading: number | null;
  swayX: number;
  swayY: number;
  /** Raw gyro orientation in degrees, for anchoring things in the world. Null on devices without one. */
  orientation: { alpha: number; beta: number; gamma: number } | null;
  stop: () => void;
};

type OrientationPermission = { requestPermission?: () => Promise<string> };

export function startSensors(): Sensors {
  let watch: number | null = null;
  const s: Sensors = {
    lat: null,
    lon: null,
    heading: null,
    swayX: 0,
    swayY: 0,
    orientation: null,
    stop() {
      if (watch !== null) navigator.geolocation.clearWatch(watch);
      window.removeEventListener("deviceorientationabsolute", onOrient as EventListener);
      window.removeEventListener("deviceorientation", onOrient);
      window.removeEventListener("deviceorientation", onTilt);
      window.removeEventListener("devicemotion", onMotion);
    },
  };
  function onOrient(e: DeviceOrientationEvent & { webkitCompassHeading?: number }) {
    if (typeof e.webkitCompassHeading === "number") s.heading = e.webkitCompassHeading;
    else if (e.absolute && e.alpha !== null) s.heading = (360 - e.alpha) % 360;
  }
  // Kept apart from the compass events: mixing absolute and relative angles would make the world jump.
  function onTilt(e: DeviceOrientationEvent) {
    if (e.alpha !== null && e.beta !== null && e.gamma !== null) s.orientation = { alpha: e.alpha, beta: e.beta, gamma: e.gamma };
  }
  function onMotion(e: DeviceMotionEvent) {
    const r = e.rotationRate;
    if (!r) return;
    s.swayX = s.swayX * 0.8 + (r.beta ?? 0) * 0.2;
    s.swayY = s.swayY * 0.8 + (r.alpha ?? 0) * 0.2;
  }
  // iOS requires these prompts to originate from a tap (this is called from the Deploy button).
  for (const E of [window.DeviceOrientationEvent, window.DeviceMotionEvent] as unknown as OrientationPermission[]) {
    E?.requestPermission?.().catch(() => {});
  }
  window.addEventListener("deviceorientationabsolute", onOrient as EventListener);
  window.addEventListener("deviceorientation", onOrient);
  window.addEventListener("deviceorientation", onTilt);
  window.addEventListener("devicemotion", onMotion);
  watch =
    navigator.geolocation?.watchPosition(
      (p) => {
        s.lat = p.coords.latitude;
        s.lon = p.coords.longitude;
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 1000 },
    ) ?? null;
  return s;
}

export function bearingTo(lat1: number, lon1: number, lat2: number, lon2: number) {
  const rad = Math.PI / 180;
  const y = (lon2 - lon1) * rad * Math.cos(((lat1 + lat2) / 2) * rad);
  const x = (lat2 - lat1) * rad;
  return { bearing: (Math.atan2(y, x) / rad + 360) % 360, meters: Math.hypot(x, y) * 6371000 };
}

export async function openCamera(video: HTMLVideoElement) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Camera blocked: phones need HTTPS. Start the server with ./start.sh and open the https:// address.");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  video.srcObject = stream;
  await video.play();
  return () => stream.getTracks().forEach((t) => t.stop());
}
