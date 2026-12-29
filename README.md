# AR Strike

Mixed-reality multiplayer shooter played through your phone camera, held sideways (landscape).

## Run it on a Linux laptop

```bash
./start.sh
```

That is the whole setup. No database, no Docker, no sudo. The first run:

1. uses your Node.js if it is new enough (20.19+ or 22.12+), otherwise downloads a private copy into `./.node`
2. installs the packages
3. downloads any missing game assets (weapon models, textures, and the free AI models for tracking)
4. builds the game and starts the server, then prints a QR code

The first run needs internet. After that it also works on a network without internet.

If you get `Permission denied`, run `bash start.sh`.

## Connect phones

1. Put the phones on the **same Wi-Fi** as the laptop.
2. Scan the QR code from the terminal or the lobby (the address starts with `https://`).
3. Accept the certificate warning once:
   - Android Chrome: **Advanced → Proceed**
   - iPhone Safari: **Show Details → visit this website**
4. Allow camera, motion and location, then turn the phone sideways.

The first time a phone deploys it loads about 30–40 MB of AI files from the laptop, so give it a moment.

For true full screen, use the browser menu → **Add to Home Screen** (on iPhone: Share button).

## Play

1. One person creates a room, the others join by code or QR (up to 12).
2. In the lobby, scan every player once: point a phone at them, 2–4 m away, and have them turn **front → side → back → other side**. Different-looking outfits work best.
3. The host presses **Start**, everyone presses **Deploy**.

**Grenades and smoke:** hold the button to see the landing arc, aim by moving the phone, release to throw. Point at the floor to drop one at your feet.

**Solo training** needs no friends: five holographic soldiers in your camera view. Change drill (patrol, strafe, firing range, 360°) and level on the left. Turn around to find the ones behind you. Real people are still tracked; switch **People scan** off to save battery.

Laptop keys: Space fire · R reload · Q aim · 1-4 weapons · hold G frag · hold T smoke · H bandage · F inspect · E recon · Tab score · arrow keys or drag to look around.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Phone cannot open the page | `sudo ufw allow 3443/tcp` (Fedora: `sudo firewall-cmd --add-port=3443/tcp`) |
| Still cannot connect | Guest and public Wi-Fi often block devices from seeing each other. Use a phone hotspot and connect the laptop and all phones to it. |
| "Camera blocked" | Use the `https://` address, not `http://`. iPhones need the Safari camera permission enabled. |
| Screen will not rotate | Turn off the phone's rotation lock. |
| Port already in use | `PORT=3100 HTTPS_PORT=3543 ./start.sh` |
| "Loading AI tracker" never finishes | Restart with `./start.sh --rebuild` and reload the page. The scanner now shows download progress, and an error with **Retry** if something fails. |
| Scan never starts | The line under the message shows the engine, passes per second and people seen. Chest **and hips** must be in view, so stand 2–4 m from a laptop webcam. If it says `GPU` and sees nobody, tap **Use CPU mode**. |
| Tracking feels slow | The HUD shows `GPU` or `CPU` and passes per second. Use a recent Chrome or Safari (GPU is much faster), close other apps, let the phone cool. |
| Changed Wi-Fi network | Restart `./start.sh`; the certificate and QR update. |
| Force a rebuild | `./start.sh --rebuild` |

## Good to know

- Rooms live in memory: restarting the server closes them.
- Everything runs on the phone, free: YOLO11 finds people and their outlines, OSNet tells individuals apart, optical flow keeps outlines attached between AI passes.
- It is very good, not infallible. Darkness, heavy overlap, people far away, or near-identical outfits can still cause a miss or a wrong name. Rescan if someone changes clothes.
- Licences: the YOLO11 models are [AGPL-3.0](https://github.com/ultralytics/ultralytics/blob/main/LICENSE) (fine for personal play; read it before distributing or selling the game). OSNet and ONNX Runtime are MIT.
- The Recon Pulse uses GPS and compass, which are rough indoors.
- Hit detection happens on the shooter's phone; the server enforces ammo, fire rate and damage. Fine among friends, not anti-cheat.
- Play in a safe open space, only with people who agreed to play.

## Layout

```
start.sh               one-command setup and launch
server/index.ts        web server + multiplayer API
scripts/fetch-assets.mjs  restores binary assets and AI models
scripts/reshape-onnx.mjs  adapts the AI models to phone-friendly sizes
src/lib/game/          rules and game engine
src/lib/client/        camera, 3D weapons, 3D world (grenades, soldiers), effects
src/lib/client/vision/ AI worker, optical flow, tracker
src/components/        lobby, scanner, in-game HUD
```

Weapon models: Poly Haven (CC0).
