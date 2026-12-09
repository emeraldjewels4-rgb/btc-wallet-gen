#!/usr/bin/env python3
"""Prove the local /web3/ -> /web9999/ redirect.

    python3 test_web3_redirect.py

Starts the built-in PHP server on a loopback port with build/web/router.php,
sends requests that do not follow redirects, and checks the status and Location
header. Nothing outside 127.0.0.1 is contacted and no live host is touched.

PHP is not vendored in this repository. The test uses, in order: a `php` from
$PHP, the static build in ../node_modules/.fiatlord-php/php, or `php` on PATH.
With none available it prints SKIP and exits 0 rather than failing on a missing
runtime. The same applies when build/web/router.php or the API entry point is
missing, so a restored workspace reports SKIP instead of a false failure.
"""
import http.client
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEB = HERE / "build" / "web"
ROUTER = WEB / "router.php"
API_ENTRY = WEB / "api" / "web9999" / "index.php"


def find_php():
    for candidate in (os.environ.get("PHP"), HERE.parent / "node_modules" / ".fiatlord-php" / "php"):
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    on_path = shutil.which("php")
    return on_path


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def request(port, path):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", path)
        response = connection.getresponse()
        body = response.read().decode("utf-8", "replace")
        return response.status, response.getheader("Location"), body
    finally:
        connection.close()


def wait_ready(port, deadline=15.0):
    started = time.monotonic()
    while time.monotonic() - started < deadline:
        try:
            status, _, _ = request(port, "/api/web9999/")
            if status == 200:
                return True
        except OSError:
            pass
        time.sleep(0.1)
    return False


def main():
    php = find_php()
    if not php:
        print("SKIP: no PHP runtime (set PHP=/path/to/php or install the static build)")
        return 0
    if not ROUTER.is_file():
        print(f"SKIP: no router at {ROUTER}")
        return 0
    if not API_ENTRY.is_file():
        print(f"SKIP: no API entry point at {API_ENTRY}")
        return 0

    port = free_port()
    server = subprocess.Popen(
        [php, "-S", f"127.0.0.1:{port}", "-t", str(WEB), str(ROUTER)],
        cwd=str(HERE),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    results = []

    def check(name, condition, detail=""):
        results.append((name, bool(condition), detail))

    try:
        if not wait_ready(port):
            print("FAIL: the local server did not become ready")
            return 1

        status, location, _ = request(port, "/web3/")
        check("/web3/ is a redirect", status == 302, status)
        check("/web3/ targets /web9999/", location == "/web9999/", location)

        status, location, _ = request(port, "/web3")
        check("/web3 is a redirect", status == 302, status)
        check("/web3 targets /web9999/", location == "/web9999/", location)

        status, location, _ = request(port, "/web3/?x=1")
        check("/web3/ keeps the query string", location == "/web9999/?x=1", location)

        status, location, _ = request(port, "/web3/scan?q=7")
        check("/web3/<path> keeps the subpath", location == "/web9999/scan?q=7", location)

        status, location, _ = request(port, "/web3extra/")
        check("/web3extra/ is not redirected", status == 404, status)
        check("/web3extra/ has no Location", location is None, location)

        status, _, body = request(port, "/web9999/")
        check("redirect target serves the page", status == 200 and "web9999" in body.lower(), status)

        status, _, body = request(port, "/api/web9999/")
        check("api route is unaffected", status == 200 and '"ok": true' in body, status)
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()

    failed = [name for name, good, _ in results if not good]
    for name, good, detail in results:
        print(("PASS " if good else "FAIL ") + name + (f"  [{detail}]" if detail != "" and not good else ""))
    print(f"\n{len(results) - len(failed)}/{len(results)} checks pass")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
