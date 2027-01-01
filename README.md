# Wildwood

A forest shooter for up to 12 players in the browser: team deathmatch, moving zone, battle royale and free-for-all, with bots filling empty places. Online play is peer-to-peer, so there is no server.

The game rules, terrain, forest, weapons and bots are written in [Blood](https://github.com/anomalyco/blood) and compiled to WebAssembly. Three.js draws it.

![Wildwood](assets/ingame.jpg)

## Play

Open the GitHub Pages address of this repository. To play together, one person presses **Host online game** and shares the link or the 5-letter code.

| | Keyboard and mouse | Xbox controller |
|---|---|---|
| Move, look | WASD, mouse | sticks |
| Shoot, aim | left, right button | RT, LT |
| Jump, crouch or slide | Space, C | A, B |
| Sprint, swap weapon | Shift, Q | LS, Y |
| Grenade, reload | G, R | RB, X |
| Scores | hold Tab | View button |
| Menu | Esc | Menu button |

Headshots do two and a half times the damage. Five seconds without being hit starts healing you, except outside the battle royale circle, which closes until only one is left.

## How it works

Nearly all the logic is Blood, compiled to WebAssembly. JavaScript is the layer that talks to the browser and to the libraries.

- `main.blood`: the whole match as one flat array of numbers, advanced 60 times a second. The same inputs always give the same result.
- `net.blood`: the host decides which inputs each tick used and sends only those. Every browser runs the same simulation and predicts its own player ahead.
- `hud.blood`: controls, menus and on-screen information.
- `world.blood`: terrain, forest placement, weather, particles and sound samples.
- `anim.blood`, `glove.blood`: soldier, weapon and camera movement, and the glove shape.
- `template.html`, `net.js`: three.js, shaders, audio, page elements, input events and [Trystero](https://github.com/dmotz/trystero), which lets browsers find each other.

## Build

Needs Blood 0.0.28, `wasm-ld` (set `BLOOD_WASM_LD` if it is not on your path), and Node only for the local preview.

```sh
blood build . --target wasm32-unknown-unknown --emit cdylib -o shooter.wasm
blood run tools/build.blood   # writes index.html
blood run tools/check.blood   # bot matches, replay, network and logic tests
node e2e/run.mjs              # the built game in real Edge and Chrome (Windows, needs internet, about 15 min)
node e2e/online.mjs           # several players in real browsers, joins, drops and hostile messages
node e2e/fail.mjs             # blocked downloads, phones, lost graphics and other failures
node tools/wasm_check.mjs     # the browser build gives the same matches as the tested native one
blood run tools/mutate.blood -- main.blood   # breaks one line at a time to find untested code (slow)
node serve.mjs                # http://127.0.0.1:8765
```

Use `tools/check.blood` rather than `blood test`: the WebAssembly link flag in `package.blood` does not work for native tests.

`index.html` is committed so GitHub Pages can serve the repository root as it is.

## Credits

- Soldier: [Grab3D](https://grab3d.com/models/characters/soldier/), CC0. Its authors say it is AI-assisted (generated with Meshy, cleaned up in Blender). Simplified to 25,000 triangles here.
- Sky, ground, bark, leaves, plants, rocks and weapons: [Poly Haven](https://polyhaven.com), CC0, loaded from their servers.
- [three.js](https://threejs.org), [ez-tree](https://github.com/dgreenheck/ez-tree) and [Trystero](https://github.com/dmotz/trystero), MIT. The water ripple texture comes from the three.js examples.

## Known limits

- Some strict networks cannot connect directly; there is no relay (TURN) server.
- If the host leaves, another player takes over after a few seconds.
- The host's browser is trusted, so a host who edits the code can cheat.
