set -euo pipefail
d=$RUNNER_TEMP/check
out=$RUNNER_TEMP/results
cd "$RUNNER_TEMP"
curl -fsSL --retry 2 -o package.zip https://github.com/stablyai/orca-hourly/releases/download/v1.4.328-hourly.202612300301/Orca-1.4.328-hourly.202612300301-arm64-mac.zip
echo 'fbd9d86dcc2a9883e5551d93d3e28e1a7534e3dcd369af84d232cce32556ab3f  package.zip' | shasum -a 256 -c -
unzip -jo package.zip '*/Resources/bin/orca-terminal-host'
chmod +x orca-terminal-host
shasum -a 256 package.zip orca-terminal-host > "$out/checksums"
mkdir programs
npm install --prefix programs --no-fund --no-audit --ignore-scripts @openai/codex@0.177.3 @anthropic-ai/claude-code@2.1.354
npm ls --prefix programs --depth=0 | tail -n +2 >> "$out/checksums"
find programs/node_modules -type f \( -name codex -o -name claude \) > binaries
grep '/codex$' binaries | head -1 > codex-path
test -s codex-path
cd "$GITHUB_WORKSPACE"
git fetch --quiet --depth=1 https://github.com/stablyai/orca.git "$1"
git checkout -q --detach "$1"
names="base head"
if [ -f "$d/share.py" ]; then
  main=ce98f93d806a3b2ffbc2bac2676f3f18791e7b2c
  git fetch --quiet --depth=1 https://github.com/stablyai/orca.git "$main"
  names="base main head"
fi
for name in $names; do
  if [ "$name" = main ]; then git checkout -q --detach "$main"; fi
  if [ "$name" = head ]; then git checkout -q --detach "$2"; fi
  git rev-parse HEAD >> "$out/checksums"
  if ! pnpm run build:electron-vite --mode e2e > "$RUNNER_TEMP/build.log" 2>&1; then
    tail -30 "$RUNNER_TEMP/build.log" | sed -E 's|/Users/[^/]+|<home>|g'
    exit 1
  fi
  if [ "$name" = head ] && [ -f "$d/sender.py" ]; then python3 "$d/sender.py" "$RUNNER_TEMP"; fi
  mv out "$RUNNER_TEMP/$name"
done
dest=native/orca-terminal-host/.build/darwin-arm64
mkdir -p "$dest"
cp "$RUNNER_TEMP/orca-terminal-host" "$dest/"
cmp "$RUNNER_TEMP/orca-terminal-host" "$dest/orca-terminal-host"
