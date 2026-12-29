// Fetches the AI files with visible progress and keeps them on the device.
// The browser's normal HTTP cache is switched off for a self-signed LAN certificate, so without this
// every phone would download everything again on every visit.
const CACHE = "ar-strike-ai-v1";

export async function download(url: string, onProgress: (amount: string) => void): Promise<Uint8Array> {
  // Cache Storage is unavailable in some private windows; downloading still works there.
  const cache = await globalThis.caches?.open(CACHE).catch(() => undefined);
  const saved = await cache?.match(url).catch(() => undefined);
  if (saved) {
    const current = await fetch(url, { method: "HEAD", cache: "no-store" })
      .then((r) => r.headers.get("etag"))
      .catch(() => null);
    if (!current || current === saved.headers.get("etag")) return new Uint8Array(await saved.arrayBuffer());
  }

  const res = await fetch(url);
  const name = url.split("/").pop();
  if (!res.ok || !res.body) throw new Error(`Could not download ${name} (HTTP ${res.status}). Run ./start.sh on the laptop again.`);
  // A static host answers a missing file with its index page.
  if (res.headers.get("content-type")?.startsWith("text/html")) throw new Error(`${name} is missing on the server. Run ./start.sh on the laptop again.`);
  const total = Number(res.headers.get("x-file-size")) || 0;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0, reported = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (performance.now() - reported > 200) {
      reported = performance.now();
      onProgress(total ? `${Math.min(99, Math.round((size / total) * 100))}%` : `${(size / 1e6).toFixed(1)} MB`);
    }
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  const etag = res.headers.get("etag");
  if (etag) await cache?.put(url, new Response(data, { headers: { etag } })).catch(() => {});
  return data;
}
