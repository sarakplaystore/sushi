#!/usr/bin/env bash
# Sushi — one-command installer for Linux (Ubuntu/Debian, Rocky/Alma, Fedora, Arch, Alpine)
#
#   curl -fsSL https://raw.githubusercontent.com/sarakplaystore/sushi/main/scripts/install-vps.sh | bash
#
#   # The installer asks for the install method — the default is checked against
#   # this VPS's specs (prebuilt Docker when the machine fits, Node.js otherwise),
#   # the web UI port (default: 3000) and, optionally, a domain for HTTPS.
#   # It prints the server's public IP link (http://<ip>:<port>) when it can
#   # detect it, so you can open Sushi right away.
#   # For unattended installs, pass explicit flags:
#   curl -fsSL https://raw.githubusercontent.com/sarakplaystore/sushi/main/scripts/install-vps.sh | bash -s -- --prebuilt --port 8080
#
#   # or from a checkout, with options:
#   bash scripts/install-vps.sh --port 8080
#   bash scripts/install-vps.sh --yes                           # non-interactive restart
#   bash scripts/install-vps.sh --https sushi.example.com      # + Caddy & automatic HTTPS
#   bash scripts/install-vps.sh --domain sushi.example.com     # same as --https
#   bash scripts/install-vps.sh --no-domain                     # skip the domain prompt
#   bash scripts/install-vps.sh --prebuilt                      # pull ghcr.io image, no build
#   bash scripts/install-vps.sh --node                          # no Docker: Node.js
#   bash scripts/install-vps.sh --rust                          # Rust installer: compile install.rs, then install + build
#
# It installs Docker if missing, writes a .env with a random SUSHI_AUTH_SECRET,
# starts Sushi + guacd, waits until /api/system/capabilities answers, and prints
# the URL. Safe to re-run: an existing .env and the data volume are never deleted.
#
# Sushi is AI-assisted software provided "AS IS", without warranty — see
# DISCLAIMER.md / PRIVACY.md. Never expose it to the internet without HTTPS.

set -euo pipefail

REPO_URL="https://github.com/sarakplaystore/sushi.git"
RAW_URL="https://raw.githubusercontent.com/sarakplaystore/sushi/main"
PORT="${PORT:-}"
PORT_EXPLICIT=0
[ -n "$PORT" ] && PORT_EXPLICIT=1
HTTPS_DOMAIN=""
SKIP_DOMAIN_PROMPT=0 # --no-domain: never ask for a domain
PUBLIC_ADDR=""        # this server's public IPv4, when it can be detected
PUBLIC_ADDR_PRIVATE=0 # 1 when the address we found is only local/private
FORCED_METHOD=""      # explicit --build / --prebuilt / --node / --rust, last flag wins
MODE="build"          # the effective install method (build | prebuilt | node | rust)
INSTALL_DIR="${SUSHI_DIR:-$PWD/sushi}"
SUSHI_NODE_DIR="${SUSHI_NODE_DIR:-}"
case "$SUSHI_NODE_DIR" in ""|/*) ;; *) SUSHI_NODE_DIR="$PWD/$SUSHI_NODE_DIR" ;; esac
WAIT_SECONDS=180
ASSUME_YES=0
REINSTALL=0
UNINSTALL=0
UPGRADE=0
UPGRADE_EXPLICIT=0 # 1 only when --upgrade was passed explicitly (see choose_reinstall)
COMPOSE_KIND=""
SWITCHING=0 # 1 when an existing installation is being replaced by another method
PREVIOUS="" # what SWITCHING replaces: docker, node, or empty when nothing is left

have() { command -v "$1" >/dev/null 2>&1; }

bold() { printf '\033[1m==> %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✘ %s\033[0m\n' "$*" >&2; exit 1; }

usage() {
  cat <<'HELP'
Sushi Docker installer (Linux)
Usage: bash install-vps.sh [options]
  --port PORT       Web UI port (1–65535; default 3000)
  --dir PATH        Install directory (default ./sushi)
  --yes             Allow restarting an existing running Sushi container
  --reinstall       Recreate the existing installation, preserving data and configuration
  --upgrade         Upgrade an existing installation in place (no prompts; pulls
                    the latest image/source and restarts, keeping data and .env)
  --uninstall       Remove Docker services or Node build artifacts, keeping data
  --build           Build the image from source with Docker Compose
  --prebuilt        Pull the published image instead of building (fastest)
  --node            Install with Node.js instead of Docker
  --rust            Install with the Rust installer (installs rustc and Node.js 22
                    if missing, compiles install.rs, then installs + builds from source)
  --https DOMAIN    Configure Caddy for HTTPS on DOMAIN (alias: --domain)
  --domain DOMAIN   Same as --https
  --no-domain       Skip the optional "domain for HTTPS" prompt
  --timeout SECONDS Time to wait for health (default 180)
  -h, --help        Show this help
HELP
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port) [ $# -ge 2 ] || die "--port requires a value"; PORT="$2"; PORT_EXPLICIT=1; shift 2 ;;
    --dir) [ $# -ge 2 ] || die "--dir requires a value"; INSTALL_DIR="$2"; shift 2 ;;
    --https|--domain) [ $# -ge 2 ] || die "$1 requires a value"; HTTPS_DOMAIN="$2"; shift 2 ;;
    --no-domain) SKIP_DOMAIN_PROMPT=1; shift ;;
    --build) FORCED_METHOD="build"; shift ;;
    --prebuilt) FORCED_METHOD="prebuilt"; shift ;;
    --node) FORCED_METHOD="node"; shift ;;
    --rust) FORCED_METHOD="rust"; shift ;;
    --timeout) [ $# -ge 2 ] || die "--timeout requires a value"; WAIT_SECONDS="$2"; shift 2 ;;
    --yes) ASSUME_YES=1; shift ;;
    --reinstall) REINSTALL=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --upgrade) UPGRADE=1; UPGRADE_EXPLICIT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1 (try --help)" ;;
  esac
done

[[ "$WAIT_SECONDS" =~ ^[0-9]{1,6}$ ]] || die "--timeout must be a non-negative number of seconds."
WAIT_SECONDS="$((10#$WAIT_SECONDS))"

# Keep later cd/Compose/systemd paths stable for relative --dir values.
case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac

# Collects the Sushi containers Compose created from INSTALL_DIR into OWNED_IDS
# (OWNED_APP is the web app's). Fails, explaining why in OWNED_ERROR, when one
# belongs elsewhere: another deployment's fixed-name or `docker run` containers
# are never touched.
collect_owned_containers() {
  local service name id dir label container_project project=""
  OWNED_IDS=()
  OWNED_APP=""
  OWNED_ERROR=""
  for service in sushi guacd; do
    name="$service"; [ "$service" = guacd ] && name=sushi-guacd
    # The second lookup finds containers a failed Compose v1 recreate renamed.
    for id in $($SUDO docker inspect --format '{{.Id}}' "$name" 2>/dev/null || true) \
      $($SUDO docker ps -aq --no-trunc --filter "label=com.docker.compose.project.working_dir=$INSTALL_DIR" --filter "label=com.docker.compose.service=$service" 2>/dev/null || true); do
      case " ${OWNED_IDS[*]-} " in *" $id "*) continue ;; esac
      dir="$($SUDO docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' "$id")"
      label="$($SUDO docker inspect --format '{{ index .Config.Labels "com.docker.compose.service" }}' "$id")"
      container_project="$($SUDO docker inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' "$id")"
      [ -d "$dir" ] && [ "$(cd "$dir" && pwd -P)" = "$INSTALL_DIR" ] && [ "$label" = "$service" ] && [ -n "$container_project" ] && [ "$container_project" != '<no value>' ] || { OWNED_ERROR="Container $name is not owned by this Compose installation"; return 1; }
      [ -z "$project" ] || [ "$project" = "$container_project" ] || { OWNED_ERROR="Sushi containers belong to different Compose projects"; return 1; }
      project="$container_project"
      OWNED_IDS+=("$id")
      [ "$service" != sushi ] || [ -n "$OWNED_APP" ] || OWNED_APP="$id"
    done
  done
}

# Disable only the unit generated by this installer for this exact directory.
# Never stop it here: its ExecStop may take down other Compose services.
disable_installer_unit() {
  have systemctl || return 0
  local unit_dir unit_file
  unit_dir="$($SUDO systemctl show sushi.service --property=WorkingDirectory --value 2>/dev/null || true)"
  unit_file="$($SUDO systemctl show sushi.service --property=FragmentPath --value 2>/dev/null || true)"
  if [ "$unit_dir" = "$INSTALL_DIR" ] && [ "$unit_file" = /etc/systemd/system/sushi.service ] && [ -f "$unit_file" ] && grep -Fq 'Description=Sushi (SSH/SFTP/RDP web workspace)' "$unit_file"; then
    $SUDO systemctl disable sushi.service || die "Could not disable the Sushi service; no containers were removed."
    warn "The disabled systemd unit remains installed; review and remove it manually if no longer needed."
  else
    warn "No matching installer-managed systemd unit found; review any custom service separately."
  fi
}

remove_node_artifacts() {
  local artifact
  for artifact in .next node_modules; do
    [ ! -L "$INSTALL_DIR/$artifact" ] || die "Refusing to remove symlinked $INSTALL_DIR/$artifact."
  done
  rm -rf -- "$INSTALL_DIR/.next" "$INSTALL_DIR/node_modules"
}

# Uninstall is deliberately separate from installation: do not prompt for a
# port, download software, update .env, or delete volumes and user data.
if [ "$UNINSTALL" -eq 1 ]; then
  [ "$REINSTALL" -eq 0 ] || die "--uninstall and --reinstall cannot be combined."
  [ "$UPGRADE" -eq 0 ] || die "--uninstall and --upgrade cannot be combined."
  [ "$REINSTALL" -eq 0 ] || die "--reinstall and --upgrade cannot be combined."
  [ -z "$HTTPS_DOMAIN" ] || die "--upgrade does not set up HTTPS; rerun with --https your.domain on a normal install."
  [ -n "$FORCED_METHOD" ] || die "Choose the installed method with --prebuilt, --build, --node, or --rust."
  [ -f "$INSTALL_DIR/package.json" ] && [ -f "$INSTALL_DIR/.env" ] || die "No existing Sushi installation found at $INSTALL_DIR."
  [ ! -L "$INSTALL_DIR" ] || die "Refusing to uninstall through a symlinked installation directory."
  grep -Eq '"name"[[:space:]]*:[[:space:]]*"sushi"' "$INSTALL_DIR/package.json" || die "This directory is not a Sushi checkout."
  INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd -P)"
  warn "Uninstalling Sushi at $INSTALL_DIR disconnects active sessions. The checkout, .env, vault, data, Docker volumes and external storage are kept."
  if [ "$ASSUME_YES" -ne 1 ]; then
    tty_input=""
    if [ -t 0 ]; then tty_input=/dev/stdin
    elif ( : </dev/tty ) 2>/dev/null; then tty_input=/dev/tty
    fi
    [ -n "$tty_input" ] || die "No terminal for confirmation; use --uninstall --yes to confirm."
    printf 'Uninstall Sushi while preserving data? [y/N]: ' >&2
    IFS= read -r answer <"$tty_input" || die "Uninstall cancelled; nothing was changed."
    case "$answer" in y|Y|yes|YES|Yes) ;; *) die "Uninstall cancelled; nothing was changed." ;; esac
  fi
  if [ "$FORCED_METHOD" = node ] || [ "$FORCED_METHOD" = rust ]; then
    for pid_file in "$INSTALL_DIR/sushi.pid" "$INSTALL_DIR/.sushi/sushi.pid"; do
      if [ -f "$pid_file" ]; then
        old_pid="$(cat "$pid_file")"
        if [[ "$old_pid" =~ ^[0-9]+$ ]] && kill -0 "$old_pid" 2>/dev/null; then
          die "A process recorded in $pid_file is still running. Stop the existing Sushi service using its service manager before uninstalling."
        fi
      fi
    done
    warn "Stop any manually managed Sushi (Node.js/Rust) service before continuing; untracked processes cannot be identified safely."
    remove_node_artifacts
    ok "Removed build artifacts and dependencies. Source and data remain at $INSTALL_DIR."
  else
    have docker || die "Docker is required to uninstall the Docker installation."
    SUDO=""
    if [ "$(id -u)" -ne 0 ] && ! docker info >/dev/null 2>&1; then
      have sudo || die "Docker is not accessible; run with sufficient privileges."
      SUDO=sudo
    fi
    $SUDO docker info >/dev/null 2>&1 || die "Cannot access the Docker daemon; no containers were removed."
    # Inspect both before removing either.
    collect_owned_containers || die "$OWNED_ERROR; no containers were removed."
    disable_installer_unit
    if [ "${#OWNED_IDS[@]}" -gt 0 ]; then
      $SUDO docker rm -f "${OWNED_IDS[@]}" || die "Could not remove all Sushi containers."
      ok "Removed the verified Sushi containers. Docker volumes and images were preserved."
    else
      warn "No Sushi Compose containers found for this installation."
    fi
  fi
  echo "Configuration and saved data remain at $INSTALL_DIR and in any configured external storage. Caddy and firewall rules were not changed."
  exit 0
fi

# Read a simple assignment without executing the .env file.
env_value() {
  [ -f "$INSTALL_DIR/.env" ] || return 0
  awk -v key="$1" '
    $0 ~ "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=" {
      value = $0
      sub(/^[^=]*=/, "", value)
      sub(/[[:space:]]*#.*/, "", value)
      gsub(/^[[:space:]\r]+|[[:space:]\r]+$/, "", value)
      gsub(/^[\047\042]|[\047\042]$/, "", value)
      found = value
    }
    END { if (found != "") print found }
  ' "$INSTALL_DIR/.env"
}

# The saved port. Refuse unusual expressions (see valid_port) instead of
# silently choosing a different one.
saved_port() { env_value PORT; }

# .sushi/install-method records what was installed, so reruns do not guess.
read_install_marker() {
  [ -f "$INSTALL_DIR/.sushi/install-method" ] || return 0
  tr -d '[:space:]' < "$INSTALL_DIR/.sushi/install-method"
}

# Image of the Sushi container Compose created from this directory, if any.
installed_image() {
  have docker || return 0
  local SUDO=""
  docker info >/dev/null 2>&1 || SUDO="sudo -n"
  $SUDO docker info >/dev/null 2>&1 || return 0
  collect_owned_containers && [ -n "$OWNED_APP" ] || return 0
  $SUDO docker inspect --format '{{.Config.Image}}' "$OWNED_APP" 2>/dev/null || true
}

bold "Sushi installer — self-hosted web SSH · SFTP · RDP workspace"
echo "  install dir: $INSTALL_DIR"
echo

valid_port() {
  [[ "$1" =~ ^[0-9]{1,5}$ ]] && [ "$((10#$1))" -ge 1 ] && [ "$((10#$1))" -le 65535 ]
}

choose_port() {
  local default="3000" existing="" answer="" tty_input=""
  if [ "$PORT_EXPLICIT" -eq 0 ]; then
    existing="$(saved_port)"
    if [ -n "$existing" ]; then
      valid_port "$existing" || die "Invalid PORT in $INSTALL_DIR/.env. Fix it or supply --port."
      default="$existing"
    fi
    # A piped installer receives the script on stdin. Read its controlling TTY
    # instead, but do not block CI or unattended installs with no terminal.
    if [ -t 0 ]; then tty_input=/dev/stdin
    elif ( : </dev/tty ) 2>/dev/null; then tty_input=/dev/tty
    fi
    if [ -n "$tty_input" ]; then
      while :; do
        if [ "$REINSTALL" -eq 1 ]; then
          printf 'Web UI port [%s] (Enter to keep, or type a new port): ' "$default" >&2
        else
          printf 'Web UI port [%s]: ' "$default" >&2
        fi
        IFS= read -r answer <"$tty_input" || die "Port selection cancelled."
        PORT="${answer:-$default}"
        valid_port "$PORT" && break
        warn "Enter a port from 1 to 65535."
      done
    else
      PORT="$default"
      echo "No interactive terminal; using web UI port $PORT (override with --port)."
    fi
  fi
  valid_port "$PORT" || die "Invalid web UI port '$PORT' (choose 1–65535)."
  PORT="$((10#$PORT))"
  if [ "$REINSTALL" -eq 1 ] && [ -n "${existing:-}" ] && [ "$PORT" != "$existing" ]; then
    warn "Port changed: update any existing reverse proxy and firewall rules to point to $PORT."
  fi
}

# Non-interactive upgrade: keep the saved port and the original install method,
# pull the latest source or image and restart. No prompts at all, so
# `curl ... | bash -s -- --upgrade --dir ~/sushi` works unattended over SSH.
choose_upgrade() {
  local existing="" answer=""
  # Port: an explicit --port wins; otherwise the saved PORT stays untouched.
  if [ "$PORT_EXPLICIT" -eq 1 ]; then
    valid_port "$PORT" || die "Invalid web UI port '$PORT' (choose 1–65535)."
    PORT="$((10#$PORT))"
  else
    existing="$(saved_port)"
    if [ -n "$existing" ]; then
      valid_port "$existing" || die "Invalid PORT in $INSTALL_DIR/.env. Fix it or supply --port."
      PORT="$existing"
    else
      PORT="3000"
    fi
  fi
  valid_port "$PORT" || die "Invalid web UI port '$PORT' (choose 1–65535)."
  PORT="$((10#$PORT))"

  # Method: an explicit flag wins, then the recorded method. Installs without a
  # record are recognized by their container or PID file. Every checkout ships
  # docker-compose.prebuilt.yml, so the compose files only decide as a last resort.
  if [ -n "$FORCED_METHOD" ]; then
    MODE="$FORCED_METHOD"
    return 0
  fi
  local recorded image
  recorded="$(read_install_marker)"
  case "$recorded" in
    build|prebuilt|node|rust) MODE="$recorded"; return 0 ;;
  esac
  image="$(installed_image)"
  if [ -n "$image" ]; then
    case "$image" in ghcr.io/*) MODE="prebuilt" ;; *) MODE="build" ;; esac
  elif [ -f "$INSTALL_DIR/sushi.pid" ] || [ -f "$INSTALL_DIR/.sushi/sushi.pid" ]; then
    MODE="node"
  elif [ -f "$INSTALL_DIR/docker-compose.prebuilt.yml" ]; then
    MODE="prebuilt"
  elif [ -f "$INSTALL_DIR/docker-compose.yml" ]; then
    MODE="build"
  else
    die "Cannot tell how Sushi was installed at $INSTALL_DIR — pass --prebuilt, --build, --node, or --rust."
  fi
}

# An existing installation is recognized by its configuration and source checkout.
# Never remove the checkout, .env or volumes: they can contain irreplaceable data.
choose_reinstall() {
  # --upgrade takes precedence: automatic upgrade, no prompt.
  [ "$UPGRADE" -eq 1 ] && return 0
  local tty_input="" answer=""
  if [ ! -f "$INSTALL_DIR/package.json" ] || [ ! -f "$INSTALL_DIR/.env" ]; then
    [ "$REINSTALL" -eq 0 ] || die "No existing Sushi installation found at $INSTALL_DIR."
    return 0
  fi
  # Existing installation detected.
  if [ "$REINSTALL" -eq 1 ]; then
    [ "$ASSUME_YES" -eq 1 ] || die "--reinstall requires --yes: recreation disconnects active sessions."
    warn "Reinstalling application services; .env, vault and data volumes will be preserved."
    return 0
  fi
  # Automatically stop the running Sushi and upgrade in place, keeping port,
  # .env, vault and data — no port, method or domain prompts. Use --reinstall
  # for the interactive reinstall flow. This auto-upgrade is deliberately
  # lenient (UPGRADE_EXPLICIT stays 0): a plain re-run — e.g. repeating the
  # one-liner after a failed or finished first install — must not die just
  # because the checkout has uncommitted changes or is off main; it reuses
  # the local copy instead (see ensure_source). Only an explicit --upgrade
  # requires a clean main checkout so it can pull the latest source safely.
  UPGRADE=1
  return 0
}

# ---------------------------------------------------------------- privileges ---
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then SUDO="sudo"; else die "Run as root or install sudo."; fi
fi

# --------------------------------------------------------------- VPS specs ---
# Minimum specs each install method needs to run comfortably: "RAM disk cpus".
# Enter at the method prompt checks this VPS against the table and picks the
# easiest method that fits, so a small machine never auto-selects a method
# heavier than it can run. The Docker build (the heaviest) is never auto-picked
# — only --build or choosing 2 selects it. SUSHI_ASSUME_RAM_MB /
# SUSHI_ASSUME_DISK_GB / SUSHI_ASSUME_CPUS override detection for tests and
# unusual hosts.
method_min_spec() {
  case "$1" in
    build)    echo "3072 10 2" ;;
    prebuilt) echo "1536 5 1" ;;
    node)     echo "768 3 1" ;;
    rust)     echo "768 5 1" ;;
    *)        echo "0 0 1" ;;
  esac
}

# Total RAM in MB; empty when it cannot be read.
vps_ram_mb() {
  if [ -n "${SUSHI_ASSUME_RAM_MB:-}" ]; then printf '%s' "$SUSHI_ASSUME_RAM_MB"; return 0; fi
  [ -r /proc/meminfo ] || return 0
  awk '/^MemTotal:/ { printf "%d", $2 / 1024; exit }' /proc/meminfo
}

# Free GB on the filesystem that will hold $1 (nearest existing ancestor).
vps_free_disk_gb() {
  if [ -n "${SUSHI_ASSUME_DISK_GB:-}" ]; then printf '%s' "$SUSHI_ASSUME_DISK_GB"; return 0; fi
  local probe="${1:-.}" parent=""
  while [ ! -e "$probe" ]; do
    parent="$(dirname "$probe")"
    [ "$parent" != "$probe" ] || return 0
    probe="$parent"
  done
  df -Pk "$probe" 2>/dev/null | awk 'NR == 2 { printf "%d", $4 / 1048576 }' || true
}

# Logical CPU count; empty when unknown.
vps_cpus() {
  if [ -n "${SUSHI_ASSUME_CPUS:-}" ]; then printf '%s' "$SUSHI_ASSUME_CPUS"; return 0; fi
  nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || true
}

vps_spec_summary() {
  local ram disk cpus out=""
  ram="$(vps_ram_mb)"; disk="$(vps_free_disk_gb "$INSTALL_DIR")"; cpus="$(vps_cpus)"
  if [ -n "$ram" ]; then
    if [ "$ram" -ge 1024 ]; then out="$(awk -v r="$ram" 'BEGIN { printf "%.1f GB RAM", r / 1024 }')"
    else out="$ram MB RAM"; fi
  fi
  if [ -n "$cpus" ]; then
    if [ "$cpus" -eq 1 ]; then out="${out:+$out · }1 CPU"
    else out="${out:+$out · }$cpus CPUs"; fi
  fi
  [ -z "$disk" ] || out="${out:+$out · }$disk GB free disk"
  printf '%s' "${out:-specs unknown}"
}

# spec_fits <method> — 0 when this VPS meets the method's minimum specs.
# A reading that is empty never blocks: unknown is not the same as too small.
spec_fits() {
  local ram_min disk_min cpus_min ram disk cpus
  read -r ram_min disk_min cpus_min <<<"$(method_min_spec "$1")"
  ram="$(vps_ram_mb)"; disk="$(vps_free_disk_gb "$INSTALL_DIR")"; cpus="$(vps_cpus)"
  if [ -n "$ram" ] && [ "$ram" -lt "$ram_min" ]; then return 1; fi
  if [ -n "$disk" ] && [ "$disk" -lt "$disk_min" ]; then return 1; fi
  if [ -n "$cpus" ] && [ "$cpus" -lt "$cpus_min" ]; then return 1; fi
  return 0
}

# spec_shortfalls <method> — names the readings below the method's minimums.
spec_shortfalls() {
  local ram_min disk_min cpus_min ram disk cpus out=""
  read -r ram_min disk_min cpus_min <<<"$(method_min_spec "$1")"
  ram="$(vps_ram_mb)"; disk="$(vps_free_disk_gb "$INSTALL_DIR")"; cpus="$(vps_cpus)"
  if [ -n "$ram" ] && [ "$ram" -lt "$ram_min" ]; then out="RAM ${ram} MB < ${ram_min} MB"; fi
  if [ -n "$disk" ] && [ "$disk" -lt "$disk_min" ]; then out="${out:+$out, }free disk ${disk} GB < ${disk_min} GB"; fi
  if [ -n "$cpus" ] && [ "$cpus" -lt "$cpus_min" ]; then out="${out:+$out, }$cpus CPU < $cpus_min CPU"; fi
  printf '%s' "$out"
}

method_needs() {
  local r d c
  read -r r d c <<<"$(method_min_spec "$1")"
  printf '≥%s MB RAM · ≥%s GB free disk' "$r" "$d"
}

# spec_note <method> — one line explaining the spec-checked default (Enter).
spec_note() {
  local summary short
  summary="$(vps_spec_summary)"
  if [ "$1" = "prebuilt" ]; then
    echo "VPS check ($summary): the Docker prebuilt image fits this VPS."
    return 0
  fi
  short="$(spec_shortfalls prebuilt)"
  if [ -n "$short" ]; then
    echo "VPS check ($summary): below the Docker minimums ($short); using the lighter Node.js install."
  else
    echo "VPS check ($summary): Docker is unavailable; using the Node.js install."
  fi
  short="$(spec_shortfalls node)"
  if [ -n "$short" ]; then
    echo "  Heads-up: Node.js itself is below its minimums ($short) — the install may struggle."
  fi
}

# spec_warn <method> — warn when an explicit choice exceeds what this VPS can run.
spec_warn() {
  local short
  short="$(spec_shortfalls "$1")"
  [ -n "$short" ] || return 0
  warn "$1: $short on this VPS (needs $(method_needs "$1")) — it may fail; press Enter at the prompt to auto-pick a method that fits."
}

# -------------------------------------------------------------- install method ---
choose_method() {
  if [ -n "$FORCED_METHOD" ]; then MODE="$FORCED_METHOD"; return 0; fi
  # Docker access (the current user's, then non-interactive sudo with no
  # password prompt) decides whether the prebuilt image is even an option.
  [ "$REINSTALL" -eq 0 ] || warn "Choose the same install method used previously; switching methods can leave another service running or change the data location."
  local docker_ok=0
  if have docker && docker info >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    docker_ok=1
  elif have docker && command -v sudo >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1 && sudo -n docker compose version >/dev/null 2>&1; then
    docker_ok=1
  fi
  # Spec check: Enter defaults to the easiest method this VPS can run — never
  # one heavier than its RAM/disk/CPU allow.
  local recommended="node"
  if [ "$docker_ok" -eq 1 ] && spec_fits "prebuilt"; then recommended="prebuilt"; fi
  local tty_input="" answer=""
  if [ -t 0 ]; then tty_input=/dev/stdin
  elif ( : </dev/tty ) 2>/dev/null; then tty_input=/dev/tty
  fi
  if [ -z "$tty_input" ]; then
    MODE="$recommended"
    echo "No interactive terminal; using install method $MODE. Options: 1) prebuilt, 2) build, 3) node, 4) rust (override with --build / --prebuilt / --node / --rust)."
    return 0
  fi
  while :; do
    printf 'Install method [%s] — enter a number or name:\n  1) Docker prebuilt image (recommended)\n  2) Docker build from source\n  3) Node.js install\n  4) Rust installer (compiles install.rs with rustc, then installs + builds)\nSelection: ' "$recommended" >&2
    IFS= read -r answer <"$tty_input" || die "Method selection cancelled."
    answer="$(printf '%s' "$answer" | tr '[:upper:]' '[:lower:]')"
    if [ -z "$answer" ]; then
      # Enter: accept the spec-checked default and say why it fits.
      MODE="$recommended"
      spec_note "$MODE"
      return 0
    fi
    case "$answer" in
      1|p|prebuilt|images|fastest) MODE="prebuilt" ;;
      2|b|build) MODE="build" ;;
      3|n|node|nodejs) MODE="node" ;;
      4|r|rust|rs|cargo) MODE="rust" ;;
      *) warn "Choose 1 (prebuilt), 2 (build), 3 (node), or 4 (rust)."; continue ;;
    esac
    spec_warn "$MODE"
    return 0
  done
}

choose_reinstall
if [ "$UPGRADE" -eq 1 ]; then
  # Validate the existing installation before anything else.
  [ -f "$INSTALL_DIR/package.json" ] && [ -f "$INSTALL_DIR/.env" ] || die "No existing Sushi installation found at $INSTALL_DIR. Run the installer without --upgrade first (or --uninstall to remove it)."
  grep -Eq '"name"[[:space:]]*:[[:space:]]*"sushi"' "$INSTALL_DIR/package.json" || die "This directory is not a Sushi checkout."
  [ ! -L "$INSTALL_DIR" ] || die "Refusing to upgrade through a symlinked installation directory."
  INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd -P)"
  choose_upgrade
else
  choose_port
  choose_method
fi

# --------------------------------------------------------------- addressing ---
# Sushi is usually opened by IP before a domain exists, so the summary shows a
# real link instead of a placeholder whenever the address can be detected.
is_ipv4() {
  local ip="$1" octet IFS=.
  [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  for octet in $ip; do
    [ "$((10#$octet))" -le 255 ] || return 1
  done
  return 0
}

is_private_ipv4() {
  case "$1" in
    10.*|127.*|0.*|169.254.*|192.168.*) return 0 ;;
    172.1[6-9].*|172.2[0-9].*|172.3[01].*) return 0 ;;
    100.[6-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) return 0 ;; # CGNAT
  esac
  return 1
}

# Prints the public IPv4 of this host, or nothing when it cannot be determined.
# Order: explicit SUSHI_PUBLIC_IP, public lookup, then the host's own address
# (which is public on many VPSes and private behind cloud NAT).
detect_public_ip() {
  local ip="" endpoint pair header url
  if [ -n "${SUSHI_PUBLIC_IP:-}" ]; then
    if is_ipv4 "$SUSHI_PUBLIC_IP"; then
      printf '%s' "$SUSHI_PUBLIC_IP"
      return 0
    fi
    printf 'Ignoring SUSHI_PUBLIC_IP=%s (not an IPv4 address); detecting it instead.\n' \
      "$SUSHI_PUBLIC_IP" >&2
  fi
  if have curl; then
    for endpoint in https://api.ipify.org https://ifconfig.me/ip https://icanhazip.com https://checkip.amazonaws.com; do
      ip="$(curl -fsS -m 4 "$endpoint" 2>/dev/null | tr -d '[:space:]' || true)"
      if is_ipv4 "$ip"; then printf '%s' "$ip"; return 0; fi
    done
    # Cloud metadata fallback when outbound echo lookups are blocked.
    # (Oracle Cloud IMDS exposes only the private VCN IP; its NAT is 1:1, so
    # the echo services above are what reveal the public address there.)
    for pair in \
      "|http://169.254.169.254/latest/meta-data/public-ipv4" \
      "Metadata-Flavor: Google|http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip" \
      "Metadata: true|http://169.254.169.254/metadata/instance/network/interface/0/ipv4/ipAddress/0/publicIp?api-version=2021-02-01&format=text"; do
      header="${pair%%|*}"
      url="${pair#*|}"
      if [ -n "$header" ]; then
        ip="$(curl -fsS -m 2 -H "$header" "$url" 2>/dev/null | tr -d '[:space:]' || true)"
      else
        ip="$(curl -fsS -m 2 "$url" 2>/dev/null | tr -d '[:space:]' || true)"
      fi
      if is_ipv4 "$ip"; then printf '%s' "$ip"; return 0; fi
    done
  fi
  if have ip; then
    ip="$(ip -4 route get 1.1.1.1 2>/dev/null |
      awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}' || true)"
  fi
  if ! is_ipv4 "$ip" && have hostname; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  if is_ipv4 "$ip"; then printf '%s' "$ip"; fi
  return 0
}

resolve_public_addr() {
  PUBLIC_ADDR="$(detect_public_ip)"
  PUBLIC_ADDR_PRIVATE=0
  if [ -n "$PUBLIC_ADDR" ] && is_private_ipv4 "$PUBLIC_ADDR"; then
    PUBLIC_ADDR_PRIVATE=1
  fi
}

# Accept "example.com", "https://example.com/", "example.com:8443" and the like.
normalize_domain() {
  local value
  value="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  value="${value#http://}"
  value="${value#https://}"
  value="${value%%/*}"
  value="${value%%:*}"
  printf '%s' "$value"
}

valid_domain() {
  local d="$1"
  [ -n "$d" ] && [ "${#d}" -le 253 ] || return 1
  [[ "$d" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$ ]]
}

# Hints (never blocks) whether DNS already points the domain at this server.
check_domain_dns() {
  local domain="$1" expected="$2" resolved=""
  [ -n "$expected" ] && [ "$PUBLIC_ADDR_PRIVATE" -eq 0 ] || return 0
  have getent || return 0
  if have timeout; then
    resolved="$(timeout 4 getent ahostsv4 "$domain" 2>/dev/null | awk 'NR == 1 { print $1 }' || true)"
  else
    resolved="$(getent ahostsv4 "$domain" 2>/dev/null | awk 'NR == 1 { print $1 }' || true)"
  fi
  if [ -z "$resolved" ]; then
    warn "DNS: $domain does not resolve yet — add an A record pointing to $expected for the HTTPS certificate."
  elif [ "$resolved" != "$expected" ]; then
    warn "DNS: $domain resolves to $resolved, not $expected. Fix the A record if Caddy cannot get a certificate."
  else
    ok "DNS: $domain points at $expected"
  fi
}

# Best-effort: allow inbound TCP on $1 in the host firewall. Cloud provider
# firewalls (Oracle Cloud VCN / NSG, AWS security groups, ...) live outside the
# VPS and are explained separately; a firewall error never fails the install.
open_firewall_port() {
  local port="$1" sudo_cmd="" sudo_err="/dev/null" rules policy="" tty_input=""
  if [ "$(id -u)" -eq 0 ]; then sudo_cmd=""
  elif have sudo; then
    # Prompt for the sudo password when a terminal is available (Oracle Cloud
    # Ubuntu's default user needs one); never block in an unattended run.
    if [ -t 0 ]; then tty_input=/dev/stdin
    elif ( : </dev/tty ) 2>/dev/null; then tty_input=/dev/tty
    fi
    if [ -n "$tty_input" ]; then sudo_cmd="sudo"; sudo_err="/dev/stderr"
    else sudo_cmd="sudo -n"; fi
  else
    warn "No sudo access — allow inbound TCP $port in your OS firewall manually."
    return 0
  fi

  if have ufw && $sudo_cmd ufw status 2>"$sudo_err" | grep -qi '^Status: active'; then
    if ! $sudo_cmd ufw status 2>"$sudo_err" | grep -Eq "(${port}/tcp|${port})[[:space:]]+ALLOW IN"; then
      if $sudo_cmd ufw allow "${port}/tcp" >/dev/null 2>"$sudo_err"; then
        ok "UFW: allowed inbound TCP $port"
      else
        warn "UFW: could not allow TCP $port (run: sudo ufw allow ${port}/tcp)"
      fi
    fi
    return 0
  fi

  if have firewall-cmd && $sudo_cmd firewall-cmd --state 2>"$sudo_err" | grep -qi '^running'; then
    if $sudo_cmd firewall-cmd --permanent --add-port="${port}/tcp" >/dev/null 2>"$sudo_err" &&
       $sudo_cmd firewall-cmd --reload >/dev/null 2>"$sudo_err"; then
      ok "firewalld: allowed inbound TCP $port"
    else
      warn "firewalld: could not allow TCP $port (run: sudo firewall-cmd --permanent --add-port=${port}/tcp && sudo firewall-cmd --reload)"
    fi
    return 0
  fi

  if have iptables; then
    rules="$($sudo_cmd iptables -S INPUT 2>"$sudo_err" || true)"
    policy="$(printf '%s\n' "$rules" | awk '$1 == "-P" { print $3 }' || true)"
    if [ "$policy" = "DROP" ] || [ "$policy" = "REJECT" ] ||
       printf '%s\n' "$rules" | grep -Eq '^-A INPUT .*(-j DROP|-j REJECT)'; then
      if ! $sudo_cmd iptables -C INPUT -p tcp --dport "$port" -j ACCEPT >/dev/null 2>"$sudo_err"; then
        if $sudo_cmd iptables -I INPUT -p tcp --dport "$port" -j ACCEPT >/dev/null 2>"$sudo_err"; then
          ok "iptables: allowed inbound TCP $port"
          # Persist across reboot when the distro provides a save helper.
          if have netfilter-persistent; then
            $sudo_cmd netfilter-persistent save >/dev/null 2>"$sudo_err" || true
          elif [ -d /etc/iptables ]; then
            $sudo_cmd sh -c 'iptables-save > /etc/iptables/rules.v4' >/dev/null 2>"$sudo_err" || true
          fi
        else
          warn "iptables: could not allow TCP $port (run: sudo iptables -I INPUT -p tcp --dport ${port} -j ACCEPT)"
        fi
      fi
      return 0
    fi
  fi
}

is_oracle_cloud() {
  local dmi=""
  dmi="$(cat /sys/class/dmi/id/product_name /sys/class/dmi/id/sys_vendor 2>/dev/null || true)"
  printf '%s' "$dmi" | grep -qi 'oracle' && return 0
  [ -f /etc/oci-hostname.conf ] && return 0
  have curl && curl -fsS -m 2 -H 'Authorization: Bearer Oracle' \
    'http://169.254.169.254/opc/v2/instance/' >/dev/null 2>&1
}

# The health check only proves localhost works. Also try the printed public URL
# so a blocked cloud/OS firewall is called out with a way in that needs no
# console changes (an SSH tunnel on port 22) before the user opens a browser.
check_public_access() {
  [ -n "$PUBLIC_ADDR" ] && [ "$PUBLIC_ADDR_PRIVATE" -eq 0 ] || return 0
  local url="http://${PUBLIC_ADDR}:${PORT}/api/system/capabilities" ssh_user
  if curl -fsS -m 5 --noproxy '*' "$url" >/dev/null 2>&1; then
    ok "Public link answered from this host: http://${PUBLIC_ADDR}:${PORT}"
    return 0
  fi
  ssh_user="${SUDO_USER:-$(id -un 2>/dev/null || echo ubuntu)}"
  warn "Could not reach http://${PUBLIC_ADDR}:${PORT} from this host — if your browser cannot open it, a firewall is blocking TCP ${PORT}."
  echo
  echo "  Open it right now over SSH (port 22 is already allowed — no firewall changes):"
  echo "    On your computer:  ssh -N -L ${PORT}:127.0.0.1:${PORT} ${ssh_user}@${PUBLIC_ADDR}"
  echo "    Then in Safari:    http://localhost:${PORT}"
  echo
  echo "  To expose the public link directly, allow inbound TCP ${PORT} in BOTH layers:"
  if is_oracle_cloud; then
    echo "    • Oracle Cloud Console → Networking → Virtual cloud networks → your VCN"
    echo "      → Security Lists (or Network Security Groups) → Add Ingress Rule:"
    echo "      Source CIDR 0.0.0.0/0, IP Protocol TCP, Destination Port Range ${PORT}, Stateless off."
    echo "    • OS firewall (Oracle Ubuntu images also block custom ports with iptables):"
    echo "      sudo iptables -I INPUT -p tcp --dport ${PORT} -j ACCEPT && sudo netfilter-persistent save"
  else
    echo "    • Cloud firewall: allow inbound TCP ${PORT} (security list / NSG / security group)."
    echo "    • OS firewall:    sudo ufw allow ${PORT}/tcp  |  sudo firewall-cmd --permanent --add-port=${PORT}/tcp && sudo firewall-cmd --reload  |  sudo iptables -I INPUT -p tcp --dport ${PORT} -j ACCEPT"
  fi
}

# Optional domain prompt. Pressing Enter (or having no terminal) skips HTTPS and
# leaves Sushi on its plain http://<ip>:<port> URL.
ask_domain() {
  [ "$MODE" != rust ] || return 0
  [ "$UPGRADE" -eq 0 ] || return 0
  [ -z "$HTTPS_DOMAIN" ] || return 0
  [ "$SKIP_DOMAIN_PROMPT" -eq 0 ] || return 0
  local tty_input="" answer="" domain=""
  if [ -t 0 ]; then tty_input=/dev/stdin
  elif ( : </dev/tty ) 2>/dev/null; then tty_input=/dev/tty
  fi
  [ -n "$tty_input" ] || return 0
  while :; do
    printf 'Domain for HTTPS (optional, Enter to skip): ' >&2
    IFS= read -r answer <"$tty_input" || return 0
    domain="$(normalize_domain "$answer")"
    [ -n "$domain" ] || return 0
    if valid_domain "$domain"; then
      HTTPS_DOMAIN="$domain"
      break
    fi
    warn "Enter a domain like sushi.example.com, or press Enter to skip HTTPS."
  done
  if [ -n "$PUBLIC_ADDR" ] && [ "$PUBLIC_ADDR_PRIVATE" -eq 0 ]; then
    echo "  IP link:     http://$PUBLIC_ADDR:$PORT" >&2
  fi
}

resolve_public_addr
if [ -n "$HTTPS_DOMAIN" ]; then
  SUPPLIED_DOMAIN="$HTTPS_DOMAIN"
  HTTPS_DOMAIN="$(normalize_domain "$SUPPLIED_DOMAIN")"
  valid_domain "$HTTPS_DOMAIN" ||
    die "Invalid domain '$SUPPLIED_DOMAIN' (use something like sushi.example.com)."
fi
ask_domain

echo "  port:        $PORT"
echo "  mode:        $MODE"
if [ -n "$PUBLIC_ADDR" ]; then
  if [ "$PUBLIC_ADDR_PRIVATE" -eq 0 ]; then
    echo "  address:     http://$PUBLIC_ADDR:$PORT"
  else
    echo "  address:     http://$PUBLIC_ADDR:$PORT (local/private — use your provider's public IP, or set SUSHI_PUBLIC_IP=<ip>)"
  fi
else
  echo "  address:     http://<your-vps-ip>:$PORT (public IP could not be detected — set SUSHI_PUBLIC_IP=<ip>)"
fi
[ -n "$HTTPS_DOMAIN" ] && echo "  HTTPS:       https://$HTTPS_DOMAIN"
echo

# ------------------------------------------------------------- prerequisites ---
ensure_git_and_curl() {
  have git && have curl && return 0
  warn "Installing git and curl…"
  if have apt-get; then $SUDO apt-get update -qq && $SUDO apt-get install -y -qq git curl ca-certificates
  elif have dnf; then $SUDO dnf install -y -q git curl ca-certificates
  elif have yum; then $SUDO yum install -y -q git curl ca-certificates
  elif have pacman; then $SUDO pacman -Sy --noconfirm git curl ca-certificates
  elif have apk; then $SUDO apk add --no-cache git curl ca-certificates
  else die "Please install git and curl, then re-run."
  fi
}

install_docker() {
  if ! have docker; then
    warn "Docker not found — installing it (official convenience script)…"
    local installer
    installer="$(mktemp)"
    if ! curl -fsSL https://get.docker.com -o "$installer"; then
      rm -f "$installer"
      die "Could not download the Docker installer; no installation was attempted."
    fi
    if ! $SUDO sh "$installer" </dev/null; then
      rm -f "$installer"
      die "Docker installation failed. See https://docs.docker.com/engine/install/"
    fi
    rm -f "$installer"
    $SUDO systemctl enable --now docker 2>/dev/null || true
    have docker || die "Docker install failed. See https://docs.docker.com/engine/install/"
  fi
  if ! $SUDO docker info >/dev/null 2>&1; then
    die "Cannot access the Docker daemon. Start Docker and check permissions, then rerun (try: sudo docker info)."
  fi
  if $SUDO docker compose version >/dev/null 2>&1; then COMPOSE_KIND=v2
  elif have docker-compose && $SUDO docker-compose version >/dev/null 2>&1; then COMPOSE_KIND=v1
  else die "Docker Compose is missing. Install the Docker Compose plugin, then rerun."
  fi
  ok "Docker daemon and Compose $COMPOSE_KIND are available"
}

confirm_existing_container() {
  # An upgrade explicitly restarts the services: no confirmation prompt.
  [ "$UPGRADE" -eq 0 ] || return 0
  local running answer tty_input=""
  running="$($SUDO docker inspect --format '{{.State.Running}}' sushi 2>/dev/null || true)"
  [ "$running" = "true" ] || return 0
  warn "A Sushi container is already running. Rebuilding or restarting it can terminate its active SSH terminals."
  [ "$ASSUME_YES" -eq 1 ] && return 0
  [ "$REINSTALL" -eq 1 ] && return 0
  if [ -t 0 ]; then tty_input=/dev/stdin
  elif ( : </dev/tty ) 2>/dev/null; then tty_input=/dev/tty
  fi
  [ -n "$tty_input" ] || die "No terminal for confirmation. Finish important commands, then rerun with --yes to allow restart."
  printf 'Continue and potentially restart it? [y/N]: ' >&2
  IFS= read -r answer <"$tty_input" || die "Installation cancelled; the running container was not changed."
  case "$answer" in y|Y|yes|YES|Yes) ;; *) die "Installation cancelled; the running container was not changed." ;; esac
}

ensure_rustc() {
  if have rustc; then
    RUSTC_BIN="$(command -v rustc)"
    ok "Rust compiler $(rustc --version)"
    return 0
  fi
  if [ -x "$HOME/.cargo/bin/rustc" ]; then
    RUSTC_BIN="$HOME/.cargo/bin/rustc"
    ok "Rust compiler $($RUSTC_BIN --version)"
    return 0
  fi
  have curl || die "Rust is not installed and curl is unavailable to install it. Install Rust from https://rustup.rs (or install curl), then rerun."
  bold "Installing Rust (rustup, minimal profile)…"
  if ! curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path; then
    die "Rust installation failed. Install Rust from https://rustup.rs, then rerun."
  fi
  [ -x "$HOME/.cargo/bin/rustc" ] || die "Rust installation finished, but rustc was not found in ~/.cargo/bin. Check the rustup output above, or add ~/.cargo/bin to your PATH and rerun."
  RUSTC_BIN="$HOME/.cargo/bin/rustc"
  ok "Rust installed ($($RUSTC_BIN --version))"
}

ensure_node() {
  if have node; then
    local major; major="$(node -p 'process.versions.node.split(".")[0]')"
    [ "$major" -ge 22 ] && { ok "Node.js $(node -v)"; return 0; }
    warn "Node.js $(node -v) is too old for Sushi (needs Node.js 22+)."
    local tty_input="" answer=""
    if [ -t 0 ]; then tty_input=/dev/stdin
    elif ( : </dev/tty ) 2>/dev/null; then tty_input=/dev/tty
    fi
    [ -n "$tty_input" ] || die "Node.js upgrade requires confirmation. Rerun in a terminal or install Node.js 22 manually."
    printf 'Upgrade Node.js to version 22 now? [y/N]: ' >&2
    IFS= read -r answer <"$tty_input" || die "Node.js upgrade cancelled."
    case "$answer" in
      y|Y|yes|YES|Yes) ;;
      *) die "Node.js upgrade declined; Sushi was not installed." ;;
    esac
  fi
  warn "Installing Node.js 22…"
  if have apt-get; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash - && $SUDO apt-get install -y -qq nodejs
  elif have dnf; then
    $SUDO dnf module install -y nodejs:22/common 2>/dev/null || $SUDO dnf install -y nodejs npm
  elif have apk; then
    $SUDO apk add --no-cache nodejs npm
  else
    die "Install Node.js 22 from https://nodejs.org and re-run."
  fi
  have node || die "Node.js install failed."
  ok "Node.js $(node -v) installed"
}

# install.rs provisions Node.js 22 itself (in ~/.sushi-node or SUSHI_NODE_DIR),
# so shell-driven Rust steps use that runtime when it exists.
prepare_rust_node_path() {
  local bin=""
  if [ -f "$INSTALL_DIR/.sushi/node-bin" ]; then
    bin="$(tr -d '\r\n' < "$INSTALL_DIR/.sushi/node-bin")"
  fi
  if [ -z "$bin" ] || [ ! -x "$bin/npm" ]; then
    bin="${SUSHI_NODE_DIR:-$HOME/.sushi-node}/bin"
  fi
  if [ -x "$bin/npm" ]; then
    export PATH="$bin:$PATH"
    ok "Using Node.js from $bin"
  fi
}

# ------------------------------------------------------------------- source ---
ensure_source() {
  ensure_git_and_curl
  if [ -f "$INSTALL_DIR/package.json" ]; then
    ok "Using existing checkout at $INSTALL_DIR"
    if [ -d "$INSTALL_DIR/.git" ]; then
      local branch changes
      branch="$(git -C "$INSTALL_DIR" branch --show-current 2>/dev/null || true)"
      changes="$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=no 2>/dev/null || true)"
      if [ "$UPGRADE" -eq 1 ]; then
        if [ "$branch" != main ] || [ -n "$changes" ]; then
          if [ "$UPGRADE_EXPLICIT" -eq 1 ]; then
            # An explicit --upgrade must bring the checkout to the latest
            # main, so refuse to guess what to do with local changes.
            [ "$branch" = main ] || die "Checkout is on branch '$branch', not main — switch to main and rerun with --upgrade."
            die "Checkout has uncommitted changes — commit or stash them, then rerun with --upgrade."
          fi
          # Duplicate install (plain re-run): reuse the local copy as-is
          # instead of dying. The changes may be the user's own tweaks or
          # leftovers of a previous run; either way the install can proceed
          # and only the pull is skipped. Show what is dirty so it is not a
          # surprise, and point at --upgrade for the strict path.
          warn "Checkout is not a clean main branch; using the local copy without pulling. Review it before upgrading."
          [ -n "$changes" ] && printf '%s\n' "$changes" | sed 's/^/    /' >&2
          warn "To pull the latest source instead, commit or stash those changes and rerun with --upgrade."
        else
          ( cd "$INSTALL_DIR" && GIT_TERMINAL_PROMPT=0 git pull --ff-only </dev/null >/dev/null 2>&1 ) && ok "Pulled the latest Sushi" || die "Could not pull the latest Sushi — fix conflicts and rerun with --upgrade."
        fi
      elif [ "$branch" != main ] || [ -n "$changes" ]; then
        warn "Checkout is not a clean main branch; using it without pulling. Review it before upgrading."
      else
        ( cd "$INSTALL_DIR" && GIT_TERMINAL_PROMPT=0 git pull --ff-only </dev/null >/dev/null 2>&1 ) &&           ok "Updated the existing checkout" || warn "Could not git pull — continuing with the local copy"
      fi
    elif [ "$UPGRADE" -eq 1 ]; then
      warn "Installed from a tarball, so the source cannot be updated automatically — continuing with the local copy."
    fi
    return 0
  fi
  bold "Downloading Sushi into $INSTALL_DIR…"
  mkdir -p "$(dirname "$INSTALL_DIR")"
  if GIT_TERMINAL_PROMPT=0 git clone --depth 1 --branch main "$REPO_URL" "$INSTALL_DIR" </dev/null; then ok "Source downloaded"; else die "git clone failed"; fi
}

write_env() {
  cd "$INSTALL_DIR"
  [ ! -L .env ] || die "Refusing to replace a symlinked .env; use a regular file instead."
  umask 077
  if [ ! -f .env ]; then
    [ -f .env.example ] && cp .env.example .env
    {
      echo ""
      echo "# generated by install-vps.sh"
      echo "SUSHI_AUTH_SECRET=$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
      echo "PORT=$PORT"
    } >> .env
    chmod 600 .env
    ok "Wrote .env with a random SUSHI_AUTH_SECRET"
  else
    ok "Keeping your existing .env and credentials"
  fi
  # Update only PORT, leaving credentials and the data volume untouched. Remove
  # duplicate assignments so Compose uses the same port on later restarts.
  local tmp
  tmp="$(mktemp .env.port.XXXXXX)"
  if ! awk '
    !/^[[:space:]]*(export[[:space:]]+)?PORT[[:space:]]*=/ { print }
    END { print "PORT=" port }
  ' port="$PORT" .env > "$tmp"; then
    rm -f "$tmp"
    die "Could not update the port in .env."
  fi
  chmod 600 "$tmp"
  mv "$tmp" .env
}

wait_for_http() {
  local url="http://127.0.0.1:${PORT}/api/system/capabilities" waited=0 response=""
  bold "Waiting for Sushi to answer on port ${PORT} (up to ${WAIT_SECONDS}s)…"
  while [ "$waited" -lt "$WAIT_SECONDS" ]; do
    # Check identifying capability fields, not just any 200 response on the port.
    if response="$(curl -fsS -m 5 "$url" 2>/dev/null)" &&
       printf '%s' "$response" | grep -Eq '"mode"[[:space:]]*:[[:space:]]*"vps"' &&
       printf '%s' "$response" | grep -Eq '"websocketSsh"[[:space:]]*:[[:space:]]*true'; then
      ok "Sushi is answering with WebSocket SSH available"
      return 0
    fi
    sleep 3; waited=$((waited + 3))
  done
  warn "Sushi did not answer with the expected capabilities. Check the Compose logs and port ${PORT}."
  return 1
}

setup_https() {
  [ -n "$HTTPS_DOMAIN" ] || return 0
  [ -n "$PUBLIC_ADDR" ] || resolve_public_addr
  check_domain_dns "$HTTPS_DOMAIN" "$PUBLIC_ADDR"
  bold "Configuring Caddy for automatic HTTPS on $HTTPS_DOMAIN…"
  if ! have caddy && ! have apt-get; then die "Cannot configure Caddy automatically on this host. Install Caddy and configure HTTPS manually."; fi
  if ! have caddy; then
    $SUDO apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | $SUDO gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | $SUDO tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    $SUDO apt-get update -qq && $SUDO apt-get install -y -qq caddy
  fi
  local conf=/etc/caddy/Caddyfile
  if $SUDO grep -q "$HTTPS_DOMAIN" "$conf" 2>/dev/null; then warn "Caddy already has a block for $HTTPS_DOMAIN. Verify it proxies to 127.0.0.1:$PORT."; else
    printf '\n%s {\n\treverse_proxy 127.0.0.1:%s\n}\n' "$HTTPS_DOMAIN" "$PORT" | $SUDO tee -a "$conf" >/dev/null
    ok "Added reverse_proxy for $HTTPS_DOMAIN → 127.0.0.1:$PORT"
  fi
  $SUDO systemctl reload caddy 2>/dev/null || $SUDO systemctl restart caddy
  ok "Caddy reloaded. Point DNS to this server, allow inbound TCP 80 and 443, then verify the certificate."
}

install_systemd_service() {
  if ! have systemctl || ! systemctl show --property=Version >/dev/null 2>&1; then
    warn "systemd is unavailable; Docker's restart policy will start the containers when Docker starts."
    return 0
  fi
  bold "Installing a systemd service (start on boot, restart on crash)…"
  local compose_command compose_file=""
  if [ "$COMPOSE_KIND" = v2 ]; then compose_command="$(command -v docker) compose"
  else compose_command="$(command -v docker-compose)"
  fi
  [ "$MODE" = "prebuilt" ] && [ -f docker-compose.prebuilt.yml ] && compose_file="-f docker-compose.prebuilt.yml"
  $SUDO tee /etc/systemd/system/sushi.service >/dev/null <<UNIT
[Unit]
Description=Sushi (SSH/SFTP/RDP web workspace)
After=network-online.target docker.service
Requires=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=$INSTALL_DIR
ExecStart=$compose_command $compose_file up -d
ExecStop=$compose_command $compose_file down
TimeoutStartSec=0

[Install]
WantedBy=multi-user.target
UNIT
  $SUDO systemctl daemon-reload
  if $SUDO systemctl enable sushi.service >/dev/null 2>&1; then
    ok "systemd service installed (systemctl status sushi)"
  else
    warn "Could not enable sushi.service; check systemd. Docker restart policies remain configured."
  fi
}

run_compose() {
  if [ "$COMPOSE_KIND" = v2 ]; then
    if [ -n "$SUDO" ]; then $SUDO -E env PORT="$PORT" docker compose "$@" </dev/null
    else env PORT="$PORT" docker compose "$@" </dev/null
    fi
  else
    if [ -n "$SUDO" ]; then $SUDO -E env PORT="$PORT" docker-compose "$@" </dev/null
    else env PORT="$PORT" docker-compose "$@" </dev/null
    fi
  fi
}

# ----------------------------------------------------------- method switch ---
# --prebuilt needs Compose v2. With only Compose v1, ask to uninstall and
# reinstall with another method. Both answers are collected before anything is
# changed, and the old version is removed only once the new one is ready.

# What is really installed here, whatever method a rerun picked.
previous_install() {
  if collect_owned_containers && [ "${#OWNED_IDS[@]}" -gt 0 ]; then
    echo docker
  elif [ -f "$INSTALL_DIR/sushi.pid" ] || [ -f "$INSTALL_DIR/.sushi/sushi.pid" ]; then
    echo node
  fi
}

switch_from_prebuilt() {
  local tty_input="" answer="" installed=0 recommended="node"
  local v1_version="" can_build=1 build_line="2) Docker build from source (keeps guacd for RDP)"
  warn "--prebuilt needs Docker Compose v2, but only Compose v1 is available."
  # Compose before 1.27 (Ubuntu 20.04's package is 1.25) cannot read this
  # project's compose files, so it cannot build from source either.
  v1_version="$(docker-compose version --short 2>/dev/null || true)"
  if [[ "$v1_version" =~ ^1\.([0-9]+) ]] && [ "${BASH_REMATCH[1]}" -lt 27 ]; then
    can_build=0
    build_line="-) Docker build: unavailable, docker-compose $v1_version is older than 1.27"
  fi
  if [ -t 0 ]; then tty_input=/dev/stdin
  elif ( : </dev/tty ) 2>/dev/null; then tty_input=/dev/tty
  fi
  if [ -z "$tty_input" ]; then
    # Nobody to ask, so nothing is uninstalled: build from source instead.
    [ "$can_build" -eq 1 ] || die "docker-compose $v1_version is too old to build Sushi; nothing was changed. Install Docker Compose v2, or rerun with --node or --rust."
    MODE="build"
    warn "No terminal; falling back to --build (local build) instead of --prebuilt."
    return 0
  fi
  [ -f "$INSTALL_DIR/package.json" ] && [ -f "$INSTALL_DIR/.env" ] && installed=1
  if [ "$installed" -eq 1 ]; then
    INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd -P)"
    warn "Reinstalling keeps your account, saved hosts and .env. Active sessions disconnect, so run this from an independent SSH session."
    printf 'Uninstall Sushi and reinstall it with another method? [y/N]: ' >&2
    IFS= read -r answer <"$tty_input" || die "Cancelled; nothing was changed."
    case "$answer" in
      y|Y|yes|YES|Yes) ;;
      *) die "Nothing was changed. To keep using the prebuilt image, install Docker Compose v2 (the docker-compose-plugin or docker-compose-v2 package), then rerun." ;;
    esac
    SWITCHING=1
    PREVIOUS="$(previous_install)"
  fi
  # Stay close to what is there: Docker users keep Docker when the VPS can build.
  if [ "$PREVIOUS" != node ] && [ "$can_build" -eq 1 ] && spec_fits build; then recommended="build"; fi
  while :; do
    printf 'Install method [%s] — enter a number or name:\n  %s\n  3) Node.js install (no Docker; no start on boot, RDP desktops need guacd)\n  4) Rust installer (same as 3, run by install.rs)\nSelection: ' "$recommended" "$build_line" >&2
    IFS= read -r answer <"$tty_input" || die "Method selection cancelled; nothing was changed."
    answer="$(printf '%s' "${answer:-$recommended}" | tr '[:upper:]' '[:lower:]')"
    case "$answer" in
      2|b|build)
        if [ "$can_build" -eq 0 ]; then warn "docker-compose $v1_version cannot build Sushi; choose 3 (node) or 4 (rust)."; continue; fi
        MODE="build" ;;
      3|n|node|nodejs) MODE="node" ;;
      4|r|rust|rs|cargo) MODE="rust" ;;
      *) warn "Choose 2 (build), 3 (node), or 4 (rust)."; continue ;;
    esac
    break
  done
  spec_warn "$MODE"
}

# Stopping Sushi also closes a terminal that was opened through Sushi. Before
# anything is stopped, ignore the hangup and log, so the installer finishes.
HANGUP_SAFE=0
survive_hangup() {
  [ "$HANGUP_SAFE" -eq 0 ] || return 0
  HANGUP_SAFE=1
  local log="$INSTALL_DIR/.sushi/installer.log"
  mkdir -p "$INSTALL_DIR/.sushi" 2>/dev/null && : 2>/dev/null >>"$log" || return 0
  ok "Continuing even if this terminal closes; output is also saved to $log"
  trap '' HUP
  exec > >(tee -a "$log") 2>&1
  LOG_TEE=$!
  # Let tee print everything before the shell prompt returns (at most 5s).
  trap 'exec >&- 2>&-; for _ in {1..50}; do kill -0 "$LOG_TEE" 2>/dev/null || break; sleep 0.1; done' EXIT
}

# Frees the port and container names. Named volumes, so the account, are kept.
remove_docker_install() {
  collect_owned_containers || die "$OWNED_ERROR; no containers were removed."
  survive_hangup
  disable_installer_unit
  [ "${#OWNED_IDS[@]}" -gt 0 ] || return 0
  $SUDO docker rm -f "${OWNED_IDS[@]}" >/dev/null || die "Could not remove all Sushi containers."
  ok "Uninstalled the Docker version (the sushi-data volume is kept)"
}

process_tree() {
  local child
  printf '%s\n' "$1"
  for child in $(pgrep -P "$1" 2>/dev/null || true); do process_tree "$child"; done
}

# Stops this installation's Node.js server, including the children npm started.
stop_recorded_sushi() {
  local pid_file pid pids
  for pid_file in "$INSTALL_DIR/sushi.pid" "$INSTALL_DIR/.sushi/sushi.pid"; do
    [ -f "$pid_file" ] || continue
    pid="$(cat "$pid_file")"
    [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null || continue
    # A stale PID file can name an unrelated process: check where it runs.
    if [ "$(readlink "/proc/$pid/cwd" 2>/dev/null || true)" != "$INSTALL_DIR" ]; then
      warn "Process $pid from $pid_file is not running in $INSTALL_DIR; leaving it alone."
      continue
    fi
    survive_hangup
    warn "Stopping the previous Sushi process (pid $pid)…"
    pids="$(process_tree "$pid")"
    kill $pids 2>/dev/null || true
    for _ in 1 2 3 4 5; do
      kill -0 $pids 2>/dev/null || break
      sleep 1
    done
    kill -9 $pids 2>/dev/null || true
  done
}

# Where the Node.js and Rust installs keep the account and vault.
host_data_dir() {
  local dir=""
  [ "$MODE" = rust ] || dir="$(env_value DATA_DIR)"
  dir="${dir:-data}"
  case "$dir" in /*) ;; *) dir="$INSTALL_DIR/${dir#./}" ;; esac
  printf '%s' "$dir"
}

# Host path of this installation's Docker data, or nothing when there is none.
data_volume_dir() {
  local dir="" project
  have docker || return 0
  # Ask the container first: its project name can differ from the directory's.
  if collect_owned_containers && [ -n "$OWNED_APP" ]; then
    dir="$($SUDO docker inspect --format '{{ range .Mounts }}{{ if eq .Destination "/app/data" }}{{ .Source }}{{ end }}{{ end }}' "$OWNED_APP" 2>/dev/null || true)"
  fi
  if [ -z "$dir" ]; then
    project="$(env_value COMPOSE_PROJECT_NAME)"
    [ -n "$project" ] || project="$(basename "$INSTALL_DIR" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')"
    dir="$($SUDO docker volume inspect --format '{{.Mountpoint}}' "${project}_sushi-data" 2>/dev/null || true)"
  fi
  printf '%s' "$dir"
}

# copy_account FROM TO OWNER LIVE — copy the account and vault when the data
# location changes. LIVE=1 means FROM belongs to the running version, so it
# wins (after a backup); otherwise an account already in TO is kept.
copy_account() {
  local from="$1" to="$2" owner="$3" live="$4" backup
  [ -n "$from" ] && [ -n "$to" ] && $SUDO test -f "$from/auth.json" || return 0
  if [ "$live" -eq 0 ] && $SUDO test -f "$to/auth.json"; then return 0; fi
  if $SUDO test -f "$to/auth.json" || $SUDO test -f "$to/vault.enc.json"; then
    # .sushi/ is excluded from Docker builds, so the copy never enters an image.
    backup="$INSTALL_DIR/.sushi/data-backup-$(date +%Y%m%d%H%M%S)"
    # chmod comes last: cp -a gives the folder the source's owner and mode.
    mkdir -p "$backup" && $SUDO cp -a "$to/." "$backup/" && $SUDO chown -R "$(id -u):$(id -g)" "$backup" && chmod 700 "$backup" ||
      die "Could not back up $to; nothing in it was replaced."
    warn "Backed up the older data in $to to $backup"
  fi
  $SUDO mkdir -p "$to"
  # An old vault must not end up beside the copied account.
  $SUDO rm -f "$to/auth.json" "$to/vault.enc.json"
  $SUDO cp -a "$from/." "$to/" && $SUDO chown -R "$owner" "$to" || die "Could not copy your account from $from to $to. The original is untouched."
  # Neither version is running now, so any lock is stale and would block saving.
  $SUDO rm -f "$to/auth.json.lock" "$to/vault.enc.json.lock"
  ok "Copied your account and vault to $to"
}

port_in_use() { (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; }

# Docker → Node.js/Rust: uninstall the containers, then bring the account along.
replace_with_host_install() {
  local live=0 volume=""
  [ "$PREVIOUS" = node ] || volume="$(data_volume_dir)" # while the container exists
  if [ "$PREVIOUS" = docker ]; then
    live=1
    remove_docker_install
  elif [ -f /etc/systemd/system/sushi.service ]; then
    disable_installer_unit # or a reboot would bring the Docker version back
  fi
  [ -z "$volume" ] || copy_account "$volume" "$(host_data_dir)" "$(id -u):$(id -g)" "$live"
  ! port_in_use || die "Port $PORT is still in use by another process. Stop it, then rerun the installer."
}

# Compose v1 crashes (KeyError: 'ContainerConfig') when it recreates a container
# on current Docker Engine, so build first, remove the old containers, then start.
replace_with_compose_v1() {
  local volume="" owner="" live=0
  run_compose build || die "docker compose failed; the running version was not changed."
  if [ "$PREVIOUS" = node ]; then
    live=1
    stop_recorded_sushi
    remove_node_artifacts
  fi
  survive_hangup
  run_compose rm -sf || die "docker compose failed"
  if [ "$SWITCHING" -eq 1 ] && [ "$PREVIOUS" != docker ]; then
    run_compose up --no-start || die "docker compose failed"
    volume="$(data_volume_dir)"
    if [ -n "$volume" ]; then
      owner="$($SUDO stat -c '%u:%g' "$volume")" # the image's own user
      copy_account "$(host_data_dir)" "$volume" "$owner" "$live"
    fi
  fi
  run_compose up -d || die "docker compose failed"
}

# Node.js and Rust: swap out the old install when switching, then start.
start_host_sushi() {
  [ "$SWITCHING" -eq 0 ] || replace_with_host_install
  write_env
  bold "Starting Sushi on port $PORT…"
  # install.rs always uses <dir>/data; match it so later upgrades find the account.
  [ "$MODE" != rust ] || { export DATA_DIR="$INSTALL_DIR/data"; prepare_rust_node_path; }
  PORT="$PORT" HOST=0.0.0.0 NEXT_TELEMETRY_DISABLED=1 nohup npm start > sushi.log 2>&1 &
  echo $! > sushi.pid
  wait_for_http || die "Sushi did not become healthy. Check $INSTALL_DIR/sushi.log."
  write_install_marker
  setup_https
}

write_install_marker() {
  [ ! -L "$INSTALL_DIR/.sushi" ] && mkdir -p "$INSTALL_DIR/.sushi" &&
    printf '%s\n' "$MODE" > "$INSTALL_DIR/.sushi/install-method" ||
    warn "Could not record the install method in $INSTALL_DIR/.sushi."
}

# ------------------------------------------------------------------- install ---
case "$MODE" in
  build|prebuilt)
    ensure_git_and_curl
    install_docker
    # May change MODE to node or rust, which the dispatch below then follows.
    [ "$MODE" != prebuilt ] || [ "$COMPOSE_KIND" != v1 ] || switch_from_prebuilt
    ;;
esac

case "$MODE" in
  build|prebuilt)
    confirm_existing_container
    ensure_source
    write_env
    if [ "$MODE" = "prebuilt" ]; then
      if [ "$UPGRADE" -eq 1 ]; then
        bold "Pulling the latest Sushi image and upgrading Sushi + guacd…"
      else
        bold "Pulling the prebuilt image and starting Sushi + guacd…"
      fi
      if [ -f docker-compose.prebuilt.yml ]; then
        if [ "$UPGRADE" -eq 1 ]; then
          # pull first: a plain "up -d" reuses a locally cached image.
          run_compose -f docker-compose.prebuilt.yml pull ||             die "Could not pull the published image — check your internet connection and rerun."
        fi
        if [ "$REINSTALL" -eq 1 ] || [ "$UPGRADE" -eq 1 ]; then
          run_compose -f docker-compose.prebuilt.yml up -d --force-recreate || die "docker compose failed"
        else
          run_compose -f docker-compose.prebuilt.yml up -d || die "docker compose failed"
        fi
      else
        warn "docker-compose.prebuilt.yml missing — falling back to a local build"
        if [ "$REINSTALL" -eq 1 ] || [ "$UPGRADE" -eq 1 ]; then
          run_compose up -d --build --force-recreate || die "docker compose failed"
        else
          run_compose up -d --build || die "docker compose failed"
        fi
      fi
    else
      if [ "$UPGRADE" -eq 1 ]; then
        bold "Building and upgrading Sushi + Apache Guacamole…"
      else
        bold "Building and starting Sushi + Apache Guacamole (first build takes a few minutes)…"
      fi
      if [ "$COMPOSE_KIND" = v1 ] && { [ "$REINSTALL" -eq 1 ] || [ "$UPGRADE" -eq 1 ]; }; then
        replace_with_compose_v1
      elif [ "$REINSTALL" -eq 1 ] || [ "$UPGRADE" -eq 1 ]; then
        run_compose up -d --build --force-recreate || die "docker compose failed"
      else
        run_compose up -d --build || die "docker compose failed"
      fi
    fi
    wait_for_http || die "Sushi did not become healthy. Check the Docker Compose logs before retrying."
    write_install_marker
    install_systemd_service
    setup_https
    ;;

  rust)
    ensure_git_and_curl
    ensure_rustc
    rust_tmp="$(mktemp -d)" || die "Could not create a temporary directory for the Rust installer."
    rust_source=""
    rust_script_path="${BASH_SOURCE[0]:-}"
    if [ -n "$rust_script_path" ] && [ -f "$rust_script_path" ]; then
      rust_candidate="$(cd "$(dirname "$rust_script_path")" && pwd)/../install.rs"
      [ -f "$rust_candidate" ] && rust_source="$rust_candidate"
    fi
    if [ -z "$rust_source" ] && [ -f "$INSTALL_DIR/install.rs" ]; then
      rust_source="$INSTALL_DIR/install.rs"
    fi
    if [ -z "$rust_source" ]; then
      rust_source="$rust_tmp/install.rs"
      if ! curl -fsSL "$RAW_URL/install.rs" -o "$rust_source"; then
        rm -rf "$rust_tmp"
        die "Could not download install.rs from $RAW_URL/install.rs — check your internet connection, or run from a Sushi checkout."
      fi
    fi
    bold "Compiling the Rust installer (install.rs)…"
    if ! "$RUSTC_BIN" --edition=2021 -O "$rust_source" -o "$rust_tmp/sushi-installer"; then
      rm -rf "$rust_tmp"
      die "Could not compile install.rs with rustc. Check that \`rustc --version\` works, then rerun."
    fi
    ok "Rust installer compiled"
    if [ "$SWITCHING" -eq 0 ]; then
      [ -z "$HTTPS_DOMAIN" ] || warn "HTTPS/Caddy setup is not handled by the Rust installer; put HTTPS in front of Sushi manually (or rerun with --node --https)."
      rust_args=(--dir "$INSTALL_DIR" --port "$PORT" --timeout "$WAIT_SECONDS")
      [ "$UPGRADE" -eq 1 ] && rust_args+=(--upgrade)
      [ "$REINSTALL" -eq 1 ] && rust_args+=(--reinstall)
      bold "Running the Rust installer — it downloads, builds and starts Sushi…"
      rust_status=0
      "$rust_tmp/sushi-installer" "${rust_args[@]}" || rust_status=$?
      rm -rf "$rust_tmp"
      exit "$rust_status"
    fi
    # Switching: install.rs only builds (--no-start), so the old version is
    # removed after the build succeeds. It gets no --upgrade: a modified
    # checkout must not stop the reinstall. Node.js 22 is provisioned by
    # install.rs itself, so no preinstalled Node.js is needed here either.
    ensure_source
    [ "$PREVIOUS" != node ] || stop_recorded_sushi
    remove_node_artifacts # stale dependencies would make install.rs skip npm ci
    rust_status=0
    "$rust_tmp/sushi-installer" --dir "$INSTALL_DIR" --port "$PORT" --no-start || rust_status=$?
    rm -rf "$rust_tmp"
    [ "$rust_status" -eq 0 ] || die "The Rust installer could not build Sushi, so nothing was uninstalled."
    start_host_sushi
    ;;

  node)
    if [ "$SWITCHING" -eq 1 ]; then
      # A Docker install keeps running until the new build is ready.
      [ "$PREVIOUS" != node ] || stop_recorded_sushi
    elif [ "$REINSTALL" -eq 1 ]; then
      # Do not kill a PID from a stale file: it may belong to another process.
      # A managed or manually started server must be stopped by its operator.
      for pid_file in "$INSTALL_DIR/sushi.pid" "$INSTALL_DIR/.sushi/sushi.pid"; do
        if [ -f "$pid_file" ]; then
          old_pid="$(cat "$pid_file")"
          if [[ "$old_pid" =~ ^[0-9]+$ ]] && kill -0 "$old_pid" 2>/dev/null; then
            die "A process recorded in $pid_file is still running. Stop the existing Node.js Sushi service using its service manager, then rerun."
          fi
        fi
      done
      warn "Ensure any manually managed Sushi service is stopped before reinstalling Node.js."
    elif [ "$UPGRADE" -eq 1 ]; then
      # An upgrade explicitly replaces the running server.
      stop_recorded_sushi
      warn "If you manage Sushi with a custom service manager, restart it after the build."
    fi
    ensure_node
    if [ "$REINSTALL" -eq 1 ] && [ "$SWITCHING" -eq 0 ]; then
      # Do not mistake another listener for the newly started server during health checks.
      node -e 'const s=require("net").createServer(); s.once("error",()=>process.exit(1)); s.listen(Number(process.argv[1]),"0.0.0.0",()=>s.close());' "$PORT" || die "Port $PORT is already in use. Stop the existing service or choose a free port."
    fi
    ensure_source
    cd "$INSTALL_DIR"
    if [ "$REINSTALL" -eq 1 ] || [ "$UPGRADE" -eq 1 ] || [ ! -d node_modules ]; then
      bold "Installing dependencies…"; npm ci --no-audit --no-fund || npm install --no-audit --no-fund || die "Dependency installation failed"
    fi
    bold "Building…"
    NEXT_TELEMETRY_DISABLED=1 npm run build || die "Build failed"
    start_host_sushi
    ;;
esac

# ------------------------------------------------------------------- summary ---
# curl may only have been installed during the build; try the public lookup again.
[ -n "$PUBLIC_ADDR" ] || resolve_public_addr
open_firewall_port "$PORT"
if [ -n "$HTTPS_DOMAIN" ]; then
  open_firewall_port 80
  open_firewall_port 443
fi
SHOWN_HOST="localhost"
# The IP link is always the direct way in; HTTPS (when configured) is on top.
# A private address is not reachable from outside, so it is not offered as a URL.
if [ -n "$PUBLIC_ADDR" ] && [ "$PUBLIC_ADDR_PRIVATE" -eq 0 ]; then
  IP_URL="http://${PUBLIC_ADDR}:${PORT}"
else
  IP_URL="http://<your-vps-ip>:${PORT}"
fi

echo
if [ -n "$HTTPS_DOMAIN" ]; then
  printf '\033[1;32m  Sushi is up!  https://%s\033[0m\n' "$HTTPS_DOMAIN"
  echo "  VPS IP link:  ${IP_URL}  (direct, plain HTTP)"
else
  printf '\033[1;32m  Sushi is up!  %s\033[0m\n' "$IP_URL"
fi
check_public_access
echo "  Local check:  http://${SHOWN_HOST}:${PORT}"
echo "  Directory:    $INSTALL_DIR"
echo "  Data:         Docker Compose volume 'sushi-data' (project-prefixed; or $INSTALL_DIR/data in Node mode) — back it up: auth.json + vault.enc.json"
echo
if [ "$MODE" = "node" ] || [ "$MODE" = "rust" ]; then
  echo "  Stop:   kill \$(cat $INSTALL_DIR/sushi.pid)"
  echo "  Logs:   tail -f $INSTALL_DIR/sushi.log"
else
  COMPOSE_FILE=""
  [ "$MODE" = "prebuilt" ] && [ -f "$INSTALL_DIR/docker-compose.prebuilt.yml" ] && COMPOSE_FILE="-f docker-compose.prebuilt.yml "
  COMPOSE_DISPLAY="docker compose"
  [ "$COMPOSE_KIND" = v1 ] && COMPOSE_DISPLAY="docker-compose"
  echo "  Stop:   cd $INSTALL_DIR && ${COMPOSE_DISPLAY} ${COMPOSE_FILE}down"
  echo "  Logs:   cd $INSTALL_DIR && ${COMPOSE_DISPLAY} ${COMPOSE_FILE}logs -f sushi"
fi
echo
if [ -z "$HTTPS_DOMAIN" ]; then
  if [ "$PUBLIC_ADDR_PRIVATE" -eq 1 ]; then
    echo "  Note: this host's own address is http://${PUBLIC_ADDR}:${PORT} (private, it is behind NAT);"
    echo "        open your provider's public IP instead, or set SUSHI_PUBLIC_IP=<ip> and rerun."
  fi
  printf '\033[33m  Next: open the link above and create the admin account immediately, then put HTTPS\n'
  printf '  in front of it (re-run with --https your.domain) before exposing it publicly.\033[0m\n'
fi
printf '\033[2m  Sushi is AI-assisted software provided "AS IS", without warranty. See DISCLAIMER.md.\033[0m\n'
