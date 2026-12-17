#!/bin/sh
# Run the npm example apps and the host fixtures on the SilkJS runtime in
# place of Node, as upstream ui-js-node does. Build silkjs-native first
# (silkjs_runtime/README.md) and the examples with `vel task ui-packages`.
#   sh ui_js/node/silkjs-check.sh /abs/path/silkjs-native [direct|llvm]
set -eu
runtime=${1:?usage: silkjs-check.sh /abs/path/silkjs-native [direct|llvm]}
backend=${2:-direct}
cd "$(dirname "$0")"
revision=f87d6157f4d38a09894a14c2003acfd984765eb7
work=../../build/ui-packages/$revision
examples=$work/js/examples
"${VEL:-vel}" build --target node --backend="$backend" -O3 --cfg allocChecks
host=.vel-cache/out/node
export SILK_UI_JS_RUNTIME="$runtime"
scripts=$(mktemp -d)
trap 'rm -rf "$scripts"' EXIT

app() {
  name=$1
  shift
  printf '%s\n' "$@" > "$scripts/$name.script"
  "$host" "$examples/$name/dist/app.js" --headless "$scripts/$name.script"
  echo "$name ($backend, SilkJS) passed"
}
app plain-counter 'wait --text "Clicked 0 times"' 'click --test-id counter' 'wait --text "Clicked 1 time"'
app react-counter 'wait --text "CLICK ANYWHERE"' 'click --test-id counter' 'wait --text CLICKED'
app foldkit-counter 'wait --text "CLICK ANYWHERE"' 'click --test-id counter' 'wait --text CLICKED'
app browser-globals 'wait --text "body is an element"' 'wait --text "keys 0"'
app text-showcase 'wait --text "of Words"'
app effect-ui-showcase 'wait --text Signal'
app prosemirror-editor 'wait --text "Hello world"' 'wait --text "Second paragraph"'
if test -f "$examples/react-counter/dist-silk/app.js"; then
  "$host" "$examples/react-counter/dist-silk/app.js" --headless fixtures/headless.script
  echo "react-counter with a SILKCSS sheet ($backend, SilkJS) passed"
fi
for fixture in fixtures/stylesheet.mjs fixtures/canvas.mjs fixtures/webviews.mjs; do
  "$host" "$fixture"
  echo "$fixture ($backend, SilkJS) passed"
done
"$host" ../canvas/demo.js --headless ../canvas/headless.script
echo "canvas demo ($backend, SilkJS) passed"
"$host" fixtures/adoption.mjs
echo "fixtures/adoption.mjs ($backend, SilkJS) passed"
# The network fixture's server stays on Node: it is the other end of the
# test, not the app under test.
fifo=$scripts/server.in
mkfifo "$fifo"
node fixtures/server.mjs < "$fifo" > "$scripts/server.port" &
server=$!
exec 3> "$fifo"
port=
for _ in $(seq 100); do
  port=$(head -n 1 "$scripts/server.port" 2>/dev/null || true)
  test -n "$port" && break
  sleep 0.1
done
"$host" fixtures/net.js --port "$port"
echo "fixtures/net.js ($backend, SilkJS) passed"
exec 3>&-
wait "$server" || true
# The launcher's watch mode, and the @silkui/vite dev server (hot replacement
# and a full reload). Vite itself runs on Node; the app realms run on SilkJS.
(cd ../app && "${VEL:-vel}" build --target app --backend="$backend" -O3 --cfg allocChecks)
node ../app/watch-test.mjs ../app/.vel-cache/out/app
echo "watch mode ($backend, SilkJS) passed"
node ../app/dev-test.mjs ../app/.vel-cache/out/app "$work/js"
echo "dev server ($backend, SilkJS) passed"
# Not yet on SilkJS: --image (V8 code caches).
