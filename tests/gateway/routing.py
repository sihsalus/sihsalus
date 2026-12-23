#!/usr/bin/env python3
"""Exercise both gateway templates with disposable, synthetic Nginx upstreams."""

import gzip
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
import uuid


ROOT = Path(__file__).resolve().parents[2]
CONFIG = Path(os.environ.get("GATEWAY_CONFIG_DIR", ROOT / "gateway")).resolve()
IMAGE = os.environ.get("GATEWAY_TEST_IMAGE") or next(
    line.split()[1] for line in (ROOT / "gateway/Dockerfile").read_text().splitlines()
    if line.startswith("FROM ")
)


def command(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT).strip()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class GatewayRouting(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        command("docker", "info", "--format", "{{.ServerVersion}}")
        cls.workspace = tempfile.TemporaryDirectory(prefix="sihsalus-gateway-test-")
        cls.directory = Path(cls.workspace.name)
        cls.directory.chmod(0o755)
        cls.prefix = "sihsalus-gateway-test-" + uuid.uuid4().hex[:10]
        cls.containers = []
        cls.networks = []
        cls.addClassCleanup(cls.cleanup)
        certs = cls.directory / "certs"
        certs.mkdir()
        command("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-days", "1", "-subj", "/CN=localhost", "-addext",
                "subjectAltName=DNS:localhost,IP:127.0.0.1",
                "-keyout", str(certs / "privkey.pem"),
                "-out", str(certs / "fullchain.pem"))
        command("openssl", "genpkey", "-genparam", "-algorithm", "DH",
                "-pkeyopt", "group:ffdhe2048", "-out", str(certs / "ssl-dhparams.pem"))
        (certs / "options-ssl-nginx.conf").write_text("ssl_protocols TLSv1.2 TLSv1.3;\n")
        (certs / ".well-known" / "acme-challenge").mkdir(parents=True)
        (certs / ".well-known" / "acme-challenge" / "probe").write_text("synthetic challenge")
        cls.tls = ssl.create_default_context(cafile=str(certs / "fullchain.pem"))
        cls.redirect_urls = {}
        cls.network = cls.create_network("network")
        subnet = command("docker", "network", "inspect", cls.network,
                         "--format", "{{(index .IPAM.Config 0).Subnet}}")
        cls.grafana_allowlist = subnet + " 1;"
        upstream = cls.directory / "upstream.conf"
        upstream.write_text('''server {
  listen 80;
  listen 8080;
  listen 3000;
  location = /health { return 404 'no upstream health endpoint'; }
  location = /openmrs/initialsetup { return 503 'bootstrap pending'; }
  location = /openmrs/health/started { return 503 'bootstrap pending'; }
  location = /openmrs/unavailable { return 503 'backend unavailable'; }
  location = /unavailable { return 503 'upstream unavailable'; }
  location = /openmrs/cookie {
    add_header Set-Cookie 'JSESSIONID=synthetic; Path=/; HttpOnly';
    return 200 'synthetic session';
  }
  location = /gzip { default_type text/plain; return 200 'GZIP_BODY'; }
  location / {
    default_type application/json;
    if ($http_x_test_fua_error = 422) { return 422 '{"error":"INVALID_FUA_FORMAT","details":[{"path":["pages",0,"versionTag"]}]}'; }
    if ($http_x_test_fua_error = 502) { return 502 '{"upstream":"fua","status":502}'; }
    if ($http_x_test_fua_error = 503) { return 503 '{"upstream":"fua","status":503}'; }
    if ($http_x_test_fua_error = 504) { return 504 '{"upstream":"fua","status":504}'; }
    return 200 '{"uri":"$request_uri","method":"$request_method","ip":"$http_x_real_ip","proto":"$http_x_forwarded_proto","host":"$http_host","upgrade":"$http_upgrade","connection":"$http_connection"}';
  }
}
'''.replace("GZIP_BODY", "x" * 2048))
        upstream_name = cls.run_container("upstream", cls.network, [
            "--network-alias", "backend", "--network-alias", "fua-generator",
            "--network-alias", "frontend", "--network-alias", "docs",
            "--network-alias", "grafana",
            "-v", f"{upstream}:/etc/nginx/conf.d/default.conf:ro",
        ])
        try:
            command("docker", "exec", upstream_name, "nginx", "-t")
        except subprocess.CalledProcessError as error:
            raise AssertionError("Invalid synthetic upstream: " +
                                 command("docker", "logs", upstream_name)) from error
        cls.urls = {}
        for scheme in ("http", "https"):
            cls.urls[scheme] = cls.start_gateway(scheme, cls.network, scheme,
                                               cls.grafana_allowlist)

    @classmethod
    def cleanup(cls):
        for name in reversed(cls.containers):
            subprocess.run(["docker", "rm", "-f", name], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, check=False)
        for name in reversed(cls.networks):
            subprocess.run(["docker", "network", "rm", name], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, check=False)
        cls.workspace.cleanup()

    @classmethod
    def create_network(cls, suffix):
        name = cls.prefix + "-" + suffix
        cls.networks.append(name)
        command("docker", "network", "create", name)
        return name

    @classmethod
    def run_container(cls, suffix, network, options, entrypoint="nginx"):
        name = cls.prefix + "-" + suffix
        cls.containers.append(name)
        arguments = ["-g", "daemon off;"]
        if entrypoint != "nginx":
            arguments.insert(0, "nginx")
        command("docker", "run", "-d", "--name", name, "--network", network,
                "--cpus", "1", "--memory", "192m", "--pids-limit", "128",
                *options, "--entrypoint", entrypoint, IMAGE, *arguments)
        return name

    @classmethod
    def start_gateway(cls, scheme, network, suffix, grafana_allowlist=None):
        port = "443" if scheme == "https" else "80"
        options = [
            "-p", f"127.0.0.1::{port}",
            "-e", "FRAME_ANCESTORS=",
            "-e", "IMAGING_ACCESS_CONTROL=deny all;",
            "-e", "IMAGING_NETWORK_ACCESS_CONTROL=deny all;",
            "-v", f"{CONFIG / 'nginx.conf'}:/etc/nginx/nginx.conf:ro",
            "-v", f"{CONFIG}:/etc/nginx/includes:ro",
            "-v", f"{CONFIG / 'templates'}:/etc/nginx/conf-templates:ro",
            "-v", f"{CONFIG / 'docker-entrypoint.sh'}:/usr/local/bin/docker-entrypoint.sh:ro",
            "-v", f"{CONFIG / 'watch-certs.sh'}:/usr/local/bin/watch-certs.sh:ro",
            "-v", f"{CONFIG / 'backend-unavailable.css'}:/usr/share/nginx/html/backend-unavailable.css:ro",
            "-v", f"{cls.directory / 'certs'}:/etc/letsencrypt/live/gateway.test:ro",
            "-v", f"{cls.directory / 'certs'}:/var/www/certbot/conf:ro",
        ]
        if grafana_allowlist is not None:
            options.extend(["-e", "GRAFANA_NETWORK_ALLOWLIST=" + grafana_allowlist])
        if scheme == "https":
            options.extend(["-e", "CERT_WEB_DOMAINS=gateway.test,localhost",
                            "-p", "127.0.0.1::80",
                            "-v", f"{cls.directory / 'certs' / '.well-known'}:/var/www/certbot/.well-known:ro"])
        name = cls.run_container(suffix, network, options, "/usr/local/bin/docker-entrypoint.sh")
        try:
            address = command("docker", "port", name, port + "/tcp")
        except subprocess.CalledProcessError as error:
            raise AssertionError(error.output + command("docker", "logs", name)) from error
        url = scheme + "://" + address
        if scheme == "https":
            cls.redirect_urls[url] = "http://" + command("docker", "port", name, "80/tcp")
        for _ in range(30):
            try:
                if cls.request(url, "/health")[0] == 200:
                    return url
            except (OSError, urllib.error.URLError):
                pass
            time.sleep(0.2)
        raise AssertionError("Gateway did not start: " + command("docker", "logs", name))

    @classmethod
    def request(cls, url, path, method="GET", headers=None):
        request = urllib.request.Request(url + path, method=method, headers=headers or {})
        opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=cls.tls))
        try:
            response = opener.open(request, timeout=5)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read()

    def test_https_listener_redirects_and_preserves_acme(self):
        url = self.redirect_urls[self.urls["https"]]
        status, headers, _ = self.request(url, "/openmrs/spa/home?mode=test")
        self.assertEqual(status, 301)
        self.assertEqual(headers["Location"], "https://127.0.0.1/openmrs/spa/home?mode=test")
        status, _, body = self.request(url, "/.well-known/acme-challenge/probe")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"synthetic challenge")

    def test_tls_cookie_flags_and_legacy_password_routes(self):
        for scheme, url in self.urls.items():
            with self.subTest(scheme=scheme, cookie=True):
                _, headers, _ = self.request(url, "/openmrs/cookie")
                cookie = headers["Set-Cookie"].lower()
                self.assertEqual("secure" in cookie, scheme == "https")
                self.assertEqual("samesite=strict" in cookie, scheme == "https")
            for method in ("GET", "POST"):
                for path in ("/openmrs/forgotPassword.form",
                             "/openmrs;jsessionid=test/forgotPassword.form",
                             "/openmrs/forgotPassword.form;jsessionid=test"):
                    with self.subTest(scheme=scheme, path=path, method=method):
                        self.assertEqual(self.request(url, path, method)[0], 404)
            with self.subTest(scheme=scheme, legacy_return=True):
                status, headers, _ = self.request(url, "/openmrs/index.htm")
                self.assertEqual(status, 302)
                self.assertEqual(headers["Location"], "/openmrs/spa/home")

    def test_fua_preserves_deployed_root_routing(self):
        for scheme, url in self.urls.items():
            for method in ("GET", "POST"):
                for path in ("/", "/health", "/forms/example?format=pdf&copy=2"):
                    with self.subTest(scheme=scheme, method=method, path=path):
                        status, _, body = self.request(url, "/services/fua-generator" + path, method)
                        self.assertEqual(status, 200)
                        response = json.loads(body)
                        self.assertEqual(response["uri"], "/")
                        self.assertEqual(response["method"], method)

    def test_fua_preserves_upstream_http_errors(self):
        for scheme, url in self.urls.items():
            for expected in (502, 503, 504):
                with self.subTest(scheme=scheme, status=expected):
                    status, _, body = self.request(url, "/services/fua-generator/",
                        headers={"X-Test-Fua-Error": str(expected)})
                    self.assertEqual(status, expected)
                    self.assertEqual(json.loads(body), {"upstream": "fua", "status": expected})

    def test_openmrs_fua_api_keeps_validation_and_service_errors(self):
        for scheme, url in self.urls.items():
            for expected in (422, 502, 503, 504):
                with self.subTest(scheme=scheme, status=expected):
                    status, _, body = self.request(url, "/openmrs/ws/FUAFormat/synthetic/render", "POST",
                        headers={"X-Test-Fua-Error": str(expected)})
                    self.assertEqual(status, expected)
                    payload = json.loads(body)
                    if expected == 422:
                        self.assertEqual(payload["details"][0]["path"], ["pages", 0, "versionTag"])
                    else:
                        self.assertEqual(payload, {"upstream": "fua", "status": expected})
                    self.assertNotIn(b"iniciando", body.lower())

    def test_security_headers_survive_local_headers(self):
        for scheme, url in self.urls.items():
            for path, expected in (("/health", 200), ("/_sihsalus/clinical-activity", 204),
                                   ("/startup", 503), ("/ready", 503),
                                   ("/openmrs/unavailable", 503)):
                with self.subTest(scheme=scheme, path=path):
                    status, headers, body = self.request(url, path, "POST" if expected == 204 else "GET")
                    self.assertEqual(status, expected)
                    self.assertEqual(headers.get_all("X-Content-Type-Options"), ["nosniff"])
                    self.assertEqual(headers.get_all("X-Frame-Options"), ["SAMEORIGIN"])
                    self.assertTrue(headers.get("Content-Security-Policy"))
                    self.assertTrue(headers.get("Referrer-Policy"))
                    self.assertEqual(bool(headers.get("Strict-Transport-Security")), scheme == "https")
                    if expected == 204:
                        self.assertEqual(headers.get("Cache-Control"), "no-store")
                    if expected == 503:
                        self.assertEqual(headers.get("Retry-After"), "30")
                    if path == "/ready":
                        self.assertEqual(headers.get("X-SIHSALUS-Readiness"), "openmrs-bootstrap-pending")
                    if path == "/openmrs/unavailable":
                        css_path = "/_sihsalus/backend-unavailable.css"
                        self.assertIn(('href="' + css_path + '"').encode(), body)
                        self.assertNotIn(b"<style>", body)
                        css_status, css_headers, css_body = self.request(url, css_path)
                        self.assertEqual(css_status, 200)
                        self.assertEqual(css_headers.get("Content-Type"), "text/css")
                        self.assertEqual(css_body, (CONFIG / "backend-unavailable.css").read_bytes())

    def test_only_the_spa_uses_the_camera_and_local_documents(self):
        for scheme, url in self.urls.items():
            for path, is_spa in (("/openmrs/spa/home", True), ("/openmrs/spa/home?camera=1", True),
                                 ("/openmrs/probe", False), ("/health?next=/openmrs/spa/", False)):
                with self.subTest(scheme=scheme, path=path):
                    _, headers, _ = self.request(url, path)
                    camera = "(self)" if is_spa else "()"
                    self.assertEqual(headers.get("Permissions-Policy"),
                        f"geolocation=(), microphone=(), camera={camera}" if scheme == "https" else None)
                    policy = headers["Content-Security-Policy"]
                    self.assertEqual("frame-src 'self' blob:;" in policy, is_spa)
                    self.assertEqual("img-src 'self' data: blob:;" in policy, is_spa)
                    self.assertIn("script-src 'self';", policy)

    def test_direct_clients_get_forwarding_defaults(self):
        for scheme, url in self.urls.items():
            with self.subTest(scheme=scheme):
                _, _, body = self.request(url, "/openmrs/probe")
                forwarded = json.loads(body)
                self.assertTrue(forwarded["ip"])
                self.assertEqual(forwarded["proto"], scheme)

    def test_http_accepts_only_known_forwarded_schemes(self):
        for supplied, expected in (("https", "https"), ("invalid", "http")):
            with self.subTest(supplied=supplied):
                _, _, body = self.request(self.urls["http"], "/openmrs/probe",
                    headers={"X-Forwarded-Proto": supplied})
                self.assertEqual(json.loads(body)["proto"], expected)

    def test_websocket_headers_and_other_prefixes(self):
        for scheme, url in self.urls.items():
            with self.subTest(scheme=scheme):
                path = "/openmrs/ws/sihsalus/notifications"
                _, _, body = self.request(url, path, headers={"Upgrade": "websocket"})
                forwarded = json.loads(body)
                self.assertEqual(forwarded["uri"], path)
                self.assertEqual(forwarded["upgrade"], "websocket")
                self.assertEqual(forwarded["connection"], "upgrade")
                self.assertEqual(forwarded["host"], url.split("://", 1)[1])
            for path, expected in (("/ayuda/guide/?page=2", "/guide/?page=2"),
                                   ("/grafana/api/health", "/grafana/api/health"),
                                   ("/openmrs/ws/sihsalus/notifications/sse", "/openmrs/ws/sihsalus/notifications/sse")):
                with self.subTest(scheme=scheme, path=path):
                    _, _, body = self.request(url, path)
                    forwarded = json.loads(body)
                    self.assertEqual(forwarded["uri"], expected)
                    self.assertEqual(forwarded["upgrade"], "")

    def test_compression_in_both_modes(self):
        for scheme, url in self.urls.items():
            with self.subTest(scheme=scheme):
                _, headers, body = self.request(url, "/openmrs/spa/gzip",
                                               headers={"Accept-Encoding": "gzip"})
                self.assertEqual(headers.get("Content-Encoding"), "gzip")
                self.assertEqual(gzip.decompress(body), b"x" * 2048)

    def test_grafana_allowed_network_preserves_routes_and_websocket_headers(self):
        for scheme, url in self.urls.items():
            with self.subTest(scheme=scheme, canonical=True):
                status, headers, _ = self.request(url, "/grafana?from=synthetic")
                self.assertEqual(status, 301)
                self.assertEqual(headers["Location"], "/grafana/")
            for path in ("/grafana/", "/grafana/public/build/synthetic.js?version=1",
                         "/grafana/api/live/ws"):
                with self.subTest(scheme=scheme, path=path):
                    status, headers, body = self.request(url, path,
                        headers={"Upgrade": "websocket", "X-Real-IP": "203.0.113.9"})
                    self.assertEqual(status, 200)
                    forwarded = json.loads(body)
                    self.assertEqual(forwarded["uri"], path)
                    self.assertEqual(forwarded["upgrade"], "websocket")
                    self.assertEqual(forwarded["connection"], "upgrade")
                    self.assertEqual(forwarded["proto"], scheme)
                    self.assertEqual(forwarded["host"], url.split("://", 1)[1].split(":")[0])
                    self.assertIn("worker-src 'self' blob:", headers["Content-Security-Policy"])

    def test_grafana_denies_unconfigured_empty_and_unlisted_networks(self):
        for scheme in ("http", "https"):
            for label, allowlist in (("unset", None), ("empty", ""),
                                     ("unlisted", "192.0.2.0/24 1;")):
                url = self.start_gateway(scheme, self.network,
                                         scheme + "-grafana-" + label, allowlist)
                for path in ("/grafana", "/grafana/", "/grafana/api/health",
                             "/grafana/api/live/ws?synthetic=1"):
                    for supplied in ({}, {"X-Real-IP": "192.0.2.1",
                                          "X-Forwarded-For": "192.0.2.1",
                                          "Upgrade": "websocket"}):
                        with self.subTest(scheme=scheme, policy=label, path=path,
                                          forwarded=bool(supplied)):
                            status, headers, _ = self.request(url, path, headers=supplied)
                            self.assertEqual(status, 403)
                            self.assertIsNone(headers.get("Location"))
                            self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
                with self.subTest(scheme=scheme, policy=label, clinical=True):
                    self.assertEqual(self.request(url, "/health")[0], 200)
                    self.assertEqual(self.request(url, "/openmrs/spa/home")[0], 200)
                    self.assertEqual(self.request(url, "/ready")[0], 503)
                    self.assertEqual(self.request(url, "/imaging/")[0], 403)

    def test_gateway_starts_without_backend_dns(self):
        network = self.create_network("empty")
        for scheme in ("http", "https"):
            with self.subTest(scheme=scheme):
                url = self.start_gateway(scheme, network, scheme + "-empty")
                self.assertEqual(self.request(url, "/health")[0], 200)
                status, _, _ = self.request(url, "/ready")
                self.assertEqual(status, 503)
                status, headers, body = self.request(url, "/services/fua-generator/")
                self.assertEqual(status, 503)
                self.assertEqual(headers.get_all("Content-Type"), ["application/json"])
                self.assertEqual(json.loads(body)["status"], 503)
                self.assertEqual(headers.get("X-Content-Type-Options"), "nosniff")
                self.assertEqual(bool(headers.get("Strict-Transport-Security")), scheme == "https")


if __name__ == "__main__":
    unittest.main(verbosity=2)
