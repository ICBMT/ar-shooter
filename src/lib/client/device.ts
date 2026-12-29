/** Fullscreen + landscape lock. Must be called from a tap. iPhones support neither, so failures are ignored. */
export async function goImmersive() {
  if (!window.matchMedia("(pointer: coarse)").matches) return;
  try {
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen?.({ navigationUI: "hide" });
    const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    await orientation?.lock?.("landscape");
  } catch {
    /* not supported on this browser */
  }
}

export const asset = (path: string) => new URL(path, document.baseURI).href;
