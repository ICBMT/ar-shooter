// One small Node server: serves the built game and the multiplayer API.
//   http://localhost:3000     this computer
//   https://<lan-ip>:3443     phones on the same Wi-Fi (phone cameras require HTTPS)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import QRCode from "qrcode";
import selfsigned from "selfsigned";
import { createRoom, GameError, joinRoom, listRooms, sync } from "../src/lib/game/engine";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const httpPort = Number(process.env.PORT || 3000);
const httpsPort = Number(process.env.HTTPS_PORT || 3443);

if (!existsSync(path.join(dist, "index.html"))) {
  console.error("The game is not built yet. Run ./start.sh (or: npm run build).");
  process.exit(1);
}

/** LAN addresses, real Wi-Fi/Ethernet first; Docker, VM and VPN adapters are hidden. */
function lanAddresses() {
  const all = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((n) => n.family === "IPv4" && !n.internal).map((n) => ({ name, ip: n.address })),
  );
  const real = all.filter((a) => !/^(docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|wg|tailscale|zt)/.test(a.name));
  const rank = (n: string) => (/^wl/.test(n) ? 0 : /^(en|eth)/.test(n) ? 1 : 2);
  return (real.length ? real : all).sort((a, b) => rank(a.name) - rank(b.name)).map((a) => a.ip);
}

/** Self-signed certificate covering the current addresses, regenerated when the network changes. */
function certificate(ips: string[]) {
  const file = path.join(root, "certs", "lan.json");
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (ips.every((ip) => saved.ips.includes(ip)) && Date.now() < saved.expires) return saved;
  } catch {
    /* first run */
  }
  const made = selfsigned.generate([{ name: "commonName", value: "ar-strike.local" }], {
    days: 397,
    keySize: 2048,
    algorithm: "sha256",
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      {
        name: "subjectAltName",
        altNames: [{ type: 2, value: "localhost" }, { type: 7, ip: "127.0.0.1" }, ...ips.map((ip) => ({ type: 7, ip }))],
      },
    ],
  });
  const pems = { key: made.private, cert: made.cert, ips, expires: Date.now() + 390 * 86400_000 };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(pems), { mode: 0o600 });
  return pems;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".onnx": "application/octet-stream", ".css": "text/css", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".wasm": "application/wasm", ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream", ".jpg": "image/jpeg", ".png": "image/png",
};
const cache = new Map<string, { mtime: number; raw: Buffer; gz: Buffer | null }>();

async function serveFile(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  let file = path.join(dist, path.normalize(pathname));
  if (file !== dist && !file.startsWith(dist + path.sep)) return void res.writeHead(403).end();
  if (pathname === "/") file = path.join(dist, "index.html");
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return void res.writeHead(404).end("Not found");

  let entry = cache.get(file);
  if (!entry || entry.mtime !== info.mtimeMs) {
    const raw = await readFile(file);
    const compress = /\.(html|js|mjs|css|json|wasm|gltf|bin)$/.test(file);
    entry = { mtime: info.mtimeMs, raw, gz: compress ? gzipSync(raw) : null };
    cache.set(file, entry);
  }
  const etag = `"${info.size}-${Math.round(info.mtimeMs)}"`;
  const headers: Record<string, string> = {
    "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "Cache-Control": "no-cache", // revalidate, so updates show up immediately
    ETag: etag,
    "X-File-Size": String(info.size), // uncompressed size, for download progress
    Vary: "Accept-Encoding",
    // Cross-origin isolation lets the body tracker use several CPU cores.
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
  };
  if (req.headers["if-none-match"] === etag) return void res.writeHead(304, headers).end();
  const useGz = entry.gz && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
  if (useGz) headers["Content-Encoding"] = "gzip";
  const body = useGz ? entry.gz! : entry.raw;
  headers["Content-Length"] = String(body.length);
  res.writeHead(200, headers).end(req.method === "HEAD" ? undefined : body);
}

async function readJson(req: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64_000) throw new GameError("Request too large", 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    if (value && typeof value === "object") return value;
  } catch {
    /* handled below */
  }
  throw new GameError("Bad request");
}

async function api(req: http.IncomingMessage, pathname: string) {
  const post = req.method === "POST";
  if (pathname === "/api/health") return { game: "ar-strike" };
  if (pathname === "/api/netinfo") return { urls: lanAddresses().map((ip) => `https://${ip}:${httpsPort}`) };
  if (pathname === "/api/rooms") return post ? createRoom(await readJson(req)) : { rooms: listRooms() };
  const match = /^\/api\/rooms\/([A-Za-z0-9]{1,8})\/(join|sync)$/.exec(pathname);
  if (match && post) {
    const body = await readJson(req);
    if (match[2] === "join") return joinRoom(match[1], body.playerName);
    if (typeof body.token !== "string") throw new GameError("Bad request");
    return sync(match[1], body);
  }
  throw new GameError("Not found", 404);
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  try {
    const { pathname } = new URL(req.url ?? "/", "http://x");
    if (!pathname.startsWith("/api/")) return await serveFile(req, res, decodeURIComponent(pathname));
    const data = await api(req, pathname);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(data));
  } catch (e) {
    const status = e instanceof GameError ? e.status : 500;
    if (status === 500) console.error(e);
    const error = e instanceof GameError ? e.message : "Server error";
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error }));
  }
}

const ips = lanAddresses();
const pems = certificate(ips);

function listen(server: http.Server, port: number) {
  return new Promise<void>((resolve) => {
    server.once("error", (e: NodeJS.ErrnoException) => {
      console.error(
        e.code === "EADDRINUSE"
          ? `\nPort ${port} is already in use. Is the game already running? Otherwise try: PORT=3100 HTTPS_PORT=3543 ./start.sh`
          : e.message,
      );
      process.exit(1);
    });
    server.listen(port, "0.0.0.0", resolve);
  });
}

await listen(https.createServer({ key: pems.key, cert: pems.cert }, handle), httpsPort);
await listen(
  // Phones that type the http:// address are sent to https, otherwise the camera would be blocked.
  http.createServer((req, res) => {
    const host = req.headers.host?.replace(/:\d+$/, "") ?? "localhost";
    if (ips.includes(host)) return void res.writeHead(302, { Location: `https://${host}:${httpsPort}${req.url}` }).end();
    void handle(req, res);
  }),
  httpPort,
);

console.log("\n  AR STRIKE is running\n");
console.log(`  This laptop : http://localhost:${httpPort}`);
for (const ip of ips) console.log(`  Phones      : https://${ip}:${httpsPort}`);
if (ips.length) {
  console.log("\n  Scan with a phone on the same Wi-Fi:\n");
  console.log(await QRCode.toString(`https://${ips[0]}:${httpsPort}`, { type: "terminal", small: true }));
  console.log('  First visit shows a warning: tap "Advanced" then "Proceed" (iPhone: "Show Details" then "visit this website").');
  console.log(`  Phone cannot connect?  sudo ufw allow ${httpsPort}/tcp     (Fedora: sudo firewall-cmd --add-port=${httpsPort}/tcp)`);
} else {
  console.log("\n  No network found. Connect the laptop to Wi-Fi and restart.");
}
console.log("\n  Press Ctrl+C to stop.\n");
