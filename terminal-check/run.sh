set -euo pipefail
export WORKTREE="$PWD" HARNESS_DIR="$RUNNER_TEMP/check" OUT_DIR="$RUNNER_TEMP/results"
export ELECTRON_BIN="$PWD/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
export CODEX_BIN="$RUNNER_TEMP/$(cat "$RUNNER_TEMP/codex-path")"
export PATH="/opt/homebrew/opt/openssl@3/bin:$PATH"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export HOME="$(mktemp -d /private/tmp/tcheck.XXXXXXXX)" QA_OPENSSL="$(command -v openssl)"
export QA_ROOT="$HOME" TICKET=1 CDP_PORT=9420 MOCK_PORT=9421 SINK_PORT=9422
test -x "$ELECTRON_BIN" && test -x "$CODEX_BIN" || exit 1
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
"$CODEX_BIN" --version >> "$OUT_DIR/checksums"
finish_trial setup
current=
select_build(){
  if test -n "$current"; then mv out "$RUNNER_TEMP/$current"; fi
  mv "$RUNNER_TEMP/$1" out
  current=$1
}
for pair in base:13-base head:1 head:13-head head:19 head:19-tabs head:19-close main:19-mainclose base:18-base head:18; do
  select_build "${pair%:*}"
  label="${pair#*:}"
  echo "Running $label"
  isolate
  /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))' node "$HARNESS_DIR/drive.mjs"  --cases "$label" > "$OUT_DIR/$label.log" 2>&1 || echo "Driver stopped"
  finish_trial "$label"
done
