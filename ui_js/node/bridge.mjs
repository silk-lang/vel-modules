// Commands use a four-byte little-endian length and one response per batch.
// Keep application logs on stderr. Node and Vel own opposite ends of two
// blocking pipes. The protocol never depends on libuv's private handles.
import { readFileSync, readSync, writeSync } from 'node:fs';
import { attachCanvas,release,installImages } from './images.mjs';
import { Console } from 'node:console';
import { createRequire } from 'node:module';
import { createFormSupport } from '../web/browser/forms.mjs';

const load = createRequire(import.meta.url);

// stdout carries the framed pipe.
globalThis.console = new Console(process.stderr, process.stderr);
globalThis.print = console.log;
const limit = 16 * 1024 * 1024;
function read(buffer) {
  for (let at=0; at<buffer.length;) {
    const n = readSync(0, buffer, at, buffer.length-at);
    if (!n) throw new Error("Vel UI host closed its response pipe");
    at += n;
  }
}
class Reference {
  constructor(id) {
    if (!Number.isInteger(id) || id<0 || id>65535) throw new RangeError("Invalid UI node ID");
    this.id = id;
  }
}

class Wire {
  bytes = Buffer.allocUnsafe(8192);
  at = 4;
  reserve(n) {
    const size = this.at + n;
    if (size <= this.bytes.length) return;
    if (size > limit + 4) throw new RangeError("UI batch exceeds 16 MiB");
    const next = Buffer.allocUnsafe(Math.min(limit+4, Math.max(this.bytes.length*2,size)));
    this.bytes.copy(next,0,0,this.at);
    this.bytes = next;
  }
  byte(n) { this.reserve(1); this.bytes[this.at++] = n; }
  word(n) { this.reserve(4); this.at = this.bytes.writeUInt32LE(n,this.at); }
  string(s) {
    const n = Buffer.byteLength(s);
    this.word(n);
    this.reserve(n);
    this.at += this.bytes.write(s,this.at,n);
  }
  value(v,depth=0) {
    if (depth>16) throw new RangeError("UI argument too deep");
    if (v===undefined) return this.byte(0);
    if (v===null) return this.byte(1);
    if (typeof v==='boolean') return this.byte(v?3:2);
    if (typeof v==='number') {
      this.byte(4);
      this.reserve(8);
      this.at = this.bytes.writeDoubleLE(v,this.at);
    } else if (Buffer.isBuffer(v)) {
      // The VM's string pool is byte-addressed. Preserve compiled sheets
      // exactly, including embedded zeroes and non-UTF8 length words.
      this.byte(5); this.word(v.length); this.reserve(v.length);
      v.copy(this.bytes,this.at); this.at+=v.length;
    } else if (typeof v==='string') {
      this.byte(5); this.string(v);
    } else if (Array.isArray(v)) {
      this.byte(6); this.word(v.length);
      for (const elem of v) this.value(elem,depth+1);
    } else if (v instanceof Reference) {
      this.byte(8); this.word(v.id);
    } else if (typeof v==='object') {
      const keys = Object.keys(v);
      this.byte(7); this.word(keys.length);
      for (const key of keys) { this.string(key); this.value(v[key],depth+1); }
    } else throw new TypeError("Invalid UI argument");
  }
  add(code,args) {
    if (args.length>5) throw new TypeError("Too many UI arguments");
    const mark = this.at;
    try {
      this.byte(code); this.byte(args.length);
      for (const arg of args) this.value(arg);
    } catch (error) {
      this.at = mark;
      throw error;
    }
  }
  exchange() {
    this.bytes.writeUInt32LE(this.at-4,0);
    for (let offset=0; offset<this.at;) {
      const written = writeSync(1,this.bytes,offset,this.at-offset);
      if (!written) throw new Error("UI request pipe closed");
      offset += written;
    }
    this.at = 4;
    const prefix = this.bytes.subarray(0,4);
    read(prefix);
    const length = prefix.readUInt32LE();
    if (length>limit+256) throw new RangeError("Oversize UI response");
    const result = Buffer.allocUnsafe(length);
    read(result);
    return result;
  }
  flush() {
    if (this.at===4) return;
    const [success, value] = JSON.parse(this.exchange().toString());
    if (!success) {
      const ErrorType = { TypeError, RangeError, SyntaxError }[value.name] ?? Error;
      throw new ErrorType(value.message);
    }
    return value;
  }
}

const methods = ['create','append','insertBefore','root','setText','listen','attribute','style','clearStyle','capture','focus','remove','destroy','scrollTo','blur','restyle'];
const wire = new Wire();
// The npm core interns font lists above 0xffff. Vel's inline CSS parser
// takes the original names, just like the unbundled core module.
const families = new Map(), icons = new Map(), iconNodes = new Set();
const contexts = new WeakMap(), parents = new Map(), nodes = new Map(), testIds = new Map(), dirty = new Set(), cache = new Map();
const imported = new Map(), addresses = new Map();
let styled = false, rootId;
// The local core sends the complete sheet list with its selector snapshot.
// Preserve the validated byte block while the constructed sheet is alive.
const compiledSheets = new WeakMap();

const legacyPrefixes = [Buffer.from('SILKCSS\0'), Buffer.from('VELCSS\0\0')];
function legacySheet(data) {
  return legacyPrefixes.some(prefix=>data.length>=8 && data.subarray(0,8).equals(prefix));
}

function sheet(action,id,encoded) {
  if (action===3) imported.delete(id);
  else {
    let data = Buffer.isBuffer(encoded) ? encoded : Buffer.from(encoded,'base64');
    // Sheets from the original @silkui/vite plugin convert once to VCS1.
    if (legacySheet(data)) data = Buffer.from(imageRequest(155,data));
    const flags = data.length && imageRequest(152,data)[0];
    if (!flags) throw new SyntaxError('Invalid Vel stylesheet');
    if (action===0) return {_compiled:data,_needsPeers:flags===2};
    if (action!==1 && action!==2) throw new RangeError('Invalid stylesheet action');
    imported.set(id,{_compiled:data,_needsPeers:flags===2});
  }
  if (rootId!==undefined) mutation(15,rootId);
}

// The upstream npm core sends only numeric IDs. Mirror the selector
// inputs in that case, just as the embedded core supplies them directly.
function mirror(id,kind) {
  return {_id:id, nodeId:id, _kind:kind, _mirror:true, _attrs:Object.create(null),
    localName:['box','#text','input','img','svg','canvas'][kind]??'box',
    nodeType:kind===1?3:1, style:{_text:''}, parentNode:null, childNodes:[], _sheets:[]};
}
// Look.set in the npm core submits only changed declarations. The Vel
// tree takes a complete declaration block per state. Keep one current
// value per name even during long animations, including quoted URLs.
function patchStyle(node,state,delta) {
  const values=(node._looks??=[])[state]??=new Map();
  let start=0,quote='',depth=0;
  for (let i=0;i<=delta.length;i++) {
    const ch=delta[i];
    if (ch==='\\') { i++; continue; }
    if (quote) { if (ch===quote) quote=''; continue; }
    if (ch==='"' || ch==="'") quote=ch;
    else if (ch==='(') depth++;
    else if (ch===')' && depth) depth--;
    else if ((ch===';' && !depth) || i===delta.length) {
      const pair=delta.slice(start,i);
      const colon=pair.indexOf(':');
      if (colon>0) {
        const name=pair.slice(0,colon).trim();
        if (name) values.set(name,pair+';');
      }
      start=i+1;
    }
  }
  let css='';
  for (const pair of values.values()) css+=pair;
  return css;
}

function detach(node) {
  if (!node?._mirror || !node.parentNode) return;
  const list=node.parentNode.childNodes, index=list.indexOf(node);
  if (index>=0) list.splice(index,1);
  node.parentNode=null;
}

function ref(node) { return node ? new Reference(node._id) : null; }

function syncNodes() {
  for (const id of dirty) {
    const node = nodes.get(id);
    if (!node) continue;
    const { _id, localName, nodeType, _attrs } = node;
    const sheets=node._sheets.map(s=>compiledSheets.has(s)
      ? {...compiledSheets.get(s),_disabled:s._disabled}
      : {_text:s._text,_disabled:s._disabled});
    if (id===rootId && imported.size) sheets.unshift(...imported.values());
    wire.add(118, [ref(node), {_id,localName,nodeType,_attrs,
      parentNode:ref(node.parentNode), childNodes:node.childNodes.map(ref),
      style:{ _text:node.style._text },
      _sheets:sheets,
    }]);
    if (wire.at > 524288) wire.flush();
  }
  dirty.clear();
}

let invalidator;
export function onMutation(callback) { invalidator=callback; }
function mutation(code,id,x,y) {
  if (code!==5 && code!==9) invalidator?.(code);
  if (code===0) {
    const value = new Reference(id);
    if (y) {
      nodes.set(id,y);
      const element=y, style=y.style;
      if (x===5) attachCanvas(y);
      if (x===5) for (const prop of ['width','height']) {
        let n=y[prop];
        Object.defineProperty(y,prop,{get:()=>n,set:size=>{
          n=Number(size)>>>0;
          contexts.get(element)?._resized();
        }});
      }
      Object.defineProperty(y,'style',{configurable:true,enumerable:true,
        get:()=>style,set:v=>{ if (typeof v==='string') style.cssText=v; else style.set(v); }});
    } else nodes.set(id,mirror(id,x));
    y = value;
  }
  dirty.add(id);
  if (code===1 || code===2) {
    dirty.add(x);
    if (parents.has(x)) dirty.add(parents.get(x));
    parents.set(x,id);
    const child=nodes.get(x), parent=nodes.get(id);
    if (parent?._mirror && child?._mirror) {
      detach(child);
      child.parentNode=parent;
      const at=code===2?parent.childNodes.indexOf(nodes.get(y)):-1;
      if (at<0) parent.childNodes.push(child);
      else parent.childNodes.splice(at,0,child);
    }
  }
  if (code===11 || code===12) {
    if (parents.has(id)) dirty.add(parents.get(id));
    parents.delete(id);
    detach(nodes.get(id));
  }
  if (code===12) {
    const node=nodes.get(id);
    if (iconNodes.delete(id)) release({nodeId:id});
    if (node?._kind===3 || node?._kind===5) release(node);
    nodes.delete(id);
    testIds.delete(id);
  }
  if (code===15) {
    styled = true;
    for (const key of nodes.keys()) dirty.add(key);
  }
  if (code===7 && families.size && typeof x==='string' && x.includes('font-family:'))
    x=x.replace(/(^|;)font-family:(\d+)(?=;|$)/g,(raw,prefix,id)=>
      families.has(+id) ? prefix+'font-family:'+families.get(+id) : raw);
  if (code===6 && x==='testId') testIds.set(id,y);
  const target=nodes.get(id);
  if (target?._mirror) {
    if (code===6) {
      if (x==='element') target.localName=y;
      else if (y==null) delete target._attrs[x];
      else target._attrs[x]=String(y);
    } else if (code===7) {
      x=patchStyle(target,y??0,x);
      if (!y) target.style._text=x;
    } else if (code===8) {
      target._looks?.[x??0]?.clear();
      if (!x) target.style._text='';
    }
  }
  if (code===3) {
    if (rootId!==undefined) dirty.add(rootId);
    rootId=id;
    if (imported.size) mutation(15,id);
  }
  wire.add(code,[id,x,y]);
  if (code===6 || wire.at>524288) return wire.flush();
}
function invoke(code,...args) {
  if (code>=0 && code<methods.length) return mutation(code,...args);
  if (code===106 || code===112) {
    syncNodes();
    args[0] = ref(args[0]);
    if (code===106) args[2] = ref(args[2]);
  }
  if (styled && (code===115 || code===117)) syncNodes();
  // Only immutable CSS results are shared. Missing and null arguments
  // have different meanings in CSS.supports.
  if ((code>=100 && code<=105 || code>=108 && code<=110 || code===113 || code===114) &&
      args.every(v=>typeof v==='string' || Number.isFinite(v))) {
    const key = JSON.stringify([code,...args]);
    if (cache.has(key)) return cache.get(key);
    wire.add(code,args);
    const result = wire.flush();
    if (cache.size>=2048) cache.clear();
    cache.set(key,result);
    return result;
  }
  wire.add(code,args);
  return wire.flush();
}
// Four npm query modes use the same matcher and scope as the embedded
// core. Keep child order, exclude the query root and return a static list.
function selectorQuery(mode,id,selector) {
  const scope=nodes.get(id);
  if (!scope) return 0;
  const matches=node=>invoke(106,node,selector,scope);
  try {
    const initial=matches(scope);
    if (mode===0) return +initial;
    if (mode===1) {
      if (initial) return id;
      for (let n=scope.parentNode;n;n=n.parentNode) if (matches(n)) return n._id;
      return 0;
    }
    const ids=[], stack=[...scope.childNodes].reverse();
    while (stack.length) {
      const node=stack.pop();
      if (node.nodeType!==1) continue;
      if (matches(node)) {
        if (mode===2) return node._id;
        ids.push(node._id);
      }
      for (let i=node.childNodes.length-1;i>=0;i--) stack.push(node.childNodes[i]);
    }
    return mode===3?ids.join(','):0;
  } catch (error) {
    if (error.name==='SyntaxError') return -1;
    throw error;
  }
}
let scheduled;
export function install({manual = false, threaded = false, open, native=(id,...args)=>invoke(122,id,...args), gpu} = {}) {
  globalThis.window = globalThis;
  globalThis.__velUI = invoke;
  const host = globalThis.__ui = {
    nodeObjects:true,
    createFormSupport,
    // These synchronous capabilities stay unloaded in applications without
    // parsed markup or editing commands.
    createHTML(...args) { return load('../web/browser/html.mjs').createHTML(...args); },
    createEditing(api) { return load('../web/browser/editing.mjs').createEditing(api); },
    native,
    flush:()=>wire.flush(),
    compileStyleSheet(source) {
      const data=imageRequest(151,Buffer.from(source));
      if (!data.length) throw new SyntaxError("CSS compilation failed");
      return data.toString('base64');
    },
    styleSheet:sheet,
    storeStyleSheet(key,data) { compiledSheets.set(key,sheet(0,0,data)); },
    defineIcon(id,markup) { icons.set(id,Buffer.from(markup)); },
    load(id,url) { addresses.set(id,{url}); },
    release(id) { icons.delete(id); addresses.delete(id); },
    imageInfo(id) {
      const node=nodes.get(id);
      if (!node) return 0;
      geometry=[node.complete?(node._pixels?1:2):0,node.naturalWidth||0,node.naturalHeight||0];
      return 3;
    },
    imagePixels(id) {
      const image=nodes.get(id)?._pixels;
      if (!image) return 0;
      geometry=[image.width,image.height];
      rgba=Buffer.concat([Buffer.alloc(8),Buffer.from(image.data)]);
      return 2;
    },
    query(mode,id,selector) { return selectorQuery(mode,id,selector); },
    source(id,key) {
      const image=nodes.get(id);
      if (image?._kind===3) {
        const resource=addresses.get(key);
        if (key && !resource) throw new RangeError("Undefined image");
        host.imageSource(image,resource?.url,resource);
        return;
      }
      if (!key) { iconNodes.delete(id); release({nodeId:id}); return; }
      const xml = icons.get(key);
      if (!xml) throw new RangeError("Undefined SVG icon");
      const prefix = Buffer.allocUnsafe(4);
      prefix.writeUInt32LE(id);
      if (imageRequest(150,Buffer.concat([prefix,xml]))[0]!==1)
        throw new TypeError("Invalid SVG icon");
      iconNodes.add(id);
    },
    fontFamily(id,names) { families.set(id,String(names)); },
    requestFrame() { if (!manual && !scheduled) scheduled=setTimeout(frame,16); },
    scale:()=>1,
    matchMedia:query=>invoke(121,query,innerWidth,innerHeight),
    clipboardApi:()=>readFileSync(new URL('./clipboard.js',import.meta.url),'utf8'),
    canvas2dEnabled:()=>true,
    canvas2dApi:()=>readFileSync(new URL('../canvas/canvas2d.js',import.meta.url),'utf8'),
    canvasContext(canvas,type,options) {
      if (type!=='2d') return null;
      const context=host.canvas2dLoad().context(canvas,options);
      contexts.set(canvas,context);
      return context;
    },
    gpuEnabled:()=>!!gpu,
    gpuApi:()=>gpu,
    open:address=>open?.(address),
    nativeStart(call,id,...args) {
      Promise.resolve().then(async ()=>{
        if (!native) throw new TypeError("No native provider");
        if (threaded) {
          // A zero ticket requests immediate execution. Workers publish
          // only completed values, leaving the event loop free while busy.
          const ticket=native(-1,id,args);
          if (ticket) {
            for (;;) {
              await new Promise(resolve=>setTimeout(resolve,2));
              const value=native(-2,ticket);
              if (value!==undefined) return value;
            }
          }
        }
        return native(id,...args);
      }).then(value=>host.nativeDone(call,0,value),
              error=>host.nativeDone(call,error instanceof TypeError?1:2,error.message));
    },
  };
  for (const [code,name] of methods.entries()) host[name] = (...args)=>mutation(code,...args);
  let rgba, png;
  host.canvas2dColor = text=>{
    const c=invoke(113,text);
    if (c===undefined) return 0;
    geometry=[c>>>24,(c>>>16)&255,(c>>>8)&255,c&255].map(n=>n/255);
    return 4;
  };
  host.canvas2dText = (key,text)=>{ geometry=invoke(127,key,text); };
  host.canvas2d = commands=>{
    if (imageRequest(125,bytes(commands))[0]!==1) throw new RangeError("Invalid Canvas2D command stream");
  };
  host.canvas2dRead = (id,x,y,w,h,data)=>{
    const prefix=Buffer.allocUnsafe(20);
    for (const [i,v] of [id,x,y,w,h].entries()) prefix.writeUInt32LE(v>>>0,4*i);
    const pixels=imageRequest(126,prefix);
    if (pixels.length!==data.length) throw new RangeError("Invalid Canvas2D read size");
    data.set(pixels);
  };
  const bytes = view=>Buffer.from(view.buffer,view.byteOffset,view.byteLength);
  host.imageDecode = view=>{
    rgba = imageRequest(123,bytes(view));
    if (rgba.length<8) return 0;
    geometry=[rgba.readUInt32LE(),rgba.readUInt32LE(4)];
    return 2;
  };
  host.geometry = index=>geometry[index];
  host.imageTake = view=>{ view.set(rgba.subarray(8)); rgba=undefined; };
  host.pngEncode = (width,height,view)=>{
    if (!Number.isInteger(width) || !Number.isInteger(height) || width<1 || height<1 || view.byteLength!==4*width*height) return 0;
    const prefix = Buffer.allocUnsafe(8);
    prefix.writeUInt32LE(width,0);
    prefix.writeUInt32LE(height,4);
    png = imageRequest(124,Buffer.concat([prefix,bytes(view)]));
    return png.length;
  };
  host.pngTake = view=>{ view.set(png); png=undefined; };
  installImages(host);
  let text='', header='', body='';
  host.clipboardRead = id=>queueMicrotask(()=>host.clipboard(id,text));
  host.clipboardReadItem = id=>queueMicrotask(()=>host.clipboardItem(id,header,body));
  host.clipboardWrite = (id,value)=>{
    text=value;
    body=Buffer.from(value).toString('latin1');
    header='text/plain '+body.length;
    queueMicrotask(()=>host.clipboard(id));
  };
  host.clipboardWriteItem = (id,types,binary)=>{
    header=types; body=binary; text='';
    let at=0;
    for (const line of types.split('\n')) {
      const [type,length] = line.split(' ');
      if (type==='text/plain') text=Buffer.from(body.slice(at,at+Number(length)),'latin1').toString();
      at+=Number(length);
    }
    queueMicrotask(()=>host.clipboard(id));
  };
  process.on('exit',()=>wire.flush());
}
export function frame(time=performance.now()) {
  scheduled = undefined;
  __ui.frame(time);
  __ui.observe?.();
  wire.flush();
}
// Canvas, image loading and retained UI queries share the npm geometry register.
let geometry=[];
export function geometryValues(values) { geometry=values; }
export function nodeById(id) { return nodes.get(id); }
export function snapshot() { return invoke(117,innerWidth,innerHeight); }
export function testId(name) {
  for (const [id,idName] of testIds) if (name===idName) return id;
  throw new Error("testId not found " + name);
}

// Source and V8 cachedData stay opaque binary for this round trip. Only
// the Vel launcher chooses where an application may store an image.
export function imageRequest(code,data) {
  if (data.length>=limit) throw new RangeError('UI payload exceeds 16 MiB');
  if (((code>=130 && code<150) || code===154) && styled) syncNodes();
  wire.flush();
  wire.byte(code);
  wire.reserve(data.length);
  data.copy(wire.bytes,wire.at);
  wire.at+=data.length;
  return wire.exchange();
}
