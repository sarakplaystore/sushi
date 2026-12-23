#!/usr/bin/env python3
"""Exercise the Linux installer with fake Docker and a real interactive TTY.

No Docker daemon, root access, network, or host service changes are required.
"""
import fcntl
import os
import pty
import select
import shlex
import shutil
import signal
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
        # Captures root-owned config writes; the installer log uses the real tee.
        self.fake("tee", 'case "$*" in *installer.log) exec %s "$@" ;; esac\ncat > "$TEST_UNIT"' % shlex.quote(shutil.which("tee")))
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
                       b"Uninstall Sushi and reinstall it with another method? [y/N]:")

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

    def run_piped_tty(self, answers, *args, env=None, hang_up_at=None):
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
                    if hang_up_at and hang_up_at in output:
                        break
                if proc.poll() is not None and not readable:
                    break
            if hang_up_at:
                os.close(master)
                master = None
            proc.wait(timeout=15 if hang_up_at else 3)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            if master is not None:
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

    def test_public_ip_falls_back_to_cloud_metadata(self):
        self.fake("curl", '''printf "curl %s\\n" "$*" >> "$TEST_LOG"
case "$*" in
  *meta-data/public-ipv4*) printf '%s' "203.0.113.9"; exit 0 ;;
  *) printf '%s' '{"mode":"vps","websocketSsh":true}'; exit 0 ;;
esac''')
        result = self.run_installer("--port", "4321", "--build")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("http://203.0.113.9:4321", result.stdout)
        self.assertIn("curl -fsS -m 2 http://169.254.169.254/latest/meta-data/public-ipv4",
                      self.log.read_text())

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

    def test_duplicate_install_switches_to_build_with_dirty_checkout(self):
        # The reported screenshot: saved port 1112, prebuilt detected, only
        # Compose v1 available, user reinstalls from source, then the dirty
        # checkout killed the install. It must complete with the build,
        # keeping the saved port and secret, without pulling.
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
            ["y", "2"], env={**self.env, "TEST_NO_V2": "1"})
        self.assertEqual(code, 0, output)
        self.assertIn("Uninstall Sushi and reinstall it with another method?", output)
        self.assertIn("using the local copy without pulling", output)
        self.assertIn("M docker-compose.yml", output)
        self.assertIn("http://<your-vps-ip>:1112", output)
        log = self.log.read_text()
        self.assertNotIn("git pull", log)
        self.assertLess(log.index("v1 PORT=1112 build"), log.index("v1 PORT=1112 rm -sf"))
        self.assertLess(log.index("v1 PORT=1112 rm -sf"), log.index("v1 PORT=1112 up -d"))
        self.assertEqual([x for x in env_file.read_text().splitlines() if x.startswith("PORT=")], ["PORT=1112"])
        self.assertIn("SUSHI_AUTH_SECRET=keep", env_file.read_text())

    def compose_v1_host(self, containers="", image="ghcr.io/sarakplaystore/sushi:latest"):
        """A machine with only Compose v1. `containers` is "named" or "renamed"
        (left over from a failed v1 recreate) when this directory has some."""
        (self.target / ".env").write_text("PORT=1112\nSUSHI_AUTH_SECRET=keep\n")
        self.volume = self.root / "volume"
        self.fake("docker", '''printf "docker %s\\n" "$*" >> "$TEST_LOG"
case "$1" in
  compose) exit 1 ;;
  rm) /bin/sleep "${TEST_RM_DELAY:-0}" ;;
  ps) if [ "$TEST_CONTAINERS" = renamed ]; then
    case "$*" in *service=sushi*) echo sushi-id ;; *service=guacd*) echo guacd-id ;; esac
  fi ;;
  inspect)
    [ -n "$TEST_CONTAINERS" ] || exit 1
    case "$4" in sushi|sushi-guacd) [ "$TEST_CONTAINERS" = named ] || exit 1 ;; esac
    case "$4" in
      sushi|sushi-id) id=sushi-id; service=sushi ;;
      *) id=guacd-id; service=guacd ;;
    esac
    case "$3" in
      *Mounts*) [ ! -d "$TEST_VOLUME" ] || echo "$TEST_VOLUME" ;;
      *Id*) echo "$id" ;;
      *working_dir*) echo "$TEST_OWNER_DIR" ;;
      *compose.service*) echo "$service" ;;
      *compose.project*) echo sushi ;;
      *Config.Image*) echo "$TEST_IMAGE" ;;
    esac ;;
  volume) [ "$5" != "$TEST_VOLUME_NAME" ] || [ ! -d "$TEST_VOLUME" ] || echo "$TEST_VOLUME" ;;
esac''')
        self.fake("docker-compose", 'printf "v1 PORT=%s %s\\n" "${PORT-}" "$*" >> "$TEST_LOG"')
        self.fake("npm", 'printf "npm %s\\n" "$*" >> "$TEST_LOG"')
        self.fake("chown", 'printf "chown %s\\n" "$*" >> "$TEST_LOG"')
        self.env.update(TEST_CONTAINERS=containers, TEST_IMAGE=image,
                        TEST_OWNER_DIR=str(self.target), TEST_VOLUME=str(self.volume),
                        TEST_VOLUME_NAME="sushi_sushi-data")

    def account(self, directory, text):
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "auth.json").write_text(text)

    def recorded_method(self):
        return (self.target / ".sushi" / "install-method").read_text().strip()

    def test_compose_v1_reinstall_declined_changes_nothing(self):
        self.compose_v1_host("named")
        code, output = self.run_piped_tty(["n"])
        self.assertNotEqual(code, 0, output)
        self.assertIn("Nothing was changed", output)
        self.assertIn("docker-compose-plugin", output)
        log = self.log.read_text()
        for command in ("docker rm", " build", " up ", " rm -sf", "npm "):
            self.assertNotIn(command, log)
        self.assertEqual((self.target / ".env").read_text(), "PORT=1112\nSUSHI_AUTH_SECRET=keep\n")

    def test_compose_v1_reinstall_as_node_uninstalls_docker_and_keeps_the_account(self):
        for containers in ("named", "renamed"):
            with self.subTest(containers=containers):
                self.compose_v1_host(containers)
                if containers == "renamed":  # only the container knows the volume
                    self.env["TEST_VOLUME_NAME"] = "another-project_sushi-data"
                self.account(self.volume, "docker account")
                self.log.write_text("")
                (self.target / ".sushi" / "install-method").unlink(missing_ok=True)
                (self.target / "sushi.pid").unlink(missing_ok=True)
                code, output = self.run_piped_tty(["y", "3"])
                self.assertEqual(code, 0, output)
                self.assertIn("Uninstalled the Docker version", output)
                self.assertIn("Sushi is up!", output)
                log = self.log.read_text()
                # The old version keeps running until the new build is ready.
                self.assertLess(log.index("npm run build"), log.index("docker rm -f sushi-id guacd-id"))
                self.assertLess(log.index("docker rm -f"), log.index("127.0.0.1:1112/api"))
                self.assertNotIn(" up ", log)
                self.assertEqual((self.target / "data" / "auth.json").read_text(), "docker account")
                self.assertEqual((self.volume / "auth.json").read_text(), "docker account")
                self.assertEqual(self.recorded_method(), "node")

        # The next plain rerun follows the record: no Compose question again.
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("mode:        node", result.stdout)
        self.assertNotIn("Compose v1 is available", result.stdout)

    def fake_rust(self, exit_code=0):
        (self.target / "install.rs").write_text("fn main() {}\n")
        self.fake("rustc", '''[ "$1" != --version ] || { echo "rustc 1.99.0"; exit 0; }
while [ $# -gt 0 ]; do [ "$1" != -o ] || out="$2"; shift; done
printf '#!/bin/sh\\necho "rust-installer $*" >> "$TEST_LOG"\\nexit %s\\n' "$TEST_RUST_EXIT" > "$out"
chmod +x "$out"''')
        self.env["TEST_RUST_EXIT"] = str(exit_code)

    def test_compose_v1_reinstall_as_rust_builds_before_uninstalling(self):
        self.compose_v1_host("named")
        self.account(self.volume, "docker account")
        self.fake_rust()
        # A modified checkout must not stop the reinstall after the uninstall.
        (self.target / ".git").mkdir()
        self.fake("git", 'case "$*" in *branch*) echo main ;; *status*) echo " M docker-compose.yml" ;; esac')
        code, output = self.run_piped_tty(["y", "rust"])
        self.assertEqual(code, 0, output)
        self.assertIn("Sushi is up!", output)
        self.assertIn("kill $(cat", output)
        log = self.log.read_text()
        steps = ["rust-installer", "docker rm -f sushi-id guacd-id", "127.0.0.1:1112/api"]
        self.assertEqual(sorted(steps, key=log.index), steps)
        self.assertIn("--port 1112 --no-start", log)
        self.assertNotIn("--upgrade", log)
        self.assertIn("npm start", log)
        self.assertEqual((self.target / "data" / "auth.json").read_text(), "docker account")
        self.assertEqual(self.recorded_method(), "rust")

    def test_compose_v1_reinstall_keeps_the_old_version_when_the_build_fails(self):
        for answer in ("node", "rust", "build"):
            with self.subTest(method=answer):
                self.compose_v1_host("named")
                self.account(self.volume, "docker account")
                self.fake_rust(exit_code=1)
                self.fake("npm", 'printf "npm %s\\n" "$*" >> "$TEST_LOG"; [ "$*" != "run build" ]')
                self.fake("docker-compose", 'printf "v1 %s\\n" "$*" >> "$TEST_LOG"; case "$*" in build) exit 1 ;; esac')
                self.log.write_text("")
                code, output = self.run_piped_tty(["y", answer])
                self.assertNotEqual(code, 0, output)
                log = self.log.read_text()
                for command in ("docker rm", " rm -sf", " up ", "npm start"):
                    self.assertNotIn(command, log)
                self.assertFalse((self.target / "data" / "auth.json").exists())

    def test_compose_v1_reinstall_finishes_when_the_terminal_closes(self):
        # A terminal opened through Sushi itself dies when Sushi is removed.
        self.compose_v1_host("named")
        self.account(self.volume, "docker account")
        self.env["TEST_RM_DELAY"] = "1"
        code, output = self.run_piped_tty(
            ["y", "3"], hang_up_at=b"Continuing even if this terminal closes")
        # The shell that owned the terminal died; the installer must carry on.
        self.assertEqual(code, -signal.SIGHUP, output)
        self.assertNotIn("Sushi is up!", output)
        saved = self.target / ".sushi" / "installer.log"
        deadline = time.monotonic() + 10
        while "AS IS" not in saved.read_text() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertIn("Sushi is up!", saved.read_text())
        self.assertIn("npm start", self.log.read_text())

    def test_compose_v1_reinstall_from_node_to_build_stops_node_and_moves_the_account(self):
        self.compose_v1_host()
        self.account(self.target / "data", "node account")
        self.account(self.volume, "older docker account")
        (self.volume / "vault.enc.json").write_text("older vault")
        (self.target / "data" / "vault.enc.json.lock").write_text("")
        (self.target / "node_modules").mkdir()
        # `npm start` leaves a small process tree; both processes must stop.
        server = subprocess.Popen(["bash", "-c", "sleep 30 & echo $! > child.pid; wait"], cwd=self.target)
        try:
            (self.target / "sushi.pid").write_text(f"{server.pid}\n")
            code, output = self.run_piped_tty(["y", "2"], "--prebuilt")
            self.assertEqual(code, 0, output)
            server.wait(timeout=5)
            child = Path("/proc") / (self.target / "child.pid").read_text().strip() / "stat"
            self.assertTrue(not child.exists() or child.read_text().rsplit(")", 1)[1].split()[0] == "Z")
        finally:
            if server.poll() is None:
                server.kill()
                server.wait()
        log = self.log.read_text()
        steps = ["v1 PORT=1112 build", "v1 PORT=1112 rm -sf", "v1 PORT=1112 up --no-start", "v1 PORT=1112 up -d"]
        self.assertEqual(sorted(steps, key=log.index), steps)
        self.assertFalse((self.target / "node_modules").exists())
        self.assertEqual((self.volume / "auth.json").read_text(), "node account")
        backup, = (self.target / ".sushi").glob("data-backup-*")
        self.assertEqual((backup / "auth.json").read_text(), "older docker account")
        self.assertEqual((backup / "vault.enc.json").read_text(), "older vault")
        # The older vault and a stale lock must not follow the node account.
        self.assertFalse((self.volume / "vault.enc.json").exists())
        self.assertFalse((self.volume / "vault.enc.json.lock").exists())
        self.assertEqual(backup.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.recorded_method(), "build")

    def test_compose_v1_too_old_to_build_offers_only_host_installs(self):
        # Ubuntu 20.04 ships docker-compose 1.25, which rejects the compose file.
        self.compose_v1_host("named")
        self.account(self.volume, "docker account")
        self.fake("docker-compose", 'printf "v1 %s\\n" "$*" >> "$TEST_LOG"; [ "$*" != "version --short" ] || echo 1.25.0')
        code, output = self.run_piped_tty(["y", "2", "\x04"])  # ends with Ctrl-D
        self.assertNotEqual(code, 0, output)
        self.assertIn("Method selection cancelled; nothing was changed", output)
        self.assertIn("unavailable, docker-compose 1.25.0 is older than 1.27", output)
        self.assertIn("Install method [node]", output)
        self.assertIn("cannot build Sushi; choose 3 (node) or 4 (rust)", output)
        self.assertNotIn("v1 build", self.log.read_text())
        self.assertNotIn("docker rm", self.log.read_text())

        result = self.run_installer("--prebuilt")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("nothing was changed", result.stderr)
        self.assertIn("--node or --rust", result.stderr)

    def test_compose_v1_fresh_prebuilt_offers_other_methods_without_uninstall(self):
        self.compose_v1_host()
        (self.target / ".env").unlink()
        code, output = self.run_piped_tty(["", "2"], "--prebuilt", "--port", "1112")
        self.assertEqual(code, 0, output)
        self.assertNotIn("Uninstall Sushi", output)
        self.assertIn("Install method [build]", output)
        self.assertIn("v1 PORT=1112 up -d --build", self.log.read_text())

    def test_compose_v1_build_upgrade_removes_old_containers_before_starting(self):
        # Compose v1 cannot recreate containers on current Docker Engine.
        self.compose_v1_host("named", image="sushi_sushi")
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("mode:        build", result.stdout)
        log = self.log.read_text()
        steps = ["v1 PORT=1112 build", "v1 PORT=1112 rm -sf", "v1 PORT=1112 up -d"]
        self.assertEqual(sorted(steps, key=log.index), steps)
        self.assertNotIn("--force-recreate", log)
        self.assertNotIn("--no-start", log)

    def assert_stopped(self, pid):
        stat = Path("/proc") / str(pid) / "stat"
        self.assertTrue(not stat.exists() or stat.read_text().rsplit(")", 1)[1].split()[0] == "Z")

    def test_node_upgrade_stops_the_server_behind_the_npm_wrapper(self):
        # Killing only `npm start` leaves the old server answering on the port.
        self.compose_v1_host()
        server = subprocess.Popen(["bash", "-c", "sleep 30 & echo $! > child.pid; wait"], cwd=self.target)
        child_file = self.target / "child.pid"
        try:
            while not child_file.exists() or not child_file.read_text().strip():
                time.sleep(0.01)
            (self.target / "sushi.pid").write_text(f"{server.pid}\n")
            result = self.run_installer()
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
            self.assertIn("mode:        node", result.stdout)
            server.wait(timeout=5)
            self.assert_stopped(child_file.read_text().strip())
        finally:
            if server.poll() is None:
                server.kill()
                server.wait()

    def test_rerun_without_a_record_does_not_mistake_node_for_prebuilt(self):
        # Every checkout ships docker-compose.prebuilt.yml.
        self.compose_v1_host()
        (self.target / "sushi.pid").write_text("999999\n")
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("mode:        node", result.stdout)
        self.assertNotIn("Compose v1 is available", result.stdout)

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

    def test_ufw_port_is_opened_and_public_failure_offers_ssh_tunnel(self):
        # The reported screenshot: public IP link printed, then Safari says
        # "Can't Connect to the Server" because the port was never opened.
        self.fake("ufw", '''printf "ufw %s\\n" "$*" >> "$TEST_LOG"
if [ "$1" = status ]; then echo "Status: active"; fi''')
        self.fake("curl", '''printf "curl %s\\n" "$*" >> "$TEST_LOG"
case "$*" in
  *--noproxy*) exit 7 ;;
  *169.254.169.254*) [ "${TEST_ORACLE:-0}" = 1 ] && exit 0 || exit 7 ;;
  *ipify*|*ifconfig*|*icanhazip*) printf '%s' "$TEST_CURL_IP"; exit 0 ;;
esac
printf '%s' '{"mode":"vps","websocketSsh":true}' ''')
        env = {**self.env, "TEST_CURL_IP": "203.0.113.7", "TEST_ORACLE": "1"}
        result = self.run_installer("--port", "1112", env=env)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("Sushi is up!  http://203.0.113.7:1112", result.stdout)
        self.assertIn("ufw allow 1112/tcp", self.log.read_text())
        self.assertIn("Could not reach http://203.0.113.7:1112", result.stdout)
        self.assertIn(
            "ssh -N -L 1112:127.0.0.1:1112 test@203.0.113.7", result.stdout
        )
        self.assertIn("http://localhost:1112", result.stdout)
        self.assertIn("Oracle Cloud Console", result.stdout)
        self.assertIn("Add Ingress Rule", result.stdout)
        self.assertIn("netfilter-persistent save", result.stdout)

    def test_restrictive_iptables_gets_an_insert_rule(self):
        self.fake("iptables", '''printf "iptables %s\\n" "$*" >> "$TEST_LOG"
case "$*" in
  *"-S INPUT"*) printf '%s\\n' "-P INPUT DROP" "-A INPUT -j REJECT --reject-with icmp-host-prohibited" ;;
  *"-C INPUT"*) exit 1 ;;
  *"-I INPUT"*) exit 0 ;;
esac''')
        self.fake("curl", '''printf "curl %s\\n" "$*" >> "$TEST_LOG"
case "$*" in
  *--noproxy*) exit 7 ;;
  *ipify*|*ifconfig*|*icanhazip*) printf '%s' "$TEST_CURL_IP"; exit 0 ;;
esac
printf '%s' '{"mode":"vps","websocketSsh":true}' ''')
        env = {**self.env, "TEST_CURL_IP": "203.0.113.7"}
        result = self.run_installer("--port", "1112", env=env)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn(
            "iptables -I INPUT -p tcp --dport 1112 -j ACCEPT", self.log.read_text()
        )
        self.assertIn("iptables: allowed inbound TCP 1112", result.stdout)


if __name__ == "__main__":
    unittest.main()
