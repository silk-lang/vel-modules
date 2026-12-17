# Node UI adapter

This optional package runs application modules on the installed Node runtime and applies UI operations to the same Vel [Bridge](../bridge.vel) as the embedded SilkJS host. It requires a POSIX host and Node 24 on PATH. It has no npm dependencies. The parent package and the [desktop host](../window/) continue to work without Node.

Run from this directory. The working directory determines where the launcher looks for `runner.mjs`.

```sh
vel run --target tests --backend=direct -O3 --cfg allocChecks
vel run --target tests --backend=llvm -O3 --cfg allocChecks
vel run --target demo --backend=direct -O3
vel run --target demo --backend=llvm -O3
vel run --target node -- ../examples/app.js
vel run --target node -- ../examples/demo.js --headless fixtures/headless.script
```

The demo loads the original 1,000-dot counter and runs its original headless script. It checks for `CLICK ANYWHERE`, clicks the node with test ID `counter`, advances the animation frame and checks for `CLICKED`. Both assertions read the retained Vel tree. The headless driver accepts `wait --text`, `click --text` and `click --test-id`, with either `--headless path` or `SILK_UI_HEADLESS`. Without a driver, animation frames use Node timers. Apps requesting frames continuously keep running until they exit. The CLI propagates the process status and returns 2 if a successful script submitted no mutations.

## SilkJS runtime

Upstream runs these applications on the SilkJS runtime rather than Node.
Set `SILK_UI_JS_RUNTIME` to an absolute `silkjs-native` path (see
[the runtime](../../silkjs_runtime/README.md)) to run the same adapter,
runner and bundles on it. The pipe protocol and the Vel tree are unchanged.
[The SilkJS check](silkjs-check.sh) runs the seven npm example apps, a
bundle with a SILKCSS sheet, the stylesheet, canvas and WebView fixtures and
the canvas demo.

```sh
sh ui_js/node/silkjs-check.sh /abs/path/to/silkjs-native direct
sh ui_js/node/silkjs-check.sh /abs/path/to/silkjs-native llvm
```

It also runs the adoption and network fixtures, the launcher's watch mode and
the Vite dev server test (hot replacement and a full reload). Still Node-only:
V8 `--image` caches.

## Host contract

Use `NodeApp.make(a)` once per realm. Call `app.entry("runner.mjs", args)` where the first argument in the slice is the application file. The call owns a Node child for the life of its event loop. After completion `app.host` and `app.vm` hold the mutation log and values for `Bridge.apply`, `Bridge.applyFrom` or `snapshot`. Keep both alive while the UI borrows text. Each snapshot contains root and focus IDs, mutation count and rows with node ID, value, listener mask and available layout bounds.

For native bindings use `entryWith("runner.mjs", args, &mut provider)` with a SilkJS `NativeHost`. From JS, `__ui.native(id, ...args)` calls the provider and `await __ui.nativeStart(id, ...args)` settles a promise. Argument zero is the ID. The remaining four slots accept scalar values, arrays or plain objects. Return JSON-compatible data or undefined. Use `vm.raise` with a name and message to reject a call. The [native fixture](fixtures/native.mjs) exercises both paths.

The [adapter](bridge.mjs) batches writes, synchronizes changed node references before selector and stylesheet reads, and caches immutable CSS results. Queries, native calls and codec requests are synchronous barriers. UI work and native bindings run on the Vel host thread. The adapter reserves child stdin and stdout for framed traffic and routes console logs to stderr. Do not write to stdout or read stdin directly. The protocol limits each request to 16 MiB, nested argument depth to 16 and node IDs to 65535. Both the mutation log and VM storage grow over the realm's lifetime. Use trusted applications.

## Stylesheets

The runner loads a sibling `.vcs` file for a JavaScript entry, including
an image cache hit. [The Vite plugin](../packages/) generates this file.
The npm core can also construct, validate, adopt, replace and remove sheets
through the host. A malformed sheet fails before replacing live styles.
For numeric npm nodes the bridge merges incremental declarations by look.
A restyle pass can share selector matches between plain siblings when no
selector needs structural information. Structural selectors currently use
bounded scratch space for 1,088 peers, 1,023 attributes and 64 path elements.
See [the application launcher](../app/) for stamp reloads and a native
provider with a worker thread.

## Retained reads

A platform with a current tree can handle operations 145 and 146 by flushing pending mutations, completing layout and calling `retainedQuery`. Install [the JS adapter](retained.mjs) before loading the UI module. Use its returned invalidation function after platform-driven input or viewport changes. It caches boxes for one revision, switches from individual to bulk reads on the fourth distinct box and reuses computed declarations across pure scrolling. The [window](window/) and [benchmark](../bench/) hosts use this path. The default headless host keeps its snapshot implementation.

## Images and Canvas 2D

The [Canvas 2D package](../canvas/) handles the original JS command stream. The original drawing example and pixel regression checks run in the test target. The Node adapter provides PNG export via canvas `toBlob` and `toDataURL`, full-image `createImageBitmap`, and asynchronous image source loading from local files, data URLs and fetch. Decoding uses the same PNG and JPEG support as the host. For desktop presentation and the real system clipboard, use the separate [X11 package](window/).

## Cached entry modules

```sh
vel run --target node -- ../examples/app.js --image /tmp/vel-ui-app.image
vel run --target node -- ../examples/app.js --image /tmp/vel-ui-app.image --require-image
```

Vel maps the image read-only and validates the upstream `SILKUIBI` envelope, little-endian source length and sampled FNV stamp. Node validates V8 cached data. A miss normally recompiles the entry and replaces the file atomically. `--require-image` makes a miss fail. Use trusted caches. The stamp samples large inputs and cannot authenticate them. V8 images are specific to the engine build and cannot load SilkJS bytecode. Node prints its experimental VM modules warning for image runs. Cached entry imports use synthetic modules backed by Node namespaces and snapshot their exports at link time. Prefer ordinary ESM for cycles or live exports.

## Coverage and remaining differences

The tests run the original network fixture against an ephemeral loopback HTTP and WebSocket server from source, when writing a new cache, and with a required cache hit. They exercise streaming, abort, binary echo, crypto, timers and a worker without UI access. Four scripts compare the resulting native trees against SilkJS. Other checks cover selection, terminal input, scrolling, observer callbacks, CSSOM, media changes, clipboard items, PNG round trips, native exceptions and truncated frames.

The original Node prelude, clipboard implementation, network fixtures and demo script come from `silk-ui/modules/js`. The bridge uses the parent package's port of `@silkui/core`. Node runs in a separate process. Caches cross the pipe into V8. The headless clipboard is local to the application. PNG encoding and color-managed PNG and JPEG decoding use the synchronous codec fallback with premultiplied pixel storage. Low-alpha values can lose precision. The default host is headless. It has no external URL launcher, GPU device, native worker pool, inspector integration or development restart supervisor. The upstream GPU getter returns undefined when no device API is enabled. No equivalent upstream binary was available for a performance comparison.

## WebView

The [default backend](../../ui_webview/) uses the Vel headless implementation. It records commands, navigation and input, reports title, focus and history, and returns white RGBA screenshots sized from the current Vel layout. The [Node fixture](fixtures/webviews.mjs) exercises these behaviors, including a resize and rejected page operations. Shell operations 40–44 go through `WireViews`. Command 45 quits after the current turn. Events use length-prefixed UTF-8 fields and binary RGBA data on the pipe. A screenshot is limited to 16 MiB including framing.

For browser-backed checks add `--chromium-webviews`. This [optional adapter](chromium.mjs) needs existing Playwright and Chromium installations. Set `PLAYWRIGHT_MODULE` for a custom module path and `PLAYWRIGHT_CHROMIUM_EXECUTABLE` for a browser other than `/usr/bin/chromium`. After [preparing the pinned npm workspace](../packages/README.md), run the check from this directory.

```sh
sh check-webviews.sh
```

[The script](check-webviews.sh) builds both Vel backends with allocation checks, then runs the upstream `examples/webview-check/app.js` with its npm core (`--npm-core`) and with the embedded core. It verifies script evaluation, the page agent's snapshot, filling and clicking with real input, search, PNG screenshot decoding in Vel, favicon delivery, failed navigation, data clearing and exit.

Chromium runs offscreen with offline contexts. It has no desktop overlay or developer tools UI. Use trusted local app content. The adapter handles inline HTML and data URLs. Network loads fail. It serializes commands, tracks shell-initiated history, checks the document title and icon after actions, and counts simple case-insensitive matches in visible text. It does not continuously monitor DOM mutations, intercept all page-initiated navigation or reproduce every browser find option. Zoom sets CSS zoom. Profiles last while views are open. Clearing affects cookies and accessible local storage, session storage and Cache Storage in open documents. Close all views or quit when done.

The npm adapter also exposes Vel selector queries with subtree scope and syntax errors, plus shared image decoding for local files and data URLs. Repeated reads of one decoded resource share a promise and its pixel buffer. The [npm integration check](../bench/npm-check.mjs) covers both, together with retained geometry and observer callbacks.
