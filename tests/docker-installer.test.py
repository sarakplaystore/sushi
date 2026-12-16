#!/usr/bin/env python3
"""Exercise the Linux installer with fake Docker and a real interactive TTY.

No Docker daemon, root access, network, or host service changes are required.
"""
import fcntl
import os
import pty
import select
import shlex
import subprocess
import tempfile
import termios
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts/install-vps.sh"


class ReadmeInstallTest(unittest.TestCase):
    def test_one_click_command_is_prominent_and_links_to_details(self):
        readme = (ROOT / "README.md").read_text()
        heading = "## One-click Docker install"
        command = "curl -fsSL https://raw.githubusercontent.com/sarakplaystore/sushi/main/scripts/install-vps.sh | bash"
        self.assertLess(readme.index(heading), readme.index("## Features"))
        top_section = readme.split(heading, 1)[1].split("\n## ", 1)[0]
        self.assertIn(command, top_section)
        self.assertIn("3000", top_section)
        self.assertIn("#quick-start", top_section)
        self.assertIn("--uninstall --dir ~/sushi --prebuilt", top_section)
        self.assertIn("#uninstall-methods-and-precautions", top_section)
        uninstall = readme.split("### Uninstall methods and precautions", 1)[1].split("\n### ", 1)[0]
        for method in ("--prebuilt", "--build", "--node"):
            self.assertIn(f"--uninstall --dir ~/sushi {method}", uninstall)
        self.assertIn("**not deleted**", uninstall)
        self.assertIn("HTTPS", top_section)
        self.assertIn("#one-click-docker-install", readme.split("## Quick Start", 1)[1])


class InstallerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.target = self.root / "sushi"
        self.target.mkdir()
        for name in ("package.json", ".env.example", "docker-compose.yml", "docker-compose.prebuilt.yml"):
            (self.target / name).write_text((ROOT / name).read_text())
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "calls"
        self.unit = self.root / "unit"
        self.fake("id", 'if [ "$1" = "-u" ]; then echo 0; else echo test; fi')
        # Deterministic addressing: no public IP in the sandbox, so the summary
        # keeps the "<your-vps-ip>" placeholder unless a test supplies one.
        self.fake("ip", '''case "$*" in
  *"route get"*) echo "1.1.1.1 via 10.0.0.1 dev eth0 src 10.0.0.5 uid 0" ;;
esac''')
        self.fake("hostname", 'echo "10.0.0.5"')
        self.fake("getent", "exit 1")
        self.fake("caddy", 'printf "caddy %s\\n" "$*" >> "$TEST_LOG"')
        self.fake("docker", '''printf "docker PORT=%s %s\\n" "${PORT-}" "$*" >> "$TEST_LOG"
if [ "$1" = info ] && [ "${TEST_INFO_FAIL:-0}" = 1 ]; then exit 1; fi
if [ "$1" = inspect ]; then [ "${TEST_RUNNING:-0}" = 1 ] && echo true; exit 0; fi
if [ "$1" = compose ] && [ "$2" = version ] && [ "${TEST_NO_V2:-0}" = 1 ]; then exit 1; fi''')
        self.fake("curl", '''printf "curl %s\\n" "$*" >> "$TEST_LOG"
if [ "${TEST_CURL_IP+x}" ]; then
  case "$*" in
    *ipify*|*ifconfig*|*icanhazip*) printf '%s' "$TEST_CURL_IP"; exit 0 ;;
  esac
fi
if [ "${TEST_CURL_RESPONSE+x}" ]; then printf '%s' "$TEST_CURL_RESPONSE"
else printf '%s' '{"mode":"vps","websocketSsh":true}'; fi''')
        self.fake("sleep", "exit 0")
        self.fake("systemctl", 'printf "systemctl %s\\n" "$*" >> "$TEST_LOG"')
        self.fake("tee", 'cat > "$TEST_UNIT"')
        self.env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
                    "TEST_LOG": str(self.log), "TEST_UNIT": str(self.unit)}
        self.env.pop("PORT", None)
        self.env.pop("SUSHI_DIR", None)

    def tearDown(self):
        self.tmp.cleanup()

    def fake(self, name, body):
        path = self.bin / name
        path.write_text("#!/bin/sh\nset -e\n" + body + "\n")
        path.chmod(0o755)

    def run_installer(self, *args, env=None):
        return subprocess.run(["bash", str(SCRIPT), "--dir", str(self.target), *args],
                              env=env or self.env, text=True, capture_output=True, timeout=20)

    PROMPT_PATTERNS = (b"Uninstall Sushi while preserving data? [y/N]:", b"Reinstall Sushi while preserving data? [y/N]:", b"Web UI port [", b"Install method [",
                       b"Domain for HTTPS (optional, Enter to skip):",
                       b"Continue and potentially restart it? [y/N]:",
                       b"Fall back to building from source (--build) instead? [y/N]:")

    @staticmethod
    def answer_new_prompts(master, output, answers, sent):
        """Send queued answers for each new prompt that appears, in order."""
        prompts = sum(output.count(pattern) for pattern in InstallerTest.PROMPT_PATTERNS)
        while prompts > sent:
            try:
                answer = next(answers)
            except StopIteration:
                break
            os.write(master, (answer + "\n").encode())
            sent += 1
        return sent

    def run_piped_tty(self, answers, *args, env=None):
        master, slave = pty.openpty()
        cmd = f"cat {shlex.quote(str(SCRIPT))} | bash -s -- --dir {shlex.quote(str(self.target))} " + " ".join(map(shlex.quote, args))
        def setup():
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        proc = subprocess.Popen(["bash", "-c", cmd], stdin=slave, stdout=slave, stderr=slave,
                                env=env or self.env, preexec_fn=setup, close_fds=True)
        os.close(slave)
        output = b""
        answers = iter(answers)
        sent = 0
        try:
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                readable, _, _ = select.select([master], [], [], 0.1)
                if readable:
                    try:
                        chunk = os.read(master, 65536)
                    except OSError:
                        break
                    if not chunk:
                        break
                    output += chunk
                    sent = self.answer_new_prompts(master, output, answers, sent)
                if proc.poll() is not None and not readable:
                    break
            proc.wait(timeout=3)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            os.close(master)
        return proc.returncode, output.decode(errors="replace")

    def test_piped_interactive_prompt_validates_and_persists_port(self):
        code, output = self.run_piped_tty(["0", "8088", "2", ""])
        self.assertEqual(code, 0, output)
        self.assertIn("Web UI port [3000]", output)
        self.assertIn("Enter a port from 1 to 65535", output)
        self.assertIn("Install method [prebuilt]", output)
        self.assertIn("http://<your-vps-ip>:8088", output)
        content = (self.target / ".env").read_text()
        self.assertEqual([x for x in content.splitlines() if x.startswith("PORT=")], ["PORT=8088"])
        self.assertIn("docker PORT=8088 compose up -d --build", self.log.read_text())
        self.assertIn("127.0.0.1:8088/api/system/capabilities", self.log.read_text())
        self.assertEqual((self.target / ".env").stat().st_mode & 0o777, 0o600)

    def test_method_enter_accepts_the_spec_checked_default_that_fits(self):
        # Enter → the VPS spec check picked the prebuilt image and says so.
        code, output = self.run_piped_tty(["", ""], "--port", "8088")
        self.assertEqual(code, 0, output)
        self.assertIn("Install method [prebuilt]", output)
        self.assertIn("VPS check", output)
        self.assertIn("fits this VPS", output)
        self.assertIn("docker PORT=8088 compose -f docker-compose.prebuilt.yml up -d",
                      self.log.read_text())

    def test_method_enter_falls_back_to_node_install_on_a_small_vps(self):
        # Docker works, but a 512 MB VPS is below the prebuilt minimums:
        # Enter must pick the lighter Node.js install instead of starving it.
        self.fake("npm", "exit 1")  # fail fast instead of a real npm ci
        code, output = self.run_piped_tty(
            ["", ""], "--port", "8088",
            env={**self.env, "SUSHI_ASSUME_RAM_MB": "512"},
        )
        self.assertEqual(code, 1, output)
        self.assertIn("Install method [node]", output)
        self.assertIn("VPS check", output)
        self.assertIn("below the Docker minimums", output)
        self.assertIn("Dependency installation failed", output)  # reached the node path

    def test_explicit_heavy_choice_warns_but_runs_on_a_small_vps(self):
        # Typing 2 (build) on a tiny VPS still works — with a warning first.
        code, output = self.run_piped_tty(
            ["2", ""], "--port", "8088",
            env={**self.env, "SUSHI_ASSUME_RAM_MB": "512"},
        )
        self.assertEqual(code, 0, output)
        self.assertIn("Install method [node]", output)  # default already fell back
        self.assertIn("≥3072 MB RAM", output)
        self.assertIn("it may fail", output)
        self.assertIn("docker PORT=8088 compose up -d --build", self.log.read_text())

    def test_summary_shows_the_detected_public_ip_link(self):
        result = self.run_installer("--port", "4321", "--build",
                                    env={**self.env, "TEST_CURL_IP": "203.0.113.7"})
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("http://203.0.113.7:4321", result.stdout)
        self.assertIn("Sushi is up!", result.stdout)
        self.assertNotIn("<your-vps-ip>", result.stdout)
        self.assertIn("curl -fsS -m 4 https://api.ipify.org", self.log.read_text())
        # The direct IP link is still printed when HTTPS is layered on top.
        result = self.run_installer("--port", "4322", "--build", "--domain", "sushi.example.com",
                                    env={**self.env, "TEST_CURL_IP": "203.0.113.7"})
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("Sushi is up!  https://sushi.example.com", result.stdout)
        self.assertIn("VPS IP link:  http://203.0.113.7:4322", result.stdout)
        self.assertIn("reverse_proxy 127.0.0.1:4322", self.unit.read_text())

    def test_public_ip_override_is_validated_and_private_fallback_is_labelled(self):
        result = self.run_installer("--port", "4321", "--build",
                                    env={**self.env, "SUSHI_PUBLIC_IP": "198.51.100.9"})
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("http://198.51.100.9:4321", result.stdout)
        result = self.run_installer("--port", "4321", "--build",
                                    env={**self.env, "SUSHI_PUBLIC_IP": "not-an-ip"})
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("Ignoring SUSHI_PUBLIC_IP=not-an-ip", result.stderr)
        self.assertIn("http://<your-vps-ip>:4321", result.stdout)
        # Without a public lookup the fake host IP (10.0.0.5) is private, not a link.
        self.assertIn("local/private", result.stdout)
        self.assertIn("it is behind NAT", result.stdout)
        self.assertNotIn("http://10.0.0.5:4321 (direct", result.stdout)

    def test_domain_prompt_is_optional_and_skips_https_on_enter(self):
        code, output = self.run_piped_tty(["build", ""], "--port", "8089")
        self.assertEqual(code, 0, output)
        self.assertIn("Domain for HTTPS (optional, Enter to skip):", output)
        self.assertIn("http://<your-vps-ip>:8089", output)
        self.assertNotIn("Configuring Caddy", output)
        self.assertIn("--https your.domain", output)

    def test_domain_prompt_validates_normalizes_and_configures_caddy(self):
        code, output = self.run_piped_tty(["build", "not a domain", "https://Sushi.Example.com/"],
                                          "--port", "8090")
        self.assertEqual(code, 0, output)
        self.assertIn("Enter a domain like sushi.example.com", output)
        self.assertIn("Sushi is up!  https://sushi.example.com", output)
        self.assertIn("VPS IP link:  http://<your-vps-ip>:8090", output)
        self.assertIn("reverse_proxy 127.0.0.1:8090", self.unit.read_text())
        self.assertIn("systemctl reload caddy", self.log.read_text())

    def test_domain_prompt_reports_dns_mismatch(self):
        self.fake("getent", 'echo "192.0.2.99  STREAM sushi.example.com"')
        code, output = self.run_piped_tty(["build", "sushi.example.com"], "--port", "8092",
                                          env={**self.env, "TEST_CURL_IP": "203.0.113.7"})
        self.assertEqual(code, 0, output)
        self.assertIn("sushi.example.com resolves to 192.0.2.99, not 203.0.113.7", output)

    def test_domain_flag_validates_normalizes_and_bypasses_the_prompt(self):
        result = self.run_installer("--port", "8091", "--build", "--domain", "HTTPS://Sushi.Example.com/",
                                    env={**self.env, "TEST_CURL_IP": "203.0.113.7"})
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertNotIn("Domain for HTTPS", result.stdout)
        self.assertIn("Sushi is up!  https://sushi.example.com", result.stdout)
        self.assertIn("VPS IP link:  http://203.0.113.7:8091", result.stdout)
        for value in ("not a domain", "example", "https://"):
            result = self.run_installer("--port", "8091", "--build", "--domain", value)
            self.assertNotEqual(result.returncode, 0, value)
            self.assertIn("Invalid domain", result.stderr)

    def test_no_domain_flag_skips_the_prompt(self):
        code, output = self.run_piped_tty(["build"], "--port", "8093", "--no-domain")
        self.assertEqual(code, 0, output)
        self.assertNotIn("Domain for HTTPS", output)
        self.assertIn("http://<your-vps-ip>:8093", output)

    def test_auto_upgrade_on_rerun_keeps_saved_port_and_credentials(self):
        env = self.target / ".env"
        env.write_text('SUSHI_AUTH_SECRET=keep-this-secret\nPORT=1234\nexport PORT="8080" # current\nOTHER=value\n')
        (self.target / "docker-compose.prebuilt.yml").write_text((ROOT / "docker-compose.prebuilt.yml").read_text())
        (self.target / ".git").mkdir()
        self.fake("git", '''printf "git %s\n" "$*" >> "$TEST_LOG"
case "$*" in
  *branch*) echo main ;;
  *status*) ;;
  *pull*) ;;
esac''')
        # Re-running without flags auto-upgrades: no prompts, keeps saved port (last PORT = 8080),
        # secret and other values. Only an explicit --port overrides.
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertNotIn("Web UI port", result.stdout)
        self.assertNotIn("Install method", result.stdout)
        self.assertNotIn("Domain for HTTPS", result.stdout)
        self.assertIn("Sushi is up!", result.stdout)
        self.assertEqual([x for x in env.read_text().splitlines() if x.startswith("PORT=")], ["PORT=8080"])
        self.assertIn("SUSHI_AUTH_SECRET=keep-this-secret", env.read_text())
        self.assertIn("OTHER=value", env.read_text())
        self.assertIn("docker PORT=8080 compose -f docker-compose.prebuilt.yml pull", self.log.read_text())
        self.assertIn("docker PORT=8080 compose -f docker-compose.prebuilt.yml up -d --force-recreate", self.log.read_text())

        # An explicit --port overrides the saved port on a later upgrade.
        result = self.run_installer("--port", "9090", "--prebuilt")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual([x for x in env.read_text().splitlines() if x.startswith("PORT=")], ["PORT=9090"])
        self.assertIn("SUSHI_AUTH_SECRET=keep-this-secret", env.read_text())
        self.assertIn("PORT=9090 compose -f docker-compose.prebuilt.yml up -d", self.log.read_text())
        self.assertIn("-f docker-compose.prebuilt.yml up -d", self.unit.read_text())
        self.assertIn("docker compose -f docker-compose.prebuilt.yml down", result.stdout)

    def test_auto_upgrade_on_rerun_keeps_port_secret_and_data(self):
        env_file = self.target / ".env"
        original = "PORT=8080\nSUSHI_AUTH_SECRET=keep\n"
        env_file.write_text(original)
        (self.target / "data").mkdir()
        (self.target / "data" / "vault").write_text("keep vault")
        (self.target / "docker-compose.prebuilt.yml").write_text((ROOT / "docker-compose.prebuilt.yml").read_text())
        (self.target / ".git").mkdir()
        self.fake("git", '''printf "git %s\n" "$*" >> "$TEST_LOG"
case "$*" in
  *branch*) echo main ;;
  *status*) ;;
  *pull*) ;;
esac''')
        # Re-running without flags auto-upgrades: no prompts, keeps port/secret/data.
        code, output = self.run_piped_tty([], "--port", "9090")
        self.assertEqual(code, 0, output)
        self.assertNotIn("Reinstall Sushi while preserving data", output)
        self.assertNotIn("Web UI port", output)
        self.assertNotIn("Install method", output)
        self.assertIn("Sushi is up!", output)
        self.assertIn("PORT=9090", env_file.read_text())
        self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())
        self.assertEqual((self.target / "data" / "vault").read_text(), "keep vault")
        self.assertIn("git pull --ff-only", self.log.read_text())
        self.assertIn("docker PORT=9090 compose -f docker-compose.prebuilt.yml pull", self.log.read_text())
        self.assertIn("docker PORT=9090 compose -f docker-compose.prebuilt.yml up -d --force-recreate", self.log.read_text())
        self.assertNotIn("down -v", self.log.read_text())

    def test_reinstall_flag_requires_explicit_confirmation(self):
        env_file = self.target / ".env"
        env_file.write_text("PORT=8080\nSUSHI_AUTH_SECRET=keep\n")
        result = self.run_installer("--reinstall", "--build")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("requires --yes", result.stderr)
        result = self.run_installer("--reinstall", "--yes", "--build", "--port", "9090")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("compose up -d --build --force-recreate", self.log.read_text())
        self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())

    def test_node_reinstall_refuses_live_recorded_pid(self):
        env_file = self.target / ".env"
        original = "PORT=8080\nSUSHI_AUTH_SECRET=keep\n"
        env_file.write_text(original)
        (self.target / "sushi.pid").write_text(str(os.getpid()))
        result = self.run_installer("--reinstall", "--yes", "--node", "--port", "9090")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("still running", result.stderr)
        self.assertEqual(env_file.read_text(), original)

    def configure_uninstall_docker(self, mismatch=False):
        self.fake("docker", '''printf "docker %s\\n" "$*" >> "$TEST_LOG"
case "$1" in
  info) exit 0 ;;
  inspect)
    case "$4" in
      sushi) echo sushi-id ;;
      sushi-guacd) echo guacd-id ;;
      sushi-id|guacd-id)
        case "$3" in
          *working_dir*) echo "${TEST_OWNER_DIR}" ;;
          *service*) [ "$4" = sushi-id ] && echo sushi || echo guacd ;;
          *project*) echo sushi ;;
        esac ;;
    esac ;;
esac''')
        self.env["TEST_OWNER_DIR"] = str(self.root if mismatch else self.target)

    def test_uninstall_docker_preserves_data_and_requires_confirmation(self):
        env_file = self.target / ".env"
        env_file.write_text("PORT=8080\nSUSHI_AUTH_SECRET=keep\n")
        (self.target / "data").mkdir()
        (self.target / "data" / "vault").write_text("important")
        self.configure_uninstall_docker()
        result = self.run_installer("--uninstall", "--prebuilt")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("No terminal for confirmation", result.stderr)
        code, output = self.run_piped_tty(["n"], "--uninstall", "--prebuilt")
        self.assertNotEqual(code, 0, output)
        code, output = self.run_piped_tty(["y"], "--uninstall", "--prebuilt")
        self.assertEqual(code, 0, output)
        self.assertIn("Removed the verified Sushi containers", output)
        self.assertIn("docker rm -f sushi-id guacd-id", self.log.read_text())
        self.assertNotIn("down -v", self.log.read_text())
        self.assertEqual((self.target / "data" / "vault").read_text(), "important")
        self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())

    def test_uninstall_rejects_other_compose_project(self):
        (self.target / ".env").write_text("PORT=8080\n")
        self.configure_uninstall_docker(mismatch=True)
        result = self.run_installer("--uninstall", "--yes", "--build")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not owned by this Compose installation", result.stderr)
        self.assertNotIn("docker rm", self.log.read_text())

    def test_uninstall_node_requires_stopped_process_and_keeps_data(self):
        (self.target / ".env").write_text("PORT=8080\n")
        (self.target / "sushi.pid").write_text(str(os.getpid()))
        (self.target / ".next").mkdir()
        (self.target / "node_modules").mkdir()
        result = self.run_installer("--uninstall", "--yes", "--node")
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue((self.target / ".next").exists())
        (self.target / "sushi.pid").unlink()
        result = self.run_installer("--uninstall", "--yes", "--node")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertFalse((self.target / ".next").exists())
        self.assertFalse((self.target / "node_modules").exists())
        self.assertTrue((self.target / ".env").exists())
        self.assertTrue((self.target / "package.json").exists())

    def test_node_uninstall_refuses_symlinked_artifacts(self):
        (self.target / ".env").write_text("PORT=8080\n")
        external = self.root / "external"
        external.mkdir()
        (external / "keep").write_text("safe")
        (self.target / "node_modules").symlink_to(external)
        result = self.run_installer("--uninstall", "--yes", "--node")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("symlinked", result.stderr)
        self.assertEqual((external / "keep").read_text(), "safe")

    def test_no_tty_defaults_and_flags_and_invalid_ports(self):
        # Fresh install, no terminal: uses default port 3000.
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("No interactive terminal; using web UI port 3000", result.stdout)

        # Re-running auto-upgrades using the saved port (3000): no prompts.
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertNotIn("Web UI port", result.stdout)
        self.assertNotIn("Install method", result.stdout)
        self.assertNotIn("Domain for HTTPS", result.stdout)
        self.assertEqual([x for x in (self.target / ".env").read_text().splitlines() if x.startswith("PORT=")], ["PORT=3000"])

        # Invalid ports are rejected.
        for value in ("0", "65536", "x", "", "-1"):
            result = self.run_installer("--port", value)
            self.assertNotEqual(result.returncode, 0, value)
            self.assertIn("Invalid web UI port", result.stderr)

        # An explicit --port overrides the saved port.
        env = dict(self.env, PORT="01234")
        result = self.run_installer("--port", "4567", env=env)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual([x for x in (self.target / ".env").read_text().splitlines() if x.startswith("PORT=")], ["PORT=4567"])

        # An explicit PORT env var also overrides the saved port on upgrade.
        result = self.run_installer(env=env)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual([x for x in (self.target / ".env").read_text().splitlines() if x.startswith("PORT=")], ["PORT=1234"])

    def test_existing_bad_port_and_symlink_are_not_overwritten(self):
        env = self.target / ".env"
        env.write_text("PORT=${OTHER_PORT}\nSUSHI_AUTH_SECRET=keep\n")
        result = self.run_installer()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Invalid PORT", result.stderr)
        self.assertIn("PORT=${OTHER_PORT}", env.read_text())
        env.unlink()
        external = self.root / "external.env"
        external.write_text("PORT=3000\nSUSHI_AUTH_SECRET=keep\n")
        env.symlink_to(external)
        result = self.run_installer("--port", "8081", "--build")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("symlinked .env", result.stderr)
        self.assertEqual(external.read_text(), "PORT=3000\nSUSHI_AUTH_SECRET=keep\n")

    def test_missing_systemd_uses_docker_restart_policy(self):
        self.fake("systemctl", "exit 1")
        result = self.run_installer("--port", "4321", "--build")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("systemd is unavailable", result.stdout)
        self.assertIn("Sushi is up!", result.stdout)

    def test_auto_upgrade_on_running_container(self):
        env_file = self.target / ".env"
        original = "PORT=3000\nSUSHI_AUTH_SECRET=keep\n"
        env_file.write_text(original)
        self.env["TEST_RUNNING"] = "1"
        # Re-running on a running container auto-upgrades: stops the existing
        # service and force-recreates, with no confirmation prompt.
        result = self.run_installer("--port", "8787", "--build")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertNotIn("No terminal for confirmation", result.stderr)
        self.assertEqual([x for x in env_file.read_text().splitlines() if x.startswith("PORT=")], ["PORT=8787"])
        self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())
        self.assertIn("docker PORT=8787 compose up -d --build --force-recreate", self.log.read_text())

        # A later upgrade can change the port.
        result = self.run_installer("--port", "8788", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual([x for x in env_file.read_text().splitlines() if x.startswith("PORT=")], ["PORT=8788"])
        self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())

    def test_daemon_or_compose_failure_does_not_modify_environment(self):
        env_file = self.target / ".env"
        original = "PORT=3000\nSUSHI_AUTH_SECRET=keep\n"
        env_file.write_text(original)
        result = self.run_installer("--port", "4444", "--build", env={**self.env, "TEST_INFO_FAIL": "1"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Cannot access the Docker daemon", result.stderr)
        self.assertEqual(env_file.read_text(), original)
        result = self.run_installer("--port", "4444", "--build", env={**self.env, "TEST_NO_V2": "1"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Docker Compose is missing", result.stderr)
        self.assertEqual(env_file.read_text(), original)

    def test_compose_v1_fallback_is_used_and_reported(self):
        self.fake("docker-compose", 'printf "v1 PORT=%s %s\\n" "${PORT-}" "$*" >> "$TEST_LOG"')
        result = self.run_installer("--port", "5678", "--build", env={**self.env, "TEST_NO_V2": "1"})
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("v1 PORT=5678 up -d --build", self.log.read_text())
        self.assertIn("docker-compose down", result.stdout)
        self.assertIn("docker-compose  up -d", self.unit.read_text())

    def test_compose_detection_uses_the_same_privileges_as_start(self):
        self.fake("id", 'if [ "$1" = "-u" ]; then echo 1001; else echo test; fi')
        self.fake("sudo", '''export TEST_SUDO=1
if [ "$1" = "-E" ] || [ "$1" = "-n" ]; then shift; fi
exec "$@"''')
        self.fake("docker", '''printf "docker sudo=%s PORT=%s %s\\n" "${TEST_SUDO:-0}" "${PORT-}" "$*" >> "$TEST_LOG"
if [ "${TEST_SUDO:-0}" != 1 ]; then exit 1; fi
if [ "$1" = inspect ]; then exit 1; fi''')
        result = self.run_installer("--port", "6001", "--build")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("docker sudo=1 PORT=6001 compose up -d --build", self.log.read_text())

    def test_prebuilt_falls_back_to_build_when_only_compose_v1(self):
        self.fake("docker-compose", 'exit 0')
        env_file = self.target / ".env"
        original = "PORT=3000\nSUSHI_AUTH_SECRET=keep\n"
        env_file.write_text(original)
        # Non-interactive (no TTY): --prebuilt needs Compose v2 but only v1 is
        # available, so the installer falls back to --build and completes.
        result = self.run_installer("--prebuilt", "--port", "5678", env={**self.env, "TEST_NO_V2": "1"})
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("falling back to --build", result.stdout)
        # The local build path was taken (no prebuilt pull), port saved in .env.
        self.assertNotIn("docker-compose.prebuilt.yml pull", self.log.read_text())
        self.assertEqual([x for x in env_file.read_text().splitlines() if x.startswith("PORT=")], ["PORT=5678"])
        self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())

    def test_auto_rerun_with_dirty_checkout_reuses_local_copy(self):
        # Regression (duplicate install): re-running the one-liner on a
        # checkout with uncommitted changes used to die with "commit or
        # stash them, then rerun with --upgrade" even though the re-run had
        # already been auto-converted to an upgrade — a dead end. A plain
        # re-run now warns, skips the pull, and proceeds with the local copy.
        env_file = self.target / ".env"
        env_file.write_text("PORT=5050\nSUSHI_AUTH_SECRET=keep\n")
        (self.target / ".git").mkdir()
        self.fake("git", '''printf "git %s\\n" "$*" >> "$TEST_LOG"
case "$*" in
  *branch*) echo "${TEST_BRANCH:-main}" ;;
  *status*) printf '%s' "${TEST_CHANGES:-}" ;;
esac''')
        for extra_env in ({"TEST_BRANCH": "custom"}, {"TEST_CHANGES": " M docker-compose.yml"}):
            self.log.write_text("")
            result = self.run_installer("--port", "5050", env={**self.env, **extra_env})
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
            self.assertIn("not a clean main branch; using the local copy without pulling", result.stdout)
            self.assertNotIn("git pull", self.log.read_text())
            self.assertIn("Sushi is up!", result.stdout)
            self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())
        # A clean main checkout is still pulled and upgraded.
        self.log.write_text("")
        result = self.run_installer("--port", "5050")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("git pull --ff-only", self.log.read_text())

    def test_duplicate_install_fallback_to_build_with_dirty_checkout(self):
        # The reported screenshot: saved port 1112, prebuilt detected, only
        # Compose v1 available, user accepts the --build fallback, then the
        # dirty checkout killed the install. It must now complete with the
        # build, keeping the saved port and secret, without pulling.
        env_file = self.target / ".env"
        original = "PORT=1112\nSUSHI_AUTH_SECRET=keep\n"
        env_file.write_text(original)
        (self.target / ".git").mkdir()
        self.fake("git", '''printf "git %s\\n" "$*" >> "$TEST_LOG"
case "$*" in
  *branch*) echo main ;;
  *status*) printf ' M docker-compose.yml' ;;
esac''')
        self.fake("docker-compose", 'printf "v1 PORT=%s %s\\n" "${PORT-}" "$*" >> "$TEST_LOG"')
        code, output = self.run_piped_tty(
            ["y"], env={**self.env, "TEST_NO_V2": "1"})
        self.assertEqual(code, 0, output)
        self.assertIn("Fall back to building from source (--build) instead?", output)
        self.assertIn("using the local copy without pulling", output)
        self.assertIn("M docker-compose.yml", output)
        self.assertIn("http://<your-vps-ip>:1112", output)
        log = self.log.read_text()
        self.assertNotIn("git pull", log)
        self.assertIn("v1 PORT=1112 up -d --build --force-recreate", log)
        self.assertEqual([x for x in env_file.read_text().splitlines() if x.startswith("PORT=")], ["PORT=1112"])
        self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())

    def test_explicit_upgrade_requires_clean_main_checkout(self):
        # Only an explicit --upgrade is strict: it refuses a checkout that is
        # not on clean main (but a plain re-run, above, reuses the local copy).
        env_file = self.target / ".env"
        original = "PORT=5050\nSUSHI_AUTH_SECRET=keep\n"
        env_file.write_text(original)
        (self.target / ".git").mkdir()
        self.fake("git", '''printf "git %s\\n" "$*" >> "$TEST_LOG"
case "$*" in
  *branch*) echo "${TEST_BRANCH:-main}" ;;
  *status*) printf '%s' "${TEST_CHANGES:-}" ;;
esac''')
        result = self.run_installer("--upgrade", "--port", "5050", env={**self.env, "TEST_BRANCH": "custom"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not main", result.stderr)
        self.assertNotIn("git pull", self.log.read_text())
        result = self.run_installer("--upgrade", "--port", "5050", env={**self.env, "TEST_CHANGES": " M file"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("uncommitted changes", result.stderr)
        self.assertNotIn("git pull", self.log.read_text())
        # The refused upgrade leaves the existing configuration untouched.
        self.assertEqual(env_file.read_text(), original)

    def test_invalid_timeout_is_rejected(self):
        for value in ("-1", "x", "1.5", ""):
            result = self.run_installer("--timeout", value)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("--timeout must be", result.stderr)

    def test_unrelated_http_response_is_not_healthy(self):
        self.fake("sleep", "exit 0")
        result = self.run_installer("--port", "5678", "--timeout", "1",
                                    env={**self.env, "TEST_CURL_RESPONSE": "<html>not sushi</html>"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not become healthy", result.stderr)
        self.assertNotIn("Sushi is up!", result.stdout)

    def test_upgrade_pulls_latest_image_and_restarts_without_prompts(self):
        env_file = self.target / ".env"
        env_file.write_text("PORT=3000\nSUSHI_AUTH_SECRET=keep-this-secret\n")
        (self.target / "docker-compose.prebuilt.yml").write_text((ROOT / "docker-compose.prebuilt.yml").read_text())
        (self.target / ".git").mkdir()
        (self.target / "package.json").write_text('{"name": "sushi"}\n')
        self.fake("git", '''printf "git %s\n" "$*" >> "$TEST_LOG"
case "$*" in
  *branch*) echo main ;;
  *status*) ;;
  *pull*) ;;
esac''')
        result = self.run_installer("--upgrade", "--port", "4321",
                                    env={**self.env, "TEST_CURL_IP": "203.0.113.7"})
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        # No interactive prompts in an unattended upgrade.
        self.assertNotIn("Web UI port", result.stdout)
        self.assertNotIn("Install method", result.stdout)
        self.assertNotIn("Domain for HTTPS", result.stdout)
        # Latest image is pulled before recreating the services.
        self.assertIn("git pull --ff-only", self.log.read_text())
        self.assertIn("docker PORT=4321 compose -f docker-compose.prebuilt.yml pull", self.log.read_text())
        self.assertIn("docker PORT=4321 compose -f docker-compose.prebuilt.yml up -d --force-recreate", self.log.read_text())
        self.assertIn("127.0.0.1:4321/api/system/capabilities", self.log.read_text())
        self.assertIn("http://203.0.113.7:4321", result.stdout)
        self.assertIn("Sushi is up!", result.stdout)
        # Credentials survive, only PORT changes.
        self.assertEqual([x for x in env_file.read_text().splitlines() if x.startswith("PORT=")], ["PORT=4321"])
        self.assertIn("SUSHI_AUTH_SECRET=keep-this-secret", env_file.read_text())
        self.assertEqual(env_file.stat().st_mode & 0o777, 0o600)

    def test_upgrade_build_from_source(self):
        env_file = self.target / ".env"
        env_file.write_text("PORT=3000\nSUSHI_AUTH_SECRET=keep\n")
        (self.target / "docker-compose.yml").write_text((ROOT / "docker-compose.yml").read_text())
        (self.target / ".git").mkdir()
        (self.target / "package.json").write_text('{"name": "sushi"}\n')
        self.fake("git", '''printf "git %s\n" "$*" >> "$TEST_LOG"
case "$*" in
  *branch*) echo main ;;
  *status*) ;;
  *pull*) ;;
esac''')
        result = self.run_installer("--upgrade", "--build", "--port", "4322")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("git pull --ff-only", self.log.read_text())
        self.assertIn("docker PORT=4322 compose up -d --build --force-recreate", self.log.read_text())
        self.assertIn("PORT=4322", env_file.read_text())
        self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())

    def test_upgrade_node_installs_dependencies_and_restarts(self):
        env_file = self.target / ".env"
        env_file.write_text("PORT=3000\nSUSHI_AUTH_SECRET=keep\n")
        (self.target / "package.json").write_text('{"name": "sushi"}\n')
        (self.target / "sushi.pid").write_text("999999\n")
        (self.target / ".git").mkdir()
        self.fake("git", '''printf "git %s\n" "$*" >> "$TEST_LOG"
case "$*" in
  *branch*) echo main ;;
  *status*) ;;
  *pull*) ;;
esac''')
        self.fake("npm", 'printf "npm %s\n" "$*" >> "$TEST_LOG"\nexit 0\n')
        result = self.run_installer("--upgrade", "--node", "--port", "4323")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("git pull --ff-only", self.log.read_text())
        self.assertIn("npm ci", self.log.read_text())
        self.assertIn("npm run build", self.log.read_text())
        self.assertIn("npm start", self.log.read_text())
        self.assertIn("PORT=4323", env_file.read_text())
        self.assertIn("Sushi is up!", result.stdout)

    def test_upgrade_refuses_a_missing_installation(self):
        result = self.run_installer("--upgrade")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("No existing Sushi installation found", result.stderr)

    def test_upgrade_rejects_conflicting_flags(self):
        for args in (("--upgrade", "--reinstall", "--build"),
                     ("--upgrade", "--uninstall", "--prebuilt"),
                     ("--upgrade", "--https", "sushi.example.com")):
            result = self.run_installer(*args)
            self.assertNotEqual(result.returncode, 0, args)
            self.assertNotEqual(result.stderr, "")

    def test_help_works_when_script_is_piped(self):
        result = subprocess.run(["bash", "-c", f"cat {shlex.quote(str(SCRIPT))} | bash -s -- --help"],
                                env=self.env, text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("--yes", result.stdout)
        self.assertIn("--port", result.stdout)

    def test_does_not_report_healthy_when_health_check_times_out(self):
        result = self.run_installer("--port", "3210", "--timeout", "0")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not become healthy", result.stderr)
        self.assertNotIn("Sushi is up!", result.stdout)


if __name__ == "__main__":
    unittest.main()
