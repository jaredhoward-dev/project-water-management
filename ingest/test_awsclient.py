"""awsclient.py: every boto3 client is built there, with timeouts and
attempts whose worst case for one call fits what a job keeps to end cleanly.

- the arithmetic: `WORST_CALL_S` is the numbers' own product and is inside
  polite.MIN_FINISH_S;
- a built client carries them (read back off its `meta.config`), whatever
  AWS_MAX_ATTEMPTS and AWS_RETRY_MODE say, and an override replaces only what
  it names;
- behaviour, over loopback: an endpoint that accepts the connection and never
  answers is asked exactly `TOTAL_ATTEMPTS` times and the call then raises
  botocore's read timeout (the count is the server's own, not a stopwatch);
- structure, read from the sources: no module but awsclient.py imports boto3
  or names `boto3.client(` / `boto3.resource(`, and the Lambda's modules use
  `client`, never the command line tools' `operator_client`.

Nothing here reaches AWS or reads a credential: clients are only built, or
pointed at 127.0.0.1 with made-up keys.

    ingest/.venv/bin/python -m unittest test_awsclient
"""

import re
import socket
import sys
import threading
import unittest
import unittest.mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import awsclient  # noqa: E402
import polite  # noqa: E402

#: An environment in which building a client reads nothing of the machine's: a region, made-up keys (a client
#: signs with whatever it is given; nothing is sent anywhere but loopback), no shared config or credentials
#: file, no instance metadata lookup, no proxy, and retry settings the Config must win over.
ENV = {
    "AWS_DEFAULT_REGION": "af-south-1",
    "AWS_ACCESS_KEY_ID": "not-a-key",
    "AWS_SECRET_ACCESS_KEY": "not-a-secret",
    "AWS_CONFIG_FILE": "/nonexistent/config",
    "AWS_SHARED_CREDENTIALS_FILE": "/nonexistent/credentials",
    "AWS_EC2_METADATA_DISABLED": "true",
    "AWS_MAX_ATTEMPTS": "9",
    "AWS_RETRY_MODE": "adaptive",
    "no_proxy": "*",
}
_DROP = ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_SESSION_TOKEN", "AWS_ENDPOINT_URL", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy")


def offline_env():
    env = unittest.mock.patch.dict("os.environ", ENV)

    class _Env:
        def __enter__(self):
            env.start()
            import os

            for k in _DROP:
                os.environ.pop(k, None)

        def __exit__(self, *a):
            env.stop()

    return _Env()


def settings(c) -> tuple:
    cfg = c.meta.config
    return (cfg.connect_timeout, cfg.read_timeout, cfg.retries)


class TheArithmetic(unittest.TestCase):
    def test_the_worst_call_is_the_numbers_product(self):
        a = awsclient
        self.assertEqual(a.WORST_CALL_S, a.TOTAL_ATTEMPTS * (a.CONNECT_TIMEOUT_S + a.READ_TIMEOUT_S) + (a.TOTAL_ATTEMPTS - 1) * a.RETRY_PAUSE_MAX_S)
        self.assertEqual(a.WORST_CALL_S, 28.0)

    def test_one_call_fits_what_a_job_keeps_to_end_cleanly(self):
        self.assertLessEqual(awsclient.WORST_CALL_S, polite.MIN_FINISH_S)

    def test_the_numbers_are_real_bounds(self):
        self.assertGreater(awsclient.CONNECT_TIMEOUT_S, 0)
        self.assertGreater(awsclient.READ_TIMEOUT_S, 0)
        self.assertGreaterEqual(awsclient.TOTAL_ATTEMPTS, 1)

    def test_the_retry_pause_is_botocores(self):
        """RETRY_PAUSE_MAX_S against the installed botocore: the standard mode's backoff before the first
        retry at its largest (a throttle, the random factor at 1) plus the most an x-amz-retry-after adds.
        Fails when an upgrade changes the backoff, which is when the arithmetic needs another look."""
        from botocore.retries import standard

        class Throttled:
            attempt_number = awsclient.TOTAL_ATTEMPTS - 1  # the last attempt that can be followed by a pause
            http_response = None

            def is_throttling_error(self):
                return True

        class Detector:
            def is_throttling_error_from_context(self, context):
                return True

        backoff = standard.ExponentialBackoff(random=lambda: 1.0, throttling_detector=Detector())
        largest = backoff.delay_amount(Throttled())
        self.assertEqual(largest, 1.0)
        self.assertEqual(largest + standard.ExponentialBackoff._RETRY_AFTER_MAX_ADDITIONAL, awsclient.RETRY_PAUSE_MAX_S)

    def test_the_defaults_the_docstring_names_are_the_installed_ones(self):
        """What the factory replaces (60 s, 60 s, 3 attempts, standard), and what operator_client writes out."""
        from botocore import endpoint
        from botocore.config import Config
        from botocore.retries import standard

        self.assertEqual((Config().connect_timeout, Config().read_timeout, endpoint.DEFAULT_TIMEOUT), (60, 60, 60))
        self.assertEqual(standard.DEFAULT_MAX_ATTEMPTS, 3)
        self.assertEqual((awsclient.OPERATOR_CONNECT_TIMEOUT_S, awsclient.OPERATOR_READ_TIMEOUT_S, awsclient.OPERATOR_TOTAL_ATTEMPTS), (60.0, 60.0, 3))


class WhatAClientCarries(unittest.TestCase):
    def test_every_service_the_lambda_uses_gets_the_bound(self):
        with offline_env():
            for service in ("s3", "secretsmanager", "cloudwatch"):
                with self.subTest(service=service):
                    # AWS_MAX_ATTEMPTS=9 and AWS_RETRY_MODE=adaptive are in the environment: the Config's own win.
                    self.assertEqual(settings(awsclient.client(service)), (3.0, 8.0, {"total_max_attempts": 2, "mode": "standard"}))

    def test_the_constants_are_what_is_passed(self):
        with offline_env(), unittest.mock.patch.multiple(awsclient, CONNECT_TIMEOUT_S=1.5, READ_TIMEOUT_S=2.5, TOTAL_ATTEMPTS=4):
            self.assertEqual(settings(awsclient.client("s3")), (1.5, 2.5, {"total_max_attempts": 4, "mode": "standard"}))

    def test_an_override_replaces_only_what_it_names(self):
        with offline_env():
            c = awsclient.client("s3", region_name="eu-west-1", read_timeout=1.0, user_agent_extra="x")
            self.assertEqual(settings(c), (3.0, 1.0, {"total_max_attempts": 2, "mode": "standard"}))
            self.assertEqual((c.meta.region_name, c.meta.config.user_agent_extra), ("eu-west-1", "x"))

    def test_the_operators_client_keeps_botocores_defaults_written_out(self):
        with offline_env():
            self.assertEqual(settings(awsclient.operator_client("s3")), (60.0, 60.0, {"total_max_attempts": 3, "mode": "standard"}))

    def test_the_cmip6_source_stays_unsigned_and_adaptive(self):
        import cmip6_delta
        from botocore import UNSIGNED

        with offline_env():
            c = cmip6_delta.S3Source().client
        cfg = c.meta.config
        self.assertIs(cfg.signature_version, UNSIGNED)
        self.assertEqual(cfg.retries, {"total_max_attempts": 11, "mode": "adaptive"})  # max_attempts 10 counts retries: eleven in all
        self.assertEqual((cfg.connect_timeout, cfg.read_timeout, c.meta.region_name), (60.0, 60.0, cmip6_delta.BUCKET_REGION))

    def test_each_caller_builds_through_the_factory(self):
        """The four Lambda call sites and the verifier, with the factory replaced: which function, which service."""
        import cdsjob
        import cloudwatch
        import imerg
        import verify_copy
        import zarrstore

        class Secrets:
            def get_secret_value(self, SecretId):
                return {"SecretString": "value"}

        made = []

        def fake(kind):
            def build(service, **kw):
                made.append((kind, service, kw))
                return Secrets()

            return build

        with unittest.mock.patch.object(awsclient, "client", fake("lambda")), unittest.mock.patch.object(awsclient, "operator_client", fake("operator")):
            cloudwatch.CloudWatchSink()
            zarrstore.Mirror.from_url("s3://bucket/prefix")
            cdsjob.read_cds_key("arn:made-up")
            imerg.fetch_token("arn:made-up")
            verify_copy.CopyStore("s3://bucket/prefix")
        self.assertEqual(made, [("lambda", "cloudwatch", {}), ("lambda", "s3", {}), ("lambda", "secretsmanager", {}), ("lambda", "secretsmanager", {}), ("operator", "s3", {})])


class AnEndpointThatNeverAnswers(unittest.TestCase):
    """The attempts, counted by the endpoint itself: a loopback listener that
    accepts each connection, reads the request and says nothing. The read
    timeout is overridden to a fraction of a second so the test is quick; the
    attempts are the factory's own. No time is measured."""

    def silent_endpoint(self):
        stop = threading.Event()
        listener = socket.create_server(("127.0.0.1", 0))
        listener.settimeout(0.1)
        asked: list[bytes] = []
        held = []

        def accept():
            while not stop.is_set():
                try:
                    conn, _ = listener.accept()
                except TimeoutError:
                    continue
                except OSError:
                    return
                held.append(conn)  # kept open and silent until the test ends
                conn.settimeout(5)
                try:
                    asked.append(conn.recv(65536).split(b"\r\n", 1)[0])
                except OSError:
                    asked.append(b"")

        thread = threading.Thread(target=accept, daemon=True)
        thread.start()
        self.addCleanup(lambda: [c.close() for c in held])
        self.addCleanup(listener.close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(stop.set)
        return f"http://127.0.0.1:{listener.getsockname()[1]}", asked

    def test_a_silent_service_is_asked_twice_and_the_call_raises(self):
        from botocore.exceptions import ReadTimeoutError

        url, asked = self.silent_endpoint()
        with offline_env():
            c = awsclient.client("secretsmanager", endpoint_url=url, read_timeout=0.3)
            self.assertEqual(c.meta.config.retries["total_max_attempts"], awsclient.TOTAL_ATTEMPTS)
            with self.assertRaises(ReadTimeoutError):
                c.describe_secret(SecretId="made-up")  # metadata only, and it goes nowhere but the listener above
        self.assertEqual(len(asked), awsclient.TOTAL_ATTEMPTS)
        self.assertTrue(all(line.startswith(b"POST / HTTP/1.1") for line in asked), asked)

    def test_the_control_one_attempt_is_asked_once(self):
        """The count above is the configuration's, not the listener's: with one attempt it sees one request."""
        from botocore.exceptions import ReadTimeoutError

        url, asked = self.silent_endpoint()
        with offline_env():
            c = awsclient.client("secretsmanager", endpoint_url=url, read_timeout=0.3, retries={"total_max_attempts": 1, "mode": "standard"})
            with self.assertRaises(ReadTimeoutError):
                c.describe_secret(SecretId="made-up")
        self.assertEqual(len(asked), 1)


#: Any import of boto3, and any client or resource built from it (whatever the module was imported as is
#: caught by the import rule; these catch the call by its usual name too, for the error's sake).
_IMPORTS = re.compile(r"^\s*(?:import\s+boto3\b|from\s+boto3\b)", re.M)
_BUILDS = re.compile(r"\bboto3\s*\.\s*(?:client|resource|Session|session)\b")
#: The one module that may.
FACTORY = "awsclient.py"


def _sources() -> list[Path]:
    """Every Python file under ingest/ but the virtual environments and this test (which quotes the names)."""
    skip = {".venv", ".venv-verify", "__pycache__", ".mirror"}
    return sorted(p for p in HERE.rglob("*.py") if not skip & set(p.relative_to(HERE).parts) and p.name != Path(__file__).name)


def _image_modules() -> set[str]:
    return {f for ln in (HERE / "Dockerfile").read_text().splitlines() if ln.startswith("COPY ") for f in re.findall(r"(\S+\.py)", ln)}


class OnlyTheFactoryBuildsClients(unittest.TestCase):
    def test_no_other_module_imports_boto3_or_builds_a_client(self):
        found = {}
        for p in _sources():
            if p.name == FACTORY and p.parent == HERE:
                continue
            text = p.read_text()
            hits = [m.group(0).strip() for rx in (_IMPORTS, _BUILDS) for m in rx.finditer(text)]
            if hits:
                found[str(p.relative_to(HERE))] = hits
        self.assertEqual(found, {}, "build the client with awsclient.client (the Lambda) or awsclient.operator_client (a command line tool)")

    def test_the_check_reads_the_modules_it_is_about(self):
        """Controls: the sweep sees the Lambda's modules, and the patterns find what they are for."""
        names = {p.name for p in _sources()}
        self.assertLessEqual({"cloudwatch.py", "cdsjob.py", "imerg.py", "zarrstore.py", "verify_copy.py", "cmip6_delta.py", "lease.py", FACTORY}, names)
        factory = (HERE / FACTORY).read_text()
        self.assertRegex(factory, _IMPORTS)
        self.assertRegex(factory, _BUILDS)
        for bad in ('client = boto3.client("s3")', "s3 = boto3.resource('s3')", "boto3 . client(", "boto3.Session().client('s3')", "boto3.session.Session()"):
            self.assertRegex(bad, _BUILDS)
        for bad in ("import boto3", "    import boto3 as b", "from boto3 import client", "from boto3.session import Session"):
            self.assertRegex(bad, _IMPORTS)
        for fine in ("import fakes3", "# through boto3 by staging", "awsclient.client('s3')"):
            self.assertNotRegex(fine, _IMPORTS)
            self.assertNotRegex(fine, _BUILDS)

    def test_the_factory_is_in_the_image(self):
        self.assertIn(FACTORY, _image_modules())

    def test_the_lambdas_modules_never_take_the_operators_client(self):
        """operator_client has botocore's long defaults: only tools that are not in the image may name it."""
        users = {p.name for p in _sources() if p.parent == HERE and p.name != FACTORY and not p.name.startswith("test_") and "operator_client" in p.read_text()}
        self.assertEqual(users, {"verify_copy.py", "cmip6_delta.py"})
        self.assertEqual(users & _image_modules(), set())


if __name__ == "__main__":
    unittest.main()
