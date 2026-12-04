# rail-rush

**Play it:** https://milyndsilva.github.io/rail-rush/

A 3D train-driving game built with **Angular 20** and **three.js**. Every 3D asset (locomotives, coaches, freight wagons, sleepers, signals, switch stands, station, trees, houses) is generated in **Blender** with its Python API and exported as one glTF kit.

![Blender kit preview](public/models/train_kit_preview.png)

## Gameplay

Drive the *Rail Rush Express* around a 6.7 km double-track loop.

- **Two tracks.** Track A is the left line and Track B the right line. Two slow freight trains share them.
- **Junctions.** Six junction sites each have an A→B and a B→A crossover. Press **J** to set the next one to cross over. You can take a crossover at up to 60 km/h. Above 95 km/h the train derails. Switches spring back to straight after your train has passed.
- **Stations.** Each of the four stations is on one particular track. Stop the whole train at the platform, centred on the blue **STOP** marker, to board passengers: +500 points, plus up to +250 for stopping on the mark. Running through a station costs −100.
- **Signals.** A signal shows *Danger* when a freight train is in the block ahead on that track. Running into a freight train ends the game.
- **Speed.** The line limit is 120 km/h. Each second you spend over the limit costs points.
- **If you crash or derail**, the card explains what went wrong and how to avoid it. Press **Enter** to *re-rail & continue*: the train goes back on the track a little way back, stopped, and you keep your score and stops minus 300 points. Press **R** for a new game. An orange *Slow down* banner warns you in time when a junction is set and you are too fast for it.

## Controls


| Key | Action |
|---|---|
| `W` / `↑`, `S` / `↓` | Move the master controller: power P1–P8, neutral N, brake B1–B4 |
| `Space` | Emergency brake |
| `H` (hold) | Horn |
| `J` / `Enter` | Set the next junction to straight or cross over |
| `1`–`4` / `C` | Camera: chase, cab, drone, free orbit |
| `L` / `N` | Headlights / night mode |
| `T` / `M` | Stats bar / minimap |
| `P` / `Esc` | Pause |
| `V` | Sound on / off |
| `?` | Controls help |

Click the minimap or the scrubber to fly the free camera to that spot. Click a train to see its details. Scroll to change the chase-camera distance.

## Run

```bash
npm install
npm start            # http://localhost:4200
npm run build
```

Every push to `main` is built and deployed to GitHub Pages by `.github/workflows/deploy.yml` (`npm run build:pages`).

## Rebuild the Blender assets

```bash
npm run kit                       # writes public/models/train_kit.glb + preview renders
npm run kit -- --no-render        # GLB only
```

The script is `blender/build_train_kit.py`. Its coordinate contract and per-part glTF extras (`kit_role`, `length`, `bogie_x`, …) are documented at the top of the file. The viewer reads vehicle lengths and bogie positions from those extras.

## Code map

| File | What |
|---|---|
| `src/app/core/route.ts` | Loop geometry (straights and arcs), stations, junction sites, crossovers, signals |
| `src/app/core/engine.ts` | Simulation: traction and brakes, crossovers, AI freight trains, collisions, stations, score |
| `src/app/core/audio.ts` | Synthesised WebAudio sounds: horn chord, diesel engine, rail clacks, chimes |
| `src/app/components/rail-viewer/` | three.js scene: terrain, ballast and rails, instanced sleepers and scenery, trains, cameras, day/night |
| `src/app/pages/game/` | HUD, driver's console, minimap, keyboard handling |
