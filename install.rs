// Sushi — one-click installer written in Rust (single file, standard library only).
//
// Compile and run it with:
//
//     rustc --edition=2021 -O install.rs -o sushi-installer
//     ./sushi-installer                 # install + build + start in the background
//     ./sushi-installer --port 8080     # pick a port without prompting
//     ./sushi-installer --foreground    # install + build + run in this terminal
//     ./sushi-installer --no-start      # install + build only
//     ./sushi-installer --upgrade       # upgrade an existing installation in place
//
// This is the same job install.py does — ask for the port, make sure Node.js 22
// is available (installing it automatically into ~/.sushi-node when missing or
// too old, with no root required), download the Sushi source (git clone,
// falling back to the GitHub tarball), `npm ci` + `npm run build`, write/update
// `.env`, start the server in the background, health-check it and print the URL
// — implemented without any third-party crates so a plain `rustc` can build it.
// Sushi itself remains a Node.js/Next.js application; Rust drives the install
// and provisions its Node.js runtime so you don't have to install Node.js first.
//
// Nothing here needs root: it installs into a directory you own (`./sushi` by
// default) and never touches `data/` once it exists, so re-running it upgrades
// the code without deleting your account or encrypted vault.
//
// Sushi is AI-assisted software provided "AS IS", without warranty — see
// DISCLAIMER.md and PRIVACY.md in the repository before exposing it to the internet.

use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, IsTerminal, Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

const REPO: &str = "sarakplaystore/sushi";
const REPO_URL: &str = "https://github.com/sarakplaystore/sushi.git";
const MIN_NODE_MAJOR: u32 = 22;
const NODE_MAJOR_LINE: &str = "latest-v22.x";
const NODE_DIST_BASE: &str = "https://nodejs.org/dist";
const HEALTH_PATH: &str = "/api/system/capabilities";
const DEFAULT_PORT: u16 = 3000;

const USAGE: &str = "\
Sushi installer (Rust) — install, build and start Sushi from source.

Usage: sushi-installer [options]

  --dir PATH        Install directory (default: ./sushi)
  --port PORT       Web UI port (default: PORT env, saved .env port, else 3000;
                    prompted interactively when omitted)
  --host ADDRESS    Bind address (default: 0.0.0.0)
  --data-dir PATH   Where auth.json / vault.enc.json live (default: <dir>/data)
  --branch BRANCH   Git branch or tag to install (default: main)
  --foreground      Keep the server attached to this terminal
  --no-start        Install and build, but do not start the server
  --upgrade         Upgrade an existing installation in place (no prompts;
                    pulls the latest source and restarts)
  --reinstall       Rebuild an existing installation; an already-running
                    recorded process is an error (stop it first)
  --timeout SECONDS Seconds to wait for the health check (default: 180)
  --version         Print the installer version
  -h, --help        Show this help

Compile from source (no crates needed):
  rustc --edition=2021 -O install.rs -o sushi-installer

Node.js 22 is installed automatically when missing or too old (no root needed).
Override the download mirror/directory with SUSHI_NODE_DIST / SUSHI_NODE_DIR.
";

// --------------------------------------------------------------------------- //
// tiny terminal helpers (colour only when attached to a TTY)
// --------------------------------------------------------------------------- //
fn color_enabled() -> bool {
    io::stdout().is_terminal() && env::var_os("NO_COLOR").is_none()
}

fn styled(code: &str, text: &str) -> String {
    if color_enabled() {
        format!("\u{1b}[{code}m{text}\u{1b}[0m")
    } else {
        text.to_string()
    }
}

fn step(message: &str) {
    println!("{} {}", styled("1", "==>"), message);
}

fn ok(message: &str) {
    println!("  {} {}", styled("32", "✔"), message);
}

fn warn(message: &str) {
    println!("  {} {}", styled("33", "!"), message);
}

fn fail(message: &str, hint: Option<&str>) -> ! {
    eprintln!("\n{} {}", styled("31", "✘"), message);
    if let Some(hint) = hint {
        eprintln!("  {hint}");
    }
    std::process::exit(1);
}

// --------------------------------------------------------------------------- //
// arguments
// --------------------------------------------------------------------------- //
#[derive(Clone)]
struct Config {
    dir: String,
    port: Option<String>,
    host: String,
    data_dir: Option<String>,
    branch: String,
    foreground: bool,
    no_start: bool,
    upgrade: bool,
    reinstall: bool,
    timeout: u64,
}

fn parse_args(args: &[String]) -> Config {
    let mut config = Config {
        dir: "sushi".to_string(),
        port: None,
        host: "0.0.0.0".to_string(),
        data_dir: None,
        branch: "main".to_string(),
        foreground: false,
        no_start: false,
        upgrade: false,
        reinstall: false,
        timeout: 180,
    };
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let value = |i: &mut usize, flag: &str| -> String {
            *i += 1;
            match args.get(*i) {
                Some(v) => v.clone(),
                None => fail(
                    &format!("{flag} requires a value."),
                    Some("Run with --help to see the options."),
                ),
            }
        };
        match arg.as_str() {
            "-h" | "--help" => {
                print!("{USAGE}");
                std::process::exit(0);
            }
            "--version" => {
                println!("Sushi installer (Rust) 1.0.0");
                std::process::exit(0);
            }
            "--dir" => config.dir = value(&mut i, arg),
            "--port" => config.port = Some(value(&mut i, arg)),
            "--host" => config.host = value(&mut i, arg),
            "--data-dir" => config.data_dir = Some(value(&mut i, arg)),
            "--branch" => config.branch = value(&mut i, arg),
            "--timeout" => {
                let raw = value(&mut i, arg);
                config.timeout = match raw.parse::<u64>() {
                    Ok(n) => n,
                    Err(_) => fail(
                        &format!("Invalid --timeout '{raw}' (seconds)."),
                        Some("Use a whole number of seconds, e.g. --timeout 300."),
                    ),
                };
            }
            "--foreground" => config.foreground = true,
            "--no-start" => config.no_start = true,
            "--upgrade" => config.upgrade = true,
            "--reinstall" => config.reinstall = true,
            other => fail(
                &format!("Unknown option: {other}"),
                Some("Run with --help to see the options."),
            ),
        }
        i += 1;
    }
    if config.upgrade && config.reinstall {
        fail(
            "--upgrade and --reinstall cannot be combined.",
            Some("Use --upgrade to pull the latest source and restart."),
        );
    }
    config
}

// --------------------------------------------------------------------------- //
// paths and command helpers
// --------------------------------------------------------------------------- //
fn home_dir() -> PathBuf {
    match env::var_os("HOME") {
        Some(home) if !home.is_empty() => PathBuf::from(home),
        _ => PathBuf::from("."),
    }
}

fn expand_path(raw: &str) -> PathBuf {
    if raw == "~" {
        return home_dir();
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return home_dir().join(rest);
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        cwd.join(path)
    }
}

fn is_executable_file(path: &Path) -> bool {
    let metadata = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return false,
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn which(name: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn run_stream(program: &str, args: &[&str], cwd: Option<&Path>, envs: &[(&str, &str)]) -> bool {
    let mut command = Command::new(program);
    command.args(args);
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    for (key, value) in envs {
        command.env(key, value);
    }
    match command.status() {
        Ok(status) => status.success(),
        Err(error) => {
            eprintln!("  Could not run {program}: {error}");
            false
        }
    }
}

fn run_capture(program: &str, args: &[&str], cwd: Option<&Path>) -> Option<String> {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null());
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).to_string())
}

fn ensure_dir(path: &Path, what: &str) {
    if let Err(error) = fs::create_dir_all(path) {
        fail(
            &format!("Could not create {what} at {}: {error}", path.display()),
            Some("Check the permissions of the parent directory and retry."),
        );
    }
}

fn dir_is_empty(path: &Path) -> bool {
    match fs::read_dir(path) {
        Ok(mut entries) => entries.next().is_none(),
        Err(_) => true,
    }
}

// --------------------------------------------------------------------------- //
// Node.js runtime (auto-installs Node.js 22 when missing or too old)
// --------------------------------------------------------------------------- //
struct NodeRuntime {
    // Some(...) when this installer downloaded its own Node.js; None when we
    // use the Node.js already on PATH.
    bin_dir: Option<PathBuf>,
    path: String,
}

impl NodeRuntime {
    fn program(&self, name: &str) -> String {
        match &self.bin_dir {
            Some(dir) => dir.join("bin").join(name).to_string_lossy().to_string(),
            None => name.to_string(),
        }
    }

    // PATH must come first for npm's `#!/usr/bin/env node` scripts.
    fn env_vars(&self) -> Vec<(&str, &str)> {
        let mut vars = vec![("NEXT_TELEMETRY_DISABLED", "1")];
        if self.bin_dir.is_some() {
            vars.push(("PATH", self.path.as_str()));
        }
        vars
    }
}

fn node_major(binary: &str) -> Option<u32> {
    let version = run_capture(binary, &["--version"], None).unwrap_or_default();
    version
        .trim()
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|part| part.parse::<u32>().ok())
        .filter(|major| *major > 0)
}

fn fetch_url(url: &str) -> Option<String> {
    if let Some(curl) = which("curl") {
        if let Some(text) = run_capture(&curl.to_string_lossy(), &["-fsSL", url], None) {
            return Some(text);
        }
    }
    if let Some(wget) = which("wget") {
        return run_capture(&wget.to_string_lossy(), &["-qO-", url], None);
    }
    None
}

fn download_file(url: &str, dest: &Path) -> bool {
    let dest_str = dest.to_string_lossy().to_string();
    if let Some(curl) = which("curl") {
        if run_stream(&curl.to_string_lossy(), &["-fsSL", url, "-o", &dest_str], None, &[]) {
            return true;
        }
    }
    if let Some(wget) = which("wget") {
        return run_stream(&wget.to_string_lossy(), &["-O", &dest_str, url], None, &[]);
    }
    false
}

fn sha256_of_file(path: &Path) -> Option<String> {
    let file = path.to_string_lossy().to_string();
    let output = if which("sha256sum").is_some() {
        run_capture("sha256sum", &[&file], None)
    } else if which("shasum").is_some() {
        run_capture("shasum", &["-a", "256", &file], None)
    } else {
        None
    }?;
    output
        .split_whitespace()
        .next()
        .map(|hex| hex.to_ascii_lowercase())
        .filter(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn node_dist_platform() -> Option<String> {
    let os = run_capture("uname", &["-s"], None)?.trim().to_string();
    let arch = run_capture("uname", &["-m"], None)?.trim().to_string();
    let platform = match (os.as_str(), arch.as_str()) {
        ("Linux", "x86_64" | "amd64") => "linux-x64",
        ("Linux", "aarch64" | "arm64") => "linux-arm64",
        ("Linux", "armv7l" | "armv6l") => "linux-armv7l",
        ("Darwin", "x86_64") => "darwin-x64",
        ("Darwin", "arm64") => "darwin-arm64",
        _ => return None,
    };
    Some(platform.to_string())
}

// Downloads the official Node.js 22 tarball into ~/.sushi-node (or
// $SUSHI_NODE_DIR), verifying its SHA-256 against nodejs.org's SHASUMS256.txt.
fn install_node_22() -> PathBuf {
    if which("curl").is_none() && which("wget").is_none() {
        fail(
            "Node.js 22 is required and neither curl nor wget is available to download it.",
            Some("Install Node.js 22 from https://nodejs.org, or install curl and rerun the installer."),
        );
    }
    let platform = match node_dist_platform() {
        Some(p) => p,
        None => fail(
            "Could not detect a supported platform for the automatic Node.js 22 install.",
            Some("Install Node.js 22 from https://nodejs.org, then rerun the installer."),
        ),
    };
    let dist_base = env::var("SUSHI_NODE_DIST").unwrap_or_else(|_| NODE_DIST_BASE.to_string());
    let dist_base = dist_base.trim_end_matches('/');

    step("Node.js 22 is missing or outdated — installing it automatically (no root needed)…");
    let sums_url = format!("{dist_base}/{NODE_MAJOR_LINE}/SHASUMS256.txt");
    let sums = match fetch_url(&sums_url) {
        Some(text) => text,
        None => fail(
            &format!("Could not fetch {sums_url}."),
            Some("Check your internet connection, or install Node.js 22 from https://nodejs.org and rerun."),
        ),
    };
    let suffix = format!("-{platform}.tar.gz");
    let entry = sums.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?;
        if hash.len() == 64
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
            && name.starts_with("node-v22.")
            && name.ends_with(&suffix)
        {
            Some((hash.to_ascii_lowercase(), name.to_string()))
        } else {
            None
        }
    });
    let (expected, filename) = match entry {
        Some(found) => found,
        None => fail(
            &format!("Could not find a Node.js 22 archive for {platform} in {sums_url}."),
            Some("Install Node.js 22 from https://nodejs.org, then rerun the installer."),
        ),
    };
    let archive_url = format!("{dist_base}/{NODE_MAJOR_LINE}/{filename}");

    let tmp_root = env::temp_dir().join(format!("sushi-node-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp_root);
    ensure_dir(&tmp_root, "temporary directory");
    let archive = tmp_root.join(&filename);
    if !download_file(&archive_url, &archive) {
        let _ = fs::remove_dir_all(&tmp_root);
        fail(
            &format!("Could not download {archive_url}."),
            Some("Check your internet connection, or install Node.js 22 from https://nodejs.org and rerun."),
        );
    }
    let actual = match sha256_of_file(&archive) {
        Some(hash) => hash,
        None => {
            let _ = fs::remove_dir_all(&tmp_root);
            fail(
                "Could not verify the Node.js archive checksum (sha256sum/shasum missing).",
                Some("Install coreutils/busybox (sha256sum) or shasum, or install Node.js 22 from https://nodejs.org."),
            );
        }
    };
    if actual != expected {
        let _ = fs::remove_dir_all(&tmp_root);
        fail(
            "The downloaded Node.js archive failed its SHA-256 checksum verification.",
            Some("Check your network or SUSHI_NODE_DIST mirror, or install Node.js 22 from https://nodejs.org."),
        );
    }

    let extract_dir = tmp_root.join("extract");
    ensure_dir(&extract_dir, "temporary directory");
    let archive_str = archive.to_string_lossy().to_string();
    let extract_str = extract_dir.to_string_lossy().to_string();
    let tar_ok = which("tar").map(|tar| {
        run_stream(
            &tar.to_string_lossy(),
            &["-xzf", &archive_str, "-C", &extract_str],
            None,
            &[],
        )
    });
    if tar_ok != Some(true) {
        let _ = fs::remove_dir_all(&tmp_root);
        fail(
            "Could not extract the Node.js archive.",
            Some("Install tar, or install Node.js 22 from https://nodejs.org and rerun."),
        );
    }
    let unpacked = fs::read_dir(&extract_dir).ok().and_then(|mut entries| {
        entries.find_map(|entry| {
            let entry = entry.ok()?;
            let path = entry.path();
            if path.is_dir() && entry.file_name().to_string_lossy().starts_with("node-v22.") {
                Some(path)
            } else {
                None
            }
        })
    });
    let unpacked = match unpacked {
        Some(path) => path,
        None => {
            let _ = fs::remove_dir_all(&tmp_root);
            fail("The downloaded Node.js archive was empty.", None);
        }
    };

    let node_dir = match env::var("SUSHI_NODE_DIR") {
        Ok(raw) if !raw.trim().is_empty() => expand_path(raw.trim()),
        _ => home_dir().join(".sushi-node"),
    };
    ensure_dir(&node_dir, "Node.js directory");
    // Replace an older bundled runtime (but keep the directory itself).
    if let Ok(entries) = fs::read_dir(&node_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let _ = fs::remove_dir_all(&path);
            } else {
                let _ = fs::remove_file(&path);
            }
        }
    }
    if let Ok(entries) = fs::read_dir(&unpacked) {
        for entry in entries.flatten() {
            move_entry(&entry.path(), &node_dir.join(entry.file_name()));
        }
    }
    let _ = fs::remove_dir_all(&tmp_root);
    ok(&format!(
        "Node.js 22 installed in {} (no root required)",
        node_dir.display()
    ));
    node_dir
}

fn ensure_node() -> NodeRuntime {
    let current_path = env::var("PATH").unwrap_or_default();
    if let Some(node) = which("node") {
        let node_str = node.to_string_lossy().to_string();
        if let Some(major) = node_major(&node_str) {
            if major >= MIN_NODE_MAJOR {
                let version = run_capture(&node_str, &["--version"], None).unwrap_or_default();
                ok(&format!("Node.js {}", version.trim()));
                return NodeRuntime { bin_dir: None, path: current_path };
            }
            warn(&format!(
                "Node.js {major} is too old — Sushi needs Node.js {MIN_NODE_MAJOR}+; installing Node.js 22 automatically…"
            ));
        } else {
            warn("Could not determine the installed Node.js version; installing Node.js 22 automatically…");
        }
    } else {
        warn("Node.js is not installed — installing Node.js 22 automatically…");
    }

    let node_dir = install_node_22();
    let node_dir = if node_dir.is_absolute() {
        node_dir
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(node_dir)
    };
    let bin = node_dir.join("bin");
    let mut path = bin.to_string_lossy().to_string();
    if !current_path.is_empty() {
        path.push(':');
        path.push_str(&current_path);
    }
    let runtime = NodeRuntime { bin_dir: Some(node_dir), path };
    let node_bin = runtime.program("node");
    match node_major(&node_bin) {
        Some(major) if major >= MIN_NODE_MAJOR => {
            let version = run_capture(&node_bin, &["--version"], None).unwrap_or_default();
            ok(&format!("Node.js {} ready", version.trim()));
        }
        _ => fail(
            "The installed Node.js binary is not usable.",
            Some(&format!(
                "Check `{} --version`, or install Node.js 22 from https://nodejs.org.",
                node_bin
            )),
        ),
    }
    runtime
}

// --------------------------------------------------------------------------- //
// .env PORT reading/writing
// --------------------------------------------------------------------------- //
fn parse_env_assignment(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    let trimmed = trimmed.strip_prefix("export ").unwrap_or(trimmed);
    let (key, value) = trimmed.split_once('=')?;
    let value = value.split('#').next().unwrap_or("").trim();
    let value = value.trim_matches(|c| c == '"' || c == '\'');
    Some((key.trim().to_string(), value.to_string()))
}

fn read_saved_port(target: &Path) -> Option<String> {
    let env_path = target.join(".env");
    if fs::symlink_metadata(&env_path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return None;
    }
    let content = fs::read_to_string(&env_path).ok()?;
    let mut port = None;
    for line in content.lines() {
        if let Some((key, value)) = parse_env_assignment(line) {
            if key == "PORT" && !value.is_empty() {
                port = Some(value);
            }
        }
    }
    port
}

fn is_valid_port_value(raw: &str) -> bool {
    !raw.is_empty()
        && raw.bytes().all(|b| b.is_ascii_digit())
        && raw.parse::<u32>().map(|n| (1..=65535).contains(&n)).unwrap_or(false)
}

fn parse_port(raw: &str) -> Option<u16> {
    raw.parse::<u16>().ok().filter(|n| *n >= 1)
}

fn choose_port(config: &Config, target: &Path, interactive: bool) -> u16 {
    if let Some(raw) = &config.port {
        return match parse_port(raw.trim()) {
            Some(port) => port,
            None => fail(
                &format!("Invalid web UI port '{raw}' (choose 1–65535)."),
                Some("Supply a port between 1 and 65535, e.g. --port 8080."),
            ),
        };
    }
    let env_port = env::var("PORT").unwrap_or_default();
    let env_port = env_port.trim();
    if !env_port.is_empty() {
        return match parse_port(env_port) {
            Some(port) => port,
            None => fail(
                &format!("Invalid PORT environment value '{env_port}' (choose 1–65535)."),
                Some("Unset PORT or set it to a number between 1 and 65535."),
            ),
        };
    }

    let saved = read_saved_port(target);
    if let Some(raw) = &saved {
        if !is_valid_port_value(raw) {
            fail(
                &format!("Invalid PORT in {}.", target.join(".env").display()),
                Some("Fix it or supply --port."),
            );
        }
    }
    let default = saved.and_then(|raw| parse_port(&raw)).unwrap_or(DEFAULT_PORT);

    if !interactive || !io::stdin().is_terminal() {
        println!("No interactive terminal; using web UI port {default} (override with --port).");
        return default;
    }
    loop {
        eprint!("Web UI port [{default}]: ");
        if io::stderr().flush().is_err() {
            fail("Port selection cancelled.", None);
        }
        let mut line = String::new();
        match io::stdin().read_line(&mut line) {
            Ok(0) | Err(_) => fail("Port selection cancelled.", None),
            Ok(_) => {}
        }
        let answer = line.trim();
        if answer.is_empty() {
            return default;
        }
        if let Some(port) = parse_port(answer) {
            return port;
        }
        warn("Enter a port from 1 to 65535.");
    }
}

fn random_secret_hex() -> String {
    let mut buf = [0u8; 32];
    let filled = File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut buf))
        .is_ok();
    if !filled {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        let mut state = nanos ^ ((std::process::id() as u64) << 32) ^ 0x9e37_79b9_7f4a_7c15;
        for byte in buf.iter_mut() {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            *byte = (state >> 32) as u8;
        }
    }
    let mut hex = String::with_capacity(buf.len() * 2);
    for byte in buf {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

fn write_env(target: &Path, port: u16) {
    let env_path = target.join(".env");
    if fs::symlink_metadata(&env_path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        fail(
            "Refusing to replace a symlinked .env; use a regular file instead.",
            None,
        );
    }

    if !env_path.is_file() {
        let example = target.join(".env.example");
        if example.is_file() {
            if let Err(error) = fs::copy(&example, &env_path) {
                fail(
                    &format!("Could not create .env from .env.example: {error}"),
                    None,
                );
            }
        }
        let mut file = match OpenOptions::new().create(true).append(true).open(&env_path) {
            Ok(f) => f,
            Err(error) => fail(&format!("Could not create .env: {error}"), None),
        };
        let _ = writeln!(file, "\n# generated by install.rs");
        let _ = writeln!(file, "SUSHI_AUTH_SECRET={}", random_secret_hex());
        let _ = writeln!(file, "PORT={port}");
        ok(&format!("Created .env with a random SUSHI_AUTH_SECRET (port {port})"));
    }

    let content = fs::read_to_string(&env_path).unwrap_or_default();
    let mut lines: Vec<String> = content
        .lines()
        .filter(|line| {
            parse_env_assignment(line)
                .map(|(key, _)| key != "PORT")
                .unwrap_or(true)
        })
        .map(|line| line.to_string())
        .collect();
    lines.push(format!("PORT={port}"));

    let tmp_path = target.join(format!(".env.port.{}", std::process::id()));
    let mut body = lines.join("\n");
    body.push('\n');
    if let Err(error) = fs::write(&tmp_path, body) {
        fail(&format!("Could not update the port in .env: {error}"), None);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
    }
    if let Err(error) = fs::rename(&tmp_path, &env_path) {
        let _ = fs::remove_file(&tmp_path);
        fail(&format!("Could not update the port in .env: {error}"), None);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&env_path, fs::Permissions::from_mode(0o600));
    }
}

fn write_install_marker(target: &Path, node: &NodeRuntime) {
    let dir = target.join(".sushi");
    if fs::create_dir_all(&dir).is_ok() {
        let _ = fs::write(dir.join("install-method"), "rust\n");
        if let Some(bin_dir) = &node.bin_dir {
            // So later shell-based start/upgrade steps find the bundled Node.js.
            let _ = fs::write(
                dir.join("node-bin"),
                format!("{}\n", bin_dir.join("bin").display()),
            );
        }
    }
}

// --------------------------------------------------------------------------- //
// source download (git clone, tarball fallback)
// --------------------------------------------------------------------------- //
fn copy_recursive(source: &Path, dest: &Path) {
    let metadata = match fs::metadata(source) {
        Ok(m) => m,
        Err(_) => return,
    };
    if metadata.is_dir() {
        if fs::create_dir_all(dest).is_err() {
            return;
        }
        if let Ok(entries) = fs::read_dir(source) {
            for entry in entries.flatten() {
                copy_recursive(&entry.path(), &dest.join(entry.file_name()));
            }
        }
    } else if fs::copy(source, dest).is_err() {
        // Cross-device rename fallback is handled by the caller; this is a copy.
    }
}

fn move_entry(source: &Path, dest: &Path) {
    if fs::rename(source, dest).is_err() {
        copy_recursive(source, dest);
        if source.is_dir() {
            let _ = fs::remove_dir_all(source);
        } else {
            let _ = fs::remove_file(source);
        }
    }
}

fn download_source(config: &Config, target: &Path) {
    let package = target.join("package.json");
    let git_dir = target.join(".git");
    if package.exists() || git_dir.exists() {
        ok(&format!("Reusing the existing checkout at {}", target.display()));
        if config.upgrade && git_dir.exists() {
            let git = match which("git") {
                Some(g) => g,
                None => {
                    warn("git is not installed; cannot update the source — continuing with the local copy");
                    return;
                }
            };
            let git_str = git.to_string_lossy().to_string();
            let target_str = target.to_string_lossy().to_string();
            let branch = run_capture(
                &git_str,
                &["-C", &target_str, "rev-parse", "--abbrev-ref", "HEAD"],
                None,
            )
            .unwrap_or_default();
            let changes = run_capture(
                &git_str,
                &[
                    "-C",
                    &target_str,
                    "status",
                    "--porcelain",
                    "--untracked-files=no",
                ],
                None,
            )
            .unwrap_or_default();
            if branch.trim() != config.branch || !changes.trim().is_empty() {
                // Do not kill an upgrade over local changes (they may be the
                // user's own edits or leftovers from an earlier run): reuse the
                // checkout as-is and only skip the pull.
                warn(&format!(
                    "Checkout is not a clean {} branch; using the local copy without pulling. Review it before upgrading.",
                    config.branch
                ));
                for line in changes.lines().take(10) {
                    eprintln!("    {line}");
                }
                return;
            }
            step(&format!("Pulling the latest Sushi ({})…", config.branch));
            if !run_stream(
                &git_str,
                &["-C", &target_str, "pull", "--ff-only"],
                Some(target),
                &[],
            ) {
                warn("Could not git pull — continuing with the local copy");
                return;
            }
            ok("Pulled the latest Sushi");
        } else if config.upgrade {
            warn("Installed from a tarball, so the source cannot be updated automatically — continuing with the local copy.");
        }
        return;
    }

    if target.exists() && !dir_is_empty(target) {
        fail(
            &format!("Install directory {} is not empty and is not a Sushi checkout.", target.display()),
            Some("Choose an empty --dir, or clone Sushi there first."),
        );
    }
    ensure_dir(target, "install directory");

    if let Some(git) = which("git") {
        let git_str = git.to_string_lossy().to_string();
        let target_str = target.to_string_lossy().to_string();
        step(&format!("Downloading Sushi ({}) with git…", config.branch));
        if run_stream(
            &git_str,
            &[
                "clone",
                "--depth",
                "1",
                "--branch",
                &config.branch,
                REPO_URL,
                &target_str,
            ],
            None,
            &[],
        ) {
            ok("Source downloaded");
            return;
        }
        warn("git clone failed — falling back to a GitHub tarball");
        // The target was empty before the clone, so anything in it now is the
        // failed clone's partial output and can be removed safely.
        let _ = fs::remove_dir_all(target);
        ensure_dir(target, "install directory");
    }

    let tarball_url = format!(
        "https://codeload.github.com/{REPO}/tar.gz/refs/heads/{}",
        config.branch
    );
    step(&format!("Downloading Sushi ({}) as a tarball…", config.branch));
    let tmp_root = env::temp_dir().join(format!("sushi-installer-{}", std::process::id()));
    ensure_dir(&tmp_root, "temporary directory");
    let archive = tmp_root.join("sushi.tar.gz");
    let downloaded = if let Some(curl) = which("curl") {
        run_stream(
            &curl.to_string_lossy(),
            &["-fsSL", &tarball_url, "-o", &archive.to_string_lossy()],
            None,
            &[],
        )
    } else if let Some(wget) = which("wget") {
        run_stream(
            &wget.to_string_lossy(),
            &["-O", &archive.to_string_lossy(), &tarball_url],
            None,
            &[],
        )
    } else {
        false
    };
    if !downloaded {
        let _ = fs::remove_dir_all(&tmp_root);
        fail(
            &format!("Could not download {tarball_url}"),
            Some(&format!(
                "Check your internet connection, install git or curl, or clone manually: git clone {REPO_URL}"
            )),
        );
    }
    let extract_dir = tmp_root.join("extract");
    ensure_dir(&extract_dir, "temporary directory");
    let tar_ok = which("tar").map(|tar| {
        run_stream(
            &tar.to_string_lossy(),
            &[
                "-xzf",
                &archive.to_string_lossy(),
                "-C",
                &extract_dir.to_string_lossy(),
            ],
            None,
            &[],
        )
    });
    if tar_ok != Some(true) {
        let _ = fs::remove_dir_all(&tmp_root);
        fail(
            "Could not extract the downloaded Sushi archive.",
            Some("Install tar, or clone the repository with git instead."),
        );
    }
    let source = fs::read_dir(&extract_dir)
        .ok()
        .and_then(|mut entries| {
            entries.find_map(|entry| {
                let entry = entry.ok()?;
                let path = entry.path();
                if path.is_dir() && entry.file_name().to_string_lossy() != "__MACOSX" {
                    Some(path)
                } else {
                    None
                }
            })
        });
    let source = match source {
        Some(s) => s,
        None => {
            let _ = fs::remove_dir_all(&tmp_root);
            fail("The downloaded archive was empty.", None);
        }
    };
    if let Ok(entries) = fs::read_dir(&source) {
        for entry in entries.flatten() {
            move_entry(&entry.path(), &target.join(entry.file_name()));
        }
    }
    let _ = fs::remove_dir_all(&tmp_root);
    ok("Source downloaded");
}

// --------------------------------------------------------------------------- //
// stopping a previous instance (upgrade / reinstall handling)
// --------------------------------------------------------------------------- //
fn pid_alive(pid: u32) -> bool {
    Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn process_group_id(pid: u32) -> Option<u32> {
    // /proc/<pid>/stat: "pid (comm) state ppid pgrp …" — comm may contain
    // spaces or parentheses, so parse from the last ')'.
    let text = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = text.rsplit_once(')')?.1;
    let fields: Vec<&str> = rest.split_whitespace().collect();
    fields.get(2)?.parse::<u32>().ok()
}

fn group_alive(pgid: u32) -> bool {
    Command::new("kill")
        .args(["-0", "--", &format!("-{pgid}")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn signal_recorded(pid: u32, signal: &str) {
    // Background installs start `npm start` as a process-group leader, so the
    // group must be signalled: TERM to the npm wrapper alone orphans the node
    // server child, which then keeps holding the port. procps `kill` needs
    // the `--` before a negative PGID or it never reaches the group.
    let args: Vec<String> = if process_group_id(pid) == Some(pid) {
        vec![signal.to_string(), "--".to_string(), format!("-{pid}")]
    } else {
        vec![signal.to_string(), pid.to_string()]
    };
    let _ = Command::new("kill")
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn recorded_still_alive(pid: u32, pgid: Option<u32>) -> bool {
    pid_alive(pid) || pgid.map(group_alive).unwrap_or(false)
}

fn pid_looks_like_sushi(pid: u32) -> bool {
    // On Linux /proc is available; elsewhere we cannot check and behave like
    // the shell installer (trust the recorded PID).
    if let Ok(bytes) = fs::read(format!("/proc/{pid}/cmdline")) {
        if bytes.is_empty() {
            return true;
        }
        let text = String::from_utf8_lossy(&bytes);
        return text.contains("next")
            || text.contains("sushi")
            || text.contains("node")
            || text.contains("npm");
    }
    true
}

fn read_pid_file(path: &Path) -> Option<u32> {
    let text = fs::read_to_string(path).ok()?;
    text.trim().parse::<u32>().ok()
}

fn recorded_pids(target: &Path) -> Vec<u32> {
    let mut pids: Vec<u32> = Vec::new();
    for path in [
        target.join(".sushi").join("sushi.pid"),
        target.join("sushi.pid"),
    ] {
        if let Some(pid) = read_pid_file(&path) {
            if pid_alive(pid) && pid_looks_like_sushi(pid) && !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }
    pids
}

fn stop_existing(target: &Path, config: &Config) {
    let pids = recorded_pids(target);
    if pids.is_empty() {
        return;
    }
    if config.reinstall {
        fail(
            "A process recorded by this installer is still running.",
            Some("Stop the existing Sushi service yourself, then rerun with --reinstall."),
        );
    }
    if !config.upgrade {
        return;
    }
    for pid in &pids {
        warn(&format!("Stopping the previous Sushi process (pid {pid})…"));
        let pgid = process_group_id(*pid).filter(|g| *g == *pid);
        signal_recorded(*pid, "-TERM");
        let mut stopped = false;
        for _ in 0..25 {
            if !recorded_still_alive(*pid, pgid) {
                stopped = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        if !stopped && recorded_still_alive(*pid, pgid) {
            signal_recorded(*pid, "-9");
        }
    }
}

fn check_port_free(port: u16) {
    match TcpListener::bind(("127.0.0.1", port)) {
        Ok(_) => {}
        Err(error) => fail(
            &format!("Port {port} is already in use ({error})."),
            Some("Stop the existing service or choose a free port with --port."),
        ),
    }
}

// --------------------------------------------------------------------------- //
// health check + summary
// --------------------------------------------------------------------------- //
fn health_is_sushi(port: u16) -> bool {
    let mut stream = match TcpStream::connect(("127.0.0.1", port)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let request = format!("GET {HEALTH_PATH} HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut body = String::new();
    let _ = stream.take(64 * 1024).read_to_string(&mut body);
    let compact: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("\"mode\":\"vps\"") && compact.contains("\"websocketSsh\":true")
}

fn tail_lines(path: &Path, count: usize) -> String {
    let content = fs::read_to_string(path).unwrap_or_default();
    let lines: Vec<&str> = content.lines().collect();
    let start = lines.len().saturating_sub(count);
    lines[start..].join("\n")
}

fn wait_for_health(child: &mut Child, port: u16, timeout_seconds: u64, log_path: &Path) -> bool {
    step(&format!("Waiting for Sushi to answer on port {port}…"));
    let deadline = Instant::now() + Duration::from_secs(timeout_seconds);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                eprintln!("  Sushi exited early with {}.", status);
                let tail = tail_lines(log_path, 30);
                if !tail.trim().is_empty() {
                    eprintln!("{tail}");
                }
                return false;
            }
            Ok(None) => {}
            Err(_) => return false,
        }
        if health_is_sushi(port) {
            ok("Healthy — Sushi is answering");
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

fn parse_ipv4_octets(raw: &str) -> Option<[u8; 4]> {
    let mut octets = [0u8; 4];
    let mut parts = raw.trim().split('.');
    for slot in octets.iter_mut() {
        let part = parts.next()?;
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *slot = (part.parse::<u16>().ok().filter(|n| *n <= 255)?) as u8;
    }
    if parts.next().is_some() {
        return None;
    }
    Some(octets)
}

fn is_private_ipv4(raw: &str) -> bool {
    let octets = match parse_ipv4_octets(raw) {
        Some(o) => o,
        None => return false,
    };
    octets[0] == 0
        || octets[0] == 10
        || octets[0] == 127
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        || (octets[0] == 169 && octets[1] == 254)
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168)
}

/// External "what is my IP" services, tried in order with short timeouts.
/// Behind cloud NAT (e.g. Oracle Cloud's 10.0.0.x VCN) the local interface
/// address is private, so only an outside echo service reveals the public IP.
const PUBLIC_IP_ENDPOINTS: &[&str] = &[
    "https://api.ipify.org",
    "https://ifconfig.me/ip",
    "https://icanhazip.com",
    "https://checkip.amazonaws.com",
];

fn first_ipv4_line(text: &str) -> Option<String> {
    for line in text.lines() {
        let candidate = line.trim();
        if parse_ipv4_octets(candidate).is_some() {
            return Some(candidate.to_string());
        }
    }
    None
}

fn detect_public_ip_uncached() -> Option<String> {
    if let Ok(override_ip) = env::var("SUSHI_PUBLIC_IP") {
        let candidate = override_ip.trim().to_string();
        if parse_ipv4_octets(&candidate).is_some() {
            return Some(candidate);
        }
        warn(&format!("Ignoring SUSHI_PUBLIC_IP={candidate} (not an IPv4 address); detecting it instead."));
    }
    for &endpoint in PUBLIC_IP_ENDPOINTS {
        if let Some(body) = run_capture("curl", &["-fsS", "-m", "3", endpoint], None) {
            if let Some(ip) = first_ipv4_line(&body) {
                return Some(ip);
            }
        }
    }
    // Cloud metadata fallback when outbound echo lookups are blocked.
    // (Oracle Cloud IMDS exposes only the private VCN IP; its NAT is 1:1 so
    // the echo services above are what reveal the public address there.)
    for (headers, url) in [
        (&[][..], "http://169.254.169.254/latest/meta-data/public-ipv4"),
        (
            &["Metadata-Flavor: Google"][..],
            "http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip",
        ),
        (
            &["Metadata: true"][..],
            "http://169.254.169.254/metadata/instance/network/interface/0/ipv4/ipAddress/0/publicIp?api-version=2021-02-01&format=text",
        ),
    ] {
        let mut args = vec!["-fsS", "-m", "2"];
        for &header in headers {
            args.push("-H");
            args.push(header);
        }
        args.push(url);
        if let Some(body) = run_capture("curl", &args, None) {
            if let Some(ip) = first_ipv4_line(&body) {
                return Some(ip);
            }
        }
    }
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:80").ok()?;
    let local = socket.local_addr().ok()?.ip().to_string();
    if parse_ipv4_octets(&local).is_some() && local != "0.0.0.0" {
        Some(local)
    } else {
        None
    }
}

fn detect_public_ip() -> Option<String> {
    static CACHE: OnceLock<Option<String>> = OnceLock::new();
    CACHE.get_or_init(detect_public_ip_uncached).clone()
}

fn run_firewall_cmd(script: &str, interactive: bool) -> Option<String> {
    let mut command = Command::new("sh");
    command.args(["-c", script]);
    command.stdout(Stdio::piped());
    command.stdin(if interactive {
        Stdio::inherit()
    } else {
        Stdio::null()
    });
    // Keep sudo's password prompt visible when running interactively.
    command.stderr(if interactive {
        Stdio::inherit()
    } else {
        Stdio::piped()
    });
    let output = command.spawn().ok()?.wait_with_output().ok()?;
    if output.status.success() {
        Some(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        None
    }
}

fn is_oracle_cloud() -> bool {
    for path in [
        "/sys/class/dmi/id/product_name",
        "/sys/class/dmi/id/sys_vendor",
        "/etc/oci-hostname.conf",
    ] {
        if let Ok(content) = fs::read_to_string(path) {
            if content.to_lowercase().contains("oracle") || path == "/etc/oci-hostname.conf" {
                return true;
            }
        }
    }
    run_capture(
        "curl",
        &[
            "-fsS",
            "-m",
            "2",
            "-H",
            "Authorization: Bearer Oracle",
            "http://169.254.169.254/opc/v2/instance/",
        ],
        None,
    )
    .is_some()
}

/// Best-effort: allow inbound TCP `port` in the host firewall (never fatal).
/// Cloud provider firewalls (Oracle Cloud VCN / NSG, AWS security groups, ...)
/// live outside the VPS and are explained separately.
fn allow_firewall_port(port: u16) {
    let interactive = run_capture("sh", &["-c", "[ -t 0 ] || [ -r /dev/tty ]"], None).is_some();
    let sudo = match run_capture("id", &["-u"], None) {
        Some(uid) if uid.trim() == "0" => "",
        // Prompt for the sudo password when a terminal exists (Oracle Cloud
        // Ubuntu's default user needs one); never block in an unattended run.
        _ if interactive => "sudo ",
        _ => "sudo -n ",
    };
    let sh = |script: &str| run_firewall_cmd(script, interactive);

    if sh(&format!("{sudo}ufw status 2>/dev/null"))
        .map(|status| status.to_lowercase().contains("status: active"))
        .unwrap_or(false)
    {
        let status = sh(&format!("{sudo}ufw status 2>/dev/null")).unwrap_or_default();
        let allowed = status.lines().any(|line| {
            let lower = line.to_lowercase();
            lower.contains("allow in")
                && (lower.contains(&format!("{port}/tcp")) || lower.contains(&format!(" {port} ")))
        });
        if !allowed {
            if sh(&format!("{sudo}ufw allow {port}/tcp >/dev/null 2>&1")).is_some() {
                ok(&format!("UFW: allowed inbound TCP {port}"));
            } else {
                warn(&format!("UFW: could not allow TCP {port} (run: sudo ufw allow {port}/tcp)"));
            }
        }
        return;
    }

    if sh(&format!("{sudo}firewall-cmd --state 2>/dev/null"))
        .map(|state| state.trim().eq_ignore_ascii_case("running"))
        .unwrap_or(false)
    {
        if sh(&format!(
            "{sudo}firewall-cmd --permanent --add-port={port}/tcp >/dev/null 2>&1 && {sudo}firewall-cmd --reload >/dev/null 2>&1"
        ))
        .is_some()
        {
            ok(&format!("firewalld: allowed inbound TCP {port}"));
        } else {
            warn(&format!(
                "firewalld: could not allow TCP {port} (run: sudo firewall-cmd --permanent --add-port={port}/tcp && sudo firewall-cmd --reload)"
            ));
        }
        return;
    }

    if let Some(rules) = sh(&format!("{sudo}iptables -S INPUT 2>/dev/null")) {
        let restricts = rules.lines().any(|line| {
            (line.starts_with("-P INPUT DROP") || line.starts_with("-P INPUT REJECT"))
                || (line.starts_with("-A INPUT")
                    && (line.contains("-j DROP") || line.contains("-j REJECT")))
        });
        if restricts {
            let allowed = sh(&format!(
                "{sudo}iptables -C INPUT -p tcp --dport {port} -j ACCEPT >/dev/null 2>&1"
            ))
            .is_some();
            if !allowed {
                if sh(&format!(
                    "{sudo}iptables -I INPUT -p tcp --dport {port} -j ACCEPT >/dev/null 2>&1"
                ))
                .is_some()
                {
                    ok(&format!("iptables: allowed inbound TCP {port}"));
                    let _ = sh(&format!("{sudo}netfilter-persistent save >/dev/null 2>&1"));
                } else {
                    warn(&format!(
                        "iptables: could not allow TCP {port} (run: sudo iptables -I INPUT -p tcp --dport {port} -j ACCEPT)"
                    ));
                }
            }
        }
    }
}

/// The health check only proves localhost works. Also try the printed public URL
/// so a blocked cloud/OS firewall is called out before the user opens a browser.
fn verify_public_access(config: &Config, port: u16) {
    allow_firewall_port(port);
    if config.host != "0.0.0.0" && config.host != "::" {
        return;
    }
    let detected = match detect_public_ip() {
        Some(ip) if !is_private_ipv4(&ip) => ip,
        _ => return,
    };
    let url = format!("http://{detected}:{port}{HEALTH_PATH}");
    if run_capture("curl", &["-fsS", "-m", "5", "--noproxy", "*", url.as_str()], None)
        .map(|body| body.contains("\"mode\""))
        .unwrap_or(false)
    {
        ok(&format!("Public link answered from this host: http://{detected}:{port}"));
        return;
    }
    let ssh_user = env::var("SUDO_USER")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| env::var("USER").ok().filter(|s| !s.is_empty()))
        .or_else(|| env::var("LOGNAME").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "ubuntu".to_string());
    warn(&format!(
        "Could not reach http://{detected}:{port} from this host — if your browser cannot open it, a firewall is blocking TCP {port}."
    ));
    println!();
    println!("  Open it right now over SSH (port 22 is already allowed — no firewall changes):");
    println!("    On your computer:  ssh -N -L {port}:127.0.0.1:{port} {ssh_user}@{detected}");
    println!("    Then in Safari:    http://localhost:{port}");
    println!();
    println!("  To expose the public link directly, allow inbound TCP {port} in BOTH layers:");
    if is_oracle_cloud() {
        println!("    • Oracle Cloud Console → Networking → Virtual cloud networks → your VCN");
        println!("      → Security Lists (or Network Security Groups) → Add Ingress Rule:");
        println!("      Source CIDR 0.0.0.0/0, IP Protocol TCP, Destination Port Range {port}, Stateless off.");
        println!("    • OS firewall (Oracle Ubuntu images also block custom ports with iptables):");
        println!("      sudo iptables -I INPUT -p tcp --dport {port} -j ACCEPT && sudo netfilter-persistent save");
    } else {
        println!("    • Cloud firewall: allow inbound TCP {port} (security list / NSG / security group).");
        println!("    • OS firewall:    sudo ufw allow {port}/tcp  |  sudo firewall-cmd --permanent --add-port={port}/tcp && sudo firewall-cmd --reload  |  sudo iptables -I INPUT -p tcp --dport {port} -j ACCEPT");
    }
}

fn print_summary(config: &Config, target: &Path, port: u16, data_dir: &Path, pid: Option<u32>) {
    println!();
    println!("  {}", styled("1;32", "Sushi is up."));
    let wildcard = config.host == "0.0.0.0" || config.host == "::";
    let shown_host = if wildcard { "localhost".to_string() } else { config.host.clone() };
    let local_url = format!("http://{shown_host}:{port}");
    if wildcard {
        match detect_public_ip() {
            Some(ip) if !is_private_ipv4(&ip) => {
                println!("  Open:      {}", styled("1", &format!("http://{ip}:{port}")));
                println!("  Local:     {local_url}");
            }
            Some(ip) => {
                println!("  Open:      {}", styled("1", &local_url));
                println!("  Note:      this host's own address is http://{ip}:{port} (private — open your provider's public IP instead, or set SUSHI_PUBLIC_IP=<ip> and rerun)");
            }
            None => {
                println!("  Open:      {}", styled("1", &local_url));
                println!("  Note:      could not detect the public IP — open your provider's public IP, or set SUSHI_PUBLIC_IP=<ip> and rerun");
            }
        }
    } else {
        println!("  Open:      {}", styled("1", &local_url));
    }
    println!("  Directory: {}", target.display());
    println!(
        "  Data:      {}  (back this up — account + encrypted vault)",
        data_dir.display()
    );
    println!();
    if config.foreground {
        println!("  Stop:      Ctrl+C");
    } else {
        match pid {
            Some(pid) => println!("  Stop:      kill -TERM -{pid}"),
            None => println!(
                "  Stop:      kill $(cat {})",
                target.join(".sushi").join("sushi.pid").display()
            ),
        }
        println!(
            "  Logs:      tail -f {}",
            target.join(".sushi").join("sushi.log").display()
        );
    }
    println!();
    println!("  First visit asks you to create the admin account — do that immediately,");
    println!("  and put HTTPS in front of it before exposing it to the internet.");
    println!();
    println!("  Sushi is AI-assisted software provided \"AS IS\", without warranty.");
    println!("  See DISCLAIMER.md and PRIVACY.md.");
    println!();
}

// --------------------------------------------------------------------------- //
// install flow
// --------------------------------------------------------------------------- //
fn run(config: Config) {
    println!();
    println!("  {}", styled("1", "Sushi installer (Rust)"));
    println!("  self-hosted web SSH · SFTP · RDP workspace");
    println!();

    let target = expand_path(&config.dir);
    step(&format!("Install directory: {}", target.display()));

    if config.upgrade {
        let package = target.join("package.json");
        let env_file = target.join(".env");
        if !package.is_file() || !env_file.is_file() {
            fail(
                &format!("No existing Sushi installation found at {}. Run the installer without --upgrade first.", target.display()),
                None,
            );
        }
        // No prompts on upgrade: keep the saved port unless overridden.
        let saved = read_saved_port(&target);
        if let Some(raw) = &saved {
            if !is_valid_port_value(raw) {
                fail(
                    &format!("Invalid PORT in {}.", env_file.display()),
                    Some("Fix it or supply --port."),
                );
            }
        }
        let port = match &config.port {
            Some(raw) => match parse_port(raw.trim()) {
                Some(p) => p,
                None => fail(&format!("Invalid web UI port '{raw}' (choose 1–65535)."), None),
            },
            None => saved.and_then(|raw| parse_port(&raw)).unwrap_or(DEFAULT_PORT),
        };
        println!("  Port {port} · Method: rust · Upgrade");
        run_install(&config, &target, port);
        return;
    }

    let port = choose_port(&config, &target, true);
    println!("  Port {port} · Method: rust");
    run_install(&config, &target, port);
}

fn run_install(config: &Config, target: &Path, port: u16) {
    stop_existing(target, config);
    let node = ensure_node();
    download_source(config, target);

    let npm_env = node.env_vars();
    let npm = node.program("npm");

    if config.upgrade || config.reinstall || !target.join("node_modules").is_dir() {
        step("Installing dependencies (npm ci) — this takes a minute…");
        if !run_stream(&npm, &["ci", "--no-audit", "--no-fund"], Some(target), &npm_env) {
            warn("npm ci failed — retrying with npm install");
            if !run_stream(&npm, &["install", "--no-audit", "--no-fund"], Some(target), &npm_env) {
                fail(
                    "Could not install dependencies.",
                    Some("Check that npm can reach registry.npmjs.org."),
                );
            }
        }
        ok("Dependencies installed");
    } else {
        ok("Dependencies already installed");
    }

    step("Building the production bundle (this is the slow part, ~1–3 min)…");
    if !run_stream(&npm, &["run", "build"], Some(target), &npm_env) {
        fail(
            "The build failed.",
            Some("Re-run with `npm run build` inside the directory to see the full error."),
        );
    }
    ok("Build complete");

    write_env(target, port);
    write_install_marker(target, &node);

    if config.no_start {
        println!();
        println!("  Installed and built (not started). Directory: {}", target.display());
        println!("  Start it with: cd {} && {} start", target.display(), npm);
        return;
    }

    check_port_free(port);

    let data_dir = match &config.data_dir {
        Some(raw) => expand_path(raw),
        None => target.join("data"),
    };
    ensure_dir(&data_dir, "data directory");

    let port_string = port.to_string();
    let data_string = data_dir.to_string_lossy().to_string();
    let host = config.host.clone();
    let mut serve_env: Vec<(&str, &str)> = vec![
        ("NODE_ENV", "production"),
        ("HOST", host.as_str()),
        ("PORT", port_string.as_str()),
        ("DATA_DIR", data_string.as_str()),
    ];
    serve_env.extend(node.env_vars());

    if config.foreground {
        step(&format!(
            "Starting Sushi in the foreground on http://{}:{} (Ctrl+C to stop)",
            config.host, port
        ));
        let mut command = Command::new(&npm);
        command.arg("start").current_dir(target);
        for (key, value) in &serve_env {
            command.env(key, value);
        }
        let status = match command.status() {
            Ok(s) => s,
            Err(error) => fail(&format!("Could not start Sushi: {error}"), None),
        };
        std::process::exit(status.code().unwrap_or(1));
    }

    let log_dir = target.join(".sushi");
    ensure_dir(&log_dir, "log directory");
    let log_path = log_dir.join("sushi.log");
    let log_file = match OpenOptions::new().create(true).append(true).open(&log_path) {
        Ok(f) => f,
        Err(error) => fail(&format!("Could not open {}: {error}", log_path.display()), None),
    };
    let log_for_stderr = match log_file.try_clone() {
        Ok(f) => f,
        Err(error) => fail(&format!("Could not open {}: {error}", log_path.display()), None),
    };

    step(&format!("Starting Sushi in the background (log: {})", log_path.display()));
    let mut command = Command::new(&npm);
    command
        .arg("start")
        .current_dir(target)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_for_stderr));
    for (key, value) in &serve_env {
        command.env(key, value);
    }
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    let mut child: Child = match command.spawn() {
        Ok(c) => c,
        Err(error) => fail(&format!("Could not start Sushi: {error}"), None),
    };
    let pid = child.id();
    let _ = fs::write(log_dir.join("sushi.pid"), format!("{pid}\n"));
    let _ = fs::write(target.join("sushi.pid"), format!("{pid}\n"));

    if !wait_for_health(&mut child, port, config.timeout, &log_path) {
        fail(
            "Sushi did not become healthy in time.",
            Some(&format!(
                "Check {}, then retry with --foreground to see the output live.",
                log_path.display()
            )),
        );
    }

    print_summary(config, target, port, &data_dir, Some(pid));
    verify_public_access(config, port);
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let config = parse_args(&args);
    run(config);
}
