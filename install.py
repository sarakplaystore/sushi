#!/usr/bin/env python3
"""
Sushi — one-click installer (Python 3.9+, no third-party packages).

    python3 install.py                  # install + build + start in the background
    python3 install.py --foreground     # install + build + run in this terminal
    python3 install.py --prebuilt       # pull the published image (fastest; Docker)
    python3 install.py --docker         # use Docker Compose and build from source
    python3 install.py --node           # force the Node.js install
    python3 install.py --rust           # Rust installer: compile install.rs, then install + build
    python3 install.py --port 8080      # pick a port without prompting
    python3 install.py --dir ~/sushi    # pick an install directory
    python3 install.py --no-start       # install + build only
    python3 install.py --upgrade        # upgrade an existing installation in place (no prompts)

Without --port or a PORT environment variable, the installer asks for the web UI
port before doing anything else. Likewise, without --docker / --prebuilt / --node
it asks how to install (option 4 compiles and runs the std-only Rust installer
in install.rs, which installs Node.js 22 itself if needed and then does the same
source install) — pressing Enter accepts a recommendation that is checked
against this VPS's specs (RAM, CPUs, free disk, Docker): the pull-and-run
prebuilt image when Docker works and the machine has the headroom for it, the
lighter Node.js install otherwise (the Docker build from source is the heaviest
option and is never auto-picked). Both prompts read stdin when it is a terminal
and fall back to the controlling terminal (/dev/tty) when the installer is piped
or run over SSH — so `curl ... | bash` and remote sessions both work. In a fully
unattended run (no terminal), the installer uses the default port and the same
spec-checked method and prints a note explaining that the flags override both.

What it does, in order:
  1. Asks you for the web UI port (unless --port / PORT is given) and for the
     install method (unless --docker / --prebuilt / --node is given), then checks
     that Node.js >= 22 (or Docker) exists. If Node.js is outdated, it asks
     before running the platform package-manager upgrade.
  2. Downloads the latest Sushi source (git clone, falling back to a GitHub
     tarball when git is unavailable).
  3. `npm ci` + `npm run build` with output-streaming, then starts the server.
  4. Waits until /api/system/capabilities answers, then prints the URL — the
     server's public IPv4 link when it can detect it (or SUSHI_PUBLIC_IP is
     set), with localhost shown as the local check.

Nothing here needs root: it installs into a directory you own (`./sushi` by
default) and never touches `data/` once it exists, so re-running the installer
upgrades the code without deleting your account or encrypted vault.

Sushi is AI-assisted software provided "AS IS", without warranty — see
DISCLAIMER.md and PRIVACY.md in the repository before exposing it to the internet.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

REPO = "sarakplaystore/sushi"
MIN_NODE_MAJOR = 22
HEALTH_PATH = "/api/system/capabilities"
DEFAULT_PORT = 3000


# --------------------------------------------------------------------------- #
# tiny terminal helpers (no dependencies, colour only when attached to a TTY)
# --------------------------------------------------------------------------- #
class Style:
    _on = sys.stdout.isatty() and os.environ.get("NO_COLOR") is None

    @classmethod
    def _wrap(cls, code: str, text: str) -> str:
        return f"\033[{code}m{text}\033[0m" if cls._on else text

    @classmethod
    def bold(cls, text: str) -> str:
        return cls._wrap("1", text)

    @classmethod
    def green(cls, text: str) -> str:
        return cls._wrap("32", text)

    @classmethod
    def yellow(cls, text: str) -> str:
        return cls._wrap("33", text)

    @classmethod
    def red(cls, text: str) -> str:
        return cls._wrap("31", text)

    @classmethod
    def dim(cls, text: str) -> str:
        return cls._wrap("2", text)


def step(message: str) -> None:
    print(f"{Style.bold('==>')} {message}", flush=True)


def ok(message: str) -> None:
    print(f"  {Style.green('✔')} {message}", flush=True)


def warn(message: str) -> None:
    print(f"  {Style.yellow('!')} {message}", flush=True)


def fail(message: str, hint: str | None = None) -> "NoReturn":  # type: ignore[name-defined]
    print(f"\n{Style.red('✘')} {message}", file=sys.stderr)
    if hint:
        print(f"  {hint}", file=sys.stderr)
    raise SystemExit(1)


# --------------------------------------------------------------------------- #
# environment checks
# --------------------------------------------------------------------------- #
def run(cmd: list[str], cwd: str | None = None, env: dict[str, str] | None = None) -> int:
    """Run a command, streaming output, and return its exit code."""
    completed = subprocess.run(cmd, cwd=cwd, env=env)
    return completed.returncode


def which(name: str) -> str | None:
    return shutil.which(name)


def node_version(binary: str = "node") -> tuple[int, int, int] | None:
    if not which(binary):
        return None
    try:
        out = subprocess.run(
            [binary, "--version"], capture_output=True, text=True, timeout=20
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    out = out.lstrip("v")
    parts = out.split(".")
    if not parts or not parts[0].isdigit():
        return None
    nums = [int(p) for p in parts[:3] if p.isdigit()]
    while len(nums) < 3:
        nums.append(0)
    return nums[0], nums[1], nums[2]


NODE_HINT = {
    "linux": "Install Node.js 22 with:  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs",
    "darwin": "Install Node.js 22 with:  brew install node@22   (or download from https://nodejs.org)",
}


def _node_upgrade_command() -> list[str] | None:
    """Return a platform-appropriate command to install the supported Node 22 runtime."""
    system = platform.system().lower()
    if system == "darwin" and which("brew"):
        return ["bash", "-c", "brew upgrade node@22 || brew install node@22"]
    if system != "linux":
        return None

    is_root = hasattr(os, "geteuid") and os.geteuid() == 0
    sudo_binary = which("sudo")
    if not is_root and not sudo_binary:
        return None
    sudo = [] if is_root else [sudo_binary]

    if which("apt-get") and which("curl"):
        setup = "curl -fsSL https://deb.nodesource.com/setup_22.x | " + " ".join(sudo + ["bash", "-"])
        install = " ".join(sudo + ["apt-get", "install", "-y", "nodejs"])
        return ["bash", "-c", f"{setup} && {install}"]
    if which("dnf"):
        module_install = " ".join(sudo + ["dnf", "module", "install", "-y", "nodejs:22/common"])
        package_install = " ".join(sudo + ["dnf", "install", "-y", "nodejs", "npm"])
        return ["bash", "-c", f"{module_install} || {package_install}"]
    return None


def require_node(source=None) -> None:
    version = node_version()
    if version is None:
        fail(
            "Node.js is not installed (Sushi needs Node.js 22).",
            NODE_HINT.get(platform.system().lower(), "Download it from https://nodejs.org"),
        )
    if version[0] < MIN_NODE_MAJOR:
        current = ".".join(map(str, version))
        command = _node_upgrade_command()
        if command is None:
            fail(
                f"Node.js {current} is too old — Sushi needs Node.js {MIN_NODE_MAJOR}+.",
                NODE_HINT.get(platform.system().lower(), "Download a newer version from https://nodejs.org"),
            )
        tty = ConsoleInput(source)
        if not tty.available():
            fail(
                f"Node.js {current} is too old — Sushi needs Node.js {MIN_NODE_MAJOR}+.",
                "Rerun in an interactive terminal to approve the Node.js 22 upgrade, or install Node.js 22 manually.",
            )
        try:
            print(f"Node.js {current} is outdated. Upgrade to Node.js 22 now? [y/N]: ", file=sys.stderr, flush=True)
            try:
                answer = tty.readline()
            except OSError:
                answer = None
            if (answer or "").strip().lower() not in ("y", "yes"):
                fail("Node.js upgrade declined; Sushi was not installed.")
        finally:
            tty.close()
        step("Upgrading Node.js to version 22…")
        if run(command) != 0:
            fail("Node.js upgrade failed.", "Install Node.js 22 manually and rerun the installer.")
        version = node_version()
        if version is None or version[0] < MIN_NODE_MAJOR:
            fail("Node.js upgrade completed, but the active node command is still too old.", "Check your PATH and install Node.js 22.")
        ok(f"Node.js upgraded to {version[0]}.{version[1]}.{version[2]}")
        return
    ok(f"Node.js {version[0]}.{version[1]}.{version[2]}")


def _quiet_run(cmd: list[str]) -> int:
    """Run a command quietly and return its exit code."""
    try:
        result = subprocess.run(cmd, capture_output=True, timeout=30)
        return result.returncode
    except (OSError, subprocess.SubprocessError):
        return 1


def docker_available() -> bool:
    """True when Docker can actually be used in this shell (no sudo needed)."""
    if which("docker") is None:
        return False
    if _quiet_run(["docker", "compose", "version"]) != 0:
        return False
    if _quiet_run(["docker", "info"]) != 0:
        return False
    return True


# --------------------------------------------------------------------------- #
# VPS spec detection — the default install method must fit this machine
# --------------------------------------------------------------------------- #
# Minimum specs each method needs to run comfortably: (RAM MB, free disk GB,
# CPUs). When the default is accepted — Enter at the method prompt, or no
# terminal at all — the installer checks this VPS against the table and falls
# back to the lightest method that fits, so a small machine never auto-selects
# something heavier than it can run. "build" (`docker compose build` running
# `next build` inside the container) is the heaviest option and is never
# auto-picked; only --docker or choosing 2 selects it. SUSHI_ASSUME_RAM_MB /
# SUSHI_ASSUME_DISK_GB / SUSHI_ASSUME_CPUS override the detection for tests and
# unusual hosts.
METHOD_SPECS = {
    # method: (min RAM MB, min free disk GB, min CPUs)
    "build": (3072, 10, 2),
    "prebuilt": (1536, 5, 1),
    "node": (768, 3, 1),
    # The Rust installer itself is tiny to compile, but provisioning rustup
    # (when rustc is missing) leaves a toolchain behind, so allow for that.
    "rust": (768, 5, 1),
}


def _assumed_spec(name: str) -> int | None:
    """SUSHI_ASSUME_* override for one spec reading (tests / unusual hosts)."""
    raw = (os.environ.get(name) or "").strip()
    return int(raw) if raw.isdigit() else None


def read_ram_mb() -> int | None:
    """Total RAM in MB from /proc/meminfo; None when it cannot be read."""
    override = _assumed_spec("SUSHI_ASSUME_RAM_MB")
    if override is not None:
        return override
    try:
        with open("/proc/meminfo", encoding="ascii") as handle:
            for line in handle:
                if line.startswith("MemTotal:"):
                    return int(line.split()[1]) // 1024
    except (OSError, ValueError, IndexError):
        pass
    return None


def read_free_disk_gb(path: str | None = None) -> int | None:
    """Free GB on the filesystem that will hold `path`.

    Probes the nearest existing ancestor, so an install directory that does not
    exist yet still reports the right filesystem. None when unreadable.
    """
    override = _assumed_spec("SUSHI_ASSUME_DISK_GB")
    if override is not None:
        return override
    probe = os.path.abspath(os.path.expanduser(path or os.curdir))
    while not os.path.exists(probe):
        parent = os.path.dirname(probe)
        if parent == probe:
            break
        probe = parent
    try:
        return shutil.disk_usage(probe).free // (1024 ** 3)
    except OSError:
        return None


def read_cpu_count() -> int | None:
    """Logical CPU count; None when the platform does not report one."""
    override = _assumed_spec("SUSHI_ASSUME_CPUS")
    if override is not None:
        return override
    try:
        return os.cpu_count()
    except NotImplementedError:
        return None


def vps_specs(path: str | None = None) -> dict:
    """Detected VPS specs: total RAM (MB), free install disk (GB), CPUs.

    A reading that fails stays None and never blocks a method (see
    spec_shortfalls): unknown is not the same as too small.
    """
    return {
        "ram_mb": read_ram_mb(),
        "disk_gb": read_free_disk_gb(path),
        "cpus": read_cpu_count(),
    }


def specs_summary(specs: dict) -> str:
    """Human-readable detected specs, skipping readings that failed."""
    parts = []
    ram = specs.get("ram_mb")
    if ram is not None:
        parts.append(f"{ram / 1024:.1f} GB RAM" if ram >= 1024 else f"{ram} MB RAM")
    cpus = specs.get("cpus")
    if cpus is not None:
        parts.append(f"{cpus} CPU" if cpus == 1 else f"{cpus} CPUs")
    disk = specs.get("disk_gb")
    if disk is not None:
        parts.append(f"{disk} GB free disk")
    return " · ".join(parts) if parts else "specs unknown"


def spec_shortfalls(method: str, specs: dict) -> list[str]:
    """Spec readings below the method's minimums (empty when it fits)."""
    min_ram, min_disk, min_cpus = METHOD_SPECS[method]
    short = []
    ram = specs.get("ram_mb")
    if ram is not None and ram < min_ram:
        short.append(f"RAM {ram} MB < {min_ram} MB")
    disk = specs.get("disk_gb")
    if disk is not None and disk < min_disk:
        short.append(f"free disk {disk} GB < {min_disk} GB")
    cpus = specs.get("cpus")
    if cpus is not None and cpus < min_cpus:
        short.append(f"{cpus} CPU < {min_cpus} CPU")
    return short


def method_needs(method: str) -> str:
    """The method's minimum specs as a short human-readable string."""
    min_ram, min_disk, min_cpus = METHOD_SPECS[method]
    needs = f"≥{min_ram} MB RAM · ≥{min_disk} GB free disk"
    if min_cpus > 1:
        needs += f" · ≥{min_cpus} CPUs"
    return needs


def method_fits(method: str, specs: dict) -> bool:
    """True when this VPS meets the method's minimum specs."""
    return not spec_shortfalls(method, specs)


def recommend_note(method: str, specs: dict) -> str:
    """One line explaining the spec-checked default, printed after Enter."""
    summary = specs_summary(specs)
    if method == "prebuilt":
        return f"VPS check ({summary}): the Docker prebuilt image fits this VPS."
    short = spec_shortfalls("prebuilt", specs)
    if short:
        note = (
            f"VPS check ({summary}): below the Docker minimums "
            f"({', '.join(short)}); using the lighter Node.js install."
        )
    else:
        note = f"VPS check ({summary}): Docker is unavailable; using the Node.js install."
    node_short = spec_shortfalls("node", specs)
    if node_short:
        note += (
            f" Heads-up: Node.js itself is below its minimums "
            f"({', '.join(node_short)}) — the install may struggle."
        )
    return note


def warn_if_over_specs(method: str, specs: dict) -> None:
    """Warn when an explicitly chosen method exceeds what this VPS can run."""
    short = spec_shortfalls(method, specs)
    if not short:
        return
    warn(
        f"{method}: {', '.join(short)} on this VPS (needs {method_needs(method)}) "
        "— it may fail; press Enter at the prompt to auto-pick a method that fits."
    )


def recommended_method(path: str | None = None) -> str:
    """The easiest method this VPS can run within its specs.

    The prebuilt image is fastest when Docker works *and* the machine has the
    RAM/disk/CPU headroom for it; otherwise the lightest Node.js install. The
    Docker build from source is the heaviest option and is never auto-picked —
    pass --docker (or choose 2) to force it.
    """
    if docker_available() and method_fits("prebuilt", vps_specs(path)):
        return "prebuilt"
    return "node"


def require_docker() -> None:
    if which("docker") is None:
        fail(
            "Docker is not installed.",
            "Install it from https://docs.docker.com/engine/install/ (or run this script without --docker to use Node.js).",
        )
    if run(["docker", "compose", "version"]) != 0:
        fail("Docker Compose v2 is missing.", "Update Docker Desktop / the docker-compose-plugin.")
    if run(["docker", "info"]) != 0:
        fail(
            "The Docker daemon is not running (or you lack permission to use it).",
            "Start Docker Desktop / run `sudo systemctl start docker`, or use the Node.js install instead.",
        )
    ok("Docker + Compose")


# --------------------------------------------------------------------------- #
# source download
# --------------------------------------------------------------------------- #
def download_source(target: str, branch: str, ref: str | None, upgrade: bool = False) -> None:
    """Clone (preferred) or download a tarball of the repository into `target`.

    When `upgrade` is set and the checkout already exists, fast-forward it to
    the latest `branch` instead of reusing it as-is.
    """
    if os.path.isdir(os.path.join(target, ".git")) or os.path.isfile(
        os.path.join(target, "install.py")
    ):
        ok(f"Reusing the existing checkout at {target}")
        if upgrade:
            git = which("git")
            if git is None:
                warn("git is not installed; cannot update the source — continuing with the local copy")
            elif not os.path.isdir(os.path.join(target, ".git")):
                warn(
                    "Installed from a tarball, so the source cannot be updated automatically — "
                    "continuing with the local copy"
                )
            else:
                current = (
                    subprocess.run(
                        [git, "-C", target, "branch", "--show-current"],
                        capture_output=True,
                        text=True,
                    ).stdout.strip()
                )
                changes = subprocess.run(
                    [git, "-C", target, "status", "--porcelain", "--untracked-files=no"],
                    capture_output=True,
                    text=True,
                ).stdout
                if current != branch or changes:
                    # Do not kill an upgrade over local changes (they may be the
                    # user's own edits or leftovers from an earlier run): reuse
                    # the checkout as-is and only skip the pull.
                    warn(
                        f"Checkout is not a clean {branch} branch; "
                        "using the local copy without pulling. Review it before upgrading."
                    )
                    for line in changes.splitlines()[:10]:
                        print(f"    {line}", file=sys.stderr)
                    return
                step(f"Pulling the latest Sushi ({branch})…")
                if subprocess.run([git, "-C", target, "pull", "--ff-only"], cwd=target).returncode != 0:
                    warn("Could not git pull — continuing with the local copy")
                    return
                ok("Pulled the latest Sushi")
        return

    os.makedirs(target, exist_ok=True)
    git = which("git")
    if git:
        step(f"Downloading Sushi ({branch}) with git…")
        url = f"https://github.com/{REPO}.git"
        shallow = ["clone", "--depth", "1", "--branch", ref or branch, url, target]
        if run([git, *shallow]) == 0:
            ok("Source downloaded")
            return
        warn("git clone failed — falling back to a GitHub tarball")

    archive_ref = ref or branch
    step(f"Downloading Sushi ({archive_ref}) as a tarball…")
    tarball_url = f"https://codeload.github.com/{REPO}/tar.gz/refs/heads/{archive_ref}"
    with tempfile.TemporaryDirectory() as tmp:
        archive = os.path.join(tmp, "sushi.tar.gz")
        try:
            with urllib.request.urlopen(tarball_url, timeout=120) as response:
                with open(archive, "wb") as handle:
                    shutil.copyfileobj(response, handle)
        except (urllib.error.URLError, urllib.error.HTTPError, OSError) as error:
            fail(
                f"Could not download {tarball_url}",
                f"{error} — check your internet connection, or clone manually: git clone https://github.com/{REPO}.git",
            )
        with tarfile.open(archive) as tar:
            tar.extractall(tmp, filter="data") if hasattr(tarfile, "data_filter") else tar.extractall(tmp)
        roots = [p for p in os.listdir(tmp) if os.path.isdir(os.path.join(tmp, p)) and p != "__MACOSX"]
        if not roots:
            fail("The downloaded archive was empty.")
        source = os.path.join(tmp, roots[0])
        for entry in os.listdir(source):
            shutil.move(os.path.join(source, entry), os.path.join(target, entry))
    ok("Source downloaded")


# --------------------------------------------------------------------------- #
# server address (so the summary shows a link you can actually open)
# --------------------------------------------------------------------------- #
PUBLIC_IP_ENDPOINTS = (
    "https://api.ipify.org",
    "https://ifconfig.me/ip",
    "https://icanhazip.com",
    "https://checkip.amazonaws.com",
)

# Cloud metadata fallbacks for when outbound echo lookups are blocked.
# (Oracle Cloud IMDS exposes only the private VCN IP; its NAT is 1:1, so the
# echo services above are what reveal the public address there.)
PUBLIC_IP_METADATA = (
    ((), "http://169.254.169.254/latest/meta-data/public-ipv4"),
    ((("Metadata-Flavor", "Google"),),
     "http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip"),
    ((("Metadata", "true"),),
     "http://169.254.169.254/metadata/instance/network/interface/0/ipv4/ipAddress/0/publicIp?api-version=2021-02-01&format=text"),
)


def valid_ipv4(raw: str) -> bool:
    """True for a strict dotted-quad IPv4 address."""
    try:
        ipaddress.IPv4Address(raw.strip())
    except (ipaddress.AddressValueError, ValueError):
        return False
    return True


# Ranges reachable only inside the host/provider network, matching
# install-vps.sh. Kept explicit rather than using IPv4Address.is_private, which
# also flags reserved documentation ranges such as 203.0.113.0/24.
LOCAL_IPV4_NETWORKS = (
    ipaddress.IPv4Network("0.0.0.0/8"),
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("100.64.0.0/10"),   # carrier-grade NAT
    ipaddress.IPv4Network("127.0.0.0/8"),
    ipaddress.IPv4Network("169.254.0.0/16"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
)


def is_private_ipv4(raw: str) -> bool:
    """True when the address is not reachable from the public internet."""
    try:
        address = ipaddress.IPv4Address(raw.strip())
    except (ipaddress.AddressValueError, ValueError):
        return False
    return any(address in network for network in LOCAL_IPV4_NETWORKS)


def detect_public_ip() -> str | None:
    """Best-effort public IPv4 of this machine, or None.

    `SUSHI_PUBLIC_IP` wins when it is a valid IPv4 address. Otherwise a few
    public "what is my IP" services are asked (short timeouts, first answer
    wins), and as a last resort the address of the interface that would reach
    the internet is used — public on many VPSes, private behind cloud NAT.
    """
    override = (os.environ.get("SUSHI_PUBLIC_IP") or "").strip()
    if override:
        if valid_ipv4(override):
            return override
        warn(f"Ignoring SUSHI_PUBLIC_IP={override} (not an IPv4 address); detecting it instead.")

    for endpoint in PUBLIC_IP_ENDPOINTS:
        try:
            with urllib.request.urlopen(endpoint, timeout=3) as response:
                candidate = response.read(64).decode("ascii", "replace").strip()
        except (urllib.error.URLError, OSError, ValueError):
            continue
        if valid_ipv4(candidate):
            return candidate

    for headers, url in PUBLIC_IP_METADATA:
        try:
            request = urllib.request.Request(url, headers=dict(headers))
            with urllib.request.urlopen(request, timeout=2) as response:
                candidate = response.read(64).decode("ascii", "replace").strip()
        except (urllib.error.URLError, OSError, ValueError):
            continue
        if valid_ipv4(candidate):
            return candidate

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("1.1.1.1", 80))
            local = probe.getsockname()[0]
    except OSError:
        return None
    return local if valid_ipv4(local) and local != "0.0.0.0" else None


# --------------------------------------------------------------------------- #
# health check
# --------------------------------------------------------------------------- #
def wait_for_health(port: int, timeout_seconds: int = 180, proc: subprocess.Popen | None = None) -> bool:
    url = f"http://127.0.0.1:{port}{HEALTH_PATH}"
    deadline = time.time() + timeout_seconds
    step(f"Waiting for Sushi to answer on port {port}…")
    while time.time() < deadline:
        if proc is not None and proc.poll() is not None:
            return False
        try:
            with urllib.request.urlopen(url, timeout=5) as response:
                if response.status < 500:
                    payload = json.loads(response.read().decode("utf-8", "replace") or "{}")
                    ok(f"Healthy — runtime mode: {payload.get('mode', 'unknown')}")
                    return True
        except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError):
            pass
        time.sleep(2)
    return False


# --------------------------------------------------------------------------- #
# web UI port selection (prompt when --port / PORT are not given)
# --------------------------------------------------------------------------- #
def is_valid_port_value(raw: str) -> bool:
    return raw.isdigit() and 1 <= int(raw) <= 65535


def read_saved_port(target: str) -> str | None:
    """Read the PORT saved in an existing .env (the shell installer's behaviour).

    Last assignment wins. Returns the raw value (string), or None when there is
    no .env or no PORT line; an unparseable value is returned as-is and left for
    the caller to reject.
    """
    env_file = os.path.join(target, ".env")
    if os.path.islink(env_file) or not os.path.isfile(env_file):
        return None
    try:
        with open(env_file, "r", encoding="utf-8", errors="replace") as handle:
            content = handle.read()
    except OSError:
        return None
    port = None
    for line in content.splitlines():
        match = re.match(r"^\s*(?:export\s+)?PORT\s*=(.*)$", line)
        if not match:
            continue
        value = match.group(1)
        value = re.sub(r"\s*#.*$", "", value).strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if value:
            port = value
    return port


def _open_controlling_tty():
    """Return an fd for the controlling terminal, or None when there is none."""
    try:
        flags = os.O_RDWR | (getattr(os, "O_NOCTTY", 0) if hasattr(os, "O_NOCTTY") else 0)
        return os.open("/dev/tty", flags)
    except OSError:
        return None


class ConsoleInput:
    """Line source for the port prompt.

    Prefers stdin when it is a terminal (plain `python3 install.py`), otherwise
    falls back to the controlling terminal — the way the shell installer behaves
    when it runs piped (`curl ... | bash`) or over an SSH session. Returns no
    availability for fully unattended runs (no terminal at all).
    """

    def __init__(self, source=None):
        # `source` lets tests inject a line-based fake.
        self._input = None
        self._fd = None
        if source is not None:
            self._input = source
            return
        if sys.stdin.isatty():
            self._input = sys.stdin
            return
        fd = _open_controlling_tty()
        if fd is None:
            return
        self._fd = fd
        try:
            self._input = open(fd, "r")
        except OSError:
            self._fd = None

    def available(self) -> bool:
        return self._input is not None

    def readline(self) -> str | None:
        if self._input is None:
            return None
        return self._input.readline()

    def close(self) -> None:
        if self._input is not None and self._fd is not None:
            try:
                self._input.close()
            except Exception:
                pass
            try:
                os.close(self._fd)
            except OSError:
                pass


def choose_port(args: argparse.Namespace, target: str, source=None) -> int:
    """Pick the web UI port.

    --port or the PORT environment variable wins; otherwise ask interactively
    (default: saved .env port, else 3000). No terminal → use the default with a
    printed note, so unattended/CI installs never block.
    """
    explicit_flag = args.port is not None
    env_port = (os.environ.get("PORT") or "").strip()
    if explicit_flag or env_port:
        raw = str(args.port).strip() if explicit_flag else env_port
        if not is_valid_port_value(raw):
            fail(f"Invalid web UI port '{raw}' (choose 1–65535).")
        return int(raw)

    saved = read_saved_port(target)
    if saved is not None and not is_valid_port_value(saved):
        fail(
            f"Invalid PORT in {os.path.join(target, '.env')}.",
            "Fix it or supply --port.",
        )
    default = int(saved) if saved else DEFAULT_PORT

    tty = ConsoleInput(source)
    if not tty.available():
        print(f"No interactive terminal; using web UI port {default} (override with --port).")
        return default
    try:
        while True:
            print(f"Web UI port [{default}]: ", file=sys.stderr, flush=True)
            try:
                answer = tty.readline()
            except OSError:
                answer = None
            if not answer:
                fail("Port selection cancelled.")
            answer = answer.strip()
            if not answer:
                return default
            if is_valid_port_value(answer):
                return int(answer)
            warn("Enter a port from 1 to 65535.")
    finally:
        tty.close()


# --------------------------------------------------------------------------- #
# install method selection (Docker prebuilt / Docker build / Node.js)
# --------------------------------------------------------------------------- #
METHOD_ALIASES = {
    "prebuilt": ("prebuilt", "p", "images", "fastest"),
    "build": ("build", "b", "docker"),
    "node": ("node", "n", "nodejs"),
    "rust": ("rust", "r", "rs", "cargo"),
}

EXPLICIT_METHOD_FLAGS = {
    "--docker": "build",
    "--prebuilt": "prebuilt",
    "--node": "node",
    "--rust": "rust",
}


def explicit_method(argv: list[str]) -> str | None:
    """Explicit --docker/--prebuilt/--node/--rust (last flag wins), or None."""
    chosen = None
    for token in argv:
        if token in EXPLICIT_METHOD_FLAGS:
            chosen = EXPLICIT_METHOD_FLAGS[token]
    return chosen


def choose_method(args: argparse.Namespace, argv: list[str], source=None) -> str:
    """Pick the install method.

    --docker / --prebuilt / --node / --rust win outright; otherwise ask interactively.
    The bracketed default — and the answer when the user just presses Enter —
    comes from recommended_method(): a spec check of this VPS (RAM, CPUs, free
    disk, Docker), so Enter never selects a method heavier than the machine can
    run. An explicit choice that exceeds the specs still wins, with a warning.
    No terminal → use the recommendation with a printed note, so unattended
    installs never block.
    """
    explicit = explicit_method(argv)
    if explicit:
        return explicit

    target = getattr(args, "dir", None)
    if target is not None:
        target = os.path.abspath(os.path.expanduser(str(target)))
    specs = vps_specs(target)
    recommended = recommended_method(target)

    tty = ConsoleInput(source)
    if not tty.available():
        print(
            f"No interactive terminal; using install method {recommended}. "
            "Options: 1) prebuilt, 2) build, 3) node, 4) rust "
            "(override with --prebuilt / --docker / --node / --rust)."
        )
        return recommended
    method_numbers = {"1": "prebuilt", "2": "build", "3": "node", "4": "rust"}
    try:
        while True:
            print(
                f"Install method [{recommended}] — enter a number or name:\n"
                f"  1) Docker prebuilt image (recommended)\n"
                f"  2) Docker build from source\n"
                f"  3) Node.js install\n"
                f"  4) Rust installer (compiles install.rs with rustc, then installs + builds)\n"
                "Selection: ",
                file=sys.stderr,
                flush=True,
            )
            try:
                answer = tty.readline()
            except OSError:
                answer = None
            if not answer:
                fail("Method selection cancelled.")
            answer = answer.strip().lower()
            if not answer:
                # Enter: accept the spec-checked default and say why it fits.
                print(recommend_note(recommended, specs))
                return recommended
            if answer in method_numbers:
                chosen = method_numbers[answer]
                warn_if_over_specs(chosen, specs)
                return chosen
            for method, aliases in METHOD_ALIASES.items():
                if answer in aliases:
                    warn_if_over_specs(method, specs)
                    return method
            warn("Choose 1 (prebuilt), 2 (build), 3 (node), or 4 (rust).")
    finally:
        tty.close()


def write_env_port(target: str, port: int) -> None:
    """Create or update the .env PORT in the Docker install path.

    Keeps every other line (credentials, data volume keys) untouched, like the
    shell installer. The PORT line is normalized to a single `PORT=<n>`, the
    file is chmod 600, and a symlinked .env is never rewritten.
    """
    env_file = os.path.join(target, ".env")
    if os.path.lexists(env_file) and os.path.islink(env_file):
        fail("Refusing to replace a symlinked .env; use a regular file instead.")
    created = False
    if not os.path.isfile(env_file):
        example = os.path.join(target, ".env.example")
        if os.path.isfile(example):
            shutil.copyfile(example, env_file)
        secret = os.urandom(24).hex()
        with open(env_file, "a", encoding="utf-8") as handle:
            handle.write(f"\n# generated by install.py\nSUSHI_AUTH_SECRET={secret}\n")
        created = True

    with open(env_file, "r", encoding="utf-8") as handle:
        lines = handle.read().splitlines()
    kept = [line for line in lines if not re.match(r"^\s*(?:export\s+)?PORT\s*=", line)]
    kept.append(f"PORT={port}")

    tmp = None
    try:
        fd, tmp = tempfile.mkstemp(prefix=".env.port.", dir=target)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            for line in kept:
                handle.write(line + "\n")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, env_file)
    except Exception:
        if tmp is not None:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        raise
    if created:
        ok(f"Created .env with a random SUSHI_AUTH_SECRET (port {port})")
    else:
        ok("Updated the port in .env")


# --------------------------------------------------------------------------- #
# rust install path (option 4): boot the std-only Rust installer in install.rs
# --------------------------------------------------------------------------- #
def ensure_rustc() -> str:
    """Return a rustc binary, installing Rust with rustup when it is missing."""
    found = which("rustc")
    if found:
        try:
            version = subprocess.run(
                [found, "--version"], capture_output=True, text=True, timeout=20
            ).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            version = ""
        ok(f"Rust compiler {version}" if version else "Rust compiler")
        return found
    cargo_rustc = os.path.join(os.path.expanduser("~"), ".cargo", "bin", "rustc")
    if os.path.isfile(cargo_rustc):
        ok("Rust compiler (already installed by rustup)")
        return cargo_rustc
    if which("curl") is None:
        fail(
            "Rust is not installed and curl is unavailable to install it.",
            "Install Rust from https://rustup.rs (or install curl), then rerun with --rust.",
        )
    step("Installing Rust (rustup, minimal profile)…")
    if run([
        "bash", "-c",
        "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path",
    ]) != 0:
        fail(
            "Rust installation failed.",
            "Install Rust from https://rustup.rs, then rerun with --rust.",
        )
    if not os.path.isfile(cargo_rustc):
        fail(
            "Rust installation finished, but rustc was not found in ~/.cargo/bin.",
            "Check the rustup output above, or add ~/.cargo/bin to your PATH and rerun.",
        )
    ok("Rust installed")
    return cargo_rustc


def _rust_installer_source(args: argparse.Namespace, target: str, tmp: str) -> str:
    """Locate install.rs: beside this script, in an existing checkout, or from GitHub."""
    candidates = []
    try:
        script_dir = os.path.dirname(os.path.abspath(__file__))
    except NameError:
        script_dir = ""
    if script_dir:
        candidates.append(os.path.join(script_dir, "install.rs"))
    candidates.append(os.path.join(target, "install.rs"))
    for candidate in candidates:
        if os.path.isfile(candidate):
            return candidate
    url = f"https://raw.githubusercontent.com/{REPO}/{args.branch}/install.rs"
    destination = os.path.join(tmp, "install.rs")
    try:
        with urllib.request.urlopen(url, timeout=120) as response:
            with open(destination, "wb") as handle:
                shutil.copyfileobj(response, handle)
    except (urllib.error.URLError, urllib.error.HTTPError, OSError) as error:
        fail(
            f"Could not download the Rust installer from {url}",
            f"{error} — check your internet connection, or run from a Sushi checkout that contains install.rs.",
        )
    return destination


def install_with_rust(args: argparse.Namespace, target: str) -> int:
    """Option 4: compile install.rs with rustc and let it do the source install."""
    rustc = ensure_rustc()
    with tempfile.TemporaryDirectory() as tmp:
        source = _rust_installer_source(args, target, tmp)
        binary = os.path.join(tmp, "sushi-installer")
        step("Compiling the Rust installer (install.rs)…")
        if run([rustc, "--edition=2021", "-O", source, "-o", binary]) != 0:
            fail(
                "Could not compile install.rs with rustc.",
                "Check that `rustc --version` works, then rerun with --rust.",
            )
        ok("Rust installer compiled")
        command = [
            binary,
            "--dir", target,
            "--port", str(args.port),
            "--host", args.host,
            "--branch", args.branch,
            "--timeout", str(args.timeout),
        ]
        if getattr(args, "data_dir", None):
            command += ["--data-dir", args.data_dir]
        if args.foreground:
            command.append("--foreground")
        if args.no_start:
            command.append("--no-start")
        if args.upgrade:
            command.append("--upgrade")
        step("Running the Rust installer (it downloads, builds and starts Sushi)…")
        return run(command)


# --------------------------------------------------------------------------- #
# node install path
# --------------------------------------------------------------------------- #
def install_with_node(args: argparse.Namespace, target: str) -> int:
    require_node()
    download_source(target, args.branch, None)

    env = dict(os.environ)
    env.setdefault("NEXT_TELEMETRY_DISABLED", "1")

    if args.upgrade or not os.path.isdir(os.path.join(target, "node_modules")):
        step("Installing dependencies (npm ci) — this takes a minute…")
        if run(["npm", "ci", "--no-audit", "--no-fund"], cwd=target, env=env) != 0:
            warn("npm ci failed — retrying with npm install")
            if run(["npm", "install", "--no-audit", "--no-fund"], cwd=target, env=env) != 0:
                fail("Could not install dependencies.", "Check that npm can reach registry.npmjs.org.")
        ok("Dependencies installed")
    else:
        ok("Dependencies already installed")

    step("Building the production bundle (this is the slow part, ~1–3 min)…")
    if run(["npm", "run", "build"], cwd=target, env=env) != 0:
        fail("The build failed.", "Re-run with `npm run build` inside the directory to see the full error.")
    ok("Build complete")

    if args.no_start:
        return 0

    data_dir = args.data_dir or os.path.join(target, "data")
    os.makedirs(data_dir, exist_ok=True)

    serve_env = dict(env)
    serve_env.update(
        {
            "NODE_ENV": "production",
            "HOST": args.host,
            "PORT": str(args.port),
            "DATA_DIR": data_dir,
        }
    )
    server = ["npm", "start"]

    if args.foreground:
        step(f"Starting Sushi in the foreground on http://{args.host}:{args.port} (Ctrl+C to stop)")
        return run(server, cwd=target, env=serve_env)

    log_dir = os.path.join(target, ".sushi")
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, "sushi.log")
    step(f"Starting Sushi in the background (log: {log_path})")
    with open(log_path, "ab") as log:
        proc = subprocess.Popen(
            server,
            cwd=target,
            env=serve_env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    pid_path = os.path.join(log_dir, "sushi.pid")
    with open(pid_path, "w", encoding="utf-8") as handle:
        handle.write(str(proc.pid))

    if not wait_for_health(args.port, args.timeout, proc):
        tail = subprocess.run(["tail", "-n", "30", log_path], capture_output=True, text=True).stdout
        print(tail.rstrip(), file=sys.stderr)
        fail(
            "Sushi did not become healthy in time.",
            f"Check {log_path}, then retry with --foreground to see the output live.",
        )

    print_summary(args, target, pid=str(proc.pid))
    verify_public_access(args)
    return 0


# --------------------------------------------------------------------------- #
# docker install path
# --------------------------------------------------------------------------- #
def install_with_docker(args: argparse.Namespace, target: str) -> int:
    require_docker()
    download_source(target, args.branch, None)

    write_env_port(target, args.port)

    prebuilt = args.method == "prebuilt"
    if prebuilt:
        step(
            "Pulling the latest Sushi image and upgrading Sushi + guacd…"
            if args.upgrade
            else "Pulling the published image and starting Sushi + guacd…"
        )
        if args.upgrade:
            # A plain "up -d" reuses a locally cached image, so pull first.
            if run(["docker", "compose", "-f", "docker-compose.prebuilt.yml", "pull"], cwd=target) != 0:
                fail("Could not pull the published image.", "Check your internet connection and rerun with --upgrade.")
        cmd = ["docker", "compose", "-f", "docker-compose.prebuilt.yml", "up", "-d"]
        fail_hint = "Run `docker compose -f docker-compose.prebuilt.yml up -d` in the directory to see the error."
    else:
        step("Building and starting Sushi + guacd with Docker Compose…")
        cmd = ["docker", "compose", "up", "-d", "--build"]
        fail_hint = "Run `docker compose up --build` in the directory to see the error."
    if run(cmd, cwd=target) != 0:
        fail("Docker Compose failed.", fail_hint)

    if not wait_for_health(args.port, args.timeout):
        warn("The container is running but has not answered yet — check `docker compose logs -f sushi`.")
    print_summary(args, target, docker=True)
    verify_public_access(args)
    return 0


def summary_links(args: argparse.Namespace) -> tuple[str, str | None, str | None]:
    """Return (local URL, public URL, private-but-detected address).

    The public URL is only offered when Sushi listens on every interface; a
    localhost address is useless to a browser on another machine, so the
    detected public IPv4 is preferred whenever it is reachable from outside.
    """
    shown_host = "localhost" if args.host in {"0.0.0.0", "::"} else args.host
    local_url = f"http://{shown_host}:{args.port}"
    if args.host not in {"0.0.0.0", "::"}:
        return local_url, None, None
    detected = detect_public_ip()
    if not detected:
        return local_url, None, None
    if is_private_ipv4(detected):
        return local_url, None, detected
    return local_url, f"http://{detected}:{args.port}", None


def firewall_hint(port: int) -> str:
    """Commands that open an inbound TCP port in common Linux host firewalls."""
    return (
        f"sudo ufw allow {port}/tcp  |  "
        f"sudo firewall-cmd --permanent --add-port={port}/tcp && sudo firewall-cmd --reload  |  "
        f"sudo iptables -I INPUT -p tcp --dport {port} -j ACCEPT"
    )


def allow_firewall_port(port: int) -> None:
    """Best-effort: open inbound TCP `port` in the host firewall (never fatal).

    Cloud provider firewalls (Oracle Cloud VCN / NSG, AWS security groups, ...)
    are outside the VPS and cannot be changed from here.
    """
    if os.name != "posix":
        return
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        sudo: list[str] = []
    else:
        has_tty = sys.stdin.isatty()
        if not has_tty:
            try:
                with open("/dev/tty", "r", encoding="utf-8", errors="replace"):
                    has_tty = True
            except OSError:
                pass
        # Prompt for the sudo password when a terminal exists (Oracle Cloud
        # Ubuntu's default user needs one); never block in an unattended run.
        sudo = ["sudo"] if has_tty else ["sudo", "-n"]

    def captured(cmd: list[str]) -> str:
        interactive = "-n" not in cmd
        try:
            # Keep sudo's password prompt visible on stderr when interactive.
            result = subprocess.run(
                cmd, stdout=subprocess.PIPE,
                stderr=None if interactive else subprocess.PIPE,
                text=True, timeout=60 if interactive else 8,
            )
            return result.stdout or ""
        except (OSError, subprocess.SubprocessError):
            return ""

    def quiet(cmd: list[str]) -> bool:
        interactive = "-n" not in cmd
        try:
            result = subprocess.run(
                cmd, stdout=subprocess.PIPE,
                stderr=None if interactive else subprocess.PIPE,
                text=True, timeout=60 if interactive else 8,
            )
            return result.returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False

    if which("ufw") and "status: active" in captured(sudo + ["ufw", "status"]).lower():
        status = captured(sudo + ["ufw", "status"])
        if not re.search(
            rf"\b{port}/tcp\s+\(ALLOW IN\)|\b{port}\s+ALLOW IN", status
        ):
            if quiet(sudo + ["ufw", "allow", f"{port}/tcp"]):
                ok(f"UFW: allowed inbound TCP {port}")
            else:
                warn(f"UFW: could not allow TCP {port}; run: sudo ufw allow {port}/tcp")
        return

    if which("firewall-cmd") and "running" in captured(sudo + ["firewall-cmd", "--state"]).lower():
        if (
            quiet(sudo + ["firewall-cmd", "--permanent", f"--add-port={port}/tcp"])
            and quiet(sudo + ["firewall-cmd", "--reload"])
        ):
            ok(f"firewalld: allowed inbound TCP {port}")
        else:
            warn(
                f"firewalld: could not allow TCP {port}; run: "
                f"sudo firewall-cmd --permanent --add-port={port}/tcp && sudo firewall-cmd --reload"
            )
        return

    if which("iptables"):
        rules = captured(sudo + ["iptables", "-S", "INPUT"])
        if rules and (
            re.search(r"^-P INPUT (DROP|REJECT)", rules, re.M)
            or re.search(r"^-A INPUT .*-j (DROP|REJECT)", rules, re.M)
        ):
            if not quiet(
                sudo + ["iptables", "-C", "INPUT", "-p", "tcp", "--dport", str(port), "-j", "ACCEPT"]
            ):
                if quiet(
                    sudo + ["iptables", "-I", "INPUT", "-p", "tcp", "--dport", str(port), "-j", "ACCEPT"]
                ):
                    ok(f"iptables: allowed inbound TCP {port}")
                    if which("netfilter-persistent"):
                        quiet(sudo + ["netfilter-persistent", "save"])
                else:
                    warn(
                        f"iptables: could not allow TCP {port}; run: "
                        f"sudo iptables -I INPUT -p tcp --dport {port} -j ACCEPT"
                    )


def is_oracle_cloud() -> bool:
    """Best-effort detection of an Oracle Cloud VM (DMI / OCI metadata)."""
    for name in ("/sys/class/dmi/id/product_name", "/sys/class/dmi/id/sys_vendor"):
        try:
            with open(name, encoding="utf-8", errors="replace") as handle:
                if "oracle" in handle.read().lower():
                    return True
        except OSError:
            pass
    if os.path.isfile("/etc/oci-hostname.conf"):
        return True
    try:
        request = urllib.request.Request(
            "http://169.254.169.254/opc/v2/instance/",
            headers={"Authorization": "Bearer Oracle"},
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(request, timeout=2):
            return True
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError):
        return False


def verify_public_access(args: argparse.Namespace) -> None:
    """Open the OS firewall and check the public URL that was just printed."""
    allow_firewall_port(args.port)
    _, public_url, _ = summary_links(args)
    if not public_url:
        return
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"{public_url}{HEALTH_PATH}", timeout=4) as response:
            if response.status < 500:
                ok(f"Public link answered from this host: {public_url}")
                return
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError):
        pass
    detected = detect_public_ip()
    ssh_user = (
        os.environ.get("SUDO_USER")
        or os.environ.get("USER")
        or os.environ.get("LOGNAME")
        or "ubuntu"
    )
    warn(
        f"Could not reach {public_url} from this host — if your browser cannot open it, "
        f"a firewall is blocking TCP {args.port}."
    )
    if detected:
        print()
        print("  Open it right now over SSH (port 22 is already allowed — no firewall changes):")
        print(
            f"    On your computer:  ssh -N -L {args.port}:127.0.0.1:{args.port} "
            f"{ssh_user}@{detected}"
        )
        print(f"    Then in Safari:    http://localhost:{args.port}")
        print()
    print(f"  To expose the public link directly, allow inbound TCP {args.port} in BOTH layers:")
    if is_oracle_cloud():
        print(
            "    • Oracle Cloud Console → Networking → Virtual cloud networks → your VCN "
            "→ Security Lists (or Network Security Groups) → Add Ingress Rule:"
        )
        print(
            f"      Source CIDR 0.0.0.0/0, IP Protocol TCP, Destination Port Range {args.port}, "
            "Stateless off."
        )
        print(
            "    • OS firewall (Oracle Ubuntu images also block custom ports with iptables):"
        )
        print(
            f"      sudo iptables -I INPUT -p tcp --dport {args.port} -j ACCEPT "
            "&& sudo netfilter-persistent save"
        )
    else:
        print(
            f"    • Cloud firewall: allow inbound TCP {args.port} (security list / NSG / security group)."
        )
        print(f"    • OS firewall:    {firewall_hint(args.port)}")


def print_summary(args: argparse.Namespace, target: str, pid: str | None = None, docker: bool = False) -> None:
    local_url, public_url, private_ip = summary_links(args)
    print()
    print(Style.green(Style.bold("  Sushi is up.")))
    if public_url:
        print(f"  Open:      {Style.bold(public_url)}")
        print(f"  Local:     {local_url}")
    else:
        print(f"  Open:      {Style.bold(local_url)}")
        if private_ip:
            print(f"  Note:      this host's own address is http://{private_ip}:{args.port} "
                  + Style.dim("(private - open your provider's public IP instead, or set SUSHI_PUBLIC_IP=<ip> and rerun)"))
        else:
            print("  Note:      could not detect the public IP — open your provider's public IP, "
                  + Style.dim("or set SUSHI_PUBLIC_IP=<ip> and rerun"))
    print(f"  Directory: {target}")
    print(f"  Data:      {args.data_dir or os.path.join(target, 'data')}  {Style.dim('(back this up — account + encrypted vault)')}")
    print()
    if docker:
        compose_file = "-f docker-compose.prebuilt.yml " if getattr(args, "method", None) == "prebuilt" else ""
        print(f"  Stop:      cd {target} && docker compose {compose_file}down")
        print(f"  Logs:      cd {target} && docker compose {compose_file}logs -f sushi")
    elif args.foreground:
        print("  Stop:      Ctrl+C")
    else:
        print(f"  Stop:      kill {pid or '<pid in .sushi/sushi.pid>'}")
        print(f"  Logs:      tail -f {os.path.join(target, '.sushi', 'sushi.log')}")
    print()
    print(Style.yellow("  First visit asks you to create the admin account — do that immediately,"))
    print(Style.yellow("  and put HTTPS in front of it before exposing it to the internet."))
    print()
    print(Style.dim("  Sushi is AI-assisted software provided \"AS IS\", without warranty."))
    print(Style.dim("  See DISCLAIMER.md and PRIVACY.md."))
    print()


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #
def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="install.py",
        description="Install, build and start Sushi (self-hosted web SSH/SFTP/RDP workspace) in one step.",
        epilog="Docs: https://github.com/sarakplaystore/sushi#quick-start",
    )
    parser.add_argument("--dir", default="sushi", help="install directory (default: ./sushi)")
    parser.add_argument("--port", type=str, default=None, help=f"HTTP port (default: {DEFAULT_PORT}; prompted interactively when omitted)")
    parser.add_argument("--host", default="0.0.0.0", help="bind address (default: 0.0.0.0)")
    parser.add_argument("--data-dir", default=None, help="where auth.json / vault.enc.json live (default: <dir>/data)")
    parser.add_argument("--branch", default="main", help="git branch or tag to install (default: main)")
    parser.add_argument("--docker", action="store_true", help="force Docker Compose with a build from source (Sushi + guacd)")
    parser.add_argument("--prebuilt", action="store_true", help="pull the published Sushi image instead of building (fastest; Docker must work)")
    parser.add_argument("--node", action="store_true", help="force the Node.js install (no Docker)")
    parser.add_argument("--rust", action="store_true", help="install with the Rust installer (installs rustc and Node.js 22 if missing, compiles install.rs, then installs + builds from source)")
    parser.add_argument("--foreground", action="store_true", help="keep the server attached to this terminal")
    parser.add_argument("--no-start", action="store_true", help="install and build, but do not start the server")
    parser.add_argument("--timeout", type=int, default=180, help="seconds to wait for the health check (default: 180)")
    parser.add_argument("--version", action="version", version="Sushi installer 1.0.0")
    parser.add_argument(
        "--upgrade",
        action="store_true",
        help="upgrade an existing installation in place (no prompts; pulls the latest source/image and restarts)",
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    target = os.path.abspath(os.path.expanduser(args.dir))

    print()
    print(Style.bold("  Sushi installer"))
    print(Style.dim("  self-hosted web SSH · SFTP · RDP workspace"))
    print()

    step(f"Install directory: {target}")

    if args.upgrade:
        # Upgrade an existing installation in place: no interactive prompts.
        if not os.path.isfile(os.path.join(target, "package.json")) or not os.path.isfile(
            os.path.join(target, ".env")
        ):
            fail(
                f"No existing Sushi installation found at {target}. "
                "Run the installer without --upgrade first."
            )
        try:
            with open(os.path.join(target, "package.json"), encoding="utf-8", errors="replace") as handle:
                package = handle.read()
        except OSError:
            fail(f"No existing Sushi installation found at {target}.")
        if not re.search(r'"name"[[:space:]]*:[[:space:]]*"sushi"', package):
            fail("This directory is not a Sushi checkout.")
        env_file = os.path.join(target, ".env")
        if os.path.lexists(env_file) and os.path.islink(env_file):
            fail("Refusing to upgrade through a symlinked installation directory.")
        target = os.path.realpath(target)

        # Port: an explicit --port wins; otherwise keep the saved PORT.
        if args.port is not None:
            if not is_valid_port_value(args.port):
                fail(f"Invalid web UI port '{args.port}' (choose 1–65535).")
            args.port = int(args.port)
        else:
            saved = read_saved_port(target)
            if saved is not None and not is_valid_port_value(saved):
                fail(f"Invalid PORT in {env_file}.", "Fix it or supply --port.")
            args.port = int(saved) if saved else DEFAULT_PORT

        # Method: an explicit flag wins; otherwise detect how Sushi was installed.
        args.method = explicit_method(argv)
        if args.method is None:
            marker = os.path.join(target, ".sushi", "install-method")
            try:
                with open(marker, encoding="utf-8", errors="replace") as handle:
                    installed_method = handle.read().strip()
            except OSError:
                installed_method = ""
            if installed_method == "rust":
                args.method = "rust"
            elif os.path.isfile(os.path.join(target, "docker-compose.prebuilt.yml")):
                args.method = "prebuilt"
            elif os.path.isfile(os.path.join(target, "docker-compose.yml")):
                args.method = "build"
            elif os.path.isfile(
                os.path.join(target, "sushi.pid")
            ) or os.path.isfile(os.path.join(target, ".sushi", "sushi.pid")):
                args.method = "node"
            else:
                fail(
                    f"Cannot tell how Sushi was installed at {target} — "
                    "pass --prebuilt, --build, --node, or --rust.",
                )
        print(Style.dim(f"  Port {args.port} · Method: {args.method} · Upgrade"))
    else:
        args.port = choose_port(args, target)
        args.method = choose_method(args, argv)
        print(Style.dim(f"  Port {args.port} · Method: {args.method}"))

    os.makedirs(target, exist_ok=True)

    if args.method == "node":
        return install_with_node(args, target)
    if args.method == "rust":
        return install_with_rust(args, target)
    return install_with_docker(args, target)


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        print("\nCancelled.", file=sys.stderr)
        raise SystemExit(130)
