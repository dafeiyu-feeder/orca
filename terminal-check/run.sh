set -euo pipefail
export WORKTREE="$PWD" HARNESS_DIR="$RUNNER_TEMP/check" OUT_DIR="$RUNNER_TEMP/results"
export ELECTRON_BIN="$PWD/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
export PATH="/opt/homebrew/opt/openssl@3/bin:$PATH"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
trap 'sudo pfctl -F rules >/dev/null 2>&1' EXIT
probe=$(python3 -c 'import socket;print(socket.gethostbyname("github.com"))')
nc -zw 4 "$probe" 443
isolate(){
printf 'pass quick on lo0 all\nblock return out quick proto { tcp udp } from any to any user %s\n' "$(id -u)" | sudo pfctl -f -
sudo pfctl -E
sudo pfctl -sr >> "$OUT_DIR/firewall"
grep -q block "$OUT_DIR/firewall"
if nc -zw 4 "$probe" 443; then exit 1; fi
echo 'External TCP allowed before and blocked after' >> "$OUT_DIR/firewall"
}
finish_trial(){
 sudo pfctl -F rules >/dev/null 2>&1
 echo "Completed $1"
 sleep 9
}
isolate
finish_trial setup
current=
select_build(){
  if test -n "$current"; then mv out "$RUNNER_TEMP/$current"; fi
  mv "$RUNNER_TEMP/$1" out
  current=$1
}
for name in head base; do
 select_build "$name"
 isolate
 node "$HARNESS_DIR/driver.cjs" "$name" >/dev/null 2>&1 || echo "Incomplete $name"
 finish_trial "$name"
done
