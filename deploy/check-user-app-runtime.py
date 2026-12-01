#!/usr/bin/env python3
"""Exercise fresh database and gateway containers on disposable Kiri resources."""

from __future__ import annotations

import pathlib
import secrets
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request


HOME = pathlib.Path("/home/huou07")
DOCKER = "/usr/libexec/kiri/docker"
LITELLM_IMAGE = "ghcr.io/berriai/litellm:v1.104.2"
POSTGRES_IMAGE = "postgres:16"
OMNIROUTE_IMAGE = "diegosouzapw/omniroute:3.8.51"
REDIS_IMAGE = "redis:8.6.5-alpine"
# Staging ports. Every container joins the host network because Kiri has no pod
# mode, so each service has to be told to listen somewhere the live stack does
# not already own.
POSTGRES_PORT = 15432
REDIS_PORT = 16389
LITELLM_PORT = 14000
OMNIROUTE_PORTS = {"DASHBOARD_PORT": 22128, "API_PORT": 22129, "LIVE_WS_PORT": 22132}


class Stage:
    def __init__(self) -> None:
        self.tag = "ts-check-" + secrets.token_hex(5)
        self.volumes: list[str] = []
        self.containers: list[str] = []
        self.config_files = (
            HOME / ".config/litellm/postgres.env",
            HOME / ".config/litellm/litellm.env",
            HOME / ".config/omniroute/omniroute.env",
        )

    def run(self, label: str, args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(args, text=True, capture_output=True, check=False)
        if check and result.returncode:
            raise RuntimeError(f"{label} failed (exit {result.returncode}); details are withheld to protect credentials.")
        return result

    def exists(self, noun: str, name: str) -> bool:
        result = self.run(f"temporary {noun} existence check", [DOCKER, noun, "inspect", name], check=False)
        return result.returncode == 0

    def volume(self, suffix: str) -> str:
        name = self.tag + "-" + suffix
        self.run("temporary volume creation", [DOCKER, "volume", "create", name])
        self.volumes.append(name)
        return name

    def container(self, suffix: str, args: list[str], label: str) -> str:
        name = self.tag + "-" + suffix
        self.containers.append(name)
        self.run(label, [DOCKER, "run", "-d", "--name", name, *args])
        return name

    def wait_http(self, label: str, url: str, *, html: bool = False, timeout: int = 240) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                with urllib.request.urlopen(url, timeout=3) as response:
                    body = response.read(4096).lower()
                    if response.status == 200 and (not html or b"<html" in body or b"<!doctype html" in body):
                        print(f"{label} passed.")
                        return
            except (OSError, urllib.error.URLError, urllib.error.HTTPError, TimeoutError):
                time.sleep(2)
        self.print_sanitized_logs()
        raise RuntimeError(f"{label} did not become ready on its temporary port.")

    def wait_redis(self, name: str, timeout: int = 90) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.run("Redis readiness probe", [
                DOCKER, "exec", name, "redis-cli", "-p", str(REDIS_PORT), "ping",
            ], check=False).stdout.strip() == "PONG":
                return
            time.sleep(2)
        raise RuntimeError("Temporary Redis did not become ready.")

    def wait_postgres(self, name: str, timeout: int = 120) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.run("PostgreSQL readiness probe", [
                DOCKER, "exec", name, "pg_isready", "-h", "127.0.0.1", "-p", str(POSTGRES_PORT),
                "-U", "litellm", "-d", "litellm",
            ], check=False).returncode == 0:
                return
            time.sleep(2)
        raise RuntimeError("Temporary PostgreSQL did not become ready.")

    def print_sanitized_logs(self) -> None:
        secrets_to_hide: set[str] = set()
        for path in self.config_files:
            if path.is_file():
                for line in path.read_text().splitlines():
                    if "=" in line:
                        value = line.split("=", 1)[1]
                        if len(value) >= 4:
                            secrets_to_hide.add(value)
        for name in self.containers:
            result = self.run("container log inspection", [DOCKER, "logs", "--tail", "40", name], check=False)
            text = result.stdout + result.stderr
            for secret in secrets_to_hide:
                text = text.replace(secret, "[REDACTED]")
            for line in text.splitlines():
                if any(word in line.lower() for word in ("error", "fatal", "failed", "exception")):
                    print(line[:240], file=sys.stderr)

    def check_ports(self, ports: tuple[int, ...]) -> None:
        for port in ports:
            with socket.socket() as sock:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                try:
                    sock.bind(("127.0.0.1", port))
                except OSError as exc:
                    raise RuntimeError(f"Temporary acceptance port {port} is already in use.") from exc

    def run_all(self) -> None:
        self.check_ports((POSTGRES_PORT, REDIS_PORT, LITELLM_PORT, *OMNIROUTE_PORTS.values()))
        pg_volume = self.volume("pgdata")
        postgres = self.container("postgres", [
            "--network", "host",
            "--env-file", str(self.config_files[0]),
            "-v", f"{pg_volume}:/var/lib/postgresql/data",
            POSTGRES_IMAGE, "-c", "listen_addresses=127.0.0.1", "-c", f"port={POSTGRES_PORT}",
        ], "temporary PostgreSQL start")
        self.wait_postgres(postgres)
        print("Fresh PostgreSQL passed.")

        litellm = self.container("litellm", [
            "--network", "host",
            "--env-file", str(self.config_files[1]),
            "-v", f"{HOME}/.config/litellm/config.yaml:/app/config.yaml:ro",
            LITELLM_IMAGE, "--config", "/app/config.yaml",
            "--host", "127.0.0.1", "--port", str(LITELLM_PORT),
        ], "temporary LiteLLM start")
        self.wait_http("LiteLLM readiness", f"http://127.0.0.1:{LITELLM_PORT}/health/readiness")
        self.wait_http("LiteLLM admin UI", f"http://127.0.0.1:{LITELLM_PORT}/ui", html=True)

        self.run("PostgreSQL persistence probe", [
            DOCKER, "exec", postgres, "psql", "-h", "127.0.0.1", "-p", str(POSTGRES_PORT),
            "-U", "litellm", "-d", "litellm",
            "-v", "ON_ERROR_STOP=1", "-c",
            "CREATE TABLE readiness_probe (value text); INSERT INTO readiness_probe VALUES ('persistent');",
        ])
        self.run("temporary PostgreSQL restart", [DOCKER, "restart", postgres])
        self.wait_postgres(postgres)
        row = self.run("PostgreSQL persistence verification", [
            DOCKER, "exec", postgres, "psql", "-h", "127.0.0.1", "-p", str(POSTGRES_PORT),
            "-U", "litellm", "-d", "litellm", "-At", "-c", "SELECT value FROM readiness_probe",
        ]).stdout.strip()
        if row != "persistent":
            raise RuntimeError("Temporary PostgreSQL data did not persist across restart.")
        self.wait_http("LiteLLM recovery", f"http://127.0.0.1:{LITELLM_PORT}/health/readiness", timeout=60)
        print("PostgreSQL data persisted across restart.")

        redis_volume = self.volume("redisdata")
        redis = self.container("redis", [
            "--network", "host",
            "-v", f"{redis_volume}:/data",
            REDIS_IMAGE, "redis-server", "--save", "60", "1", "--loglevel", "warning",
            "--port", str(REDIS_PORT), "--bind", "127.0.0.1",
        ], "temporary Redis start")
        self.wait_redis(redis)
        self.run("Redis persistence probe", [
            DOCKER, "exec", redis, "redis-cli", "-p", str(REDIS_PORT), "set", "readiness-probe", "persistent",
        ])
        self.run("Redis persistence save", [DOCKER, "exec", redis, "redis-cli", "-p", str(REDIS_PORT), "save"])
        self.run("temporary Redis restart", [DOCKER, "restart", redis])
        self.wait_redis(redis)
        if self.run("Redis persistence verification", [
            DOCKER, "exec", redis, "redis-cli", "-p", str(REDIS_PORT), "get", "readiness-probe",
        ]).stdout.strip() != "persistent":
            raise RuntimeError("Temporary Redis data did not persist across restart.")
        print("Redis data persisted across restart.")

        app_volume = self.volume("omni-data")
        omniroute = self.container("omniroute", [
            "--network", "host",
            "--env-file", str(self.config_files[2]),
            *[item for key, port in OMNIROUTE_PORTS.items() for item in ("--env", f"{key}={port}")],
            "--env", f"REDIS_URL=redis://127.0.0.1:{REDIS_PORT}",
            "--env", "OMNIROUTE_HOSTNAME=127.0.0.1",
            "-v", f"{app_volume}:/app/data",
            OMNIROUTE_IMAGE,
        ], "temporary OmniRoute start")
        dashboard = OMNIROUTE_PORTS["DASHBOARD_PORT"]
        self.wait_http("OmniRoute health", f"http://127.0.0.1:{dashboard}/api/health")
        self.wait_http("OmniRoute dashboard", f"http://127.0.0.1:{dashboard}/", html=True)
        probe = "require('node:fs').writeFileSync('/app/data/.turtle-shell-readiness', 'persistent')"
        self.run("OmniRoute data write", [DOCKER, "exec", omniroute, "node", "-e", probe])
        self.run("temporary OmniRoute restart", [DOCKER, "restart", omniroute])
        self.wait_http("OmniRoute recovery", f"http://127.0.0.1:{dashboard}/api/health", timeout=90)
        value = self.run("OmniRoute data verification", [
            DOCKER, "exec", omniroute, "node", "-e",
            "process.stdout.write(require('node:fs').readFileSync('/app/data/.turtle-shell-readiness', 'utf8'))",
        ]).stdout
        if value != "persistent":
            raise RuntimeError("OmniRoute data volume did not persist across restart.")
        self.run("OmniRoute probe cleanup", [
            DOCKER, "exec", omniroute, "node", "-e",
            "require('node:fs').unlinkSync('/app/data/.turtle-shell-readiness')",
        ])
        print("OmniRoute data persisted across restart.")
        print("No model inference was requested.")

    def cleanup(self) -> None:
        failed = False
        for name in reversed(self.containers):
            if self.exists("container", name):
                result = self.run("temporary container cleanup", [DOCKER, "rm", "--force", name], check=False)
                failed |= result.returncode != 0
        for name in reversed(self.volumes):
            if self.exists("volume", name):
                result = self.run("temporary volume cleanup", [DOCKER, "volume", "rm", name], check=False)
                failed |= result.returncode != 0
        if failed:
            raise RuntimeError("A named temporary staging resource could not be removed; inspect only resources prefixed " + self.tag)


def main() -> int:
    stage = Stage()
    try:
        stage.run_all()
        return 0
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        stage.print_sanitized_logs()
        print(f"Fresh application staging failed: {exc}", file=sys.stderr)
        return 1
    finally:
        try:
            stage.cleanup()
            print("Temporary staging containers and volumes removed.")
        except RuntimeError as exc:
            print(str(exc), file=sys.stderr)
            raise SystemExit(1) from exc


if __name__ == "__main__":
    raise SystemExit(main())
