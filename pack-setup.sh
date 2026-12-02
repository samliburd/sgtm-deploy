#!/usr/bin/env bash
set -Eeuo pipefail

# pack-setup.sh — Pack current sgtm-deploy configuration, secrets, and certs
# into a .tar.gz archive, or unpack/inflate an archive on another machine.

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_OUT_DIR="$SCRIPT_DIR"
TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
DEFAULT_ARCHIVE="sgtm-setup-${TIMESTAMP}.tar.gz"

DRY_RUN=0
INCLUDE_LOGS=0
FULL_BUNDLE=0
FORCE=0
OUTPUT_PATH=""
ARCHIVE_PATH=""
TARGET_DIR="$SCRIPT_DIR"
MODE="pack"

TMP_DIR=""
cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf -- "$TMP_DIR"
  fi
}
trap cleanup EXIT

log_info()  { printf '[INFO] %s\n' "$*"; }
log_ok()    { printf '[OK]   %s\n' "$*"; }
log_warn()  { printf '[WARN] %s\n' "$*" >&2; }
log_error() { printf '[ERR]  %s\n' "$*" >&2; }

usage() {
  cat <<'EOF'
Usage:
  ./pack-setup.sh [pack] [OPTIONS]
  ./pack-setup.sh unpack <archive.tar.gz> [OPTIONS]

Commands:
  pack                Create a .tar.gz archive of the current setup (default)
  unpack <archive>    Inflate an archive into the target directory and fix permissions

Pack options:
  -o, --output <file> Output archive path (default: ./sgtm-setup-YYYYMMDD-HHMMSS.tar.gz)
  --include-logs      Include logs-viewer/data/logs.db (safely snapshotted if sqlite3 exists)
  --full              Include repo files too (excludes .git, node_modules, dist, *.tar.gz)
  -n, --dry-run       Show what would be archived without creating the file

Unpack options:
  -C, --dir <path>    Target directory to inflate into (default: script directory)
  -f, --force         Overwrite existing files without prompting
  -n, --dry-run       List archive contents without extracting

General options:
  -h, --help          Show this help message

Examples:
  # Pack config, secrets, certs, vhosts, and instructions (~20-50 KB)
  ./pack-setup.sh

  # Pack everything including SQLite logs database and repo files (no git needed on target)
  ./pack-setup.sh --full --include-logs -o /tmp/sgtm-full.tar.gz

  # Inflate on another machine inside a cloned sgtm-deploy directory
  ./pack-setup.sh unpack /tmp/sgtm-setup-20261202-133000.tar.gz
  ./bootstrap.sh --apply
EOF
}

parse_args() {
  if [[ $# -gt 0 ]]; then
    case "$1" in
      pack)
        MODE="pack"
        shift
        ;;
      unpack)
        MODE="unpack"
        shift
        if [[ $# -eq 0 || "$1" == -* ]]; then
          log_error "unpack requires <archive.tar.gz>"
          usage >&2
          exit 1
        fi
        ARCHIVE_PATH="$1"
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
    esac
  fi

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -o|--output)
        [[ $# -lt 2 ]] && { log_error "Missing value for $1"; exit 1; }
        OUTPUT_PATH="$2"
        shift 2
        ;;
      -C|--dir)
        [[ $# -lt 2 ]] && { log_error "Missing value for $1"; exit 1; }
        TARGET_DIR="$2"
        shift 2
        ;;
      --include-logs)
        INCLUDE_LOGS=1
        shift
        ;;
      --full)
        FULL_BUNDLE=1
        shift
        ;;
      -f|--force)
        FORCE=1
        shift
        ;;
      -n|--dry-run)
        DRY_RUN=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        log_error "Unknown option: $1"
        usage >&2
        exit 1
        ;;
    esac
  done
}

check_deps() {
  for cmd in tar gzip chmod; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      log_error "Required command not found: $cmd"
      exit 1
    fi
  done
}

collect_setup_items() {
  local -n _out=$1
  local candidates=(
    ".env"
    "sgtm-deploy.json"
    "docker-compose.yml"
    "sgtm"
    "sync-nginx"
    "nginx/sites-available"
    "instructions"
    "logs-viewer/servers.json"
    "logs-viewer/certs"
    "setup-ui/.gcp-oauth.json"
    "setup-ui/.gtm-tokens.json"
  )

  for rel in "${candidates[@]}"; do
    if [[ -e "$SCRIPT_DIR/$rel" ]]; then
      _out+=("$rel")
    fi
  done
}

snapshot_sqlite_db() {
  local src_db="$SCRIPT_DIR/logs-viewer/data/logs.db"
  local stage_data_dir="$1/logs-viewer/data"
  mkdir -p "$stage_data_dir"

  if command -v sqlite3 >/dev/null 2>&1; then
    log_info "Snapshotting SQLite database with sqlite3 .backup..."
    sqlite3 "$src_db" ".backup '$stage_data_dir/logs.db'"
  else
    log_warn "sqlite3 CLI not found; copying logs.db* files directly (stop sgtm-logs-viewer first for guaranteed consistency)."
    cp -a "$SCRIPT_DIR/logs-viewer/data/logs.db"* "$stage_data_dir/"
  fi
}

do_pack() {
  local out_file="${OUTPUT_PATH:-$DEFAULT_OUT_DIR/$DEFAULT_ARCHIVE}"
  local items=()

  if [[ "$FULL_BUNDLE" -eq 1 ]]; then
    log_info "Mode: full portable bundle (repo + current setup)"
  else
    log_info "Mode: setup overlay (config, secrets, certs, vhosts, instructions)"
    collect_setup_items items
    if [[ ${#items[@]} -eq 0 && "$INCLUDE_LOGS" -eq 0 ]]; then
      log_error "No setup files found in $SCRIPT_DIR (nothing to pack)."
      exit 1
    fi
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log_info "[DRY-RUN] Would create: $out_file"
    if [[ "$FULL_BUNDLE" -eq 1 ]]; then
      log_info "[DRY-RUN] Would include all files in $SCRIPT_DIR excluding .git, node_modules, public/dist, logs-viewer/data (unless --include-logs), bootstrap.log, *.tar.gz"
    else
      for item in "${items[@]}"; do
        printf '  + %s\n' "$item"
      done
    fi
    if [[ "$INCLUDE_LOGS" -eq 1 && -f "$SCRIPT_DIR/logs-viewer/data/logs.db" ]]; then
      printf '  + logs-viewer/data/logs.db\n'
    fi
    return 0
  fi

  mkdir -p -- "$(dirname -- "$out_file")"
  TMP_DIR="$(mktemp -d)"

  local tar_args=()
  if [[ "$FULL_BUNDLE" -eq 1 ]]; then
    local excludes=(
      "--exclude=.git"
      "--exclude=*/node_modules"
      "--exclude=node_modules"
      "--exclude=*/public/dist"
      "--exclude=bootstrap.log"
      "--exclude=*.tar.gz"
      "--exclude=logs-viewer/data"
    )
    tar_args+=("${excludes[@]}" -C "$SCRIPT_DIR" .)
  else
    tar_args+=(-C "$SCRIPT_DIR" "${items[@]}")
  fi

  if [[ "$INCLUDE_LOGS" -eq 1 && -f "$SCRIPT_DIR/logs-viewer/data/logs.db" ]]; then
    snapshot_sqlite_db "$TMP_DIR"
    tar_args+=(-C "$TMP_DIR" "logs-viewer/data")
  elif [[ "$INCLUDE_LOGS" -eq 1 ]]; then
    log_warn "--include-logs specified, but logs-viewer/data/logs.db does not exist."
  fi

  # Restrict archive permissions to owner-only (0600) since it holds secrets/keys.
  (
    umask 077
    tar -czf "$out_file" "${tar_args[@]}"
  )
  chmod 0600 "$out_file"

  local size
  size="$(du -h "$out_file" | cut -f1)"
  log_ok "Created archive: $out_file ($size, mode 0600)"
  log_warn "This archive contains secrets (.env, sgtm-deploy.json, ca.key). Transfer it securely (e.g., scp) and delete when done."
  printf '\nTo inflate on the target machine:\n'
  if [[ "$FULL_BUNDLE" -eq 1 ]]; then
    printf '  mkdir -p ~/sgtm-deploy && tar -xzf %s -C ~/sgtm-deploy\n' "$(basename -- "$out_file")"
    printf '  cd ~/sgtm-deploy && ./bootstrap.sh --apply\n'
  else
    printf '  git clone <repo-url> ~/sgtm-deploy && cd ~/sgtm-deploy\n'
    printf '  ./pack-setup.sh unpack %s\n' "$(basename -- "$out_file")"
    printf '  ./bootstrap.sh --apply\n'
  fi
}

fix_permissions() {
  local root="$1"
  local secret_files=(
    ".env"
    "sgtm-deploy.json"
    "logs-viewer/certs/ca.key"
    "setup-ui/.gcp-oauth.json"
    "setup-ui/.gtm-tokens.json"
  )
  for rel in "${secret_files[@]}"; do
    if [[ -f "$root/$rel" ]]; then
      chmod 0600 "$root/$rel"
    fi
  done

  for exe in "sgtm" "sync-nginx" "bootstrap.sh" "pack-setup.sh"; do
    if [[ -f "$root/$exe" ]]; then
      chmod 0755 "$root/$exe"
    fi
  done
}

do_unpack() {
  if [[ ! -f "$ARCHIVE_PATH" ]]; then
    log_error "Archive not found: $ARCHIVE_PATH"
    exit 1
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log_info "[DRY-RUN] Contents of $ARCHIVE_PATH:"
    tar -tzf "$ARCHIVE_PATH"
    return 0
  fi

  mkdir -p -- "$TARGET_DIR"

  if [[ "$FORCE" -ne 1 ]]; then
    local existing=()
    for f in ".env" "sgtm-deploy.json" "docker-compose.yml"; do
      if [[ -e "$TARGET_DIR/$f" ]]; then
        existing+=("$f")
      fi
    done
    if [[ ${#existing[@]} -gt 0 ]]; then
      log_warn "Target $TARGET_DIR already contains: ${existing[*]}"
      if [[ -t 0 ]]; then
        read -r -p "Overwrite existing setup files? [y/N] " reply
        if [[ ! "$reply" =~ ^[Yy]$ ]]; then
          log_info "Aborted."
          exit 0
        fi
      else
        log_error "Refusing to overwrite existing files in non-interactive mode without --force."
        exit 1
      fi
    fi
  fi

  tar -xzf "$ARCHIVE_PATH" --no-same-owner -C "$TARGET_DIR"
  fix_permissions "$TARGET_DIR"

  log_ok "Inflated setup into $TARGET_DIR and applied 0600 permissions to secret files."
  printf '\nNext steps on this machine:\n'
  printf '  cd %s\n' "$TARGET_DIR"
  printf '  ./bootstrap.sh --apply\n'
}

main() {
  parse_args "$@"
  check_deps
  case "$MODE" in
    pack)   do_pack ;;
    unpack) do_unpack ;;
  esac
}

main "$@"
