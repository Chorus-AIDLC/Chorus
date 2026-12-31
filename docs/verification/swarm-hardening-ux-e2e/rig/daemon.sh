#!/usr/bin/env bash
# usage: daemon.sh A|B
set -u
W=$1; FX=/tmp/e2e-rig/fx.json
KEY=$(python3 -I -c "import json;print(json.load(open('$FX'))['k'+'$W'.lower()])")
CWD=/tmp/e2e-rig/repo; [ "$W" = B ] && CWD=/tmp/e2e-rig/repo-b
export HOME=/tmp/e2e-rig/home$W CHORUS_CLAUDE_PATH=/tmp/e2e-rig/claude STUB_LOG=/tmp/e2e-rig/stub-$W.log
unset CHORUS_AGENT_PROFILE CHORUS_DAEMON_HEADLESS
cd "$CWD"
exec setsid node $CHORUS_REPO/chorus.mjs daemon --url http://localhost:8637 --api-key "$KEY" --agent claude-code --yolo --cwd "$CWD" --browse-root /tmp/e2e-rig >> /tmp/e2e-rig/daemon-$W.log 2>&1
