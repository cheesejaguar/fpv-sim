# FPV Sim — Betaflight-in-the-loop FPV trainer (browser)

A browser FPV quadcopter simulator built for training pilots. It runs the **real Betaflight 4.5.5
firmware compiled to WebAssembly**, in lock-step with a physics / electrical / sensor model at 8 kHz.
The drone and its flight model are generated from component-level specs: frame, motors, props,
battery, ESC, FC gyro and video system.

It flies **fixed-wing FPV planes** too: the HEEWING T1 Ranger, AtomRC Penguin, SonicModell AR Wing
Pro, ZOHD Talon GT Rebel and Volantex Ranger 2000, with a per-surface aerodynamic model, hand
launches and **ArduPlane 4.7.2**. Any quad can fly **ArduCopter 4.7.2** instead of Betaflight. Both
are the real ArduPilot compiled to WebAssembly, with Lua scripts in the builder, missions drawn in
the map builder and MAVLink to Python, pymavlink and ground stations ([docs/FIXED_WING.md](docs/FIXED_WING.md),
[docs/ARDUPILOT.md](docs/ARDUPILOT.md)).

Live: https://fpv-sim-gamma.vercel.app · Source: https://github.com/cheesejaguar/fpv-sim ·
Changes: [CHANGELOG.md](CHANGELOG.md)

It is built for a desktop or laptop browser with a game controller or an RC radio. Phones and
tablets work only with a paired Bluetooth gamepad: there are no touch controls.

## Quick start

```bash
npm install
npm run firmware   # builds public/bf/betaflight.{mjs,wasm} (Docker, emscripten/emsdk:4.0.10)
npm run fonts      # downloads Betaflight's OSD fonts (public/fonts/*.mcm)
bash firmware/apwasm/build.sh   # optional: ArduPlane / ArduCopter -> public/ap/ (planes, ArduCopter quads)
npm run dev        # http://localhost:5173
```

The page must be cross-origin isolated, because it uses SharedArrayBuffer. `npm run dev` and
`npm run preview` send the COOP/COEP headers.

`npm run dev` and `npm run build` first precompute every catalogue prop's BEMT table into
`public/bemt/` (gitignored, about 10–20 s, skipped while the physics sources are unchanged), so the
page and the simulation worker don't each spend ~1.2 s building the table on load. Without them
(or once `src/sim`, `src/builder` or `src/data` change) the app computes the tables itself, as
before; `npm run bemt` rebuilds them by hand.

On first boot the simulator configures Betaflight over its own CLI and `save`s:
- DShot600 with bidirectional telemetry.
- Motor poles and KV from the builder.
- Prop direction.
- Arm on AUX1; acro/horizon/angle on AUX2; turtle on AUX3; beeper on AUX4.
- OSD layout.

The EEPROM image persists in IndexedDB. Everything else is stock Betaflight 4.5 defaults: rates,
PIDs, filters, RPM filter, dynamic notch, TPA, anti-gravity, and so on.

## Controller

The simulator uses the browser Gamepad API, so any USB or Bluetooth controller with sticks works.

**Supported out of the box:**
- **Xbox** (Series / One / 360) and **PlayStation 5 DualSense**: recognized automatically. Buttons
  are labeled per controller (A/B/X/Y or ✕○□△), and crashes rumble the pad in Chrome and Edge.
- **DJI FPV Remote Controller 3**: connect its USB-C port and it appears as "DJI Virtual Joystick"
  (USB 2ca3:1021). Run the **stick & switch setup** once. DJI doesn't document the axis order, so
  the wizard detects each stick, its direction, and the arm / flight-mode switches. Many radios
  report switches as axes, which is supported, including 3-position mode switches.
- **Other RC radios** (EdgeTX / OpenTX in USB-joystick mode) and **HID joysticks**: same wizard.
- **Steam Controller**: through Steam Input, or (2026 model) directly over WebHID. See below.

The Controller tab offers:
- Presets.
- Per-channel "move the stick to detect".
- Inversion.
- Calibration, deadzone and expo.
- Arm, mode, turtle, beeper, respawn and menu buttons.
- Live raw axes, and the RC channels sent to Betaflight.

**Steam Controller, option 1: Steam Input** (any browser, any Steam Controller). Steam turns the
controller into a standard gamepad:
1. Keep Steam running.
2. Set the Desktop Layout to *Gamepad*, or add the browser as a non-Steam game with the gamepad
   template.
3. Set the right trackpad to *Joystick Move* (absolute).
4. Press a button with the page focused; browsers only expose pads after the first input.

**Steam Controller, option 2: direct WebHID** (2026 Steam Controller, Chrome or Edge only). Without
Steam the 2026 controller acts as a keyboard and mouse, so the Gamepad API never sees it; the sim
drives it itself over WebHID with Valve's protocol (as documented by SDL):
1. **Quit Steam completely** (it holds the controller), then connect the controller by USB or its
   wireless puck.
2. Click **Connect Steam Controller** (Settings → Controller, or the no-controller notice in flight)
   and pick it in the browser's device prompt.
3. Safari and Firefox have no WebHID: use option 1 there.

Gamepad sticks spring back to center, so the throttle has three modes:
- Full range: center is 50%.
- Upper half: center is 0%.
- Analog trigger.

Default mapping (Mode 2). The in-flight hint card shows your own controller's button names:

| Action | Xbox / Steam | PlayStation | Keyboard (fallback) |
|---|---|---|---|
| Throttle (up / down) | Left stick ↕ | Left stick ↕ | W / S (stays where you leave it) |
| Yaw | Left stick ↔ | Left stick ↔ | A / D |
| Pitch / roll | Right stick | Right stick | Arrow keys |
| Arm / disarm (AUX1) | RB | R1 | Space |
| Flight mode: acro → horizon → angle (AUX2) | LB | L1 | 1 / 2 / 3 |
| Turtle (AUX3) | X | □ | T |
| Beeper (AUX4, hold) | Y | △ | — |
| Respawn | A | ✕ | R |
| Respawn with a fresh battery | B | ○ | B |
| Set practice point / fly back to it | LT / RT | L2 / R2 | Q / E |
| Camera: FPV / chase / line of sight | D-pad ↑ | D-pad ↑ | C |
| Telemetry overlay (off by default) | D-pad ↓ | D-pad ↓ | H |
| Hover drill | D-pad ← | D-pad ← | G |
| Gyro noise spectrum | D-pad → | D-pad → | F |
| Pause menu | Menu / Start | Options | Esc |

The keyboard is a fallback for a first try, not a substitute for sticks.

**Practice points.** Like a skateboarding game's marker: press *set* where a trick or a line
starts, and *back* flies you straight into that exact moment again (the same place, attitude, speed
and spin, armed as you were), as often as it takes. It is a save state of the whole flight,
Betaflight's own state included, so the flight controller's attitude estimate, filters and PID loop
pick up where they were (Angle mode levels to the right horizon at once). A hoop marks the point,
standing across the heading you had (fly through it that way). Going back abandons the lap in progress, as a respawn does,
and rewinds the blackbox log with the flight, so it stays a valid `.bbl`. Respawns keep the point;
another quad, another map, a firmware reboot or a configuration change clears it. Wind, other
pilots and map actors carry on. Not for ArduPilot builds (ArduPilot can't follow a jump without
rebooting). Rebind both in Settings → Controller → In-flight actions (a radio can put them on a
switch).

**Arming coach.** While the quad is disarmed, a card explains why Betaflight refuses to arm, using
the same flag the OSD shows (for example `THROTTLE`: "The throttle isn't all the way down. Pull
the throttle fully down, then arm."). New pilots also get the first-flight steps: throttle down,
arm, ease the throttle up.

## Menus

The sim opens on a title screen, with your quad orbiting on the launch pad behind it:
- **Quick fly**: fly straight away on the current map, always on the easiest quad, the 65 mm 1S
  tiny whoop (your own build is kept and can be picked again under New game → Drone).
- **Flight school**: set up your controller or keyboard, then practice hovering, turns, and a first
  Whoop Gym lap. Each lesson has a demonstration, a measurable goal, and progress saved on this device.
- **New game**: *Local* (pick a mode, map and drone) or *Multiplayer* (host or join a room).
  Modes are free flight, race, scored freestyle and hover drill. Race needs a map with gates (the FPV Grand Prix
  Stadium, the Whoop Gym, the Practice Field, Night Session, Ridgeline, or a community race map);
  maps without gates can't be picked for it.
- **Scored freestyle** starts a 60-second clock on takeoff. Clean rolls, flips, and marked gap
  crossings earn points after a brief recovery. Link tricks within three seconds for a combo.
  Contact, disarm, and reset break the combo. The scorecard shows every scored trick.
- **Server browser**: public rooms.
- **Leaderboard**: the fastest laps worldwide, by track and drone class, each one watchable as a
  replay (see [Global leaderboard](#global-leaderboard) and [Lap replays](#lap-replays)). Also in
  the pause menu, which also has **Replay last lap**.
- **Weekly time trials**: fly the featured course and drone class, then return to the time trial
  screen to post a replay-backed time. A new event opens Monday at 00:00 UTC. Unposted attempts
  stay in the current browser session. Published results and replays are available in the archive.
- **Garage**: save named builds, attach optional Betaflight tunes, and switch aircraft while disarmed.
- **Settings**: Simulation, Controller, Betaflight (tuning, CLI, `diff all` import), Drone builder,
  Multiplayer relay, Blackbox, Training (drills with an adaptive curriculum) and Research
  (reproducible runs, camera datasets, scenario files, the control API). See
  [Research, training and the control API](#research-training-and-the-control-api).
- **Betaflight quick start**: a nine-chapter guide covering arming, flight modes, rates (with a
  live rate-curve explorer), PIDs, filters, OSD / LQ / RSSI, the CLI and your first flight.
- **About** (footer): version and commit, license and no-warranty notice, third-party notices
  (`/licenses.txt`), privacy notice (`/privacy.html`). The footer also has **Report a bug** (opens
  a GitHub issue prefilled with your version, browser, GPU and controller; nothing is sent until
  you submit it) and a **Fullscreen** toggle (F11 also works).

Pause → **Respawn** restarts the mode you are actually flying. Settings panels with unsaved
edits (Betaflight sliders, the drone builder) ask before you switch tabs or close the menu.

Controllers navigate all of it:
- D-pad or left stick moves, **A** selects and **B** goes back.
- **LB / RB** switch tabs, and the right stick scrolls.
- **Start** pauses and resumes.

Keyboard: arrow keys, Enter, Esc, and Q / E for tabs. While a menu is open its buttons never arm
the quad or change the flight mode. The design follows a system generated with
[UI UX Pro Max](https://uupm.cc/): "3D & Hyperrealism", Russo One and Chakra Petch (OFL), and
`prefers-reduced-motion` is respected.

**Accessibility.** Screens, dialogs and pickers are labeled for screen readers (mode / map / drone
pickers are radio groups); only notices, the arming coach and the crash banner are live regions;
slider help is visible text; text is at least 13 px. **Photosensitivity:** the simulated video
link flickers (analog snow and static, digital break-up, 1S brownout dropouts). Turn off
*Settings → Simulation → Video link degradation* if flashing images affect you.

## What is simulated

**Flight controller.** Betaflight 4.5.5's own code runs everything:
- Gyro filtering: RPM filter from emulated bidirectional-DShot eRPM, dynamic notch and lowpasses.
- PID, feedforward, I-term relax, anti-gravity, TPA, airmode, dynamic idle and the mixer.
- Mahony attitude estimation on simulated gyro and accelerometer.
- Battery monitoring through ADC counts: vbat sag compensation, warnings and cell detection.
- Arming logic, failsafe, crash flip, CLI and the OSD.

The hardware layer is replaced; see [firmware/README.md](firmware/README.md). One patch makes the
virtual gyro go through Betaflight's normal boot calibration. Because of that, the simulated IMU's
turn-on bias is removed exactly as on hardware. Keep the quad still while it boots.

**Noise spectrum** (press F): a blackbox-style analyser drawn over the HUD. The worker samples the
raw IMU gyro at the full physics rate and Betaflight's fully filtered gyro (`debug_mode =
GYRO_FILTERED`, set by the first-boot defaults), and FFTs 2048 samples per axis (Hann window,
~4 Hz bins) ten times a second. Orange is raw and blue is filtered, 0–1000 Hz in dB re 1 °/s.
Yellow lines mark the motor rotation frequency and its 2nd and 3rd harmonics, which the RPM filter
notches. Raise "Static imbalance" or "Vibration coupling" in the Drone builder to see the peaks
grow. Betaflight logs debug values as whole °/s, so the filtered trace cannot show detail below
about −31 dB (the shaded band), as in a real blackbox log. If you change `debug_mode` yourself,
the filtered trace disappears.

**Propellers** (`src/sim/bemt.ts`, `rotor.ts`):
- Blade-element momentum theory over radius and azimuth, with Prandtl tip loss.
- Glauert inflow in forward flight, momentum theory in climb and windmill-brake, and Leishman's
  empirical curve through the vortex-ring state.
- Low-Reynolds airfoil polar with post-stall flat-plate behavior.
- The solution is tabulated non-dimensionally over (advance angle, inflow angle), so it covers
  hover, edgewise flight, descent and a stopped rotor. It is then calibrated to a static
  thrust/torque point.
- Added effects: H-force (rotor drag), low-Re torque correction, Cheeseman–Bennett ground effect,
  VRS / prop-wash unsteadiness (OU noise), reversed-spin efficiency (turtle mode) and blade damage.

**Prop wash** (`wake.ts`): each rotor sheds Lagrangian wake puffs that convect, spread and decay.
Descending or flipping back into your own wash raises local inflow and turbulence per rotor.

**Motors and ESC** (`motor.ts`):
- Equivalent DC machine with quasi-static current from back-EMF and winding plus ESC resistance.
- Complementary-PWM active braking and regeneration.
- No-load (iron and friction) losses, rotor plus prop inertia, ESC current limit and DShot
  quantization with one frame of delay.
- Thermal model with temperature-dependent R and Kt.
- Stator reaction torque (yaw), and gyroscopic coupling of the rotor's angular momentum.

**Battery** (`battery.ts`):
- Second-order Thevenin equivalent circuit per cell.
- OCV(SoC) monotone-cubic tables for LiPo, LiHV and Li-ion.
- Arrhenius temperature dependence and low-SoC resistance rise.
- Pack thermal model and ageing.

The ESC bus voltage is solved exactly each step against all four ESCs, including current-limited
ones. Sag directly reduces available thrust, and Betaflight sees it through its ADC.

**Airframe** (`builder/derive.ts`):
- Mass budget and CG from component placement, and the full inertia tensor via the parallel-axis
  theorem.
- Anisotropic drag areas, collider set and frame structural modes.

**IMU** (`imu.ts`):
- Datasheet noise density, bias random walk, turn-on bias, scale and cross-axis errors.
- On-chip anti-alias filter, saturation and LSB quantization.
- Vibration from prop imbalance and blade-pass ripple through lightly damped frame modes, so the
  RPM filter and dynamic notch have real work to do.

**Wind** (`wind.ts`): log-law mean wind over the ground or roof below, Dryden turbulence
(MIL-HDBK-1797) driven by airspeed, rotor-scale gust gradients (frozen-field + roll gust) at each
rotor hub, 1−cos gusts, directional obstacle wakes (shelter, lee downdraft, roof-edge updraft, local
turbulence) and indoor volumes.

**Contacts** (`contact.ts`, `quad.ts`):
- Compliant contacts on ~70 collider spheres: Hunt–Crossley damping with speed-dependent restitution,
  multi-contact damping kept inside the integrator's stability limit, and entry-plane normals so thin
  gate tubes and posts cannot be tunnelled.
- Friction plus snag / ploughing on soft ground (grass digs prop tips in and cartwheels the quad)
  and rolling resistance; tree canopies are porous drag volumes around a solid core.
- Prop-disc colliders include blade tip velocity, so a prop strike yanks the frame and brakes the
  rotor.
- Energy-based damage rolled once per impact: chipped / broken props, bent motor shafts (1×-rpm
  imbalance into the vibration model) and bent arms (tilted thrust axis).

**Video** (`render/fpvCamera.ts`, `videoLink.ts`):
- Cube-map capture at the camera frame rate, with real cadence.
- Kannala–Brandt fisheye at the system's FOV, camera uptilt and rolling shutter.
- Log-average auto-exposure with a time constant, plus WDR.
- Emulated glass-to-glass latency with jitter; a display-pipeline compensation setting covers
  your own monitor. Settings → Simulation shows the effective latency of your video system on
  your display; use a 120 Hz or faster display for the true feel of analog, HDZero or DJI O4.
- Analog link: 5.8 GHz link budget with FSPL, two-ray multipath, obstruction raycasts, antenna
  pattern and fading. This drives FM-threshold noise and sparkles, chroma loss, sync tearing,
  interlaced fields and snow.
- Digital systems (DJI O3/O4, HDZero, Walksnail): macroblocking, freezes and latency growth as the
  link margin drops.
- The Betaflight OSD is rendered from the firmware's character buffer with the real MCM fonts.
  Analog OSD is overlaid before the RF link, as on a MAX7456. HD OSD is crisp.

## Maps

Pick a map in **Simulation → Map**:
- **FPV Grand Prix Stadium**: race course with lap timing, sized from FAI F9 / MultiGP gate specs
  (it replaced the old Open Field; saved settings keep working).
- **Whoop Gym**: a sports hall for tiny whoops, with no wind: an 8-gate course with thin 0.7 m
  gates (under a table, through a hoop, up to the gallery, down the stairs), hanging hoops and a
  basketball rim. The first map for new pilots.
- **Practice Field**: a MultiGP-style spec track, plus three drills timed on their own (slalom,
  figure-8, power-loop tower), picked under **Simulation → Course**.
- **Meadow Park**: freestyle over rolling meadow, tree lines and gaps, a picnic shelter and goals.
- **Ridgeline**: 4 × 4 km of mountains for long range: launch from a summit, an out-and-back
  course through an arch on the far ridge.
- **Night Session**: a floodlit race course at night, with LED markers along the racing line.
- **Bando**: abandoned industrial site for freestyle.
- **Quake E1M1, The Slipgate Complex**: freestyle map built from the original level source.
- **Quake DM3, The Abandoned Base**: freestyle map built from the original level source.
- **Freedoom MAP01, Hydroelectric Plant**: freestyle map built from the Freedoom level data.
- **Community maps**: contributed map packages, listed with their author and license.
  - **Quarry Loop** (example, CC0): race loop in a gravel quarry.
  - **Switchback Garage** (CC0): a three-level garage with an 11-gate race and four marked freestyle gaps.

**Browse community maps** in New Game to filter race, freestyle, or whoop maps, favorite maps on
this device, inspect courses, and launch a selected route directly.

### Your own maps

Maps are open data packages: a folder with a `map.json` (the versioned **fpvsim-map** format)
plus PNG heightfields, textures, `.glb` meshes, or Quake `.map` / Doom-lump geometry.
- The format and its budgets: [docs/MAP_FORMAT.md](docs/MAP_FORMAT.md). JSON Schema:
  [schemas/map.v1.schema.json](schemas/map.v1.schema.json).
- Build one in the app: **Build** in the menu opens the map builder, an editor laid out like
  Unity's and Unreal's. It has an outliner, a details panel, rendered thumbnails to drag into the
  view, box selection, copy / paste, groups, hide / lock, top and side views, and undo history.
  **Fly** tests the map at once. See [docs/MAP_BUILDER.md](docs/MAP_BUILDER.md).
- Try a map without a pull request: **Simulation → World → Load map (.zip / files)… / Load map
  folder…**, or drop it on the box. It loads in your browser only.
- Check a package with `npm run map:validate -- <folder or .zip>`.
- Contribute it: add `public/maps/community/<id>/` in a pull request, following
  [CONTRIBUTING.md](CONTRIBUTING.md#contributing-a-map). The map menu lists it automatically,
  from `public/maps/community/index.json`, which `npm run map:index` and every dev / build run
  regenerate.
- Bando is itself a package ([public/maps/bando/](public/maps/bando/)), the reference port of
  the procedural TypeScript map.

The Quake maps load in the browser from the original `.map` brush sources (`src/maps/quakeMap.ts`):
- Every convex brush is built by intersecting its planes.
- Collision is exact sphere vs. convex polyhedron, on a 3D grid.
- Rays and video-link obstruction are clipped against the same brushes.
- Faces get Quake texture axes and baked vertex lighting from the level's light entities.
- Doors and triggers are removed, so every area is reachable.
- Liquids are drawn but not solid.
- Wind is scaled down indoors.
- Scale is 1/32 m per Quake unit.

The Freedoom map loads its Doom-format lumps (`src/maps/doomMap.ts`):
- Each sector's boundary loops, holes included, are traced from its linedefs and triangulated.
- Floors, ceilings and upper / lower / middle wall segments are extruded from the sector heights.
- Collision uses the same convex brushes as the Quake maps:
  - a prism under each floor triangle and over each ceiling triangle;
  - a box behind each one-sided wall;
  - a thin box for grates (masked middle textures).
- Lighting is the sector light level.
- Doors start open.
- Sky ceilings are invisible but solid.
- Scale is 1/32 m per Doom unit: the 56-unit player is 1.75 m tall.

## Builder

Every component can be swapped from dropdowns, and every physical parameter overridden with
sliders. The derived panel shows:
- AUW, CG and the inertia tensor.
- Static thrust and thrust-to-weight.
- Hover throttle and RPM.
- Hover and full-throttle current.
- Flight time and top speed.
- Drag areas, frame mode and pack DCIR.

Use **Save to Garage** in the builder to keep a draft. The Garage can capture the current
Betaflight tune or attach a pasted `diff all` to a slot. Switching Betaflight builds backs up the
current tune. Slots without a tune use the simulator's defaults for that build.

**Data provenance:** manufacturer data is used where published. Winding resistance, rotor inertia,
thermal constants and prop static calibration are engineering estimates consistent with public
thrust-stand data; they are flagged in `src/data/catalog.ts`.

## Bring your real quad (Betaflight `diff all` import)

Settings → **Betaflight** → *Bring your real quad*:
1. In Betaflight Configurator's CLI on your real quad, run `diff all`.
2. Paste the output and click **Preview**. It shows the Betaflight version and board, and what will
   be kept or skipped, with a reason for each skipped line.
3. Click **Apply to simulated FC** and confirm. The simulated FC's current setup (`diff all`) is
   backed up in your browser first; **Restore backup** puts it back exactly.

**Restore sim defaults** (also confirmed) wipes the simulated FC back to the simulator's
first-boot configuration. **Write & save** asks first too, because saving reboots the flight
controller. The tuning sliders show real units (°/s, rpm, %), as in the guide.

**What's kept and what's dropped:**
- **Kept:** everything that defines how the quad flies — PIDs, feedforward, rates, filters
  including the RPM filter and dynamic notch, TPA, anti-gravity, I-term relax, dynamic idle,
  throttle settings, motor protocol, features and OSD layout.
- **Dropped:** lines describing the physical board, which the simulator's virtual hardware
  replaces — resources, timers, DMA, UARTs, receiver protocol, gyro buses and board alignment,
  battery sensor scaling, LEDs, VTX tables.
- **Simulator-owned:** motor poles/KV come from the drone builder, and the controller mode mapping
  stays AUX1 arm, AUX2 flight mode, AUX3 turtle.
- **Prop direction:** if your `yaw_motors_reversed` differs from the simulated airframe, the
  airframe is switched to match.

Any line Betaflight 4.5.5 rejects, such as a setting renamed in another version, is listed. Use
**Export sim diff all** to save the simulator's own configuration.

## Multiplayer (live rooms)

New game → **Multiplayer**: host a room, share the invite link (`?room=CODE`), or join by code.
Rooms are unlisted unless the host makes them public; **Server browser** on the title screen lists
every public room with its map and pilot count, and refreshes every 10 seconds.

- Up to 8 pilots and 4 spectators per room on a relay that supports race heats.
- A dropped connection reconnects by itself (5 tries over about 30 s) and rejoins the same room;
  pilots who open the menu stay in the room, parked.
- Each pilot runs their own full simulation, physics and Betaflight; the room relay only shares
  poses at 30 Hz, the roster, the shared map and lap times.
- Remote quads are drawn about 100 ms in the past and interpolated, which hides network jitter.
- Quads pass through each other: there are no collisions between pilots.
- The room flies one map. Changing it in *Simulation* switches everyone.
- On the race course, a live leaderboard shows each pilot's laps and best lap.
- On a map with gates, the host can open a ready check for a 1–10 lap heat. Once the racers are
  ready, the relay starts a four-second countdown. The heat uses the default course and calm wind.
  Pilots keep their race seat for up to 45 seconds after a dropped connection.
- Join as a spectator or switch roles from the room menu. Pick a pilot to follow in chase or orbit
  view and watch the live standings. Older relays support regular free flight.

**Relay server.** The relay is a Cloudflare Worker with one Durable Object per room, in `server/`.
Public rooms report to a single `Lobby` Durable Object, which serves the server browser at
`GET /rooms`. A room reports when pilots join or leave and every 20 s while occupied, so entries
that stop reporting expire after 60 s. `server/src/roomCore.ts` and `server/src/lobbyCore.ts` hold
the logic, unit-tested in `tests/roomCore.test.ts` and `tests/lobby.test.ts`. It has:
- message validation (protocol version 3), on the relay and again in the client;
- a 1 KB message limit;
- a 40 messages/s per-pilot rate limit, at most one map change per room every 5 s, and 12 sockets
  per room (8 pilots plus connections that haven't said hello within 10 s);
- an origin allow-list (`ALLOWED_ORIGINS` in `server/wrangler.toml`; the Steam / desktop build
  connects from `app://fpv-sim`);
- optional abuse limits, each used only if its binding exists: `RATE_LIMITER` (connections per
  client IP), a `DENYLIST` KV namespace (room codes or IPs), and an `IP_SALT` secret for the
  hashed IPs that cap listed rooms at 3 per host. `server/wrangler.toml` shows how to create each.

Run these from the `server` folder, one per line. They work in Windows PowerShell too; if
PowerShell blocks `npm` / `npx` scripts, use `npm.cmd` / `npx.cmd`.

```
npm install
npx wrangler dev --env dev
npx wrangler login
npx wrangler deploy
```

- `npx wrangler dev --env dev` starts a local relay on `ws://127.0.0.1:8787`, which the sim uses
  automatically when it runs on localhost. The `dev` environment allows localhost pages; the
  production relay refuses them.
- `npx wrangler deploy` prints the relay address, `https://fpv-sim-rooms.<subdomain>.workers.dev`.

If you deploy your own relay, set `VITE_MP_URL=wss://fpv-sim-rooms.<subdomain>.workers.dev` in the Vercel project's
environment variables and redeploy. Without it, the app uses the public relay `wss://fpv-sim-rooms.newsanjose.workers.dev` (`src/net/config.ts`).
A relay URL can also be entered per browser in the Multiplayer tab.

## Global leaderboard

Every built-in track with timed gates has an arcade-style board per drone class: the Grand Prix
Stadium, Quarry Loop, the Whoop Gym, Ridgeline, the Night Session and each Practice Field course.
- **What counts.** A lap counts when it passes every gate in order (each gate's split time is
  recorded), at time scale 1, and in real time: a pause, slow motion or a computer that can't keep
  up during the lap rules it out (the HUD says why). Laps in multiplayer rooms count too.
- **Personal bests** are kept per track and drone class in the browser. A new one shows a short
  note on the HUD and never interrupts the flight. Posting it is optional: once disarmed, a card
  offers **Post to leaderboard** (click it, or press **L**). The pause menu offers **Post your lap**.
  The arcade initials entry works like this:
  - controller: up / down change a letter, left / right move, A saves, B skips;
  - keyboard: type the letters, then Enter;
  - mouse: the arrows next to each letter.
  It is prefilled with the last initials used. A best that wasn't posted (offline, or skipped) can
  be posted later from the leaderboard.
- **Drone class**: the preset you fly (a renamed preset, or one with another camera angle, still
  counts as that preset), or *Custom*, shown with a summary like `Custom · 5" · 2207 1950KV · 6S`.
- **The board** (title screen or pause menu → Leaderboard):
  - filter by track, and by drone class or *All drones* (LB / RB or Q / E switch the class);
  - shows rank, initials, lap time (m:ss.mmm), drone and date, with your own entries marked;
  - **Watch** plays a lap's replay (entries posted before replays existed show *No replay*);
  - one entry per pilot per board, top 100.
  - The race HUD shows your personal best and the board's record for your class.

**Server.** A `Leaderboard` Durable Object (SQLite, migration `v3`) on the same relay holds every
board. `server/src/leaderboardCore.ts` holds the logic, unit-tested in `tests/leaderboard.test.ts`
with a real SQLite database, and the client side in `tests/lapBoard.test.ts`.
- `GET /leaderboard?map=field&class=all` (and `&course=slalom` for a course) is CORS-enabled and
  edge-cached for 10 s.
- `POST /leaderboard` only accepts the site's own origins. The body (`application/vnd.fpv-sim.lap`)
  is `FPVL`, the length of the lap's JSON (u32, little-endian), the JSON (up to 2 KB), then the
  lap's replay (up to 256 KB). The relay checks:
  - three letters A–Z (minus a blocklist), a built-in track (never maps loaded from disk) and a
    known class;
  - time scale 1, one split per gate adding up to the lap, and a lap no faster than the class can
    fly that track (the track's gate-to-gate length at a generous top speed for the class);
  - the replay: it must fly that lap (see [the replay check](docs/REPLAY_FORMAT.md#the-relays-check)).
  Clients from before replays (submission `v: 1`) are told to reload.
- The replay is stored with the entry (a `replays` table in the same object). A faster lap
  replaces the pilot's entry with a new one (a new id); a replaced, evicted or deleted entry's
  replay goes with it. `GET /leaderboard/<id>/replay` serves it, CORS-enabled and cached for a day
  (an id's replay never changes).
- It stores salted hashes (`IP_SALT`) of the client's IP and of a random per-browser token, never
  the raw values:
  - one entry per pilot (the token) per board;
  - at most 3 entries per network (the IP) per board;
  - 20 submissions per network every 10 minutes;
  - plus the optional `RATE_LIMITER` and `DENYLIST` bindings.
- With an `ADMIN_TOKEN` secret, `DELETE /leaderboard/<id>` (`Authorization: Bearer <token>`)
  removes an entry, for removal requests (`privacy.html`) and moderation.

The sim runs in the pilot's browser, so these are plausibility and abuse limits, not proof that a
lap was flown. A modified client can still post a fake lap, but it now needs a whole trajectory
that flies the track within the class's physics, and that trajectory is public. Deploy the relay
(with its `v3` migration; replays add a table, created on start, with nothing to migrate) before a
site that uses it.

## Lap replays

Every timed lap is recorded as it is flown, from just before gate 0 to just after the finish:
- where the quad was and how it was turned;
- its motor speeds (props and motor sound);
- the sticks Betaflight received, and whether it was armed and in which flight mode;
- battery voltage and current;
- each gate's pass time;
- Betaflight's OSD.

The header has the drone build, the map and course, the lap, the date and the app version. The
replay of your personal best on each board is kept in your browser, and it is posted with the lap.
- **Watch** a lap from the leaderboard, your own best from the board's *Your best* card (also
  offline, posted or not), or the last lap you flew (pause menu → **Replay last lap**, counted or not).
- **Race this lap** launches a non-colliding ghost from a leaderboard replay or a saved personal
  best. The ghost starts with you at the first gate. The HUD shows how far ahead or behind you are.
  Open **Lap debrief** from the pause menu to replay the sector where you lost the most time.
- **Open replay** on the leaderboard plays a `.fpvreplay` file; **Download** in the player saves one.

The player covers the menu. The live sim stays paused behind it and resumes exactly as it was.
It doesn't run Betaflight or the physics: it plays the recording on the replay's own map, course
and drone, without touching your saved build or settings.
- **Transport**: play / pause, a timeline with every gate's split to click or drag, speed from
  0.1× to 4×, frame step, restart and loop, and the elapsed and lap time.
- **Cameras**: FPV (the real camera pipeline: fisheye, rolling shutter, exposure, the recorded
  OSD; no latency; the video link's breakup is optional), chase, line of sight from the pilot spot,
  and an orbit camera to drag around and zoom.
- **Overlays** (each can be switched off): sticks, throttle and flight mode; speed and altitude;
  the lap clock and splits; battery.
- **Sound**: the motors at 1×, silent at other speeds.

| | Keyboard | Controller |
| --- | --- | --- |
| Play / pause | Space (or K) | A |
| Seek 1 s (5 s) | ← → (with Shift) | D-pad ← → |
| Frame step | , . or ↑ ↓ | D-pad ↑ ↓ |
| Speed | [ ] | LB / RB |
| Camera | C (or 1–4) | X |
| Overlays | O | Y |
| Loop / restart | L / Home | — |
| Orbit | drag, mouse wheel | right stick, LT / RT |
| Exit | Esc | B |

The file format, and what the relay checks, are in [docs/REPLAY_FORMAT.md](docs/REPLAY_FORMAT.md).
The recorder samples the worker's 1 kHz state ring at 100 Hz (`src/app/replayRecorder.ts`). The
player feeds the recording to the frame loop as its pose source (`ctx.replay`, `src/app/replaySession.ts`,
`src/ui/replay/player.ts`), so it renders with the same code as live flight. It loads the first
time a replay is opened.

## Sharing your lap (Instagram Stories)

A personal best can be shared as a 1080 × 1920 card, drawn in the browser
(`src/share/`):
- **Where:** the post-your-lap card on the HUD (Share), the pause menu (Share your lap), the
  posted-lap screen, and your own rows and Your best card on the leaderboard.
- **Card styles**, in a carousel with live previews (LB / RB or Q / E switch them):
  - **Stats:** lap time, initials, track, drone, rank, gap to the record, fastest sector.
  - **Drone:** a studio render of your build (the sim's own model, rendered offscreen).
  - **FPV moment:** your goggle view with its OSD, grabbed as the lap finished. Only for bests
    set in this session (the picture stays in memory).
  - **Track map:** the course from above with your gate splits.
  - **Leaderboard:** the board's top 5 with your row highlighted, once the lap is posted.
- **Colours:** Neon (the menu's), Ember or Ice.
- **Safe area:** everything important sits in the middle 1080 × 1420. Instagram covers the top and
  bottom 250 px of a Story.

There is no web API that posts to Instagram Stories, so sharing goes through the system:
- **Phones** (iOS Safari, Android Chrome) offer **Share to Instagram**. It hands the PNG to the
  Web Share API (`navigator.share({ files })`), and the share sheet has Instagram, then Story.
- **Desktops** offer Download PNG and Copy image, plus Share… where the browser has a share sheet
  (Safari, Chrome / Edge on Windows). There's no Instagram Stories target on a desktop, so:
- **Send to my phone** shows a QR code (encoded on the device by `src/share/qr.ts`, no QR
  service) for `/share.html?e=<entry id>&c=<card>#s=<splits>`.
  - On the phone, that small page (no simulator, no firmware) loads the public entry from
    `GET /leaderboard/entry/:id` and draws the same cards there, with the Instagram button.
  - It needs the lap on the board. The gate splits ride after the `#`, which browsers never send
    to a server.

The share button calls `navigator.share` straight from the click with a PNG made beforehand,
since browsers allow it only during a click, tap or key press. A controller's A button doesn't
count, so the sheet says to press Enter or click.

**Server.** `GET /leaderboard/entry/:id` returns the entry with its map and course, its rank on its
class board and that board's top 5. It's CORS-enabled and cached for 10 s like the boards, and
tested in `tests/shareEntry.test.ts`. Card layout, share links, the share decision and the QR
encoder are tested in `tests/share.test.ts`. Deploy the relay before a site that links to it.

## Research, training and the control API

FPV Sim can also be driven by a program and used as a research and teaching instrument. The
overview, with the HyperDrone lessons each part follows, is in [docs/RESEARCH.md](docs/RESEARCH.md).

- **Control API** ([docs/API.md](docs/API.md)): the same JSON messages fly three setups.
  - A headless simulation stepped by a program: lock-step and deterministic, for research and
    reinforcement learning (`npm run api`).
  - A headless simulation on the wall clock, for game engines and custom front ends
    (`npm run api -- --realtime`).
  - The live browser game: a program reads the state and takes over the sticks, with a banner and
    one click to take them back (`npm run api -- --live`, then open the sim with
    `?api=ws://127.0.0.1:8765`). Inside the page it is `window.fpvSim`.
- **Python** ([python/](python/README.md)): a client and a Gymnasium environment, plus examples (a
  hover controller, a random policy, real-time streaming, a live autopilot, dataset recording).
- **Headless simulator** ([`src/headless/env.ts`](src/headless/env.ts)): the browser's own flight
  core (Betaflight + physics, [`src/worker/flightCore.ts`](src/worker/flightCore.ts)) without
  rendering. Episodes are a pure function of the scenario, the seed and the actions, and repeat bit
  for bit. It runs about 5–10× real time per core.
- **Scenario files** ([docs/SCENARIO_FORMAT.md](docs/SCENARIO_FORMAT.md), examples in
  [`scenarios/`](scenarios/)): map, drone, conditions, Betaflight `diff all`, start, task (hover,
  gates, waypoints), limits, probes, and domain randomization over built drones, wind and starts.
- **Reproducible runs** (Settings → Research): record a live flight and re-simulate it headless,
  exactly: `npm run resim -- flight.fpvrun` writes the full state at up to 1 kHz as CSV
  ([format](docs/REPLAY_FORMAT.md#reproducible-runs-fpvrun)).
- **Camera datasets** (Settings → Research, or the API; [docs/DATASET.md](docs/DATASET.md)): the
  FPV picture with range, semantic and gate-instance ground truth through the same fisheye and
  rolling shutter, plus per-frame labels: camera intrinsics and pose, the quad's state, and gate
  corners in the image.
- **Training drills** (Settings → Training): seven drills.
  - The level rises after clean passes and drops after failures (HyperDrone's curriculum rule).
  - A HUD card and a marker show the target.
  - Every attempt exports as CSV or JSON.

## Development, test and operations

For teams building drones, autonomous or flown by a pilot. How this compares with Isaac Sim,
Gazebo, AirSim, MATLAB and military trainers is in [docs/COMPARISON.md](docs/COMPARISON.md).

- **Operations** ([docs/OPERATIONS.md](docs/OPERATIONS.md)):
  - jammers and GNSS spoofers with physical link budgets (terrain, buildings, radio horizon,
    ELRS frequency hopping, GNSS C/N0);
  - a fibre-optic link;
  - 16 fault kinds;
  - payloads and drops;
  - compass, rangefinder and optical flow.

  The real Betaflight reacts to all of it. Set it in scenarios, over the API, or live in
  Settings → Research → Operations.
- **PX4 and ArduPilot** ([docs/AUTOPILOTS.md](docs/AUTOPILOTS.md)): `npm run sitl -- --px4` or
  `-- --ardupilot` makes this simulator the physics plant of their SITL builds.
- **Verification campaigns and trade studies** ([docs/CAMPAIGNS.md](docs/CAMPAIGNS.md)):
  `npm run campaign -- campaigns/delivery-drop.json`.
  - Parallel Monte Carlo against written requirements, with exact confidence bounds.
  - Failure cases that re-fly bit for bit.
  - Design sweeps with a Pareto front.
  - HTML reports and CI exit codes.
- **Digital twin from a flight log** ([docs/DIGITAL_TWIN.md](docs/DIGITAL_TWIN.md)):
  `npm run twin -- flight.bbl --fit` replays a real Betaflight blackbox log through the simulator
  and reports the sim-to-real gap, axis by axis. It also fits the build to the log.

## Tests

```bash
npm test               # physics validation + Betaflight closed loop (needs the firmware build)
node scripts/bf-smoke.mjs   # firmware-only end-to-end checks
npm run bench:sim -- [map] [preset] # µs per 8 kHz physics step, resting on the pad and in flight
```

The physics tests check the generated quad against real-world numbers:
- 5" 6S hover is 17–35% throttle at 140–320 W/kg.
- Full-throttle punch draws 120–220 A, and sag stays above 3.2 V/cell.
- Motor time constant is 15–60 ms.
- 6S1300 sag at 100 A is 1.5–3.5 V.
- BEMT trends and figure of merit are physically plausible.
- Dryden intensity matches MIL-HDBK-1797.

The closed-loop test flies the real firmware and checks:
- Arming and a level hover.
- Yaw drift below 0.15 °/s after boot calibration.
- Full-stick roll rate close to Betaflight's default 670 °/s.

The research tools are tested too:
- The real simulation worker runs in Node on a fake clock (`tests/workerHarness.test.ts`): the
  same inputs give bit-identical states, and a reproducible run it records re-simulates headless
  identically, millisecond by millisecond.
- Headless episodes repeat from their seed (`tests/headlessEnv.test.ts`).
- Scenario files agree with their schema (`tests/scenario.test.ts`).
- The API server and relay (`tests/apiServer.test.ts`).
- Drills and the curriculum (`tests/training.test.ts`).
- Dataset encoders (`tests/dataset.test.ts`).
- Operations on the real Betaflight: jamming, spoofing, fibre, faults, payload
  (`tests/ops.test.ts`).
- PX4 / ArduPilot protocols and plant (`tests/sitlProtocol.test.ts`, `tests/sitl.test.ts`).
- Campaign statistics, reports and reproducible runs (`tests/campaign.test.ts`).
- The blackbox decoder and the digital twin (`tests/bblDecode.test.ts`, `tests/twin.test.ts`).

## License

GPL-3.0-or-later. This project embeds Betaflight (GPL-3.0) and uses its OSD fonts. It comes with
no warranty; see [LICENSE](LICENSE). Third-party notices ship with the app at `/licenses.txt`.

FPV Sim is an independent project. It is not affiliated with, endorsed by or sponsored by
Betaflight, DJI, HDZero, Walksnail / Caddx, ExpressLRS, id Software, the Freedoom project, Valve,
Microsoft, Sony or any other company or project named here. Product names and trademarks belong
to their owners.

### Credits & licenses (maps)

The in-app map selector shows the same credits.

| Map | Source | License |
|---|---|---|
| FPV Grand Prix Stadium, Whoop Gym, Practice Field, Meadow Park, Ridgeline, Night Session, Bando | Original procedural maps (this project) | GPL-3.0-or-later |
| Quake E1M1, Quake DM3: geometry | id Software's original 1996 `.map` sources, released by John Romero in 2006 ([rome.ro](https://rome.ro/resources)) | GNU GPL |
| Quake E1M1, Quake DM3: textures | [LibreQuake](https://github.com/lavenderdotpet/LibreQuake) replacements; some are derived from Freedoom / Blasphemer | BSD-3-Clause |
| Community maps (`public/maps/community/<id>/`) | Their authors, see each package's `ATTRIBUTION.md` | Per map (`meta.license`), shown in the map selector |
| Freedoom MAP01: level and textures | [Freedoom](https://freedoom.github.io/) 0.13.0 Phase 2 MAP01 (`freedoom2.wad`), © 2001-2024 Contributors to the Freedoom project | BSD-3-Clause |

- No original Quake textures, BSPs, models or sounds are included.
- No original id Software Doom / Doom II data is included.
- Full notices, license texts and the texture substitution list are in
  [`public/maps/quake/ATTRIBUTION.md`](public/maps/quake/ATTRIBUTION.md) and
  [`public/maps/freedoom/ATTRIBUTION.md`](public/maps/freedoom/ATTRIBUTION.md).
- This project is not affiliated with or endorsed by id Software, John Romero, or the LibreQuake,
  Freedoom or Blasphemer projects.
