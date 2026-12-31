#!/bin/sh
# A small Vite project with 300 modules, made inside the VM.
set -eu
mkdir -p /persist/preview/src
cd /persist/preview
echo '{"private":true,"type":"module"}' > package.json
echo '<!doctype html><script type="module" src="/src/main.js"></script>' > index.html
: > src/main.js
i=1
while [ $i -le 300 ]; do
  echo "import './m$i.js'" >> src/main.js
  {
    echo "export const id = $i; if (import.meta.hot) import.meta.hot.accept()"
    head -c 3000 /dev/zero | tr '\0' 'x' | sed 's/^/\/\/ /'
    echo
  } > src/m$i.js
  i=$((i + 1))
done
npm install --no-audit --no-fund --loglevel=error vite@8.4.6
