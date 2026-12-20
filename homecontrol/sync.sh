#!/bin/sh
# The Supervisor builds an add-on from its own folder only, so app/ carries a copy of the recorder.
#   ./addons/homecontrol/sync.sh          refresh the copy from core/home-assistant
#   ./addons/homecontrol/sync.sh --check  fail if the copy differs (CI)
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
app="$root/addons/homecontrol/app"
files="core/home-assistant/config.ts core/home-assistant/connector.ts core/home-assistant/export.ts
core/home-assistant/history.ts core/home-assistant/main.ts core/home-assistant/markers.ts prototypes/diagnostic-ts/src/diagnostic.ts
clients/web/server.ts clients/web/report.ts clients/web/index.html clients/web/app.js clients/web/styles.css"
status=0
for f in $files; do
  if [ "${1:-}" = "--check" ]; then
    cmp -s "$root/$f" "$app/$f" || { echo "Out of date: addons/homecontrol/app/$f (run addons/homecontrol/sync.sh)"; status=1; }
  else
    mkdir -p "$(dirname "$app/$f")"
    cp "$root/$f" "$app/$f"
  fi
done
exit $status
