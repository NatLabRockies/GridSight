#!/bin/sh
# GridSight Desktop installer for macOS.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/NatLabRockies/GridSight/main/scripts/install.sh | sh
#
# Optional environment variables / flags:
#   GRIDSIGHT_VERSION=v1.0.0   (or --version v1.0.0)   Install a specific release tag (default: latest)
#   GRIDSIGHT_INSTALL_DIR=...  (or --dir /path)        Target Applications folder (default: /Applications, or ~/Applications if not writable)
#   --dry-run                                          Resolve release URL and print plan without downloading or installing
set -eu

REPO="${GRIDSIGHT_REPO_SLUG:-NatLabRockies/GridSight}"
VERSION="${GRIDSIGHT_VERSION:-latest}"
INSTALL_DIR="${GRIDSIGHT_INSTALL_DIR:-}"
DRY_RUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version|-v)
      VERSION="$2"
      shift 2
      ;;
    --dir|-d)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --help|-h)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

status() { printf '==> %s\n' "$*"; }
warn()   { printf 'warning: %s\n' "$*" >&2; }
die()    { printf 'error: %s\n' "$*" >&2; exit 1; }

OS="$(uname -s)"
ARCH="$(uname -m)"

if [ "$OS" != "Darwin" ]; then
  die "This installer supports macOS. On Windows, run scripts/install.ps1 in PowerShell; on Linux, build from source (see docs/desktop-building.md) or run with Docker."
fi

if [ "$ARCH" != "arm64" ]; then
  warn "Prebuilt GridSight macOS releases currently target Apple Silicon (arm64); detected '${ARCH}'. Proceeding anyway (Rosetta 2 required if running an arm64 bundle)."
fi

command -v curl >/dev/null 2>&1 || die "curl is required."

if [ "$VERSION" = "latest" ]; then
  API_URL="https://api.github.com/repos/${REPO}/releases/latest"
else
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *)  TAG="v${VERSION}" ;;
  esac
  API_URL="https://api.github.com/repos/${REPO}/releases/tags/${TAG}"
fi

status "Querying GitHub Releases (${REPO} @ ${VERSION})..."
RELEASE_JSON="$(curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: gridsight-installer" "$API_URL")" \
  || die "Failed to fetch release metadata from ${API_URL}"

RELEASE_TAG="$(printf '%s' "$RELEASE_JSON" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
[ -n "$RELEASE_TAG" ] || die "Could not determine release tag from GitHub API response."

# Prefer the ditto-packed GridSight.app.zip (no DMG mount needed), fall back to .dmg
ASSET_URL="$(printf '%s' "$RELEASE_JSON" | tr ',' '\n' | sed -n 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"\([^"]*\.app\.zip\)".*/\1/p' | head -n 1)"
ASSET_KIND="zip"
if [ -z "$ASSET_URL" ]; then
  ASSET_URL="$(printf '%s' "$RELEASE_JSON" | tr ',' '\n' | sed -n 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"\([^"]*\.dmg\)".*/\1/p' | head -n 1)"
  ASSET_KIND="dmg"
fi
[ -n "$ASSET_URL" ] || die "No macOS .app.zip or .dmg asset found in release ${RELEASE_TAG}."

if [ -z "$INSTALL_DIR" ]; then
  if [ -w "/Applications" ]; then
    INSTALL_DIR="/Applications"
  else
    INSTALL_DIR="${HOME}/Applications"
    mkdir -p "$INSTALL_DIR"
  fi
fi

TARGET_APP="${INSTALL_DIR}/GridSight.app"
status "Release: ${RELEASE_TAG}"
status "Asset:   ${ASSET_URL} (${ASSET_KIND})"
status "Target:  ${TARGET_APP}"

if [ "$DRY_RUN" -eq 1 ]; then
  status "Dry run complete — no files were downloaded or modified."
  exit 0
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gridsight-install.XXXXXX")"
MOUNT_DIR=""
cleanup() {
  if [ -n "$MOUNT_DIR" ] && [ -d "$MOUNT_DIR" ]; then
    hdiutil detach "$MOUNT_DIR" -quiet >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

ARCHIVE_PATH="${TMP_DIR}/gridsight.${ASSET_KIND}"
status "Downloading GridSight ${RELEASE_TAG}..."
curl -fL --progress-bar "$ASSET_URL" -o "$ARCHIVE_PATH"

SRC_APP=""
if [ "$ASSET_KIND" = "zip" ]; then
  status "Extracting GridSight.app..."
  ditto -x -k "$ARCHIVE_PATH" "${TMP_DIR}/extracted"
  SRC_APP="$(find "${TMP_DIR}/extracted" -maxdepth 2 -name 'GridSight.app' -type d | head -n 1)"
else
  status "Mounting disk image..."
  MOUNT_DIR="${TMP_DIR}/mnt"
  mkdir -p "$MOUNT_DIR"
  hdiutil attach "$ARCHIVE_PATH" -mountpoint "$MOUNT_DIR" -nobrowse -quiet
  SRC_APP="$(find "$MOUNT_DIR" -maxdepth 2 -name 'GridSight.app' -type d | head -n 1)"
fi

[ -n "$SRC_APP" ] && [ -d "$SRC_APP" ] || die "Could not locate GridSight.app inside downloaded archive."

if [ -d "$TARGET_APP" ]; then
  status "Replacing existing ${TARGET_APP}..."
  rm -rf "$TARGET_APP"
fi

status "Installing to ${TARGET_APP}..."
ditto "$SRC_APP" "$TARGET_APP"

# Clear macOS Gatekeeper quarantine attribute so unsigned/ad-hoc signed builds
# launch cleanly on macOS 15+ without manual terminal workarounds.
status "Clearing macOS quarantine attribute..."
xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true

status "GridSight ${RELEASE_TAG} installed to ${TARGET_APP}"
printf '\nLaunch it from Applications or run:\n  open "%s"\n' "$TARGET_APP"
