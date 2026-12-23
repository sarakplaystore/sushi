import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { parse as parseYaml } from "yaml";

console.log("==> Testing the one-click installers (Docker image, Python, shell)...");

const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
const run = (cmd: string, args: string[]) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// ---- Python installer ------------------------------------------------------------
assert.ok(existsSync("install.py"), "install.py exists at the repo root");
const py = read("install.py");

// It must be dependency-free and importable/compilable by any Python 3.9+.
assert.deepEqual(
  run("python3", ["-c", "import ast,sys; ast.parse(open('install.py').read()); print('ok')"]).trim(),
  "ok",
  "install.py parses cleanly"
);
const stdlibOnly = [
  "argparse", "json", "os", "platform", "shutil", "subprocess", "sys",
  "tarfile", "tempfile", "time", "urllib.error", "urllib.request",
];
for (const mod of stdlibOnly) {
  assert.match(py, new RegExp(`^import ${mod.replace(".", "\\.")}$`, "m"), `install.py imports stdlib ${mod}`);
}
assert.ok(!/^import (requests|yaml|click|rich)\b/m.test(py), "install.py needs no third-party packages");
assert.match(py, /MIN_NODE_MAJOR = 22/, "refuses Node older than 22");
assert.match(py, /HEALTH_PATH = "\/api\/system\/capabilities"/, "health-checks the real endpoint");
assert.match(py, /codeload\.github\.com\/\{REPO\}\/tar\.gz/, "falls back to a tarball when git is missing");
assert.match(py, /npm ci/, "uses npm ci");
assert.match(py, /"npm",\s*"run",\s*"build"/, "builds before starting");
assert.match(py, /start_new_session=True/, "background server survives the installer exiting");
assert.match(py, /sushi\.pid/, "writes a pid file");
assert.match(py, /--docker/, "supports the Docker path");
assert.match(py, /--foreground/, "can run in the foreground");
assert.match(py, /--no-start/, "can install+build without starting");
assert.match(py, /Web UI port/, "prompts for the web UI port when --port/PORT are omitted");
assert.match(py, /dev\/tty/, "reads the controlling terminal when piped or run over SSH");
assert.match(py, /isatty/, "detects when stdin is a terminal");
assert.match(py, /No interactive terminal/, "prints a note and uses the default when no terminal exists");
assert.match(py, /--prebuilt/, "supports the prebuilt image path");
assert.match(py, /--node/, "forces the Node.js install");
assert.match(py, /--rust/, "forces the Rust installer (option 4)");
assert.match(py, /"4": "rust"/, "numbers the Rust installer as method 4");
assert.match(py, /"rust": \(768, 5, 1\)/, "tables the Rust installer's minimum specs");
assert.match(py, /def install_with_rust/, "install.py implements the Rust path");
assert.match(py, /def ensure_rustc/, "install.py can provision rustc when it is missing");
assert.match(py, /sh\.rustup\.rs/, "installs Rust through rustup");
assert.match(py, /install\.rs/, "compiles the standalone Rust installer");
const rustPyPath = py.slice(py.indexOf("def install_with_rust"), py.indexOf("# node install path"));
assert.ok(!rustPyPath.includes("require_node"), "install.py's Rust path does not require preinstalled Node.js");
assert.match(py, /detect_public_ip/, "detects the server's public IPv4 for the summary link");
assert.match(py, /SUSHI_PUBLIC_IP/, "lets SUSHI_PUBLIC_IP override the detected address");
assert.match(py, /PUBLIC_IP_METADATA/, "Python installer falls back to cloud metadata for the public IP");
assert.match(py, /checkip\.amazonaws\.com/, "Python installer has an extra public IP echo fallback");
assert.match(py, /Local:/, "shows localhost as the local check beside the public link");
assert.match(py, /Install method/, "prompts for the install method");
assert.match(py, /prebuilt/, "recommends the fastest prebuilt image when Docker works");
// Pressing Enter accepts a default that was checked against the VPS's specs,
// so a small machine never auto-selects a method heavier than it can run.
assert.match(py, /METHOD_SPECS/, "install.py tables the minimum specs per method");
assert.match(py, /method_fits\("prebuilt", vps_specs\(path\)\)/, "install.py only defaults to prebuilt when the VPS fits");
assert.match(py, /recommend_note\(recommended, specs\)/, "install.py explains the spec-checked default after Enter");
assert.match(py, /Start Sushi|installer/i, "has a user-facing banner");
assert.match(py, /DISCLAIMER\.md/, "points at the disclaimer");
// Helps, rather than failing silently, when Node is missing.
assert.match(py, /Node\.js is not installed/, "explains a missing Node.js");
assert.match(py, /NODE_HINT/, "gives platform-specific install hints");

// --help must work with no side effects.
const help = run("python3", ["install.py", "--help"]);
for (const flag of ["--dir", "--port", "--host", "--branch", "--docker", "--foreground", "--no-start", "--timeout"]) {
  assert.ok(help.includes(flag), `--help documents ${flag}`);
}
assert.ok(help.includes("prompted interactively"), "--help explains the interactive port prompt");
assert.ok(help.includes("--prebuilt"), "--help documents --prebuilt");
assert.ok(help.includes("--node"), "--help documents --node");
assert.ok(help.includes("--rust"), "--help documents --rust");
assert.ok(
  help.replace(/\s+/g, " ").includes("installs rustc and Node.js 22 if missing"),
  "--rust documents automatic Node.js installation"
);
assert.equal(run("python3", ["install.py", "--version"]).trim(), "Sushi installer 1.0.0");

// ---- shell installer ------------------------------------------------------------
const sh = read("scripts/install-vps.sh");
assert.deepEqual(run("bash", ["-n", "scripts/install-vps.sh"]), "", "install-vps.sh is valid bash (bash -n)");
assert.ok(sh.startsWith("#!/usr/bin/env bash"), "bash shebang");
assert.match(sh, /^set -euo pipefail$/m, "strict mode");
assert.match(sh, /get\.docker\.com/, "installs Docker when missing");
assert.match(sh, /SUSHI_AUTH_SECRET=\$\(openssl rand -hex 32/, "generates a random auth secret");
assert.match(sh, /run_compose up -d --build/, "builds and starts the stack");
assert.match(sh, /docker-compose\.prebuilt\.yml/, "supports the prebuilt image path");
assert.match(sh, /systemctl enable sushi\.service/, "installs a systemd unit so it survives reboot");
assert.match(sh, /reverse_proxy 127\.0\.0\.1/, "can put Caddy HTTPS in front");
assert.match(sh, /api\/system\/capabilities/, "health-checks after starting");
assert.match(sh, /if \[ ! -f \.env \]/, "never deletes an existing .env");
assert.match(sh, /apt-get|dnf|apk/, "handles multiple distros");
assert.match(sh, /--port|--https|--prebuilt|--node|--rust/, "documents its flags");
assert.match(sh, /4\) Rust installer/, "numbers the Rust installer as option 4");
assert.match(sh, /ensure_rustc/, "install-vps.sh can provision rustc when it is missing");
assert.match(sh, /install\.rs/, "compiles and runs the standalone Rust installer");
assert.match(sh, /prepare_rust_node_path/, "the shell Rust path reuses the Node.js installed by install.rs");
const rustBranch = sh.slice(sh.indexOf("\n  rust)\n"));
assert.ok(
  !rustBranch.slice(0, rustBranch.indexOf("\n  node)\n")).includes("ensure_node"),
  "the Rust path does not require preinstalled Node.js or an upgrade prompt"
);
assert.match(sh, /\.sushi\/install-method/, "detects a Rust installation on upgrade");
assert.match(sh, /--build/, "supports the build-from-source path");
assert.match(sh, /Install method/, "prompts for the install method");
assert.match(sh, /prebuilt/, "recommends the prebuilt image when Docker works");
// Enter → spec-checked default (same rule as install.py): never a method
// heavier than this VPS's RAM/disk/CPU allow.
assert.match(sh, /method_min_spec/, "install-vps.sh tables the minimum specs per method");
assert.match(sh, /spec_fits "prebuilt"/, "install-vps.sh only defaults to prebuilt when the VPS fits");
assert.match(sh, /spec_note "\$MODE"/, "install-vps.sh explains the spec-checked default after Enter");
assert.match(sh, /spec_warn "\$MODE"/, "install-vps.sh warns when an explicit choice exceeds the specs");
assert.match(sh, /detect_public_ip/, "detects the server's public IPv4 for the summary link");
assert.match(sh, /checkip\.amazonaws\.com/, "shell installer has an extra public IP echo fallback");
assert.match(sh, /169\.254\.169\.254\/latest\/meta-data\/public-ipv4/, "shell installer falls back to cloud metadata");
assert.match(sh, /SUSHI_PUBLIC_IP=<ip>/, "shell installer explains the public IP override");
assert.match(sh, /Domain for HTTPS \(optional/, "offers an optional domain prompt");
assert.match(sh, /--no-domain/, "can skip the domain prompt");
assert.match(sh, /VPS IP link/, "prints the direct IP link next to an HTTPS URL");
assert.match(sh, /open_firewall_port/, "opens the chosen port in the host firewall");
assert.match(sh, /check_public_access/, "checks the printed public URL after local health");
assert.match(sh, /ssh -N -L \$\{PORT\}:127\.0\.0\.1:\$\{PORT\}/, "shell installer offers an SSH tunnel when the public port is blocked");
assert.match(sh, /is_oracle_cloud/, "shell installer detects Oracle Cloud for targeted ingress steps");
assert.match(py, /def allow_firewall_port/, "Python installer opens the host firewall");
assert.match(py, /def verify_public_access/, "Python installer diagnoses blocked public URLs");
assert.match(py, /ssh -N -L \{args\.port\}:127\.0\.0\.1:\{args\.port\}/, "Python installer offers an SSH tunnel");
assert.match(py, /def is_oracle_cloud/, "Python installer detects Oracle Cloud");
assert.match(
  py,
  /Checkout is not a clean \{branch\} branch; "\s*"using the local copy without pulling/,
  "Python upgrade reuses a locally modified checkout instead of failing"
);
const shHelp = run("bash", ["scripts/install-vps.sh", "--help"]);
assert.ok(shHelp.includes("--prebuilt") && shHelp.includes("--https"), "--help shows real options");
assert.ok(shHelp.includes("--domain") && shHelp.includes("--no-domain"), "shell --help documents the domain options");
assert.ok(shHelp.includes("--build") && shHelp.includes("--node"), "shell --help documents the methods");
assert.ok(shHelp.includes("--rust"), "shell --help documents --rust");
assert.ok(!/set -euo pipefail/.test(shHelp), "--help does not leak the script body");

// ---- Rust installer (install.rs, option 4) ---------------------------------------
assert.ok(existsSync("install.rs"), "install.rs exists at the repo root");
const rs = read("install.rs");
assert.match(rs, /^\/\/ Sushi — one-click installer written in Rust/m, "install.rs introduces itself as the Rust installer");
assert.match(rs, /^use std::/m, "install.rs uses only the Rust standard library");
assert.ok(!/extern crate|reqwest|tokio|serde/.test(rs), "install.rs has no third-party crates");
assert.match(rs, /MIN_NODE_MAJOR: u32 = 22/, "the Rust installer targets Node 22 or newer");
assert.match(rs, /fn ensure_node\(\) -> NodeRuntime/, "the Rust installer provisions Node.js itself");
assert.ok(!/fn require_node\(/.test(rs), "the Rust installer no longer aborts when Node.js is missing");
assert.match(rs, /SHASUMS256\.txt/, "verifies the Node.js archive against official SHA-256 sums");
assert.match(rs, /\.sushi-node/, "installs Node.js into a user-level directory without root");
assert.match(rs, /"PATH", self\.path\.as_str\(\)/, "puts the bundled Node.js first on PATH for npm");
assert.match(rs, /node-bin/, "records the bundled Node.js path for shell steps");
assert.match(rs, /HEALTH_PATH[^\n]*\/api\/system\/capabilities/, "the Rust installer health-checks the real endpoint");
assert.match(rs, /"ci", "--no-audit", "--no-fund"/, "the Rust installer runs npm ci");
assert.match(rs, /"run", "build"/, "the Rust installer builds before starting");
assert.match(rs, /"--foreground"/, "the Rust installer can run in the foreground");
assert.match(rs, /"--no-start"/, "the Rust installer can install+build without starting");
assert.match(rs, /"--upgrade"/, "the Rust installer can upgrade in place");
assert.match(rs, /SUSHI_AUTH_SECRET=/, "the Rust installer generates the auth secret in .env");
assert.match(rs, /install-method/, "the Rust installer records its install method for upgrades");
assert.match(rs, /Web UI port/, "the Rust installer prompts for the web UI port when omitted");
assert.match(rs, /fn allow_firewall_port/, "the Rust installer opens the host firewall");
assert.match(rs, /fn verify_public_access/, "the Rust installer diagnoses blocked public URLs");
assert.match(rs, /ssh -N -L \{port\}:127\.0\.0\.1:\{port\}/, "the Rust installer offers an SSH tunnel");
assert.match(rs, /fn is_oracle_cloud/, "the Rust installer detects Oracle Cloud");
assert.match(rs, /fn detect_public_ip_uncached/, "the Rust installer detects the public IP from outside the host");
assert.match(
  rs,
  /const PUBLIC_IP_ENDPOINTS[^;]*api\.ipify\.org[^;]*ifconfig\.me\/ip[^;]*icanhazip\.com/s,
  "the Rust installer asks public IP echo services instead of only its private interface"
);
assert.match(rs, /169\.254\.169\.254\/latest\/meta-data\/public-ipv4/, "the Rust installer falls back to cloud metadata");
assert.match(rs, /SUSHI_PUBLIC_IP=<ip>/, "the Rust installer explains the public IP override when detection fails");
assert.match(
  rs,
  /Checkout is not a clean \{\} branch; using the local copy without pulling/,
  "the Rust upgrade reuses a locally modified checkout instead of failing"
);
assert.ok(
  !rs.includes("commit or stash changes and rerun with --upgrade"),
  "the Rust installer no longer tells you to rerun --upgrade on a dirty checkout"
);
// When a Rust compiler is available, prove the single file really compiles and
// runs; environments without rustc still get the source assertions above.
if (spawnSync("rustc", ["--version"], { encoding: "utf8" }).status === 0) {
  const rustTmp = mkdtempSync(join(tmpdir(), "sushi-rust-installer-"));
  try {
    const binary = join(rustTmp, "sushi-installer");
    run("rustc", ["--edition=2021", "-O", "install.rs", "-o", binary]);
    assert.equal(run(binary, ["--version"]).trim(), "Sushi installer (Rust) 1.0.0");
    assert.match(run(binary, ["--help"]), /--upgrade/, "the compiled Rust installer documents its options");
  } finally {
    rmSync(rustTmp, { recursive: true, force: true });
  }
}

// ---- prebuilt compose + image publishing ---------------------------------------
const compose = parseYaml(read("docker-compose.prebuilt.yml")) as {
  services: Record<string, { image?: string; volumes?: string[]; healthcheck?: { test: string[] } }>;
  volumes: Record<string, unknown>;
};
assert.equal(
  compose.services.sushi.image,
  "${SUSHI_IMAGE:-ghcr.io/sarakplaystore/sushi:latest}",
  "pulls the published image by default"
);
assert.deepEqual(compose.services.sushi.volumes, ["sushi-data:/app/data"], "keeps data in a named volume");
assert.equal(compose.services.guacd.image, "guacamole/guacd:1.5.5", "bundles guacd for live RDP");
assert.ok("sushi-data" in compose.volumes, "declares the volume");
assert.ok(compose.services.sushi.healthcheck?.test.join(" ").includes("/api/system/capabilities"), "compose healthcheck");

const workflow = parseYaml(read(".github/workflows/docker-publish.yml")) as {
  on: Record<string, unknown>;
  jobs: Record<string, { permissions?: Record<string, string>; steps: { uses?: string; with?: Record<string, string> }[] }>;
};
assert.ok(workflow.on.push, "publishes on push");
assert.ok("workflow_dispatch" in workflow.on, "can be run manually");
const job = workflow.jobs["build-and-push"];
assert.equal(job.permissions?.packages, "write", "has permission to push to GHCR");
const buildStep = job.steps.find((s) => s.uses?.includes("docker/build-push-action"));
assert.ok(buildStep, "uses build-push-action");
assert.equal(buildStep?.with?.platforms, "linux/amd64,linux/arm64", "multi-arch image");
assert.equal(String(buildStep?.with?.push), "true", "pushes the image");

// The Dockerfile must stay buildable and non-root — the published image depends on it.
const dockerfile = read("Dockerfile");
assert.match(dockerfile, /^FROM node:22-alpine AS deps/m, "Node 22 base");
assert.match(dockerfile, /USER sushi/, "runs as a non-root user");
assert.match(dockerfile, /COPY --from=builder[^\n]*\/app\/public \.\/public/, "ships public assets");
assert.match(dockerfile, /HEALTHCHECK[\s\S]*api\/system\/capabilities/, "image healthcheck");
assert.match(dockerfile, /ENV DATA_DIR=\/app\/data/, "data dir is fixed for the volume mount");

// ---- README install matrix -----------------------------------------------------
const readme = read("README.md");
for (const command of [
  "scripts/install-vps.sh",
  "install.rs",
  "--rust",
  "docker-compose.prebuilt.yml",
  "ghcr.io/sarakplaystore/sushi:latest",
  "python3 install.py",
  "vercel.com/new/clone",
]) {
  assert.ok(readme.includes(command), `README documents: ${command}`);
}
assert.match(readme, /###\s*0\.\s*One-click deploys/, "README leads Quick Start with one-click options");

console.log("One-click installer tests passed.");
