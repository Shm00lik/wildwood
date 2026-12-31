// Inlines shooter.wasm and net.js so the game is one file; art is loaded from public CDNs.
import {readFileSync, writeFileSync} from 'node:fs';
writeFileSync('index.html', readFileSync('template.html', 'utf8').replace('/*__NET__*/', () => readFileSync('net.js', 'utf8').replace(/^export /gm, '')).replace('__SOLDIER__', readFileSync('assets/soldier.glb').toString('base64')).replace('__WASM__', readFileSync('shooter.wasm').toString('base64')));
