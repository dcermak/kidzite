"""Unit tests for system_files/usr/libexec/kid-limits.

Run with:
    python3 -B -m unittest tests/test_kid_limits.py
"""

from __future__ import annotations

import contextlib
import datetime as dt
import importlib.machinery
import importlib.util
import io
import json
import stat
import subprocess
import sys
import tempfile
import unittest
from collections.abc import Callable
from http.client import BadStatusLine, IncompleteRead, RemoteDisconnected
from pathlib import Path
from types import SimpleNamespace
from typing import Self
from unittest.mock import patch
from urllib.error import URLError
from urllib.request import Request

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = REPO_ROOT / "system_files/usr/libexec/kid-limits"


def _load_kid_limits():
    prev = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        loader = importlib.machinery.SourceFileLoader("kid_limits", str(SCRIPT_PATH))
        spec = importlib.util.spec_from_loader("kid_limits", loader)
        assert spec is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules["kid_limits"] = module
        loader.exec_module(module)
        return module
    finally:
        sys.dont_write_bytecode = prev


kl = _load_kid_limits()


def sample_policy_dict(
    *,
    extra: dict | None = None,
    overrides: dict[str, dict] | None = None,
) -> dict:
    """Example policy from kid-limits-spec.md."""
    days = {
        "mon": {"from": "15:00", "until": "20:00", "minutes": 120},
        "tue": {"from": "15:00", "until": "20:00", "minutes": 120},
        "wed": {"from": "15:00", "until": "20:00", "minutes": 120},
        "thu": {"from": "15:00", "until": "20:00", "minutes": 120},
        "fri": {"from": "15:00", "until": "20:00", "minutes": 120},
        "sat": {"from": "10:00", "until": "20:00", "minutes": 180},
        "sun": {"from": "10:00", "until": "20:00", "minutes": 180},
    }
    if overrides:
        days.update(overrides)
    doc: dict = {"days": days}
    if extra is not None:
        doc["extra"] = extra
    return doc


def encode_json(obj: object) -> bytes:
    return json.dumps(obj).encode("utf-8")


class FakeBus:
    """In-memory SessionLimitsBus that records writes and optionally drops them."""

    def __init__(
        self,
        initial: kl.NativeProperties | None = None,
        *,
        ignore_writes: bool = False,
        ignore_props: set[str] | None = None,
    ) -> None:
        self.props = initial or kl.NativeProperties(
            limit_type=0, schedule=(0, 0), daily_limit=0
        )
        self.ignore_writes = ignore_writes
        self.ignore_props = ignore_props or set()
        self.writes: list[tuple[str, int, object]] = []

    def read(self, kid_uid: int) -> kl.NativeProperties:
        return self.props

    def set_schedule(self, kid_uid: int, start_s: int, end_s: int) -> None:
        self.writes.append(("DailySchedule", kid_uid, (start_s, end_s)))
        if not self.ignore_writes and "DailySchedule" not in self.ignore_props:
            self.props = kl.NativeProperties(
                limit_type=self.props.limit_type,
                schedule=(start_s, end_s),
                daily_limit=self.props.daily_limit,
            )

    def set_daily_limit(self, kid_uid: int, limit_s: int) -> None:
        self.writes.append(("DailyLimit", kid_uid, limit_s))
        if not self.ignore_writes and "DailyLimit" not in self.ignore_props:
            self.props = kl.NativeProperties(
                limit_type=self.props.limit_type,
                schedule=self.props.schedule,
                daily_limit=limit_s,
            )

    def set_limit_type(self, kid_uid: int, limit_type: int) -> None:
        self.writes.append(("LimitType", kid_uid, limit_type))
        if not self.ignore_writes and "LimitType" not in self.ignore_props:
            self.props = kl.NativeProperties(
                limit_type=limit_type,
                schedule=self.props.schedule,
                daily_limit=self.props.daily_limit,
            )


class FakeResponse:
    def __init__(self, body: bytes, final_url: str) -> None:
        self._body = io.BytesIO(body)
        self._final_url = final_url

    def geturl(self) -> str:
        return self._final_url

    def read(self, n: int = -1) -> bytes:
        return self._body.read(n)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args: object) -> None:
        return None


class FakeOpener:
    def __init__(self, result: FakeResponse | Exception) -> None:
        self._result = result
        self.last_timeout: int | None = None

    def open(self, url: str, timeout: int | None = None) -> FakeResponse:
        self.last_timeout = timeout
        if isinstance(self._result, Exception):
            raise self._result
        return self._result


class TestReadConfig(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_valid_config_with_comments_and_whitespace(self) -> None:
        cfg = self.root / "kid-limits.conf"
        cfg.write_text(
            "# comment\n\n  KID = ben  \nURL = https://example.com/abc/settings.json\n",
            encoding="utf-8",
        )
        logs: list[tuple[str, str]] = []
        kid, url = kl.read_config(cfg, log_fn=lambda lvl, msg: logs.append((lvl, msg)))
        self.assertEqual(kid, "ben")
        self.assertEqual(url, "https://example.com/abc/settings.json")
        self.assertEqual(logs, [])

    def test_missing_file_raises(self) -> None:
        with self.assertRaises(kl.SyncError):
            kl.read_config(self.root / "missing.conf")

    def test_warns_on_malformed_and_unknown_keys(self) -> None:
        cfg = self.root / "kid-limits.conf"
        cfg.write_text(
            "NOT_A_PAIR\nFOO=bar\nKID=ben\nURL=https://example.com/s.json\n",
            encoding="utf-8",
        )
        logs: list[tuple[str, str]] = []
        kid, url = kl.read_config(cfg, log_fn=lambda lvl, msg: logs.append((lvl, msg)))
        self.assertEqual((kid, url), ("ben", "https://example.com/s.json"))
        self.assertEqual(len(logs), 2)
        self.assertTrue(all(lvl == "warning" for lvl, _ in logs))

    def test_requires_both_kid_and_url(self) -> None:
        for content in ("KID=ben\n", "URL=https://example.com/s.json\n", ""):
            cfg = self.root / "kid-limits.conf"
            cfg.write_text(content, encoding="utf-8")
            with self.assertRaises(kl.SyncError):
                kl.read_config(cfg)

    def test_rejects_non_https_url(self) -> None:
        cfg = self.root / "kid-limits.conf"
        cfg.write_text("KID=ben\nURL=http://example.com/s.json\n", encoding="utf-8")
        with self.assertRaises(kl.SyncError):
            kl.read_config(cfg)

    def test_preserves_equals_in_url(self) -> None:
        cfg = self.root / "kid-limits.conf"
        cfg.write_text(
            "KID=ben\nURL=https://example.com/s.json?token=abc=def\n",
            encoding="utf-8",
        )
        self.assertEqual(
            kl.read_config(cfg),
            ("ben", "https://example.com/s.json?token=abc=def"),
        )

    def test_unreadable_and_non_utf8_config_raise(self) -> None:
        cfg_dir = self.root / "as-dir"
        cfg_dir.mkdir()
        with self.assertRaises(kl.SyncError):
            kl.read_config(cfg_dir)

        bad_utf8 = self.root / "bad-utf8.conf"
        bad_utf8.write_bytes(b"KID=ben\nURL=https://example.com/\xff\n")
        with self.assertRaises(kl.SyncError):
            kl.read_config(bad_utf8)

    def test_require_url_false(self) -> None:
        cfg = self.root / "kid-only.conf"
        cfg.write_text("KID=ben\n", encoding="utf-8")
        self.assertEqual(kl.read_config(cfg, require_url=False), ("ben", ""))

        cfg.write_text("KID=ben\nURL=http://example.com/s.json\n", encoding="utf-8")
        with self.assertRaises(kl.SyncError):
            kl.read_config(cfg, require_url=False)

        cfg.write_text("URL=https://example.com/s.json\n", encoding="utf-8")
        with self.assertRaises(kl.SyncError):
            kl.read_config(cfg, require_url=False)


class TestResolveKid(unittest.TestCase):
    def _make_lookups(
        self,
        users: dict[str, tuple[int, int]],
        wheel: tuple[int, list[str]] | None = (10, ["admin"]),
    ):
        def getpwnam(name: str):
            if name not in users:
                raise KeyError(name)
            uid, gid = users[name]
            return SimpleNamespace(pw_uid=uid, pw_gid=gid)

        def getgrnam(name: str):
            if name != "wheel" or wheel is None:
                raise KeyError(name)
            gid, mem = wheel
            return SimpleNamespace(gr_gid=gid, gr_mem=mem)

        return getpwnam, getgrnam

    def test_accepts_regular_non_admin_user(self) -> None:
        getpw, getgr = self._make_lookups({"ben": (1001, 1001)})
        self.assertEqual(kl.resolve_kid("ben", getpwnam=getpw, getgrnam=getgr), 1001)

    def test_accepts_when_wheel_group_missing(self) -> None:
        getpw, getgr = self._make_lookups({"ben": (1001, 1001)}, wheel=None)
        self.assertEqual(kl.resolve_kid("ben", getpwnam=getpw, getgrnam=getgr), 1001)

    def test_rejects_missing_user(self) -> None:
        getpw, getgr = self._make_lookups({})
        with self.assertRaises(kl.SyncError):
            kl.resolve_kid("ghost", getpwnam=getpw, getgrnam=getgr)

    def test_rejects_uid_at_or_below_1000(self) -> None:
        for uid in (0, 500, 999, 1000):
            getpw, getgr = self._make_lookups({"ben": (uid, uid)})
            with self.assertRaises(kl.SyncError):
                kl.resolve_kid("ben", getpwnam=getpw, getgrnam=getgr)

    def test_rejects_wheel_supplementary_member(self) -> None:
        getpw, getgr = self._make_lookups(
            {"ben": (1001, 1001)}, wheel=(10, ["admin", "ben"])
        )
        with self.assertRaises(kl.SyncError):
            kl.resolve_kid("ben", getpwnam=getpw, getgrnam=getgr)

    def test_rejects_wheel_primary_group(self) -> None:
        getpw, getgr = self._make_lookups({"ben": (1001, 10)}, wheel=(10, ["admin"]))
        with self.assertRaises(kl.SyncError):
            kl.resolve_kid("ben", getpwnam=getpw, getgrnam=getgr)


class TestValidation(unittest.TestCase):
    def test_parse_hhmm_valid(self) -> None:
        self.assertEqual(kl.parse_hhmm("00:00", "t"), 0)
        self.assertEqual(kl.parse_hhmm("09:05", "t"), 545)
        self.assertEqual(kl.parse_hhmm("23:59", "t"), 1439)
        self.assertEqual(kl.parse_hhmm("24:00", "t"), 1440)

    def test_parse_hhmm_invalid(self) -> None:
        bad_values = [
            None,
            900,
            "",
            "9:00",
            "09:5",
            "009:00",
            " 09:00 ",
            "+09:00",
            "-1:00",
            "10:-5",
            "1_2:00",
            "24:01",
            "25:00",
            "12:60",
            "12:00:00",
            "15:00\n",
            "١٢:٠٠",
        ]
        for val in bad_values:
            with self.subTest(val=val), self.assertRaises(kl.SyncError):
                kl.parse_hhmm(val, "t")

    def test_parse_int_rejects_bool_and_out_of_range(self) -> None:
        self.assertEqual(kl.parse_int(1, 1, 1440, "m"), 1)
        self.assertEqual(kl.parse_int(1440, 1, 1440, "m"), 1440)
        for bad in (True, False, 0, 1441, -1, 12.0, "12"):
            with self.subTest(bad=bad), self.assertRaises(kl.SyncError):
                kl.parse_int(bad, 1, 1440, "m")

    def test_validate_and_round_trip(self) -> None:
        raw = sample_policy_dict(extra={"date": "2026-12-20", "minutes": 30})
        policy = kl.validate_file(encode_json(raw))
        self.assertEqual(kl.policy_to_file(policy), raw)
        self.assertEqual(
            kl.validate_file(encode_json(kl.policy_to_file(policy))), policy
        )

    def test_extra_missing_or_null(self) -> None:
        p1 = kl.validate_file(encode_json(sample_policy_dict()))
        doc_null = sample_policy_dict()
        doc_null["extra"] = None
        p2 = kl.validate_file(encode_json(doc_null))
        self.assertIsNone(p1.extra)
        self.assertEqual(p1, p2)

    def test_extra_zero_and_max_720_and_leap_day(self) -> None:
        p0 = kl.validate_file(
            encode_json(sample_policy_dict(extra={"date": "2024-02-29", "minutes": 0}))
        )
        self.assertEqual(p0.extra, kl.Extra(date=dt.date(2024, 2, 29), minutes=0))
        p720 = kl.validate_file(
            encode_json(
                sample_policy_dict(extra={"date": "2026-12-20", "minutes": 720})
            )
        )
        self.assertEqual(p720.extra, kl.Extra(date=dt.date(2026, 12, 20), minutes=720))

    def test_rejects_invalid_files(self) -> None:
        bad_cases: list[tuple[str, bytes]] = [
            ("not json", b"{bad"),
            ("invalid utf-8", b"\xff\xfe"),
            ("top level list", encode_json([])),
            ("unknown top key", encode_json({**sample_policy_dict(), "foo": 1})),
            ("missing days", encode_json({})),
            ("days not dict", encode_json({"days": []})),
            (
                "day not dict",
                encode_json(sample_policy_dict(overrides={"mon": []})),
            ),
            (
                "day missing key",
                encode_json(
                    sample_policy_dict(
                        overrides={"mon": {"from": "15:00", "until": "20:00"}}
                    )
                ),
            ),
            (
                "day extra key",
                encode_json(
                    sample_policy_dict(
                        overrides={
                            "mon": {
                                "from": "15:00",
                                "until": "20:00",
                                "minutes": 60,
                                "extra": 1,
                            }
                        }
                    )
                ),
            ),
            (
                "from trailing newline",
                encode_json(
                    sample_policy_dict(
                        overrides={
                            "mon": {"from": "15:00\n", "until": "20:00", "minutes": 60}
                        }
                    )
                ),
            ),
            (
                "missing weekday",
                encode_json(
                    {
                        "days": {
                            k: v
                            for k, v in sample_policy_dict()["days"].items()
                            if k != "sun"
                        }
                    }
                ),
            ),
            (
                "extra weekday",
                encode_json(
                    sample_policy_dict(
                        overrides={
                            "fun": {"from": "10:00", "until": "12:00", "minutes": 60}
                        }
                    )
                ),
            ),
            (
                "until before from",
                encode_json(
                    sample_policy_dict(
                        overrides={
                            "mon": {"from": "20:00", "until": "15:00", "minutes": 60}
                        }
                    )
                ),
            ),
            (
                "from equals until",
                encode_json(
                    sample_policy_dict(
                        overrides={
                            "mon": {"from": "15:00", "until": "15:00", "minutes": 60}
                        }
                    )
                ),
            ),
            (
                "minutes zero",
                encode_json(
                    sample_policy_dict(
                        overrides={
                            "mon": {"from": "15:00", "until": "20:00", "minutes": 0}
                        }
                    )
                ),
            ),
            (
                "minutes over 1440",
                encode_json(
                    sample_policy_dict(
                        overrides={
                            "mon": {"from": "15:00", "until": "20:00", "minutes": 1441}
                        }
                    )
                ),
            ),
            (
                "extra over 720",
                encode_json(
                    sample_policy_dict(extra={"date": "2026-12-20", "minutes": 721})
                ),
            ),
            (
                "extra negative",
                encode_json(
                    sample_policy_dict(extra={"date": "2026-12-20", "minutes": -1})
                ),
            ),
            (
                "extra fake date",
                encode_json(
                    sample_policy_dict(extra={"date": "2026-02-29", "minutes": 30})
                ),
            ),
            (
                "extra unicode digits",
                encode_json(
                    sample_policy_dict(extra={"date": "٢٠٢٦-١٢-٢٠", "minutes": 30})
                ),
            ),
            (
                "extra not dict",
                encode_json({**sample_policy_dict(), "extra": []}),
            ),
            (
                "extra date not string",
                encode_json(
                    sample_policy_dict(extra={"date": 20261220, "minutes": 30})
                ),
            ),
            (
                "extra date trailing newline",
                encode_json(
                    sample_policy_dict(extra={"date": "2026-12-20\n", "minutes": 30})
                ),
            ),
            (
                "extra minutes bool",
                encode_json(
                    sample_policy_dict(extra={"date": "2026-12-20", "minutes": True})
                ),
            ),
            (
                "extra unknown key",
                encode_json(
                    sample_policy_dict(
                        extra={"date": "2026-12-20", "minutes": 30, "note": "hi"}
                    )
                ),
            ),
        ]
        for label, payload in bad_cases:
            with self.subTest(case=label), self.assertRaises(kl.SyncError):
                kl.validate_file(payload)


class TestComputeToday(unittest.TestCase):
    def test_spec_saturday_example(self) -> None:
        policy = kl.validate_file(encode_json(sample_policy_dict()))
        # 2026-12-19 is a Saturday
        today = kl.compute_today(policy, dt.date(2026, 12, 19))
        self.assertEqual(
            today,
            kl.Today(limit_type=3, schedule=(36000, 72000), daily_limit=10800),
        )

    def test_extra_applies_only_on_matching_date(self) -> None:
        policy = kl.validate_file(
            encode_json(sample_policy_dict(extra={"date": "2026-12-18", "minutes": 30}))
        )
        # 2026-12-18 is Friday: 120 + 30 = 150 min = 9000 s, schedule unchanged
        fri = kl.compute_today(policy, dt.date(2026, 12, 18))
        self.assertEqual(
            fri,
            kl.Today(limit_type=3, schedule=(54000, 72000), daily_limit=9000),
        )
        # 2026-12-19 is Saturday: extra ignored -> 180 min = 10800 s
        sat = kl.compute_today(policy, dt.date(2026, 12, 19))
        self.assertEqual(
            sat,
            kl.Today(limit_type=3, schedule=(36000, 72000), daily_limit=10800),
        )

    def test_all_four_limit_types_and_cap(self) -> None:
        policy = kl.validate_file(
            encode_json(
                sample_policy_dict(
                    overrides={
                        "mon": {"from": "00:00", "until": "24:00", "minutes": 1440},
                        "tue": {"from": "15:00", "until": "20:00", "minutes": 1440},
                        "wed": {"from": "00:00", "until": "24:00", "minutes": 90},
                        "thu": {"from": "00:00", "until": "24:00", "minutes": 1300},
                    },
                    extra={"date": "2026-12-17", "minutes": 200},  # Thursday
                )
            )
        )
        # Mon 2026-12-14 -> LimitType 0 (none)
        self.assertEqual(
            kl.compute_today(policy, dt.date(2026, 12, 14)),
            kl.Today(limit_type=0, schedule=None, daily_limit=None),
        )
        # Tue 2026-12-15 -> LimitType 1 (schedule only)
        self.assertEqual(
            kl.compute_today(policy, dt.date(2026, 12, 15)),
            kl.Today(limit_type=1, schedule=(54000, 72000), daily_limit=None),
        )
        # Wed 2026-12-16 -> LimitType 2 (daily limit only)
        self.assertEqual(
            kl.compute_today(policy, dt.date(2026, 12, 16)),
            kl.Today(limit_type=2, schedule=None, daily_limit=5400),
        )
        # Thu 2026-12-17 -> 1300 + 200 capped at 1440 -> no daily limit (LimitType 0)
        self.assertEqual(
            kl.compute_today(policy, dt.date(2026, 12, 17)),
            kl.Today(limit_type=0, schedule=None, daily_limit=None),
        )


class TestStateIO(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_load_missing_returns_none(self) -> None:
        self.assertIsNone(kl.load_state(self.root / "state.json"))

    def test_write_and_load_state_mode_0644_and_no_temp_files(self) -> None:
        state_file = self.root / "nested" / "state.json"
        policy = kl.validate_file(encode_json(sample_policy_dict()))
        kl.write_state(policy, state_file)

        self.assertEqual(stat.S_IMODE(state_file.stat().st_mode), 0o644)
        self.assertEqual(list(state_file.parent.iterdir()), [state_file])
        self.assertEqual(kl.load_state(state_file), policy)

    def test_load_corrupt_state_warns_and_returns_none(self) -> None:
        state_file = self.root / "state.json"
        state_file.write_text("{corrupt", encoding="utf-8")
        logs: list[tuple[str, str]] = []
        self.assertIsNone(
            kl.load_state(state_file, log_fn=lambda lvl, msg: logs.append((lvl, msg)))
        )
        self.assertEqual(len(logs), 1)
        self.assertEqual(logs[0][0], "warning")

    def test_write_state_wraps_oserror_in_sync_error(self) -> None:
        blocker = self.root / "not-a-dir"
        blocker.write_text("x", encoding="utf-8")
        policy = kl.validate_file(encode_json(sample_policy_dict()))
        with self.assertRaises(kl.SyncError):
            kl.write_state(policy, blocker / "state.json")

    def test_load_state_wraps_oserror_in_sync_error(self) -> None:
        as_dir = self.root / "state.json"
        as_dir.mkdir()
        with self.assertRaises(kl.SyncError):
            kl.load_state(as_dir)

    def test_write_state_cleans_up_temp_file_on_replace_error(self) -> None:
        state_file = self.root / "state" / "state.json"
        policy = kl.validate_file(encode_json(sample_policy_dict()))
        with (
            patch.object(kl.os, "replace", side_effect=OSError("disk full")),
            self.assertRaises(kl.SyncError),
        ):
            kl.write_state(policy, state_file)
        self.assertEqual(list(state_file.parent.iterdir()), [])


class TestBusctlBackend(unittest.TestCase):
    def test_parse_native_properties_valid(self) -> None:
        out = "u 3\n(uu) 36000 72000\nu 10800\n"
        props = kl.parse_native_properties("/org/freedesktop/Accounts/User1001", out)
        self.assertEqual(
            props,
            kl.NativeProperties(
                limit_type=3, schedule=(36000, 72000), daily_limit=10800
            ),
        )

    def test_parse_native_properties_rejects_malformed(self) -> None:
        for bad in (
            "",
            "u 3\n(uu) 36000 72000\n",
            "(uu) 36000 72000\nu 3\nu 10800\n",
            "u 3\n(uu) 36000\nu 10800\n",
            "u nope\n(uu) 36000 72000\nu 10800\n",
        ):
            with self.subTest(bad=bad), self.assertRaises(kl.SyncError):
                kl.parse_native_properties("/obj", bad)

    def test_busctl_error_timeout_and_oserror(self) -> None:
        def fail_rc(*args, **kwargs):
            return SimpleNamespace(returncode=1, stdout="", stderr="AccessDenied")

        with self.assertRaises(kl.SyncError):
            kl.BusctlBackend(run=fail_rc).read(1001)

        def fail_timeout(*args, **kwargs):
            raise subprocess.TimeoutExpired("busctl", 10)

        with self.assertRaises(kl.SyncError):
            kl.BusctlBackend(run=fail_timeout).read(1001)

        def fail_os(*args, **kwargs):
            raise FileNotFoundError("busctl")

        with self.assertRaises(kl.SyncError):
            kl.BusctlBackend(run=fail_os).read(1001)


class TestApplyToday(unittest.TestCase):
    def test_writes_schedule_then_daily_then_limit_type(self) -> None:
        bus = FakeBus()
        logs: list[tuple[str, str]] = []
        today = kl.Today(limit_type=3, schedule=(36000, 72000), daily_limit=10800)

        kl.apply_today(
            1001, today, bus, log_fn=lambda lvl, msg: logs.append((lvl, msg))
        )

        self.assertEqual(
            bus.writes,
            [
                ("DailySchedule", 1001, (36000, 72000)),
                ("DailyLimit", 1001, 10800),
                ("LimitType", 1001, 3),
            ],
        )
        self.assertEqual(len(logs), 3)

    def test_noop_when_already_matching(self) -> None:
        bus = FakeBus(
            kl.NativeProperties(
                limit_type=3, schedule=(36000, 72000), daily_limit=10800
            )
        )
        logs: list[tuple[str, str]] = []
        today = kl.Today(limit_type=3, schedule=(36000, 72000), daily_limit=10800)

        kl.apply_today(
            1001, today, bus, log_fn=lambda lvl, msg: logs.append((lvl, msg))
        )

        self.assertEqual(bus.writes, [])
        self.assertEqual(logs, [])

    def test_disabling_limits_only_writes_limit_type(self) -> None:
        bus = FakeBus(
            kl.NativeProperties(
                limit_type=3, schedule=(36000, 72000), daily_limit=10800
            )
        )
        today = kl.Today(limit_type=0, schedule=None, daily_limit=None)

        kl.apply_today(1001, today, bus, log_fn=lambda *_: None)

        self.assertEqual(bus.writes, [("LimitType", 1001, 0)])

    def test_readback_mismatch_raises(self) -> None:
        bus = FakeBus(ignore_writes=True)
        today = kl.Today(limit_type=2, schedule=None, daily_limit=7200)
        with self.assertRaises(kl.SyncError):
            kl.apply_today(1001, today, bus, log_fn=lambda *_: None)

    def test_partial_update_only_writes_changed_property(self) -> None:
        initial = kl.NativeProperties(
            limit_type=3, schedule=(36000, 72000), daily_limit=10800
        )

        # Only DailyLimit changes
        bus_daily = FakeBus(initial)
        kl.apply_today(
            1001,
            kl.Today(limit_type=3, schedule=(36000, 72000), daily_limit=9000),
            bus_daily,
            log_fn=lambda *_: None,
        )
        self.assertEqual(bus_daily.writes, [("DailyLimit", 1001, 9000)])

        # Only DailySchedule changes
        bus_sched = FakeBus(initial)
        kl.apply_today(
            1001,
            kl.Today(limit_type=3, schedule=(54000, 72000), daily_limit=10800),
            bus_sched,
            log_fn=lambda *_: None,
        )
        self.assertEqual(bus_sched.writes, [("DailySchedule", 1001, (54000, 72000))])

    def test_switching_limit_type_writes_only_active_changed_properties(self) -> None:
        bus = FakeBus(
            kl.NativeProperties(limit_type=1, schedule=(54000, 72000), daily_limit=0)
        )
        today = kl.Today(limit_type=2, schedule=None, daily_limit=7200)
        kl.apply_today(1001, today, bus, log_fn=lambda *_: None)
        self.assertEqual(
            bus.writes,
            [("DailyLimit", 1001, 7200), ("LimitType", 1001, 2)],
        )

    def test_readback_mismatch_on_schedule_or_daily_limit_raises(self) -> None:
        initial = kl.NativeProperties(
            limit_type=3, schedule=(36000, 72000), daily_limit=10800
        )

        bus_sched = FakeBus(initial, ignore_props={"DailySchedule"})
        with self.assertRaises(kl.SyncError):
            kl.apply_today(
                1001,
                kl.Today(limit_type=3, schedule=(54000, 72000), daily_limit=10800),
                bus_sched,
                log_fn=lambda *_: None,
            )

        bus_daily = FakeBus(initial, ignore_props={"DailyLimit"})
        with self.assertRaises(kl.SyncError):
            kl.apply_today(
                1001,
                kl.Today(limit_type=3, schedule=(36000, 72000), daily_limit=9000),
                bus_daily,
                log_fn=lambda *_: None,
            )


class TestFetch(unittest.TestCase):
    def test_fetch_success_and_exact_size_limit(self) -> None:
        payload = b"x" * kl.MAX_FILE_BYTES
        opener = FakeOpener(FakeResponse(payload, "https://example.com/s.json"))
        self.assertEqual(kl.fetch("https://example.com/s.json", opener=opener), payload)
        self.assertEqual(opener.last_timeout, kl.FETCH_TIMEOUT_S)

    def test_fetch_rejects_oversized_file(self) -> None:
        payload = b"x" * (kl.MAX_FILE_BYTES + 1)
        opener = FakeOpener(FakeResponse(payload, "https://example.com/s.json"))
        with self.assertRaises(kl.SyncError):
            kl.fetch("https://example.com/s.json", opener=opener)

    def test_fetch_rejects_non_https_url_and_final_redirect(self) -> None:
        with self.assertRaises(kl.SyncError):
            kl.fetch("http://example.com/s.json")

        opener = FakeOpener(FakeResponse(b"{}", "http://example.com/s.json"))
        with self.assertRaises(kl.SyncError):
            kl.fetch("https://example.com/s.json", opener=opener)

    def test_redirect_handler_blocks_downgrade_before_following(self) -> None:
        handler = kl._HttpsOnlyRedirectHandler()
        req = Request("https://example.com/s.json")
        with self.assertRaises(kl.SyncError):
            handler.redirect_request(
                req, None, 302, "Found", {}, "http://example.com/s.json"
            )
        next_req = handler.redirect_request(
            req, None, 302, "Found", {}, "https://other.example.com/s.json"
        )
        self.assertEqual(next_req.full_url, "https://other.example.com/s.json")

    def test_fetch_wraps_network_and_http_exceptions(self) -> None:
        for exc in (
            URLError("offline"),
            RemoteDisconnected("closed"),
            IncompleteRead(b"part"),
            BadStatusLine("bad"),
            OSError("timeout"),
        ):
            with self.subTest(exc=type(exc).__name__), self.assertRaises(kl.SyncError):
                kl.fetch("https://example.com/s.json", opener=FakeOpener(exc))


class TestKidLimitsEndToEnd(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.config_file = self.root / "kid-limits.conf"
        self.config_file.write_text(
            "KID=ben\nURL=https://example.com/secret/settings.json\n",
            encoding="utf-8",
        )
        self.state_file = self.root / "state" / "state.json"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_sync_fetches_stores_and_applies(self) -> None:
        bus = FakeBus()
        logs: list[tuple[str, str]] = []
        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=bus,
            fetch_fn=lambda url: encode_json(sample_policy_dict()),
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: dt.date(2026, 12, 19),  # Saturday
            log_fn=lambda lvl, msg: logs.append((lvl, msg)),
        )
        app.sync()

        self.assertTrue(self.state_file.exists())
        self.assertEqual(
            bus.props,
            kl.NativeProperties(
                limit_type=3, schedule=(36000, 72000), daily_limit=10800
            ),
        )

        # Second run with same policy and same day is silent and does no bus writes
        bus.writes.clear()
        logs.clear()
        app.sync()
        self.assertEqual(bus.writes, [])
        self.assertEqual(logs, [])

    def test_sync_caches_change_for_another_weekday_without_bus_writes(self) -> None:
        kl.write_state(
            kl.validate_file(encode_json(sample_policy_dict())), self.state_file
        )
        changed = sample_policy_dict(extra={"date": "2026-12-20", "minutes": 720})
        bus = FakeBus(kl.NativeProperties(3, (36000, 72000), 10800))
        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=bus,
            fetch_fn=lambda url: encode_json(changed),
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: dt.date(2026, 12, 19),
            log_fn=lambda *_: None,
        )
        app.sync()
        self.assertEqual(json.loads(self.state_file.read_bytes()), changed)
        self.assertEqual(bus.writes, [])

    def test_sync_offline_across_midnight_applies_new_day(self) -> None:
        bus = FakeBus()
        current_day = dt.date(2026, 12, 18)  # Friday: 15:00-20:00, 120 min
        policy_bytes = encode_json(sample_policy_dict())

        online = True

        def fake_fetch(url: str) -> bytes:
            if not online:
                raise kl.SyncError("fetch failed: offline")
            return policy_bytes

        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=bus,
            fetch_fn=fake_fetch,
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: current_day,
            log_fn=lambda *_: None,
        )
        app.sync()
        self.assertEqual(
            bus.props,
            kl.NativeProperties(
                limit_type=3, schedule=(54000, 72000), daily_limit=7200
            ),
        )

        # Go offline and cross midnight to Saturday: 10:00-20:00, 180 min
        online = False
        current_day = dt.date(2026, 12, 19)
        app.sync()
        self.assertEqual(
            bus.props,
            kl.NativeProperties(
                limit_type=3, schedule=(36000, 72000), daily_limit=10800
            ),
        )

    def test_sync_invalid_remote_keeps_stored_policy_and_limits(self) -> None:
        initial = kl.NativeProperties(
            limit_type=3, schedule=(36000, 72000), daily_limit=10800
        )
        bus = FakeBus(initial)
        valid = kl.validate_file(encode_json(sample_policy_dict()))
        kl.write_state(valid, self.state_file)
        payloads = {
            "missing weekdays": b'{"days": {}}',
            "too much extra time": encode_json(
                sample_policy_dict(extra={"date": "2026-12-19", "minutes": 721})
            ),
            "too deeply nested": b"[" * 10_000 + b"]" * 10_000,
        }
        logs: list[tuple[str, str]] = []
        for label, payload in payloads.items():
            with self.subTest(case=label):
                logs.clear()
                app = kl.KidLimits(
                    config_file=self.config_file,
                    state_file=self.state_file,
                    bus=bus,
                    fetch_fn=lambda url, payload=payload: payload,
                    resolve_kid_fn=lambda kid: 1001,
                    today_fn=lambda: dt.date(2026, 12, 19),
                    log_fn=lambda lvl, msg: logs.append((lvl, msg)),
                )
                app.sync()
                self.assertTrue(any(lvl == "error" for lvl, _ in logs))
                self.assertEqual(kl.load_state(self.state_file), valid)
                self.assertEqual(bus.props, initial)
                self.assertEqual(bus.writes, [])

    def test_sync_restores_state_and_native_limits_on_update_failure(self) -> None:
        old_doc = encode_json(
            sample_policy_dict(
                overrides={
                    "sat": {"from": "00:00", "until": "24:00", "minutes": 120},
                }
            )
        )
        self.state_file.parent.mkdir()
        self.state_file.write_bytes(old_doc)
        initial = kl.NativeProperties(
            limit_type=2, schedule=(28800, 45000), daily_limit=7200
        )
        for failure in ("write", "read-back", "commit"):
            with self.subTest(failure=failure):
                bus = FakeBus(
                    initial,
                    ignore_props={"DailyLimit"} if failure == "read-back" else set(),
                )
                app = kl.KidLimits(
                    config_file=self.config_file,
                    state_file=self.state_file,
                    bus=bus,
                    fetch_fn=lambda url: encode_json(sample_policy_dict()),
                    resolve_kid_fn=lambda kid: 1001,
                    today_fn=lambda: dt.date(2026, 12, 19),
                    log_fn=lambda *_: None,
                )

                def fail_after_write(
                    uid: int,
                    limit: int,
                    write: Callable[[int, int], None] = bus.set_daily_limit,
                ) -> None:
                    write(uid, limit)
                    if limit == 10800:
                        raise kl.SyncError("set call timed out after writing")

                with contextlib.ExitStack() as stack:
                    if failure == "write":
                        stack.enter_context(
                            patch.object(
                                bus, "set_daily_limit", side_effect=fail_after_write
                            )
                        )
                    if failure == "commit":
                        stack.enter_context(
                            patch.object(
                                kl.os, "replace", side_effect=OSError("commit failed")
                            )
                        )
                    stack.enter_context(self.assertRaises(kl.SyncError))
                    app.sync()

                self.assertEqual(self.state_file.read_bytes(), old_doc)
                self.assertEqual(
                    list(self.state_file.parent.iterdir()), [self.state_file]
                )
                self.assertEqual(bus.props, initial)

    def test_sync_logs_unconfirmed_rollback_and_keeps_stored_policy(self) -> None:
        valid = kl.validate_file(encode_json(sample_policy_dict()))
        kl.write_state(valid, self.state_file)
        initial = kl.NativeProperties(
            limit_type=2, schedule=(28800, 45000), daily_limit=7200
        )
        bus = FakeBus(initial, ignore_props={"LimitType"})
        logs: list[tuple[str, str]] = []
        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=bus,
            fetch_fn=lambda url: encode_json(
                sample_policy_dict(extra={"date": "2026-12-19", "minutes": 30})
            ),
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: dt.date(2026, 12, 19),
            log_fn=lambda lvl, msg: logs.append((lvl, msg)),
        )
        set_schedule = bus.set_schedule

        def fail_on_restore(uid: int, start: int, end: int) -> None:
            if (start, end) == initial.schedule:
                raise kl.SyncError("restore denied")
            set_schedule(uid, start, end)

        with (
            patch.object(bus, "set_schedule", side_effect=fail_on_restore),
            self.assertRaisesRegex(kl.SyncError, "read-back mismatch"),
        ):
            app.sync()

        self.assertEqual(kl.load_state(self.state_file), valid)
        self.assertEqual(bus.props.daily_limit, initial.daily_limit)
        self.assertTrue(
            any(
                lvl == "error" and "could not verify rollback" in msg
                for lvl, msg in logs
            )
        )

    def test_sync_fails_when_fetch_fails_and_no_state(self) -> None:
        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=FakeBus(),
            fetch_fn=lambda url: (_ for _ in ()).throw(kl.SyncError("offline")),
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: dt.date(2026, 12, 19),
            log_fn=lambda *_: None,
        )
        with self.assertRaises(kl.SyncError):
            app.sync()

    def test_sync_from_file(self) -> None:
        src = self.root / "local.json"
        src.write_bytes(encode_json(sample_policy_dict()))
        bus = FakeBus()
        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=bus,
            fetch_fn=lambda url: self.fail("fetch_fn should not be called"),
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: dt.date(2026, 12, 19),
            log_fn=lambda *_: None,
        )
        app.sync(from_file=src)
        self.assertEqual(bus.props.daily_limit, 10800)

    def test_sync_from_file_missing_raises(self) -> None:
        bus = FakeBus()
        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=bus,
            fetch_fn=lambda url: self.fail("fetch_fn should not be called"),
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: dt.date(2026, 12, 19),
            log_fn=lambda *_: None,
        )
        with self.assertRaises(kl.SyncError):
            app.sync(from_file=self.root / "does-not-exist.json")
        self.assertEqual(bus.writes, [])

    def test_sync_from_file_invalid_keeps_existing_state_and_bus(self) -> None:
        valid = kl.validate_file(encode_json(sample_policy_dict()))
        kl.write_state(valid, self.state_file)
        initial_props = kl.NativeProperties(
            limit_type=3, schedule=(54000, 72000), daily_limit=7200
        )
        bus = FakeBus(initial_props)
        bad_src = self.root / "bad.json"
        bad_src.write_bytes(b'{"days": {}}')

        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=bus,
            fetch_fn=lambda url: self.fail("fetch_fn should not be called"),
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: dt.date(2026, 12, 19),
            log_fn=lambda *_: None,
        )
        with self.assertRaises(kl.SyncError):
            app.sync(from_file=bad_src)
        self.assertEqual(kl.load_state(self.state_file), valid)
        self.assertEqual(bus.props, initial_props)
        self.assertEqual(bus.writes, [])

    def test_sync_from_file_and_get_work_without_url_in_config(self) -> None:
        kid_only_cfg = self.root / "kid-only.conf"
        kid_only_cfg.write_text("KID=ben\n", encoding="utf-8")
        src = self.root / "local.json"
        src.write_bytes(encode_json(sample_policy_dict()))
        bus = FakeBus()
        out = io.StringIO()

        app = kl.KidLimits(
            config_file=kid_only_cfg,
            state_file=self.state_file,
            bus=bus,
            fetch_fn=lambda url: self.fail("fetch_fn should not be called"),
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: dt.date(2026, 12, 19),
            log_fn=lambda *_: None,
            out=out,
        )
        app.sync(from_file=src)
        self.assertEqual(bus.props.daily_limit, 10800)

        app.get()
        self.assertIn("today 2026-12-19 (sat): LimitType 3", out.getvalue())

    def test_get_uses_current_sys_stdout_by_default(self) -> None:
        policy = kl.validate_file(encode_json(sample_policy_dict()))
        kl.write_state(policy, self.state_file)
        bus = FakeBus(
            kl.NativeProperties(
                limit_type=3, schedule=(36000, 72000), daily_limit=10800
            )
        )
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            app = kl.KidLimits(
                config_file=self.config_file,
                state_file=self.state_file,
                bus=bus,
                resolve_kid_fn=lambda kid: 1001,
                today_fn=lambda: dt.date(2026, 12, 19),
            )
            app.get()
        self.assertIn("today 2026-12-19 (sat): LimitType 3", buf.getvalue())

    def test_get_prints_policy_today_and_native(self) -> None:
        policy = kl.validate_file(encode_json(sample_policy_dict()))
        kl.write_state(policy, self.state_file)
        bus = FakeBus(
            kl.NativeProperties(
                limit_type=3, schedule=(36000, 72000), daily_limit=10800
            )
        )
        out = io.StringIO()
        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=bus,
            resolve_kid_fn=lambda kid: 1001,
            today_fn=lambda: dt.date(2026, 12, 19),
            out=out,
        )
        app.get()
        text = out.getvalue()
        self.assertIn(
            "today 2026-12-19 (sat): LimitType 3 (allowed 10:00-20:00) (180 min)", text
        )
        self.assertIn(
            "native on /org/freedesktop/Accounts/User1001: "
            "LimitType 3, DailySchedule (36000, 72000), DailyLimit 10800",
            text,
        )

    def test_get_without_state_raises(self) -> None:
        app = kl.KidLimits(
            config_file=self.config_file,
            state_file=self.state_file,
            bus=FakeBus(),
            resolve_kid_fn=lambda kid: 1001,
        )
        with self.assertRaises(kl.SyncError):
            app.get()


if __name__ == "__main__":
    unittest.main()
