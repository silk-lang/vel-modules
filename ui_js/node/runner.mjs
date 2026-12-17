import { registerHooks } from 'node:module';
import { watchFile, existsSync, openSync, readFileSync, readSync, closeSync } from 'node:fs';
import { pathToFileURL,fileURLToPath } from 'node:url';
import { install, frame, snapshot, testId } from './bridge.mjs';
import { installWebViews } from './webviews.mjs';

let [entry,...args] = process.argv.slice(2);
// `--dev <port>` takes the application from the @silkui/vite dev server.
const devPort = entry==='--dev' ? Number(args.shift()) : undefined;
if (devPort!==undefined && !(devPort>0 && devPort<65536)) throw new TypeError('--dev needs a port');
const url = devPort===undefined ? pathToFileURL(entry).href : undefined;
if (url) process.argv.splice(1,2,fileURLToPath(url));
else process.argv.splice(2,2);
if (process.env.SILK_UI_HEADLESS && !args.includes('--headless') && !args.includes('--verify'))
  args.push('--headless',process.env.SILK_UI_HEADLESS);
if (args.includes('--require-image') && !args.includes('--image'))
  throw new TypeError('--require-image needs --image');
if (args.includes('--image')) {
  const path = args[args.indexOf('--image')+1];
  if (!path) throw new TypeError('Expected an image path');
  let fd;
  try {
    fd = openSync(path,'r');
    const prefix = Buffer.alloc(8);
    if (readSync(fd,prefix)!==0 && prefix.toString()!=='SILKUIBI')
      throw new Error('Refusing to overwrite an unrelated file '+path);
  } catch (error) {
    if (error.code!=='ENOENT') throw error;
  } finally { if (fd!==undefined) closeSync(fd); }
}

registerHooks({
  resolve(name,context,next) {
    if (name==='@silkui/core/globals' && !args.includes('--npm-core'))
      return {url:new URL('./window/globals.mjs',import.meta.url).href,shortCircuit:true};
    return next(name,context);
  },
  load(specifier,context,next) {
    if (specifier===url) return {
      format:'module',source:readFileSync(new URL(specifier)),shortCircuit:true,
    };
    return next(specifier,context);
  }
});
const desktop=globalThis.__desktopAdapter;
install({threaded:args.includes('--native-async'),manual:!!desktop || args.includes('--headless') || args.includes('--verify')});
globalThis.innerWidth = 1040;
globalThis.innerHeight = 720;
await import('./prelude.js');
await installWebViews(__ui,args.includes('--chromium-webviews'));
if (!args.includes('--npm-core')) __ui.defineModule('@silkui/core',readFileSync(new URL('../core.js',import.meta.url),'utf8'));
desktop?.install();
// Reserve a separate ID for the build-time sheet. The core assigns
// nonnegative IDs to live sheets created by application code.
const sidecar=new URL(url ?? 'file:///');
if (url && sidecar.pathname.endsWith('.js')) {
  // The Vel plugin writes app.vcs. The original @silkui/vite plugin writes
  // app.sheet (SILKCSS), which the host converts once.
  const base=sidecar.pathname.slice(0,-3);
  sidecar.pathname=base+'.vcs';
  if (!existsSync(sidecar)) sidecar.pathname=base.slice(0,base.lastIndexOf('/')+1)+'app.sheet';
  if (existsSync(sidecar)) __ui.styleSheet(1,-1,readFileSync(sidecar));
}
// Read the stamp before importing the bundle. A completed rebuild
// restarts both the realm and its Vel tree in the supervising launcher.
if (args.includes('--watch')) {
  const stamp=entry+'.stamp';
  const version=readFileSync(stamp,'utf8');
  watchFile(stamp,{interval:200},()=>{
    if (existsSync(stamp) && readFileSync(stamp,'utf8')!==version) process.exit(75);
  });
}
// A failing entry must be visible to the command line.
process.removeListener('uncaughtException', __ui.report);
if (args.includes('--port')) process.env.SILK_TEST_PORT=args[args.indexOf('--port')+1];
if (devPort!==undefined) {
  const { connect } = await import('./dev.mjs');
  await connect(devPort);
} else if (args.includes('--image')) {
  const { entryImage } = await import('./image.mjs');
  await entryImage(url,args.includes('--require-image'));
} else await import(url);
__ui.flush();
desktop?.poll();

if (args.includes('--headless')) {
  const script = readFileSync(args[args.indexOf('--headless')+1],'utf8');
  for (const line of script.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const [,op,value] = /^(wait --text|click --test-id|click --text) (.*)$/.exec(line) ?? [];
    if (!op) throw new Error("Unknown headless command " + line);
    const text = value.startsWith('"') ? JSON.parse(value) : value;
    if (op==='wait --text') {
      // A development server compiles modules on demand, so allow it longer.
      const limit=performance.now()+(devPort===undefined ? 1000 : 30000);
      let i=0;
      while (!snapshot().rows.some(row=>row[1]===text)) {
        if (++i>=60 && performance.now()>limit) throw new Error("Missing UI text "+text);
        await new Promise(resolve=>setTimeout(resolve,16));
        frame();
      }
      console.log(text);
      if (process.env.SILK_UI_HEADLESS_IDS) console.log('#'+snapshot().rows.find(row=>row[1]===text)[0]);
    } else {
      const id=op==='click --test-id' ? testId(text) : snapshot().rows.find(row=>row[1]===text)?.[0];
      if (id===undefined) throw new Error('Missing click target '+text);
      __ui.dispatch(2,id,320,180);
      await Promise.resolve();
      frame();
      desktop?.poll();
    }
  }
}
if (args.includes('--verify')) await (await import('./verify.mjs')).verify(entry);

if (desktop && !args.includes('--headless')) await desktop.run();
// A completed headless script owns the process lifetime. Framework
// schedulers may otherwise keep an idle timer or MessagePort alive.
if (args.includes('--headless')) {
  __ui.flush();
  process.exit(process.exitCode ?? 0);
}
