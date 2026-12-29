import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
globalThis.T0=performance.now();
const { openLibrary } = await import('./library.tmp.mjs');
const folder = process.argv[2];
for (const run of (process.env.RUNS||'first,second,third').split(',')) {
 if (process.env.OLD) (await import('node:fs')).rmSync(join(folder,'database','codex-migrated.json'),{force:true});
 globalThis.T0=performance.now(); console.log(run);
 const lib = await openLibrary({ folder, server: (process.env.SRV || join(import.meta.dirname, '..')), log: 'inherit', writer:'w', onCrash: console.error });
 const lap=(w)=>console.log(String(Math.round(performance.now()-globalThis.T0)).padStart(6),w);
 globalThis.tok ??= await lib.signIn(); if(process.env.ONE) lap('signed in');
 const cookie='session='+globalThis.tok;
 await Promise.all(['', 'account', 'stories/x', 'stories/x/plan', 'universes/x', 'universes/x/plan', 'docs'].map(p=>fetch(lib.origin+'/'+p,{headers:{cookie}}).then(r=>r.text()))); lap('pages warm');
 await fetch(lib.origin+'/',{headers:{cookie}}); lap('home');
 await lib.close();
}
process.exit();
