#!/usr/bin/env bash
# Linux CPU smoke test for the GigaAM worker.
#
#   bash test/linux-smoke.sh [worker-path] [model-dir]
#
# Downloads the pinned GGUF on a cold cache, runs the worker in --once mode with
# --backend cpu on the checked-in fixture and compares the transcript.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKER="${1:-$HERE/rust/target/release/gigaam-worker}"
MODEL_DIR="${2:-$HOME/.dsh/speech-to-text/gigaam/models}"
WAV="$HERE/test/fixtures/gigaam-fixture.wav"
EXPECTED="${GIGAAM_EXPECTED_TEXT:-Привет, это проверка распознавания русской речи в дипсик Хорнессе.}"

if [ ! -x "$WORKER" ]; then
  echo "worker not found or not executable: $WORKER" >&2
  exit 1
fi
if [ ! -f "$WAV" ]; then
  echo "fixture not found: $WAV" >&2
  exit 1
fi

mkdir -p "$MODEL_DIR"
echo "model dir: $MODEL_DIR"
"$WORKER" --version
"$WORKER" --fetch-model --model-dir "$MODEL_DIR" >/dev/null

TEXT="$(python3 - "$WORKER" "$MODEL_DIR" "$WAV" <<'PY'
import base64
import json
import subprocess
import sys

worker, model_dir, wav_path = sys.argv[1:4]
with open(wav_path, "rb") as handle:
    wav = base64.b64encode(handle.read()).decode()

request = json.dumps({"id": 1, "wav": wav, "language": "ru"}) + "\n"
proc = subprocess.run(
    [worker, "--once", "--backend", "cpu", "--model-dir", model_dir],
    input=request,
    text=True,
    capture_output=True,
    timeout=180,
)
if proc.stderr:
    sys.stderr.write(proc.stderr)
if proc.returncode != 0:
    sys.exit(f"worker exited with code {proc.returncode}")
lines = [line for line in proc.stdout.splitlines() if line.strip()]
if not lines:
    sys.exit("worker printed no response")
try:
    response = json.loads(lines[-1])
except json.JSONDecodeError as error:
    sys.exit(f"invalid JSON response: {error}: {lines[-1]!r}")
if response.get("type") != "result":
    sys.exit(f"unexpected worker response: {response}")
print(response.get("text", ""))
PY
)"

echo "transcript: $TEXT"
if [ "$TEXT" != "$EXPECTED" ]; then
  echo "expected:   $EXPECTED" >&2
  echo "linux CPU smoke failed: transcript mismatch" >&2
  exit 1
fi
FILE_TEXT="$(python3 - "$WORKER" "$MODEL_DIR" "$WAV" <<'PY'
import json
import subprocess
import sys

worker, model_dir, wav_path = sys.argv[1:4]
request = json.dumps({"id": 1, "file": wav_path}) + "\n"
proc = subprocess.run(
    [worker, "--file-worker", "--backend", "cpu", "--model-dir", model_dir],
    input=request,
    text=True,
    capture_output=True,
    timeout=180,
)
if proc.stderr:
    sys.stderr.write(proc.stderr)
if proc.returncode != 0:
    sys.exit(f"file worker exited with code {proc.returncode}")
lines = [line for line in proc.stdout.splitlines() if line.strip()]
messages = []
for line in lines:
    try:
        messages.append(json.loads(line))
    except json.JSONDecodeError as error:
        sys.exit(f"invalid JSON frame: {error}: {line!r}")
segments = [message.get("text", "") for message in messages if message.get("type") == "segment"]
result = next((message for message in messages if message.get("type") == "result"), None)
if result is None:
    sys.exit(f"no file-mode result: {messages}")
print(" ".join(segment for segment in segments if segment))
PY
)"

echo "file-mode transcript: $FILE_TEXT"
if [ "$FILE_TEXT" != "$EXPECTED" ]; then
  echo "expected:   $EXPECTED" >&2
  echo "linux CPU smoke failed: file-mode transcript mismatch" >&2
  exit 1
fi
echo "linux CPU smoke passed"
