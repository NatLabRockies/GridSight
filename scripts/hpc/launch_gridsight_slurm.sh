#!/usr/bin/env bash
# Launch a headless GridSight FastAPI + DuckDB + GAT Remote Backend on an HPC
# Slurm compute/visualization node (e.g. NLR GILA or Kestrel).
#
# Never runs DuckDB on a shared login node — always executes inside a Slurm
# allocation reading /projects/<alloc>/gridsight in place on Lustre.
#
# Usage (from HPC login node):
#   sbatch --account=<alloc> --time=04:00:00 --cpus-per-task=8 --mem=64G \
#     scripts/hpc/launch_gridsight_slurm.sh \
#     --data-dir /projects/<alloc>/gridsight --host-id gila
#
# Or interactively inside an salloc / srun session:
#   ./scripts/hpc/launch_gridsight_slurm.sh \
#     --data-dir /projects/<alloc>/gridsight --host-id gila --port 5001

set -euo pipefail

DATA_DIR="${GRIDSIGHT_DATA_DIR:-${DATA_DIR:-$PWD/data}}"
HOST_ID="${GRIDSIGHT_HOST_ID:-gila}"
PORT="${GRIDSIGHT_PORT:-5001}"
LOCAL_TUNNEL_PORT="${GRIDSIGHT_LOCAL_TUNNEL_PORT:-5002}"
SSH_LOGIN_HOST="${GRIDSIGHT_SSH_LOGIN_HOST:-gila}"
API_KEY="${API_KEY:-dev-api-key}"
GRIDSIGHT_ROOT="${GRIDSIGHT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
PYTHON_BIN="${GRIDSIGHT_PYTHON:-$GRIDSIGHT_ROOT/server/.venv/bin/python}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --host-id) HOST_ID="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --local-port) LOCAL_TUNNEL_PORT="$2"; shift 2 ;;
    --login-host) SSH_LOGIN_HOST="$2"; shift 2 ;;
    --api-key) API_KEY="$2"; shift 2 ;;
    --python) PYTHON_BIN="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

NODE_HOST="$(hostname -f 2>/dev/null || hostname)"
SLURM_ID="${SLURM_JOB_ID:-interactive}"
mkdir -p "$DATA_DIR"

# Pick a free TCP port if the requested port is busy on this compute node
PORT="$("$PYTHON_BIN" - "$PORT" <<'PY'
import socket, sys
pref = int(sys.argv[1])
for p in (pref, 0):
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("0.0.0.0", p))
            print(s.getsockname()[1])
            raise SystemExit(0)
    except OSError:
        continue
raise SystemExit(1)
PY
)"

TUNNEL_CMD="ssh -N -L ${LOCAL_TUNNEL_PORT}:${NODE_HOST}:${PORT} ${SSH_LOGIN_HOST}"
SESSION_FILE="${DATA_DIR}/hpc_session.json"

cat > "$SESSION_FILE" <<EOF
{
  "host_id": "${HOST_ID}",
  "node": "${NODE_HOST}",
  "port": ${PORT},
  "slurm_job_id": "${SLURM_ID}",
  "data_dir": "${DATA_DIR}",
  "ssh_tunnel_cmd": "${TUNNEL_CMD}",
  "local_connect_url": "http://127.0.0.1:${LOCAL_TUNNEL_PORT}",
  "started_at": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
}
EOF

echo "========================================================================"
echo " GridSight Remote HPC Backend"
echo "   Host ID       : ${HOST_ID}"
echo "   Compute Node  : ${NODE_HOST}:${PORT} (Slurm Job: ${SLURM_ID})"
echo "   Data Dir      : ${DATA_DIR}"
echo "   Session File  : ${SESSION_FILE}"
echo ""
echo " 1. Run this SSH tunnel on your laptop:"
echo "      ${TUNNEL_CMD}"
echo ""
echo " 2. In GridSight Sidebar -> Backend Switcher, connect to:"
echo "      http://127.0.0.1:${LOCAL_TUNNEL_PORT}"
echo "========================================================================"

export GRIDSIGHT_HOST_ID="$HOST_ID"
export GRIDSIGHT_DATA_DIR="$DATA_DIR"
export DATA_DIR="$DATA_DIR"
export DB_PATH="${DB_PATH:-${DATA_DIR}/gridsight.db}"
export GRIDSIGHT_DESKTOP=1
export API_KEY="$API_KEY"

cd "${GRIDSIGHT_ROOT}/server"
exec "$PYTHON_BIN" -m uvicorn app:app --host 0.0.0.0 --port "$PORT"
