#!/usr/bin/env python3
"""Exercise install.py's interactive web UI port prompt.

Hermetic: no network, no real Docker, no npm. The prompt is the first thing
that happens in the --docker path, then the install fails fast on the missing
Docker Compose — that failure proves the prompt worked and flowed past it.
"""
import fcntl
import io
import os
import pty
import select
import shlex
import subprocess
import sys
import tempfile
import termios
import time
import unittest
import unittest.mock
import urllib.error
from importlib import util
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INSTALLER = ROOT / "install.py"


def load_installer():
    spec = util.spec_from_file_location("install_py_prompt_test", str(INSTALLER))
    module = util.module_from_spec(spec)
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = False
    return module


class FakeInput:
    """Line-based source for choose_port's test injection."""

    def __init__(self, lines):
        self.lines = iter(lines)

    def readline(self):
        try:
            line = next(self.lines)
        except StopIteration:
            return ""
        return line + "\n"


class TtyHarness:
    """Run a command under a pty, as if the installer were piped or run over SSH."""

    def __init__(self, root, bin):
        self.root = root
        self.bin = bin
        self.env = {
            "PATH": f"{bin}:{os.environ['PATH']}",
            "HOME": str(root),
            # Keep a real interactive session from picking up anything else.
            "PORT": "",
            "NO_COLOR": "1",
        }

    def run_piped(self, cmd, answers, timeout=20):
        """stdin is a pipe (curl | bash style); stdout/stderr are the pty."""
        return self._run(cmd, answers, timeout, command_style="bash")

    def run_stdin_tty(self, cmd_args, answers, timeout=20):
        """stdin is a tty (plain interactive run)."""
        return self._run(cmd_args, answers, timeout, stdin="tty")

    def run_plain(self, cmd_args, timeout=20):
        """No terminal at all: stdin is /dev/null, no controlling tty."""
        try:
            result = subprocess.run(
                cmd_args, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env=self.env, start_new_session=True, text=True, timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            self.fail("installer blocked without a terminal")
        return result.returncode, result.stdout + result.stderr

    def _run(self, cmd_or_args, answers, timeout, command_style=None, stdin=None):
        master, slave = pty.openpty()

        def setup():
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

        if command_style == "bash":
            proc = subprocess.Popen(
                ["bash", "-c", cmd_or_args],
                stdin=slave, stdout=slave, stderr=slave,
                env=self.env, preexec_fn=setup, close_fds=True,
            )
        else:
            proc = subprocess.Popen(
                cmd_or_args,
                stdin=slave, stdout=slave, stderr=slave,
                env=self.env, preexec_fn=setup, close_fds=True,
            )
        os.close(slave)
        output = b""
        answers = iter(answers)
        sent = 0

        def answer_new_prompts():
            nonlocal sent
            count = output.count(b"Web UI port [") + output.count(b"Install method [")
            while count > sent:
                try:
                    answer = next(answers)
                except StopIteration:
                    return
                os.write(master, (answer + "\n").encode())
                sent += 1

        try:
            deadline = time.monotonic() + timeout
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
                    answer_new_prompts()
                if proc.poll() is not None and not readable:
                    break
            proc.wait(timeout=3)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            os.close(master)
        return proc.returncode, output.decode(errors="replace")


class PortPromptIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.target = self.root / "sushi"
        self.bin = self.root / "bin"
        self.bin.mkdir()
        # A failing docker stub: require_docker fails fast, after the prompt.
        (self.bin / "docker").write_text("#!/bin/sh\nexit 1\n")
        (self.bin / "docker").chmod(0o755)
        self.harness = TtyHarness(self.root, self.bin)

    def tearDown(self):
        self.tmp.cleanup()

    def piped_cmd(self, *extra):
        return (
            f"cat {shlex.quote(str(INSTALLER))} | {shlex.quote(sys.executable)} - "
            f"--dir {shlex.quote(str(self.target))} "
            + " ".join(map(shlex.quote, map(str, extra)))
        )

    def test_piped_install_prompts_and_method_selection_on_controlling_tty(self):
        code, output = self.harness.run_piped(self.piped_cmd(), ["0", "8088", "build"])
        self.assertEqual(code, 1, output)
        self.assertIn("Web UI port [3000]", output)
        self.assertIn("Enter a port from 1 to 65535", output)
        self.assertIn("Install method [node]", output)
        self.assertIn("Docker Compose v2 is missing", output)
        self.assertFalse((self.target / ".env").exists())

    def test_stdin_tty_prompts_and_validates(self):
        args = [sys.executable, str(INSTALLER), "--dir", str(self.target)]
        code, output = self.harness.run_stdin_tty(args, ["0", "not-a-port", "8088", "build"])
        self.assertEqual(code, 1, output)
        self.assertIn("Web UI port [3000]", output)
        self.assertIn("Enter a port from 1 to 65535", output)
        self.assertIn("Install method [node]", output)
        self.assertIn("Docker Compose v2 is missing", output)

    def test_saved_port_becomes_the_default_and_method_default_is_shown(self):
        self.target.mkdir(parents=True, exist_ok=True)
        (self.target / ".env").write_text("SUSHI_AUTH_SECRET=keep-this-secret\nPORT=4321\n")
        code, output = self.harness.run_piped(self.piped_cmd(), ["", "build"])
        self.assertEqual(code, 1, output)
        self.assertIn("Web UI port [4321]", output)
        self.assertIn("Install method [node]", output)

    def test_no_terminal_explicit_docker_skips_method_note(self):
        # No tty + an explicit --docker: no port/method prompts, no notes.
        args = [sys.executable, str(INSTALLER), "--docker", "--dir", str(self.target)]
        code, output = self.harness.run_plain(args)
        self.assertEqual(code, 1, output)
        self.assertIn("No interactive terminal; using web UI port 3000", output)
        self.assertNotIn("using install method", output)
        self.assertIn("Docker Compose v2 is missing", output)

    def test_no_terminal_uses_recommended_method_and_reports(self):
        # No tty + no method flag: the method note prints, then the flow stops
        # in the Node.js path at the (stubbed) npm step — nothing is downloaded.
        npm = self.bin / "npm"
        npm.write_text("#!/bin/sh\nexit 1\n")
        npm.chmod(0o755)
        self.target.mkdir(parents=True, exist_ok=True)
        (self.target / "install.py").write_text("")
        args = [sys.executable, str(INSTALLER), "--dir", str(self.target)]
        code, output = self.harness.run_plain(args)
        self.assertEqual(code, 1, output)
        self.assertIn("No interactive terminal; using install method node", output)
        self.assertIn("Could not install dependencies", output)

    def test_no_terminal_uses_default_and_reports(self):
        args = [sys.executable, str(INSTALLER), "--docker", "--dir", str(self.target)]
        code, output = self.harness.run_plain(args)
        self.assertEqual(code, 1, output)
        self.assertIn("No interactive terminal; using web UI port 3000", output)
        self.assertFalse((self.target / ".env").exists())

    def test_explicit_invalid_port_fails_without_prompt(self):
        args = [sys.executable, str(INSTALLER), "--docker", "--dir", str(self.target), "--port", "0"]
        code, output = self.harness.run_plain(args)
        self.assertEqual(code, 1, output)
        self.assertIn("Invalid web UI port '0'", output)
        self.assertNotIn("Web UI port [", output)

    def test_explicit_port_and_env_port_skip_prompt(self):
        args = [sys.executable, str(INSTALLER), "--docker", "--dir", str(self.target), "--port", "8088"]
        code, output = self.harness.run_plain(args)
        self.assertEqual(code, 1, output)
        self.assertNotIn("Web UI port [", output)
        self.assertIn("Docker Compose v2 is missing", output)
        args = [sys.executable, str(INSTALLER), "--docker", "--dir", str(self.target)]
        env = dict(self.harness.env, PORT="01234")
        result = subprocess.run(
            args, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            env=env, start_new_session=True, text=True, timeout=20,
        )
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertNotIn("No interactive terminal", result.stdout)
        self.assertNotIn("Web UI port [", result.stdout)
        self.assertIn("Docker Compose v2 is missing", result.stdout)


class NodeUpgradePromptTest(unittest.TestCase):
    def setUp(self):
        self.install = load_installer()

    def test_outdated_node_is_upgraded_only_after_yes(self):
        versions = iter([(18, 19, 0), (22, 1, 0)])
        calls = []
        with unittest.mock.patch.object(self.install, "node_version", lambda: next(versions)), \
             unittest.mock.patch.object(self.install, "_node_upgrade_command", lambda: ["upgrade-node"]), \
             unittest.mock.patch.object(self.install, "run", lambda command: calls.append(command) or 0):
            self.install.require_node(source=FakeInput(["yes"]))
        self.assertEqual(calls, [["upgrade-node"]])

    def test_declining_outdated_node_upgrade_stops_without_running_command(self):
        calls = []
        with unittest.mock.patch.object(self.install, "node_version", lambda: (18, 19, 0)), \
             unittest.mock.patch.object(self.install, "_node_upgrade_command", lambda: ["upgrade-node"]), \
             unittest.mock.patch.object(self.install, "run", lambda command: calls.append(command) or 0):
            with self.assertRaises(SystemExit):
                self.install.require_node(source=FakeInput(["n"]))
        self.assertEqual(calls, [])


class ChooseMethodUnitTest(unittest.TestCase):
    """Module-level tests for the install-method selection helpers."""

    def setUp(self):
        self.install = load_installer()

    def choose(self, argv, answers=None):
        import argparse
        args = argparse.Namespace()
        source = FakeInput(answers) if answers is not None else None
        return self.install.choose_method(args, argv, source=source)

    def test_explicit_flag_precedence_last_flag_wins(self):
        self.assertEqual(self.install.explicit_method(["--docker"]), "build")
        self.assertEqual(self.install.explicit_method(["--prebuilt"]), "prebuilt")
        self.assertEqual(self.install.explicit_method(["--node"]), "node")
        self.assertEqual(self.install.explicit_method(["--rust"]), "rust")
        self.assertEqual(self.install.explicit_method(["--node", "--rust"]), "rust")
        self.assertEqual(self.install.explicit_method(["--docker", "--prebuilt"]), "prebuilt")
        self.assertEqual(self.install.explicit_method(["--prebuilt", "--node"]), "node")
        self.assertIsNone(self.install.explicit_method(["--dir", "sushi", "--port", "8080"]))

    def test_explicit_method_skips_prompt(self):
        source = FakeInput(["node"])
        self.assertEqual(self.choose(["--prebuilt"], ["x"]), "prebuilt")
        self.assertEqual(self.choose(["--node"], ["x"]), "node")
        self.assertEqual(self.choose(["--rust"], ["x"]), "rust")
        self.assertEqual(self.choose(["--docker"], ["x"]), "build")

    def test_choose_method_accepts_numbered_options(self):
        self.assertEqual(self.choose([], ["1"]), "prebuilt")
        self.assertEqual(self.choose([], ["2"]), "build")
        self.assertEqual(self.choose([], ["3"]), "node")
        self.assertEqual(self.choose([], ["4"]), "rust")

    def test_choose_method_accepts_aliases(self):
        self.assertEqual(self.choose([], ["fastest"]), "prebuilt")
        self.assertEqual(self.choose([], ["p"]), "prebuilt")
        self.assertEqual(self.choose([], ["images"]), "prebuilt")
        self.assertEqual(self.choose([], ["docker"]), "build")
        self.assertEqual(self.choose([], ["b"]), "build")
        self.assertEqual(self.choose([], ["nodejs"]), "node")
        self.assertEqual(self.choose([], ["n"]), "node")
        self.assertEqual(self.choose([], ["rust"]), "rust")
        self.assertEqual(self.choose([], ["cargo"]), "rust")

    def test_choose_method_reprompts_on_invalid_input(self):
        self.assertEqual(self.choose([], ["nope", "build"]), "build")

    def test_choose_method_empty_line_uses_recommended(self):
        with unittest.mock.patch.object(
            self.install, "recommended_method", lambda *_args, **_kwargs: "prebuilt"
        ):
            self.assertEqual(self.choose([], [""]), "prebuilt")

    def test_recommended_method_falls_back_to_node_without_docker(self):
        big = {"ram_mb": 8192, "disk_gb": 100, "cpus": 4}
        with unittest.mock.patch.object(self.install, "vps_specs", lambda path=None: big):
            with unittest.mock.patch.object(self.install, "docker_available", lambda: False):
                self.assertEqual(self.install.recommended_method(), "node")
            with unittest.mock.patch.object(self.install, "docker_available", lambda: True):
                self.assertEqual(self.install.recommended_method(), "prebuilt")

    def test_recommended_method_downgrades_to_node_when_specs_are_short(self):
        # Docker works, but the VPS is below the prebuilt image's minimums:
        # Enter must never auto-select a method heavier than the machine can run.
        with unittest.mock.patch.object(self.install, "docker_available", lambda: True):
            for specs in (
                {"ram_mb": 1024, "disk_gb": 100, "cpus": 4},   # too little RAM
                {"ram_mb": 8192, "disk_gb": 4, "cpus": 4},     # too little disk
                {"ram_mb": 8192, "disk_gb": 100, "cpus": None},  # unknown never blocks
            ):
                with unittest.mock.patch.object(
                    self.install, "vps_specs", lambda path=None, _s=specs: _s
                ):
                    expected = "prebuilt" if specs["cpus"] is None else "node"
                    self.assertEqual(self.install.recommended_method(), expected)

    def test_enter_accepts_the_spec_checked_default(self):
        # Enter on a tiny VPS with working Docker → the lighter Node.js install.
        small = {"ram_mb": 900, "disk_gb": 40, "cpus": 2}
        with unittest.mock.patch.object(self.install, "docker_available", lambda: True), \
             unittest.mock.patch.object(self.install, "vps_specs", lambda path=None: small):
            self.assertEqual(self.choose([], [""]), "node")
        big = {"ram_mb": 8192, "disk_gb": 100, "cpus": 4}
        with unittest.mock.patch.object(self.install, "docker_available", lambda: True), \
             unittest.mock.patch.object(self.install, "vps_specs", lambda path=None: big):
            self.assertEqual(self.choose([], [""]), "prebuilt")

    def test_enter_prints_the_vps_check_note(self):
        import contextlib

        stdout = io.StringIO()
        small = {"ram_mb": 512, "disk_gb": 2, "cpus": 1}
        with unittest.mock.patch.object(self.install, "docker_available", lambda: True), \
             unittest.mock.patch.object(self.install, "vps_specs", lambda path=None: small), \
             contextlib.redirect_stdout(stdout):
            self.assertEqual(self.choose([], [""]), "node")
        note = stdout.getvalue()
        self.assertIn("VPS check", note)
        self.assertIn("512 MB RAM", note)
        self.assertIn("lighter Node.js install", note)

    def test_explicit_choice_over_specs_warns_but_is_honoured(self):
        # Typing 2 (build) on a tiny VPS still works, with a warning first.
        small = {"ram_mb": 512, "disk_gb": 2, "cpus": 1}
        with unittest.mock.patch.object(self.install, "vps_specs", lambda path=None: small), \
             unittest.mock.patch.object(self.install, "warn") as warning:
            self.assertEqual(self.choose([], ["2"]), "build")
        warning.assert_called_once()
        message = warning.call_args[0][0]
        self.assertIn("RAM 512 MB < 3072 MB", message)
        self.assertIn("≥3072 MB RAM", message)

    def test_explicit_choice_within_specs_does_not_warn(self):
        big = {"ram_mb": 8192, "disk_gb": 100, "cpus": 4}
        with unittest.mock.patch.object(self.install, "vps_specs", lambda path=None: big), \
             unittest.mock.patch.object(self.install, "warn") as warning:
            self.assertEqual(self.choose([], ["2"]), "build")
        warning.assert_not_called()

    def test_docker_available_stub(self):
        tmp = Path(tempfile.mkdtemp())
        bin_dir = tmp / "bin"
        bin_dir.mkdir()
        try:
            docker = bin_dir / "docker"
            docker.write_text("#!/bin/sh\nexit 0\n")
            docker.chmod(0o755)
            with unittest.mock.patch.dict(os.environ, {"PATH": str(bin_dir)}, clear=True):
                self.assertTrue(self.install.docker_available())
            docker.write_text("#!/bin/sh\nif [ \"$1\" = compose ]; then exit 1; fi\nexit 0\n")
            docker.chmod(0o755)
            with unittest.mock.patch.dict(os.environ, {"PATH": str(bin_dir)}, clear=True):
                self.assertFalse(self.install.docker_available())
            with unittest.mock.patch.dict(os.environ, {"PATH": str(tmp / "empty")}, clear=True):
                self.assertFalse(self.install.docker_available())
        finally:
            import shutil
            shutil.rmtree(tmp, ignore_errors=True)

    def test_no_terminal_prints_note_and_uses_recommended(self):
        import argparse
        stdout = io.StringIO()
        with unittest.mock.patch.object(self.install.sys, "stdin", io.StringIO()), \
             unittest.mock.patch.object(self.install.sys, "stdout", stdout), \
             unittest.mock.patch.object(self.install, "_open_controlling_tty", lambda: None):
            args = argparse.Namespace()
            self.assertEqual(self.install.choose_method(args, [], source=None), "node")
        self.assertIn("using install method node", stdout.getvalue())


class VpsSpecUnitTest(unittest.TestCase):
    """The spec table behind the Enter-key default (what fits, what does not)."""

    def setUp(self):
        self.install = load_installer()

    def test_method_fits_and_shortfalls(self):
        big = {"ram_mb": 8192, "disk_gb": 100, "cpus": 4}
        for method in ("build", "prebuilt", "node"):
            self.assertEqual(self.install.spec_shortfalls(method, big), [])
            self.assertTrue(self.install.method_fits(method, big))
        small = {"ram_mb": 512, "disk_gb": 2, "cpus": 1}
        self.assertEqual(
            self.install.spec_shortfalls("build", small),
            ["RAM 512 MB < 3072 MB", "free disk 2 GB < 10 GB", "1 CPU < 2 CPU"],
        )
        self.assertFalse(self.install.method_fits("build", small))
        self.assertFalse(self.install.method_fits("prebuilt", small))
        # Node.js is the lightest option: a small-but-workable VPS fits it,
        # even though both Docker methods are too heavy there.
        modest = {"ram_mb": 1024, "disk_gb": 4, "cpus": 1}
        self.assertTrue(self.install.method_fits("node", modest))
        self.assertFalse(self.install.method_fits("prebuilt", modest))

    def test_unknown_spec_readings_never_block(self):
        unknown = {"ram_mb": None, "disk_gb": None, "cpus": None}
        for method in ("build", "prebuilt", "node"):
            self.assertTrue(self.install.method_fits(method, unknown))

    def test_method_needs_names_the_minimums(self):
        self.assertIn("≥3072 MB RAM", self.install.method_needs("build"))
        self.assertIn("≥10 GB free disk", self.install.method_needs("build"))
        self.assertNotIn("CPU", self.install.method_needs("prebuilt"))

    def test_specs_summary_skips_failed_readings(self):
        self.assertEqual(
            self.install.specs_summary({"ram_mb": 512, "disk_gb": 4, "cpus": 1}),
            "512 MB RAM · 1 CPU · 4 GB free disk",
        )
        self.assertEqual(
            self.install.specs_summary({"ram_mb": 4034, "disk_gb": None, "cpus": None}),
            "3.9 GB RAM",
        )
        self.assertEqual(self.install.specs_summary({}), "specs unknown")

    def test_recommend_note_explains_both_outcomes(self):
        big = {"ram_mb": 8192, "disk_gb": 100, "cpus": 4}
        self.assertIn(
            "fits this VPS", self.install.recommend_note("prebuilt", big)
        )
        small = {"ram_mb": 512, "disk_gb": 2, "cpus": 1}
        note = self.install.recommend_note("node", small)
        self.assertIn("below the Docker minimums", note)
        self.assertIn("lighter Node.js install", note)
        self.assertIn("Node.js itself is below its minimums", note)
        ok_specs = {"ram_mb": 4096, "disk_gb": 50, "cpus": 2}
        self.assertIn(
            "Docker is unavailable", self.install.recommend_note("node", ok_specs)
        )

    def test_env_overrides_for_tests_and_unusual_hosts(self):
        with unittest.mock.patch.dict(
            os.environ,
            {"SUSHI_ASSUME_RAM_MB": "512", "SUSHI_ASSUME_DISK_GB": "3", "SUSHI_ASSUME_CPUS": "1"},
        ):
            self.assertEqual(self.install.read_ram_mb(), 512)
            self.assertEqual(self.install.read_free_disk_gb(), 3)
            self.assertEqual(self.install.read_cpu_count(), 1)
        with unittest.mock.patch.dict(os.environ, {"SUSHI_ASSUME_RAM_MB": "not-a-number"}):
            self.assertNotEqual(self.install.read_ram_mb(), "not-a-number")
            self.assertTrue(
                self.install.read_ram_mb() is None or self.install.read_ram_mb() > 0
            )


class ChoosePortUnitTest(unittest.TestCase):
    """Module-level tests for the port-selection helpers."""

    def setUp(self):
        self.install = load_installer()
        self.tmp = tempfile.TemporaryDirectory()
        self.target = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def choose(self, port_flag, answers=None):
        import argparse
        args = argparse.Namespace(port=port_flag)
        source = FakeInput(answers) if answers is not None else None
        return self.install.choose_port(args, str(self.target), source=source)

    def test_explicit_flag_wins(self):
        self.assertEqual(self.choose("8088"), 8088)

    def test_prompt_defaults_to_3000_and_accepts_empty_line(self):
        with unittest.mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(self.choose(None, [""]), 3000)

    def test_explicit_invalid_flag_fails(self):
        for bad in ("0", "65536", "x", "12x4", "-1"):
            with self.assertRaises(SystemExit) as ctx:
                self.choose(bad)
            self.assertEqual(ctx.exception.code, 1)

    def test_explicit_invalid_env_fails(self):
        with unittest.mock.patch.dict(os.environ, {"PORT": "70000"}, clear=True):
            with self.assertRaises(SystemExit):
                self.choose(None)

    def test_valid_env_port_wins(self):
        with unittest.mock.patch.dict(os.environ, {"PORT": "8088"}, clear=True):
            self.assertEqual(self.choose(None, ["9999"]), 8088)

    def test_saved_port_becomes_prompt_default(self):
        (self.target / ".env").write_text('SUSHI_AUTH_SECRET=keep\nexport PORT="8088" # current\n')
        with unittest.mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(self.choose(None, [""]), 8088)

    def test_invalid_saved_port_fails_without_prompting(self):
        (self.target / ".env").write_text("PORT=${SOMETHING_ELSE}\n")
        with unittest.mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(SystemExit) as ctx:
                self.choose(None, [""])
            self.assertEqual(ctx.exception.code, 1)

    def test_prompt_reprompts_on_invalid_input(self):
        with unittest.mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(self.choose(None, ["0", "12x4", "9999"]), 9999)

    def test_non_interactive_prints_note_and_uses_default(self):
        with unittest.mock.patch.dict(os.environ, {}, clear=True):
            stdout = io.StringIO()
            with unittest.mock.patch.object(self.install.sys, "stdin", io.StringIO()), \
                 unittest.mock.patch.object(self.install.sys, "stdout", stdout), \
                 unittest.mock.patch.object(self.install, "_open_controlling_tty", lambda: None):
                self.assertEqual(self.choose(None), 3000)
        self.assertIn("No interactive terminal; using web UI port 3000", stdout.getvalue())

    def test_saved_port_parsing_variants(self):
        cases = {
            "PORT=8088": "8088",
            'PORT="8088"': "8088",
            "PORT='8088'": "8088",
            "PORT=8088 # comment": "8088",
            'export PORT="8088" # comment': "8088",
            "export PORT=8088": "8088",
            "PORT = 8088": "8088",
            "PORT=8088\nPORT=9999\n": "9999",
            "OTHER=1\n": None,
        }
        for content, expected in cases.items():
            (self.target / ".env").write_text(content)
            self.assertEqual(self.install.read_saved_port(str(self.target)), expected, content)

    def test_write_env_port_creates_new_env_with_secret_and_port(self):
        (self.target / ".env.example").write_text("SUSHI_SERVER_VAULT=true\nPORT=3000\n")
        self.install.write_env_port(str(self.target), 8088)
        content = (self.target / ".env").read_text()
        lines = [l for l in content.splitlines() if l.startswith("PORT=")]
        self.assertEqual(lines, ["PORT=8088"])
        self.assertIn("SUSHI_AUTH_SECRET=", content)
        self.assertIn("SUSHI_SERVER_VAULT=true", content)
        self.assertEqual((self.target / ".env").stat().st_mode & 0o777, 0o600)

    def test_write_env_port_updates_existing_env_preserving_lines(self):
        (self.target / ".env").write_text('SUSHI_AUTH_SECRET=keep-this-secret\nPORT=1234\nexport PORT="8080" # current\nOTHER=value\n')
        self.install.write_env_port(str(self.target), 9090)
        content = (self.target / ".env").read_text()
        self.assertEqual([l for l in content.splitlines() if l.startswith("PORT=")], ["PORT=9090"])
        self.assertIn("SUSHI_AUTH_SECRET=keep-this-secret", content)
        self.assertIn("OTHER=value", content)
        self.assertEqual((self.target / ".env").stat().st_mode & 0o777, 0o600)

    def test_write_env_port_refuses_symlinks(self):
        external = self.target / "external.env"
        external.write_text("PORT=3000\n")
        (self.target / ".env").symlink_to(external)
        with self.assertRaises(SystemExit):
            self.install.write_env_port(str(self.target), 8088)
        self.assertEqual(external.read_text(), "PORT=3000\n")


class PublicAddressUnitTest(unittest.TestCase):
    """Module-level tests for the public-IP detection used by the summary."""

    def setUp(self):
        self.install = load_installer()

    def test_valid_ipv4(self):
        for good in ("198.51.100.9", " 203.0.113.7 ", "8.8.8.8"):
            self.assertTrue(self.install.valid_ipv4(good), good)
        for bad in ("", "example.com", "1.2.3", "1.2.3.4.5", "256.1.1.1", "::1", "not-an-ip"):
            self.assertFalse(self.install.valid_ipv4(bad), bad)

    def test_is_private_ipv4(self):
        for private in ("10.0.0.5", "192.168.1.10", "172.16.0.1", "127.0.0.1", "169.254.10.1"):
            self.assertTrue(self.install.is_private_ipv4(private), private)
        for public in ("203.0.113.7", "198.51.100.9", "8.8.8.8", "172.32.0.1"):
            self.assertFalse(self.install.is_private_ipv4(public), public)
        self.assertFalse(self.install.is_private_ipv4("nope"))

    def test_env_override_wins_without_lookup(self):
        with unittest.mock.patch.dict(os.environ, {"SUSHI_PUBLIC_IP": "198.51.100.9"}, clear=True), \
             unittest.mock.patch.object(self.install.urllib.request, "urlopen",
                                        side_effect=AssertionError("lookup must not run")):
            self.assertEqual(self.install.detect_public_ip(), "198.51.100.9")

    def test_invalid_override_warns_and_falls_back_to_lookup(self):
        stdout = io.StringIO()
        with unittest.mock.patch.dict(os.environ, {"SUSHI_PUBLIC_IP": "nope"}, clear=True), \
             unittest.mock.patch.object(self.install.urllib.request, "urlopen",
                                        lambda *a, **k: io.BytesIO(b"203.0.113.7\n")), \
             unittest.mock.patch.object(self.install.sys, "stdout", stdout):
            self.assertEqual(self.install.detect_public_ip(), "203.0.113.7")
        self.assertIn("Ignoring SUSHI_PUBLIC_IP=nope", stdout.getvalue())

    def test_lookup_skips_unusable_answers(self):
        answers = iter([io.BytesIO(b"<html>not an ip</html>"), io.BytesIO(b"203.0.113.7")])
        with unittest.mock.patch.dict(os.environ, {}, clear=True), \
             unittest.mock.patch.object(self.install.urllib.request, "urlopen",
                                        lambda *a, **k: next(answers)):
            self.assertEqual(self.install.detect_public_ip(), "203.0.113.7")

    def test_cloud_metadata_fallback_when_echo_lookups_fail(self):
        seen = []

        def fake_urlopen(request, timeout=None):
            url = request.full_url if hasattr(request, "full_url") else request
            seen.append(url)
            if url.startswith("http://169.254.169.254/latest/meta-data/"):
                return io.BytesIO(b"203.0.113.9\n")
            raise urllib.error.URLError("echo service offline")

        with unittest.mock.patch.dict(os.environ, {}, clear=True), \
             unittest.mock.patch.object(self.install.urllib.request, "urlopen", fake_urlopen):
            self.assertEqual(self.install.detect_public_ip(), "203.0.113.9")
        self.assertIn("https://api.ipify.org", seen)
        self.assertIn("http://169.254.169.254/latest/meta-data/public-ipv4", seen)

    def test_falls_back_to_the_interface_address(self):
        class FakeSocket:
            def __init__(self, *args, **kwargs):
                self.address = None

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def connect(self, address):
                self.address = address

            def getsockname(self):
                return ("10.1.2.3", 5555)

        with unittest.mock.patch.dict(os.environ, {}, clear=True), \
             unittest.mock.patch.object(self.install.urllib.request, "urlopen",
                                        side_effect=urllib.error.URLError("offline")), \
             unittest.mock.patch.object(self.install.socket, "socket", FakeSocket):
            self.assertEqual(self.install.detect_public_ip(), "10.1.2.3")

    def test_returns_none_when_everything_fails(self):
        class BrokenSocket:
            def __init__(self, *args, **kwargs):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def connect(self, address):
                raise OSError("network is unreachable")

        with unittest.mock.patch.dict(os.environ, {}, clear=True), \
             unittest.mock.patch.object(self.install.urllib.request, "urlopen",
                                        side_effect=OSError("offline")), \
             unittest.mock.patch.object(self.install.socket, "socket", BrokenSocket):
            self.assertIsNone(self.install.detect_public_ip())


class SummaryLinkTest(unittest.TestCase):
    """The summary must offer a link a browser on another machine can open."""

    def setUp(self):
        self.install = load_installer()
        self.tmp = tempfile.TemporaryDirectory()
        self.target = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def summary(self, host="0.0.0.0", detected="203.0.113.7", docker=False):
        import argparse
        args = argparse.Namespace(host=host, port=3000, data_dir=None,
                                  foreground=False, method="node")
        stdout = io.StringIO()
        with unittest.mock.patch.object(self.install, "detect_public_ip", lambda: detected), \
             unittest.mock.patch.object(self.install.sys, "stdout", stdout):
            self.install.print_summary(args, str(self.target), pid="4242", docker=docker)
        return stdout.getvalue()

    def test_public_ip_becomes_the_open_link(self):
        out = self.summary()
        self.assertIn("http://203.0.113.7:3000", out)
        self.assertIn("Local:     http://localhost:3000", out)

    def test_private_address_is_not_offered_as_the_open_link(self):
        out = self.summary(detected="10.0.0.5")
        self.assertIn("Open:      http://localhost:3000", out)
        self.assertNotIn("Open:      http://10.0.0.5", out)
        self.assertIn("http://10.0.0.5:3000", out)
        self.assertIn("private", out)

    def test_no_detection_keeps_the_localhost_link(self):
        out = self.summary(detected=None)
        self.assertIn("Open:      http://localhost:3000", out)
        self.assertNotIn("private", out)
        self.assertIn("SUSHI_PUBLIC_IP=<ip>", out)

    def test_explicit_bind_host_is_used_without_detection(self):
        out = self.summary(host="127.0.0.1", detected="203.0.113.7")
        self.assertIn("Open:      http://127.0.0.1:3000", out)
        self.assertNotIn("203.0.113.7", out)
        self.assertNotIn("Local:", out)


class DirtyCheckoutUpgradeTest(unittest.TestCase):
    """Reusing a locally modified checkout must not kill --upgrade."""

    def setUp(self):
        self.install = load_installer()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.target = self.root / "sushi"
        (self.target / ".git").mkdir(parents=True)
        (self.target / "package.json").write_text('{"name":"sushi"}')
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "calls.log"
        self.fake_git()
        self.env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
                    "TEST_LOG": str(self.log), "TEST_CHANGES": " M .env\n M src/app/page.tsx"}

    def tearDown(self):
        self.tmp.cleanup()

    def fake_git(self):
        (self.bin / "git").write_text('''#!/bin/sh
printf 'git %s\\n' "$*" >> "$TEST_LOG"
case "$*" in
  *branch*) echo main ;;
  *status*) printf '%s' "$TEST_CHANGES" ;;
esac
''')
        (self.bin / "git").chmod(0o755)

    def test_dirty_checkout_warns_and_keeps_local_copy(self):
        stdout = io.StringIO()
        with unittest.mock.patch.dict(os.environ, self.env), \
             unittest.mock.patch.object(self.install.sys, "stdout", stdout):
            self.install.download_source(str(self.target), "main", None, upgrade=True)
        out = stdout.getvalue()
        self.assertIn("Reusing the existing checkout", out)
        self.assertIn("using the local copy without pulling", out)
        self.assertNotIn("git pull", self.log.read_text())

    def test_clean_checkout_still_pulls(self):
        self.env["TEST_CHANGES"] = ""
        with unittest.mock.patch.dict(os.environ, self.env), \
             unittest.mock.patch.object(self.install.sys, "stdout", io.StringIO()):
            self.install.download_source(str(self.target), "main", None, upgrade=True)
        self.assertIn("-C", self.log.read_text())
        self.assertIn("pull --ff-only", self.log.read_text())


class FirewallAccessTest(unittest.TestCase):
    """The Python installer opens the OS firewall and diagnoses blocked public URLs."""

    def setUp(self):
        self.install = load_installer()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "calls.log"
        self.env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
                    "TEST_LOG": str(self.log)}

    def tearDown(self):
        self.tmp.cleanup()

    def fake(self, name, body):
        path = self.bin / name
        path.write_text("#!/bin/sh\n" + body + "\n")
        path.chmod(0o755)

    def test_ufw_active_port_is_allowed(self):
        self.fake("ufw", '''printf 'ufw %s\\n' "$*" >> "$TEST_LOG"
if [ "$1" = status ]; then echo "Status: active"; fi''')
        with unittest.mock.patch.dict(os.environ, self.env), \
             unittest.mock.patch.object(self.install.os, "geteuid", lambda: 0):
            self.install.allow_firewall_port(1112)
        self.assertIn("ufw allow 1112/tcp", self.log.read_text())

    def test_restrictive_iptables_gets_an_insert_rule(self):
        self.fake("iptables", '''printf 'iptables %s\\n' "$*" >> "$TEST_LOG"
case "$*" in
  *"-S INPUT"*) printf '%s\\n' "-P INPUT DROP" "-A INPUT -j REJECT" ;;
  *"-C INPUT"*) exit 1 ;;
  *"-I INPUT"*) exit 0 ;;
esac''')
        with unittest.mock.patch.dict(os.environ, self.env), \
             unittest.mock.patch.object(self.install.os, "geteuid", lambda: 0):
            self.install.allow_firewall_port(1112)
        self.assertIn(
            "iptables -I INPUT -p tcp --dport 1112 -j ACCEPT", self.log.read_text()
        )

    def test_unreachable_public_url_offers_ssh_tunnel_and_oracle_steps(self):
        import argparse
        args = argparse.Namespace(host="0.0.0.0", port=1112)
        stdout = io.StringIO()
        with unittest.mock.patch.object(self.install, "allow_firewall_port"), \
             unittest.mock.patch.object(self.install, "summary_links",
                                        lambda a: ("http://localhost:1112", "http://203.0.113.7:1112", None)), \
             unittest.mock.patch.object(self.install, "detect_public_ip",
                                        lambda: "203.0.113.7"), \
             unittest.mock.patch.object(self.install, "is_oracle_cloud", lambda: True), \
             unittest.mock.patch.dict(os.environ, {"SUDO_USER": "ubuntu"}, clear=False), \
             unittest.mock.patch.object(self.install.urllib.request, "build_opener",
                                        side_effect=OSError("network unreachable")), \
             unittest.mock.patch.object(self.install.sys, "stdout", stdout):
            self.install.verify_public_access(args)
        out = stdout.getvalue()
        self.assertIn("Could not reach http://203.0.113.7:1112", out)
        self.assertIn("ssh -N -L 1112:127.0.0.1:1112 ubuntu@203.0.113.7", out)
        self.assertIn("http://localhost:1112", out)
        self.assertIn("Oracle Cloud Console", out)
        self.assertIn("Add Ingress Rule", out)
        self.assertIn("iptables -I INPUT -p tcp --dport 1112 -j ACCEPT", out)


if __name__ == "__main__":
    unittest.main()
