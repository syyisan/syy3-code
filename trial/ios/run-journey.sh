#!/usr/bin/env bash
set -euo pipefail
id=$1 scheme=$2 port=3911
base=$RUNNER_TEMP/t3-home
mkdir -p shots app
ditto -x -k out/app.zip app
udid=$(xcrun simctl list devices available -j | node -e '
const d=JSON.parse(require("fs").readFileSync(0)).devices;
const all=Object.entries(d).filter(([r])=>/iOS/.test(r)).toSorted(([a],[b])=>a<b?1:-1).flatMap(([r,l])=>l.map(x=>({...x,r})));
const x=all.find(x=>x.name==="iPhone 17")??all[0];console.error(x.name,x.r);console.log(x.udid)')
xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b | tail -1
node fork/trial/ios/server.mjs fork upstream "$base" "$port" > shots/server.log 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true' EXIT
for _ in $(seq 180); do [ -f "$base/ready" ] && break; kill -0 $server || { tail -50 shots/server.log; exit 1; }; sleep 1; done
[ -f "$base/ready" ] || { tail -50 shots/server.log; exit 1; }
status=0
node fork/trial/ios/journey.mjs "$(ls -d app/*.app)" "$id" "$scheme" "$udid" "$PWD/fork" "$base" "$port" "$PWD/shots" || status=$?
tail -40 shots/server.log
exit $status
