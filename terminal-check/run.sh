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
export CLAUDE_BIN="$RUNNER_TEMP/$(grep '/claude-code-darwin-arm64/.*claude$' "$RUNNER_TEMP/binaries" | head -1)"
test -x "$CLAUDE_BIN" && test -f "$CLAUDE_BIN" || exit 1
isolate
"$CLAUDE_BIN" --version >> "$OUT_DIR/checksums"
cc -DSCRIPT="\"$HARNESS_DIR/fake-agy.mjs\"" -DNODE="\"$(command -v node)\"" "$HARNESS_DIR/agy.c" -o "$HOME/agy"
shasum -a 256 "$HOME/agy" >> "$OUT_DIR/checksums"
finish_trial compiler
trial(){
  name=$current-$1-$2
  echo "Running $name"
  isolate
  r=$HOME/$name
  flags=()
  case "$1" in worker|terminal) ;; *) flags+=(--auto-switch-off);; esac
  node "$HARNESS_DIR/prepare.mjs" "$r" 9802 "$CODEX_BIN" "$CLAUDE_BIN" "${flags[@]}" >/dev/null
  cp "$HOME/agy" "$r/bin/agy"
  cp "$HARNESS_DIR/drive.mjs" "$r/"
  mkdir -p "$r/home/.gemini/antigravity-cli"
  printf 'export PATH="%s:$PATH"\n' "$r/bin" > "$r/home/.zshrc"
  echo '{"accounts":{"A":{"tuiQuotaTrigger":"TRIGGER_A"},"B":{"tuiQuotaTrigger":"TRIGGER_B"},"C":{"usageRemainingFraction":0}}}' > "$r/scenario"
  node "$HARNESS_DIR/server.mjs" 9802 "$r/flag" "$OUT_DIR/$name-server.jsonl" >"$r/server.log" 2>&1 &
  server=$!
  h=$r/home
  /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))' /usr/bin/env -i HOME="$h" USERPROFILE="$h" TMPDIR="$r/tmp" SHELL=/bin/zsh LANG=en_US.UTF-8 USER="$USER" PATH="$r/bin:$PATH" \
    XDG_CONFIG_HOME="$h/.config" XDG_CACHE_HOME="$h/.cache" XDG_DATA_HOME="$h/.local/share" XDG_STATE_HOME="$h/.local/state" \
    ORCA_BACKGROUND_LAUNCH=1 ORCA_DISABLE_MACOS_LOGIN_SHELL=1 ORCA_E2E_USER_DATA_DIR="$r/userData" ORCA_E2E_HOME_DIR="$h" \
    CODEX_HOME="$h/.codex" MOCK_OPENAI_KEY=fake CLAUDE_CONFIG_DIR="$h/.claude" DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_CLI_DISABLE_AUTO_UPDATE=true CHECK_ROOT="$HOME" QA_AGY_LOG="$r/events" QA_AGY_SCENARIO="$r/scenario" \
    "$ELECTRON_BIN" "$WORKTREE" --user-data-dir="$r/userData" --remote-debugging-port=9800 --remote-debugging-address=127.0.0.1 --password-store=basic --use-mock-keychain >"$r/app.log" 2>&1 &
  app=$!
  node "$r/drive.mjs" "$1" "$name" >"$OUT_DIR/$name.log" 2>&1 || echo "Driver stopped"
  sleep 2
  kill "$app" "$server" 2>/dev/null || true
  sleep 2
  if kill -0 "$app" 2>/dev/null; then kill -KILL "$app" 2>/dev/null || true; fi
  wait "$app" || true
  wait "$server" || true
  grep -Eo 'ERR_[A-Z_]+|Error: [A-Za-z ]+|[A-Za-z]+Error|ENOENT|EPERM|EACCES|EADDRINUSE|ENOTDIR|MODULE_NOT_FOUND|DevTools listening|SIG[A-Z]+' "$r/app.log" | sort | uniq -c > "$OUT_DIR/$name-app" || true
  finish_trial "$name" 
  if test -f "$r/events"; then cp "$r/events" "$OUT_DIR/$name-events.jsonl"; fi
}
select_build head
for t in external desktop codex claude worker terminal; do trial "$t" 1; done
