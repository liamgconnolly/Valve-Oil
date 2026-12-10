"""vo_shaketune (installer/klipper/extras/shaketune.py): Shake&Tune's tools on both Klippers.

Upstream Shake&Tune keeps every accelerometer sample in Klipper's process until a test ends, which stalled the host
(its issues 238 and 285), can set the toolhead's acceleration to 0 (issue 271), and leaves acceleration and input
shaping changed when a test fails. These tests run the tools through Valve Oil's Klipper's own resonance test executor
and through vo_resonance_sweep on QIDI's, and check what reaches the capture file, what the printer is left with, and
what is refused before any motion."""
from __future__ import annotations

import array
import contextlib
import json
import math
import socket
import struct
import sys
import tracemalloc
import types
import unittest
from pathlib import Path

from installer.tests.helpers import REPO_ROOT, load_source, temp_path
from installer.tests.klipper_fakes import CommandError, Reactor, load_extra

shaketune = load_extra("shaketune")

SAMPLE_RATE = 400.


def _klipper_executor():
    """Valve Oil's Klipper's ResonanceTestExecutor, from the repository's v0.14 tree."""
    package = types.ModuleType("extras")
    package.__path__ = []
    module = load_source("extras.resonance_tester", REPO_ROOT / "klipper/klippy/extras/resonance_tester.py",
                         stand_ins={"extras": package, "extras.shaper_calibrate": types.ModuleType("shaper_calibrate")})
    return module.ResonanceTestExecutor


class QidiMove:
    def calc_junction(self, prev_move):
        return "qidi"


class QidiToolHeadClass:
    def cmd_M204(self, gcmd):
        return "qidi"


def _resonance_sweep():
    """vo_resonance_sweep with stand-ins for the QIDI code it checks, as test_resonance_sweep loads it."""
    package = types.ModuleType("extras")
    package.__path__ = []
    package.resonance_tester = types.SimpleNamespace(VibrationPulseTest=object, ResonanceTester=object)
    package.shaper_calibrate = types.SimpleNamespace(CalibrationData=object, MIN_FREQ=5.)
    return load_extra("resonance_sweep", "extras.vo_resonance_sweep", stand_ins={
        "toolhead": types.SimpleNamespace(Move=QidiMove, ToolHead=QidiToolHeadClass), "extras": package})


ResonanceTestExecutor = _klipper_executor()
resonance_sweep = _resonance_sweep()


class GCmd:
    error = CommandError

    def __init__(self, **params):
        self.params = {k: str(v) for k, v in params.items()}
        self.messages = []

    def get(self, name, default=None):
        return self.params.get(name, default)

    def _number(self, kind, name, default, minval=None, maxval=None, above=None):
        if name not in self.params:
            if default is None:
                return None
            value = default
        else:
            value = kind(self.params[name])
        if minval is not None and value < minval or above is not None and value <= above \
                or maxval is not None and value > maxval:
            raise CommandError("Error on '%s': out of range" % name)
        return value

    def get_float(self, name, default=None, **kw):
        if name not in self.params and default is None and not kw.pop("_optional", True):
            raise CommandError("missing " + name)
        return self._number(float, name, default, **kw)

    def get_int(self, name, default=None, **kw):
        return self._number(int, name, default, **kw)

    def respond_info(self, msg):
        self.messages.append(msg)


# QIDI's struct pull_move (coverage-work/s0b-2 chelper/__init__.py:84-89), the same as Klipper v0.14's.
PULL_MOVE_CDEF = """
    struct pull_move {
        double print_time, move_t;
        double start_v, accel;
        double start_x, start_y, start_z;
        double x_r, y_r, z_r;
    };
"""
PULL_MOVE_FIELDS = ("print_time", "move_t", "start_v", "accel", "start_x", "start_y", "start_z", "x_r", "y_r", "z_r")


class FakeTrapq:
    """The toolhead's planned moves, oldest first, each the 10 fields of struct pull_move."""

    def __init__(self):
        self.rows = []
        self.calls = []


def fake_chelper(missing=False):
    """A chelper module whose trapq_extract_old reads a FakeTrapq as Klipper's does (trapq.c:261-288): newest
    first, at most max rows, stopping at a move that ended by start_time and skipping moves from end_time on."""
    import cffi
    ffi = cffi.FFI()
    ffi.cdef(PULL_MOVE_CDEF)

    def trapq_extract_old(tq, p, max_rows, start_time, end_time):
        tq.calls.append((start_time, end_time))
        count = 0
        for row in reversed(tq.rows):
            if start_time >= row[0] + row[1] or count >= max_rows:
                break
            if end_time <= row[0]:
                continue
            for name, value in zip(PULL_MOVE_FIELDS, row):
                setattr(p[count], name, value)
            count += 1
        return count

    lib = types.SimpleNamespace() if missing else types.SimpleNamespace(trapq_extract_old=trapq_extract_old)
    return types.SimpleNamespace(get_ffi=lambda: (ffi, lib))


class ToolHead:
    """Print time advances with each move and dwell, each move from rest to rest at the acceleration set. Records
    every move with the acceleration it ran at, and the print times it ran between."""

    def __init__(self, printer, max_accel_cap=None):
        self.printer = printer
        self.print_time = 10.
        self.position = [195., 195., 10., 0.]
        self.moves = []
        self.spans = []
        self.on_move = None
        self.max_velocity, self.max_accel = 600., 20000.
        self.minimum_cruise_ratio, self.square_corner_velocity = .5, 8.
        self.homed_axes = "xyz"
        self.fail_after = None
        if max_accel_cap is not None:
            self.max_accel_cap = max_accel_cap
        self.lookahead = types.SimpleNamespace(get_last=lambda: None)
        # The trapq: rows Klipper has planned, and rows of moves queued since, which it plans as the next move
        # arrives or the queue is flushed. finalize_late keeps the last move's rows from the batch that wait_moves
        # delivers, as when finalizing lags the accelerometer.
        self.trapq = FakeTrapq()
        self.queued = []
        self.finalize_late = False

    def get_trapq(self):
        return self.trapq

    def _plan(self):
        self.trapq.rows.extend(self.queued)
        self.queued = []

    def _queue_rows(self, start, newpos, distance, speed, accel):
        """A move from rest to rest as trapq_append stores it: its acceleration, cruise and deceleration."""
        axes_r = [(n - p) / distance for n, p in zip(newpos[:3], self.position[:3])]
        peak = min(speed, math.sqrt(distance * accel))
        accel_t = peak / accel
        cruise_t = (distance - peak * accel_t) / peak
        t = start
        for move_t, start_v, a in ((accel_t, 0., accel), (cruise_t, peak, 0.), (accel_t, peak, -accel)):
            if move_t > 1e-12:
                self.queued.append((t, move_t, start_v, a, *self.position[:3], *axes_r))
                t += move_t

    def get_status(self, eventtime):
        return {"max_velocity": self.max_velocity, "max_accel": self.max_accel,
                "minimum_cruise_ratio": self.minimum_cruise_ratio,
                "square_corner_velocity": self.square_corner_velocity, "homed_axes": self.homed_axes,
                "axis_minimum": (0., 0., 0., 0.), "axis_maximum": (390., 390., 340., 0.)}

    def get_position(self):
        return list(self.position)

    def get_last_move_time(self):
        return self.print_time

    def move(self, newpos, speed):
        if self.fail_after is not None and len(self.moves) >= self.fail_after:
            raise CommandError("Move out of range")
        if self.on_move is not None:
            self.on_move(newpos, speed)
        self._plan()
        self.printer.chip.deliver(self.print_time)
        distance = math.dist(newpos[:3], self.position[:3])
        start = self.print_time
        if distance:
            self._queue_rows(start, newpos, distance, max(min(speed, self.max_velocity), 1.), self.max_accel)
            speed = max(min(speed, self.max_velocity), 1.)
            accel = self.max_accel
            if distance >= speed * speed / accel:
                self.print_time += distance / speed + speed / accel
            else:
                self.print_time += 2. * math.sqrt(distance / accel)
        self.position = list(newpos)
        self.moves.append((tuple(newpos), speed, self.max_accel))
        self.spans.append((start, self.print_time))

    def manual_move(self, coord, speed):
        self.move([c if c is not None else p for c, p in zip(coord, self.position)] + self.position[len(coord):],
                  speed)

    def dwell(self, delay):
        self.print_time += delay

    def wait_moves(self):
        if not self.finalize_late:
            self._plan()
        self.printer.chip.deliver(self.print_time)
        self._plan()

    def register_lookahead_callback(self, callback):
        # Moves are planned as they're queued, so the queue ends now.
        callback(self.print_time)

    def set_max_velocities(self, max_velocity, max_accel, square_corner_velocity, min_cruise_ratio):
        if max_accel is not None:
            self.max_accel = max_accel

    def limit_next_junction_speed(self, speed):
        pass

    def cmd_M204(self, params):
        self.max_accel = min(params["S"], getattr(self, "max_accel_cap", params["S"]))


class Chip:
    """An accelerometer streaming SAMPLE_RATE samples a second of print time, in batches."""

    def __init__(self, printer, bulk=True):
        self.printer = printer
        self.name = "lis2dw"
        self.clients = []
        self.helpers = []
        self.next_time = None
        self.batches = []
        if bulk:
            self.batch_bulk = types.SimpleNamespace(add_client=self._add_client)

    def _add_client(self, callback):
        self.clients.append(callback)
        if self.next_time is None:
            self.next_time = self.printer.toolhead.print_time

    def start_internal_client(self):
        helper = types.SimpleNamespace(msgs=[], is_finished=False)
        self.helpers.append(helper)
        self.next_time = self.printer.toolhead.print_time
        return helper

    @property
    def running(self):
        return bool(self.clients) or any(not h.is_finished for h in self.helpers)

    def deliver(self, until):
        if not self.running or self.next_time is None:
            return
        data = []
        while self.next_time <= until:
            t = self.next_time
            data.append((t, 1000. * math.sin(t * 2 * math.pi * 40.), 0., 9800.))
            self.next_time += 1. / SAMPLE_RATE
        if not data:
            return
        msg = {"data": data, "errors": 3, "overflows": 1}
        self.batches.append(msg)
        for callback in list(self.clients):
            if not callback(msg):
                self.clients.remove(callback)
        for helper in self.helpers:
            if not helper.is_finished:
                helper.msgs.append(msg)
        if not self.running:
            self.next_time = None


class Mcu:
    """The MCU's clock: print time 10 at reactor time 100, as the toolhead starts."""

    def estimated_print_time(self, eventtime):
        return eventtime - 90.


class TestReactor(Reactor):
    def __init__(self, printer):
        super().__init__()
        self.printer = printer
        self.on_pause = self._advance

    def unregister_timer(self, timer):
        self.timers.remove(timer)

    def _advance(self, waketime):
        # What happens up to waketime: (reactor time, action) the test scheduled, such as vo-status's calls.
        while self.printer.schedule and self.printer.schedule[0][0] <= waketime:
            when, action = self.printer.schedule.pop(0)
            self.now = max(self.now, when)
            action()
        self.now = max(self.now, waketime)
        # The toolhead runs ahead of the clock by the time it has queued; samples come in half-second batches.
        self.printer.chip.deliver(self.printer.toolhead.print_time + .5)
        for timer in list(self.timers):
            if timer.waketime <= self.now:
                timer.waketime = timer.callback(self.now)


class InputShaper:
    def __init__(self):
        self.enabled = True
        self.calls = []

    def disable_shaping(self):
        self.enabled = False
        self.calls.append("disable")

    def enable_shaping(self):
        self.enabled = True
        self.calls.append("enable")


class ConfigFile:
    def __init__(self, kinematics):
        self.status_raw_config = {"printer": {"kinematics": kinematics},
                                  "lis2dw": {"axes_map": "y,z,-x"},
                                  "stepper_x": {"microsteps": "16", "rotation_distance": "40"}}
        self.saved = {}

    def get_status(self, eventtime):
        return {"config": self.status_raw_config, "settings": {"printer": {}}}

    def set(self, section, option, value):
        self.saved[(section, option)] = value


class Process:
    """vo-services shaketune analyze: writes the result JSON when it ends."""

    def __init__(self, printer, argv, stderr, **kw):
        self.argv = argv
        self.returncode = None
        self.polls = 0
        self.behaviour = printer.analyzer
        self.killed = False
        printer.analyses.append(argv)
        capture = Path(argv[3])
        printer.captures.append(capture.read_bytes())
        if self.behaviour == "fail":
            stderr.write(b"progress\nThe capture has no end record\n")

    def poll(self):
        self.polls += 1
        if self.behaviour == "hang" or self.polls < 3:
            return None
        if self.returncode is None:
            if self.behaviour == "fail":
                self.returncode = 1
            else:
                Path(self.argv[4]).write_text(json.dumps({
                    "format": "vo-shaketune-result", "version": 1, "summary": ["Recommended shaper: mzv @ 52.4 Hz"],
                    "warnings": [], "data": {}}), encoding="utf-8")
                self.returncode = 0
        return self.returncode

    def kill(self):
        self.killed = True
        self.returncode = -9

    def wait(self):
        return self.returncode


class Webhooks:
    def __init__(self):
        self.endpoints = {}

    def register_endpoint(self, path, callback):
        self.endpoints[path] = callback


class WebRequestError(CommandError):
    pass


class WebRequest:
    error = WebRequestError

    def __init__(self, params):
        self.params = params
        self.response = None

    def get(self, item, default=None):
        return self.params.get(item, default)

    def send(self, data):
        self.response = data


class PrintStats:
    def __init__(self):
        self.state = "standby"

    def get_status(self, eventtime):
        return {"state": self.state}


class Printer:
    def __init__(self, *, klipper="v0.14", kinematics="corexy", bulk=True, max_accel_cap=None, options=None,
                 objects=None, recognized=True):
        self.config_dir = temp_path("vo-shaketune-")
        self.comms = temp_path("vo-comms-")
        self.reactor = TestReactor(self)
        self.toolhead = ToolHead(self, max_accel_cap)
        self.chip = Chip(self, bulk)
        self.input_shaper = InputShaper()
        self.configfile = ConfigFile(kinematics)
        self.scripts = []
        self.commands = {}
        self.handlers = {}
        self.analyzer = "ok"
        self.analyses = []
        self.captures = []
        self.processes = []
        self.gcode = types.SimpleNamespace(
            register_command=self._register, run_script_from_command=self._script, respond_info=lambda m: None,
            create_gcode_command=lambda cmd, line, params: params, ready_gcode_handlers={}, base_gcode_handlers={})
        self.webhooks = Webhooks()
        self.print_stats = PrintStats()
        self.schedule = []
        self.objects = {"toolhead": self.toolhead, "gcode": self.gcode, "configfile": self.configfile,
                        "input_shaper": self.input_shaper, "lis2dw": self.chip, "webhooks": self.webhooks,
                        "print_stats": self.print_stats, "mcu": Mcu()}
        self.command_error = CommandError
        if klipper == "v0.14":
            config = types.SimpleNamespace(get_printer=lambda: self)
            self.objects["resonance_tester"] = types.SimpleNamespace(
                generator=types.SimpleNamespace(
                    vibration_generator=types.SimpleNamespace(min_freq=5., max_freq=133.33, accel_per_hz=150.),
                    sweeping_accel=400., sweeping_period=1.2),
                executor=ResonanceTestExecutor(config), probe_points=[(195., 195., 10.)],
                accel_chip_names=[("xy", "lis2dw")])
        elif klipper == "qidi":
            stock = types.SimpleNamespace(min_freq=5., max_freq=133.33, accel_per_hz=150., hz_per_sec=1.,
                                          get_start_test_points=lambda: [(195., 195., 10.)])
            test = resonance_sweep.SweepingTest(self, stock) if recognized else stock
            if not recognized:
                stock.accel_per_hz = 150.
            self.objects["resonance_tester"] = types.SimpleNamespace(test=test, accel_chip_names=[("xy", "lis2dw")])
        self.objects.update(objects or {})
        self.module = shaketune.ShakeTune(Config(self, dict({"analyzer": "/fake/vo-services"}, **(options or {}))))
        self.module.popen = lambda argv, **kw: self._process(argv, **kw)
        self.objects["vo_shaketune"] = self.module
        self.handlers["klippy:connect"]()

    def _process(self, argv, **kw):
        process = Process(self, argv, **kw)
        self.processes.append(process)
        return process

    def _register(self, name, handler, desc=None):
        self.commands[name] = handler
        self.gcode.ready_gcode_handlers[name] = handler

    def _script(self, script):
        self.scripts.append(script)
        words = script.split()
        if words[0] == "SET_VELOCITY_LIMIT":
            for word in words[1:]:
                key, value = word.split("=")
                attr = {"VELOCITY": "max_velocity", "ACCEL": "max_accel", "MINIMUM_CRUISE_RATIO":
                        "minimum_cruise_ratio", "SQUARE_CORNER_VELOCITY": "square_corner_velocity"}[key]
                setattr(self.toolhead, attr, float(value))

    def lookup_object(self, name, default=None):
        return self.objects.get(name, default)

    def get_reactor(self):
        return self.reactor

    def get_start_args(self):
        return {"config_file": str(self.config_dir / "printer.cfg"), "apiserver": str(self.comms / "klippy.sock")}

    def register_event_handler(self, event, callback):
        self.handlers[event] = callback

    def run(self, command, **params):
        gcmd = GCmd(**params)
        self.commands[command](gcmd)
        return gcmd

    def call(self, path, **params):
        """A Klipper API call, as vo-status makes it: the response, or the error raised."""
        request = WebRequest(params)
        self.webhooks.endpoints[path](request)
        return request.response

    def at(self, when, action):
        """Run action once the reactor reaches when."""
        self.schedule.append((when, action))
        self.schedule.sort(key=lambda item: item[0])

    def files(self, tool):
        folder = self.config_dir / "vo_shaketune" / tool
        return sorted(p.name for p in folder.iterdir()) if folder.is_dir() else []


class Config:
    def __init__(self, printer, options):
        self.printer = printer
        self.options = options

    def get_printer(self):
        return self.printer

    def get(self, name, default=None):
        return self.options.get(name, default)

    def getint(self, name, default=None, **kw):
        return int(self.options[name]) if name in self.options else default

    def getfloat(self, name, default=None, **kw):
        return float(self.options[name]) if name in self.options else default

    def getboolean(self, name, default=None):
        return bool(self.options[name]) if name in self.options else default


def capture_records(raw: bytes):
    """A .vost capture's records in order: (the record's line as written, its JSON, its samples or None)."""
    offset = 0
    records = []
    while offset < len(raw):
        end = raw.index(b"\n", offset)
        line = raw[offset:end]
        record = json.loads(line)
        offset = end + 1
        samples = None
        if "n" in record:
            size = record["n"] * 32
            values = struct.unpack("<%dd" % (record["n"] * 4), raw[offset:offset + size])
            offset += size
            samples = [tuple(values[i:i + 4]) for i in range(0, len(values), 4)]
        offset += record.get("moves", 0) * 56
        records.append((line, record, samples))
    return records


def parse_capture(raw: bytes):
    """A .vost capture: (header, {measurement: [(t, x, y, z)]}, ended)."""
    records = capture_records(raw)
    header = records[0][1]
    measurements = {}
    ended = False
    for _, record, samples in records[1:]:
        if record.get("end"):
            ended = True
        elif samples is not None:
            measurements.setdefault(record["m"], []).extend(samples)
    return header, measurements, ended


class ShakeTuneToolsTest(unittest.TestCase):
    def assert_restored(self, printer):
        head = printer.toolhead
        self.assertEqual((head.max_velocity, head.max_accel, head.minimum_cruise_ratio, head.square_corner_velocity),
                         (600., 20000., .5, 8.))
        self.assertTrue(printer.input_shaper.enabled)
        self.assertFalse(printer.chip.running)

    def test_belts_on_valve_oils_klipper(self) -> None:
        printer = Printer()
        gcmd = printer.run("COMPARE_BELTS_RESPONSES", FREQ_START=5, FREQ_END=15)
        header, measurements, ended = parse_capture(printer.captures[0])
        self.assertEqual((header["format"], header["version"], header["tool"]), ("vo-shaketune-capture", 1, "belts"))
        self.assertEqual(header["params"]["kinematics"], "corexy")
        self.assertEqual(header["params"]["test_params"]["mode"], "SWEEPING")
        self.assertEqual(header["params"]["max_freq"], 200.)
        self.assertTrue(ended)
        self.assertEqual(list(measurements), ["A", "B"])
        # Each belt's samples are its own test's: B starts after A ends.
        self.assertLess(measurements["A"][-1][0], measurements["B"][0][0])
        self.assertTrue(all(sample[3] == 9800. for sample in measurements["A"]))
        # The toolhead is never set to acceleration 0.
        self.assertTrue(printer.toolhead.moves)
        self.assertGreater(min(accel for _, _, accel in printer.toolhead.moves), 0.)
        self.assert_restored(printer)
        name = printer.files("belts")
        self.assertEqual(len(name), 1)
        self.assertRegex(name[0], r"^\d{8}-\d{6}\.json$")
        self.assertEqual(printer.module.status["last_result"], "vo_shaketune/belts/" + name[0])
        self.assertEqual(printer.analyses[0][:3], ["/fake/vo-services", "shaketune", "analyze"])
        self.assertIn("Recommended shaper: mzv @ 52.4 Hz", gcmd.messages)
        self.assertFalse(printer.module.status["active"])

    def test_input_shaper_on_qidis_klipper(self) -> None:
        printer = Printer(klipper="qidi")
        sys.modules["extras.vo_resonance_sweep"] = resonance_sweep
        self.addCleanup(sys.modules.pop, "extras.vo_resonance_sweep", None)
        printer.run("AXES_SHAPER_CALIBRATION", FREQ_START=5, FREQ_END=12)
        self.assertEqual(printer.files("input_shaper"), sorted(printer.files("input_shaper")))
        self.assertEqual(len(printer.files("input_shaper")), 2)
        self.assertTrue(all(name.endswith(("-x.json", "-y.json")) for name in printer.files("input_shaper")))
        for raw, axis in zip(printer.captures, "xy"):
            header, measurements, _ = parse_capture(raw)
            self.assertEqual(header["params"]["axis"], axis)
            self.assertEqual(list(measurements), [axis.upper()])
        self.assertGreater(min(accel for _, _, accel in printer.toolhead.moves), 0.)
        self.assert_restored(printer)

    def test_qidis_resonance_test_without_the_sweep_is_refused(self) -> None:
        # Every resonance test stays still. Only where vo_resonance_sweep loaded has klippy.log a reason to point
        # at; a printer without it keeps QIDI's test.
        cases = [({"vo_resonance_sweep": object()},
                  r"vo_resonance_sweep didn't recognize QIDI's resonance test code\. See klippy\.log\."),
                 ({}, "keeps QIDI's resonance test")]
        for objects, message in cases:
            for command in ("AXES_SHAPER_CALIBRATION", "COMPARE_BELTS_RESPONSES", "EXCITATE_AXIS_AT_FREQ"):
                with self.subTest(command=command, objects=list(objects)):
                    printer = Printer(klipper="qidi", recognized=False, objects=objects)
                    with self.assertRaisesRegex(CommandError, message):
                        printer.run(command)
                    self.assertEqual(printer.toolhead.moves, [])

    def test_refused_before_any_motion(self) -> None:
        cases = [
            ({}, "COMPARE_BELTS_RESPONSES", {}, "Home X, Y and Z"),
            ({"objects": {"resonance_tester": None}}, "AXES_SHAPER_CALIBRATION", {}, "resonance_tester"),
            ({"kinematics": "cartesian"}, "COMPARE_BELTS_RESPONSES", {}, "CoreXY or CoreXZ"),
            ({}, "AXES_SHAPER_CALIBRATION", {"ACCEL_CHIP": "adxl345"}, "isn't an accelerometer"),
            ({"max_accel_cap": 20000.}, "AXES_SHAPER_CALIBRATION", {"ACCEL_PER_HZ": 150}, "above max_accel 20000"),
            ({}, "CREATE_VIBRATIONS_PROFILE", {"MIN_SPEED": 50, "MAX_SPEED": 40}, "MIN_SPEED"),
        ]
        for kwargs, command, params, message in cases:
            with self.subTest(command=command, kwargs=kwargs, params=params):
                printer = Printer(**kwargs)
                if message.startswith("Home"):
                    printer.toolhead.homed_axes = "xy"
                with self.assertRaisesRegex(CommandError, message):
                    printer.run(command, **params)
                self.assertEqual(printer.toolhead.moves, [])
                self.assertEqual(printer.scripts, [])
                self.assertEqual(printer.files("input_shaper") + printer.files("belts"), [])

    def test_refused_while_a_stopped_home_left_positions_made_up(self) -> None:
        profile = types.SimpleNamespace(variables={"homing_positions_unknown": "z"})
        printer = Printer(objects={"gcode_macro _vo_printer": profile})
        with self.assertRaisesRegex(CommandError, "Home X, Y and Z"):
            printer.run("COMPARE_BELTS_RESPONSES")
        self.assertEqual(printer.toolhead.moves, [])

    def test_default_test_is_lowered_to_fit_max_accel(self) -> None:
        # The Plus 5: accel_per_hz 150 to 133.33 Hz plus the sweep needs 20400.
        printer = Printer(max_accel_cap=20000.)
        gcmd = printer.run("COMPARE_BELTS_RESPONSES")
        self.assertTrue(any("ACCEL_PER_HZ lowered from 150 to 147" in message for message in gcmd.messages))
        header, _, _ = parse_capture(printer.captures[0])
        self.assertEqual(header["params"]["test_params"]["accel_per_hz"], 147.)

    def test_failure_mid_test_restores_and_saves_nothing(self) -> None:
        printer = Printer()
        printer.toolhead.fail_after = 40
        with self.assertRaisesRegex(CommandError, "Move out of range"):
            printer.run("COMPARE_BELTS_RESPONSES", FREQ_START=5, FREQ_END=15)
        printer.chip.deliver(printer.toolhead.print_time + 1.)
        self.assert_restored(printer)
        self.assertEqual(printer.files("belts"), [])
        self.assertEqual(printer.analyses, [])
        self.assertIn("Move out of range", printer.module.status["last_error"])
        self.assertFalse(printer.module.status["active"])

    def test_analysis_failure_and_timeout(self) -> None:
        printer = Printer()
        printer.analyzer = "fail"
        with self.assertRaisesRegex(CommandError, "The analysis failed. The capture has no end record"):
            printer.run("COMPARE_BELTS_RESPONSES", FREQ_START=5, FREQ_END=15)
        self.assertEqual(printer.files("belts"), [])
        self.assert_restored(printer)
        printer.analyzer = "hang"
        with self.assertRaisesRegex(CommandError, "didn't finish within 30 s"):
            printer.module.settings["timeout"] = 30.
            printer.run("COMPARE_BELTS_RESPONSES", FREQ_START=5, FREQ_END=15)
        self.assertTrue(printer.processes[-1].killed)
        self.assertEqual(printer.files("belts"), [])

    def test_raw_data_kept_only_when_asked(self) -> None:
        printer = Printer(options={"keep_raw_data": True})
        printer.run("COMPARE_BELTS_RESPONSES", FREQ_START=5, FREQ_END=15)
        names = printer.files("belts")
        self.assertEqual([Path(name).suffix for name in names], [".json", ".vost"])
        self.assertEqual(Path(names[0]).stem, Path(names[1]).stem)

    def test_results_are_pruned_per_tool(self) -> None:
        printer = Printer(options={"number_of_results_to_keep": 2})
        printer.run("EXCITATE_AXIS_AT_FREQ", CREATE_GRAPH=1, DURATION=1)
        for _ in range(3):
            printer.run("COMPARE_BELTS_RESPONSES", FREQ_START=5, FREQ_END=8)
        self.assertEqual(len(printer.files("belts")), 2)
        self.assertEqual(len(printer.files("static_freq")), 1)

    def test_accelerometer_without_bulk_helper(self) -> None:
        printer = Printer(bulk=False)
        printer.run("AXES_MAP_CALIBRATION")
        header, measurements, ended = parse_capture(printer.captures[0])
        self.assertEqual(list(measurements), ["axesmap_X", "axesmap_Y", "axesmap_Z"])
        self.assertEqual(header["params"]["current_axes_map"], "y,z,-x")
        self.assertEqual(header["params"]["speed"], 80.0)
        self.assertTrue(ended)
        helper = printer.chip.helpers[0]
        self.assertTrue(helper.is_finished)
        self.assertEqual(helper.msgs, [])
        self.assertEqual(printer.reactor.timers, [])
        self.assert_restored(printer)

    def test_vibrations_profile(self) -> None:
        printer = Printer()
        printer.run("CREATE_VIBRATIONS_PROFILE", MIN_SPEED=20, MAX_SPEED=30, SPEED_INCREMENT=5)
        header, measurements, _ = parse_capture(printer.captures[0])
        self.assertEqual(header["params"]["speeds"], [20., 25., 30.])
        self.assertEqual(header["params"]["main_angles"], [45, 135])
        self.assertEqual(header["params"]["motors"], [])  # no TMC sections, as the Max 4's closed loop
        self.assertEqual(header["params"]["max_freq"], 1000.)
        self.assertEqual(list(measurements)[:2], ["vib_an45_00sp20_00", "vib_an45_00sp25_00"])
        self.assertEqual(len(measurements), 6)
        # Shaping stays on, as upstream measures with the printer's own shaper.
        self.assertEqual(printer.input_shaper.calls, [])
        self.assertIn("SQUARE_CORNER_VELOCITY=5.000", " ".join(printer.scripts))
        self.assert_restored(printer)

    def test_excitation_without_graph_records_nothing(self) -> None:
        printer = Printer()
        gcmd = printer.run("EXCITATE_AXIS_AT_FREQ", FREQUENCY=30, DURATION=2, AXIS="a", X_POS=100, Y_POS=120)
        self.assertEqual(printer.toolhead.moves[0][0][:2], (100., 120.))
        self.assertEqual(printer.analyses, [])
        self.assertIn("Excitation done.", gcmd.messages)
        self.assert_restored(printer)

    def test_apply_offers_the_shaper_for_saving(self) -> None:
        printer = Printer()
        printer.run("VO_SHAKETUNE_APPLY", AXIS="y", SHAPER="MZV", FREQ=48.25, DAMPING=.08)
        self.assertEqual(printer.scripts, ["SET_INPUT_SHAPER SHAPER_TYPE_Y=mzv SHAPER_FREQ_Y=48.2 DAMPING_RATIO_Y=0.080"])
        self.assertEqual(printer.configfile.saved, {("input_shaper", "shaper_type_y"): "mzv",
                                                    ("input_shaper", "shaper_freq_y"): "48.2",
                                                    ("input_shaper", "damping_ratio_y"): "0.080"})
        with self.assertRaisesRegex(CommandError, "SHAPER must be one of"):
            printer.run("VO_SHAKETUNE_APPLY", AXIS="x", SHAPER="bogus", FREQ=40)

    def test_apply_refuses_while_printing_and_outside_each_shapers_range(self) -> None:
        printer = Printer()
        for params, message in (({"SHAPER": "ei", "FREQ": 28}, "FREQ"), ({"SHAPER": "zv", "FREQ": 201}, "FREQ"),
                                ({"SHAPER": "ei", "FREQ": 40, "DAMPING": .5}, "DAMPING"),
                                ({"SHAPER": "zv", "FREQ": 40, "DAMPING": 0}, "DAMPING")):
            with self.subTest(params=params), self.assertRaisesRegex(CommandError, message):
                printer.run("VO_SHAKETUNE_APPLY", AXIS="x", **params)
        printer.print_stats.state = "printing"
        with self.assertRaisesRegex(CommandError, "print"):
            printer.run("VO_SHAKETUNE_APPLY", AXIS="x", SHAPER="zv", FREQ=40)
        self.assertEqual(printer.scripts, [])


NAN = float("nan")


class Receiver:
    """vo-status's datagram socket, in the comms folder beside Klipper's API socket."""

    def __init__(self, printer, rcvbuf=1 << 20):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        if rcvbuf:
            self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, rcvbuf)
        self.sock.bind(str(printer.comms / "vo_accel.sock"))
        self.sock.setblocking(False)

    def read(self):
        out = []
        while True:
            try:
                out.append(self.sock.recv(1 << 20))
            except BlockingIOError:
                return out

    def close(self):
        self.sock.close()


def datagram(sequence, freq, errors, overflows, phase, data):
    """The design's datagram layout, little-endian."""
    name = phase.encode()
    return (b"VOA1" + struct.pack("<IdIIH", sequence, freq, errors, overflows, len(name)) + name
            + struct.pack("<I", len(data)) + b"".join(struct.pack("<dfff", *sample) for sample in data))


def parse_datagram(raw: bytes):
    magic, sequence, freq, errors, overflows, length = struct.unpack_from("<4sIdIIH", raw)
    offset = 26
    phase = raw[offset:offset + length].decode()
    offset += length
    (count,) = struct.unpack_from("<I", raw, offset)
    offset += 4
    samples = [struct.unpack_from("<dfff", raw, offset + 20 * i) for i in range(count)]
    assert magic == b"VOA1" and offset + 20 * count == len(raw)
    return {"sequence": sequence, "freq": freq, "errors": errors, "overflows": overflows, "phase": phase,
            "samples": samples}


def idle(printer, seconds, step=.1, renew_every=None):
    """An idle printer for seconds of reactor time: the chip measures on the MCU's clock, timers run as they come
    due, and vo-status renews the lease every renew_every seconds."""
    reactor = printer.reactor
    since = 0.
    for _ in range(int(round(seconds / step))):
        reactor.now += step
        since += step
        if renew_every is not None and since >= renew_every - 1e-9:
            printer.call("vo_shaketune/live", lease=5)
            since = 0.
        printer.chip.deliver(printer.objects["mcu"].estimated_print_time(reactor.now))
        for timer in list(reactor.timers):
            if timer.waketime <= reactor.now:
                timer.waketime = timer.callback(reactor.now)


KLIPPERS = (("v0.14", True), ("qidi", False))


class LiveStreamTest(unittest.TestCase):
    """The live view (live-accelerometer): a lease-held stream of the accelerometer to vo-status that never waits on
    it, never runs during a print, and never touches a test's own recording. Valve Oil's Klipper hands it bulk
    batches; QIDI's chip is polled every 100 ms."""

    def printer(self, klipper, bulk, **kwargs):
        printer = Printer(klipper=klipper, bulk=bulk, **kwargs)
        if klipper == "qidi":
            sys.modules["extras.vo_resonance_sweep"] = resonance_sweep
            self.addCleanup(sys.modules.pop, "extras.vo_resonance_sweep", None)
        self.addCleanup(printer.call, "vo_shaketune/live", lease=0)
        return printer

    def receiver(self, printer, **kwargs):
        receiver = Receiver(printer, **kwargs)
        self.addCleanup(receiver.close)
        return receiver

    def test_each_batch_is_one_datagram(self) -> None:
        for klipper, bulk in KLIPPERS:
            with self.subTest(klipper=klipper):
                printer = self.printer(klipper, bulk)
                receiver = self.receiver(printer)
                self.assertEqual(printer.call("vo_shaketune/live", lease=5), {"streaming": True})
                self.assertTrue(printer.module.get_status(printer.reactor.now)["live"])
                idle(printer, 1.)
                expected = [datagram(i, NAN, 3, 1, "", msg["data"]) for i, msg in enumerate(printer.chip.batches)]
                self.assertGreaterEqual(len(expected), 9)
                self.assertEqual(receiver.read(), expected)

    def test_lease_runs_out_or_ends(self) -> None:
        for klipper, bulk in KLIPPERS:
            with self.subTest(klipper=klipper):
                printer = self.printer(klipper, bulk)
                receiver = self.receiver(printer)
                printer.call("vo_shaketune/live", lease=5)
                idle(printer, 4.)
                printer.call("vo_shaketune/live", lease=5)  # renewed until 109
                idle(printer, 4.)
                self.assertTrue(printer.chip.running)
                idle(printer, 1.5)
                # The first batch after 109 unregisters the client, and the chip stops.
                self.assertFalse(printer.chip.running)
                self.assertEqual(printer.reactor.timers, [])
                self.assertFalse(printer.module.get_status(printer.reactor.now)["live"])
                last = max(parse_datagram(raw)["samples"][-1][0] for raw in receiver.read())
                self.assertLessEqual(last, 109. - 90. + .1)
                # A lease of 0 ends the stream at the next batch.
                self.assertEqual(printer.call("vo_shaketune/live", lease=5), {"streaming": True})
                idle(printer, .5)
                self.assertEqual(printer.call("vo_shaketune/live", lease=0), {"streaming": False})
                idle(printer, .2)
                self.assertFalse(printer.chip.running)
                self.assertEqual(printer.reactor.timers, [])

    def test_a_missing_or_full_socket_drops_batches(self) -> None:
        for klipper, bulk in KLIPPERS:
            with self.subTest(klipper=klipper):
                printer = self.printer(klipper, bulk)
                printer.call("vo_shaketune/live", lease=5)
                idle(printer, 2.)  # nothing listens: 20 batches dropped
                receiver = self.receiver(printer, rcvbuf=4096)
                idle(printer, .1)
                first = parse_datagram(receiver.read()[0])
                self.assertEqual(first["sequence"], 20)
                # vo-status stalls: its socket fills, and Klipper holds nothing it couldn't send.
                tracemalloc.start()
                self.addCleanup(tracemalloc.stop)
                only_module = [tracemalloc.Filter(True, shaketune.__file__)]
                idle(printer, 10., renew_every=2.)
                before = tracemalloc.take_snapshot().filter_traces(only_module)
                idle(printer, 30., renew_every=2.)
                after = tracemalloc.take_snapshot().filter_traces(only_module)
                growth = sum(stat.size_diff for stat in after.compare_to(before, "filename"))
                self.assertLess(growth, 8192)
                received = receiver.read()
                self.assertLess(len(received), 400)
                # It resumes, with the dropped batches as a gap in the sequence.
                idle(printer, .1, renew_every=.1)
                self.assertEqual(parse_datagram(receiver.read()[-1])["sequence"], len(printer.chip.batches) - 1)

    def test_a_print_stops_the_stream_and_refuses_it(self) -> None:
        for klipper, bulk in KLIPPERS:
            for state in ("printing", "paused"):
                with self.subTest(klipper=klipper, state=state):
                    printer = self.printer(klipper, bulk)
                    receiver = self.receiver(printer)
                    printer.call("vo_shaketune/live", lease=5)
                    idle(printer, 1.)
                    self.assertTrue(receiver.read())
                    printer.print_stats.state = state
                    idle(printer, .5)
                    self.assertFalse(printer.chip.running)
                    self.assertEqual(receiver.read(), [])
                    self.assertFalse(printer.module.get_status(printer.reactor.now)["live"])
                    with self.assertRaisesRegex(CommandError, "waits for the print to end"):
                        printer.call("vo_shaketune/live", lease=5)
                    self.assertFalse(printer.chip.running)
        printer = Printer(objects={"resonance_tester": None})
        with self.assertRaisesRegex(CommandError, "no accelerometer"):
            printer.call("vo_shaketune/live", lease=5)

    def test_a_running_test_keeps_its_recording_when_the_stream_ends(self) -> None:
        for klipper, bulk in KLIPPERS:
            with self.subTest(klipper=klipper):
                reference = self.printer(klipper, bulk)
                reference.run("COMPARE_BELTS_RESPONSES", FREQ_START=5, FREQ_END=15)
                printer = self.printer(klipper, bulk)
                receiver = self.receiver(printer)
                # vo-status stops renewing a moment into the test.
                printer.call("vo_shaketune/live", lease=.15)
                printer.run("COMPARE_BELTS_RESPONSES", FREQ_START=5, FREQ_END=15)
                self.assertTrue(receiver.read())
                header, measurements, ended = parse_capture(printer.captures[0])
                self.assertTrue(ended)
                self.assertEqual(measurements, parse_capture(reference.captures[0])[1])
                self.assertFalse(printer.chip.running)
                self.assertEqual(printer.reactor.timers, [])
                self.assertEqual(printer.files("belts")[0][-5:], ".json")

    def test_a_sweep_is_tagged_with_its_frequency(self) -> None:
        for klipper, bulk in KLIPPERS:
            with self.subTest(klipper=klipper):
                printer = self.printer(klipper, bulk)
                receiver = self.receiver(printer)
                printer.call("vo_shaketune/live", lease=5)
                for when in range(102, 200, 2):  # vo-status renews every 2 s
                    printer.at(when, lambda: printer.call("vo_shaketune/live", lease=5))
                printer.run("AXES_SHAPER_CALIBRATION", AXIS="x", FREQ_START=5, FREQ_END=12)
                params = parse_capture(printer.captures[0])[0]["params"]["test_params"]
                seq = shaketune.sweeping_test(
                    shaketune.pulse_test(params["min_freq"], params["max_freq"], params["accel_per_hz"],
                                         params["hz_per_sec"]),
                    params["sweeping_accel"], params["sweeping_period"])
                times = [t for t, _, _ in seq]
                # The sequence starts with the first move after the travel to the test point.
                self.assertEqual(printer.toolhead.moves[0][0][:3], (195., 195., 10.))
                start = printer.toolhead.spans[1][0]
                datagrams = [parse_datagram(raw) for raw in receiver.read()]
                tagged = [d for d in datagrams if d["phase"] == "X"]
                self.assertGreater(len(tagged), 5)
                swept = []
                for d in tagged:
                    tau = d["samples"][-1][0] - start
                    if 0. <= tau <= times[-1]:
                        index = next(i for i, t in enumerate(times) if t >= tau)
                        self.assertEqual(d["freq"], seq[index][2])
                        swept.append(d["freq"])
                    else:
                        self.assertTrue(math.isnan(d["freq"]))
                self.assertGreater(len(set(swept)), 3)
                self.assertEqual(swept, sorted(swept))
                self.assertTrue(all(math.isnan(d["freq"]) for d in datagrams if d["phase"] == ""))
                self.assertEqual({d["phase"] for d in datagrams} - {"", "X"}, set())

    def test_stepped_tools_show_their_step(self) -> None:
        cases = (("CREATE_VIBRATIONS_PROFILE", {"MIN_SPEED": 20, "MAX_SPEED": 30, "SPEED_INCREMENT": 5},
                  ["vib_an%s_00sp%s_00" % (angle, speed) for angle in (45, 135) for speed in (20, 25, 30)]),
                 ("AXES_MAP_CALIBRATION", {}, ["axesmap_X", "axesmap_Y", "axesmap_Z"]))
        for command, params, names in cases:
            with self.subTest(command=command):
                printer = Printer()
                seen = []

                def note(pos, speed, printer=printer, seen=seen):
                    status = printer.module.get_status(printer.reactor.now)
                    seen.append((status["phase"], status["step"], status["steps"]))
                printer.toolhead.on_move = note
                printer.run(command, **params)
                stepped = list(dict.fromkeys(entry for entry in seen if entry[1]))
                self.assertEqual(stepped, [(name, i + 1, len(names)) for i, name in enumerate(names)])
                status = printer.module.get_status(printer.reactor.now)
                self.assertEqual((status["phase"], status["step"], status["steps"], status["stage"]), ("", 0, 0, None))


class HoldTest(unittest.TestCase):
    """VO_SHAKETUNE_HOLD (live-accelerometer, "Holding one frequency" and "A hold always ends"): the toolhead shakes
    one period at a time, each move from rest to rest, never more than half a second ahead of the MCU, follows
    vo_shaketune/hold at period boundaries, and always stops and restores the printer."""

    HZ = 20.

    def hold(self, printer, **params):
        """Run a hold; returns the command, and each hold move as (position, speed, accel, start, end, lead), lead
        being how far its end was ahead of the MCU when it was queued."""
        mcu = printer.objects["mcu"]
        nows = []
        printer.toolhead.on_move = lambda pos, speed: nows.append(printer.reactor.now)
        first = len(printer.toolhead.moves)
        gcmd = printer.run("VO_SHAKETUNE_HOLD", **params)
        moves = []
        for (pos, speed, accel), (start, end), now in zip(printer.toolhead.moves[first:],
                                                          printer.toolhead.spans[first:], nows):
            moves.append((pos, speed, accel, start, end, end - mcu.estimated_print_time(now)))
        self.assertEqual(moves[0][0][:3], (195., 195., 10.))  # to the test point
        return gcmd, moves[1:]

    def assert_restored(self, printer):
        head = printer.toolhead
        self.assertEqual((head.max_velocity, head.max_accel, head.minimum_cruise_ratio, head.square_corner_velocity),
                         (600., 20000., .5, 8.))
        self.assertTrue(printer.input_shaper.enabled)
        self.assertIsNone(printer.module.get_status(printer.reactor.now)["hold"])

    def periods(self, moves):
        """(axis, frequency) of each period, checking that it goes out and back to the test point, each move
        speeding up and slowing to a stop at the acceleration set."""
        out = []
        for (far, speed, accel, _, _, _), (back, speed2, _, _, _, _) in zip(moves[::2], moves[1::2]):
            self.assertEqual(back[:3], (195., 195., 10.))
            offsets = [far[0] - 195., far[1] - 195.]
            axis = "x" if offsets[0] else "y"
            reach = offsets["xy".index(axis)]
            self.assertEqual(offsets["yx".index(axis)], 0.)
            self.assertEqual(far[2], 10.)
            self.assertEqual(speed, speed2)
            self.assertAlmostEqual(reach, speed * speed / accel, delta=1e-9)
            out.append((axis, round(accel / (4. * speed), 6)))
        return out

    def test_follows_frequency_changes_without_stopping(self) -> None:
        printer = Printer()
        receiver = Receiver(printer)
        self.addCleanup(receiver.close)
        printer.call("vo_shaketune/live", lease=5)
        self.addCleanup(printer.call, "vo_shaketune/live", lease=0)
        seen = {}
        printer.at(101., lambda: seen.update(
            status=printer.module.get_status(printer.reactor.now)["hold"],
            answer=printer.call("vo_shaketune/hold", axis="x", freq=40)))
        printer.at(102., lambda: printer.call("vo_shaketune/live", lease=5))
        gcmd, moves = self.hold(printer, AXIS="X", FREQUENCY=self.HZ, DURATION=3)
        self.assertEqual(seen["answer"], {"running": True})
        self.assertEqual(seen["status"]["axis"], "x")
        self.assertEqual(seen["status"]["freq"], 20.)
        self.assertLessEqual(seen["status"]["remaining"], 3.)
        periods = self.periods(moves)
        change = periods.index(("x", 40.))
        self.assertGreater(change, 10)
        self.assertEqual(periods, [("x", 20.)] * change + [("x", 40.)] * (len(periods) - change))
        # Never more than half a second queued, and the new frequency within a second.
        self.assertLessEqual(max(move[5] for move in moves), .5 + 1e-9)
        self.assertLess(moves[2 * change][3] - (101. - 90.), 1.)
        # Moves back to back: the shaking doesn't stop at the change.
        self.assertTrue(all(abs(b[3] - a[4]) < 1e-9 for a, b in zip(moves, moves[1:])))
        self.assertAlmostEqual(moves[-1][4] - moves[0][3], 3., delta=1. / 40.)
        self.assertIn("Hold ended.", gcmd.messages)
        self.assert_restored(printer)
        tags = [(d["phase"], d["freq"]) for d in map(parse_datagram, receiver.read()) if d["phase"]]
        self.assertEqual(sorted(set(tags)), [("hold_x", 20.), ("hold_x", 40.)])

    def test_an_axis_change_starts_from_the_test_point(self) -> None:
        printer = Printer()
        printer.at(101., lambda: printer.call("vo_shaketune/hold", axis="y", freq=20))
        _, moves = self.hold(printer, AXIS="X", FREQUENCY=self.HZ, DURATION=3)
        axes = [axis for axis, _ in self.periods(moves)]
        change = axes.index("y")
        self.assertEqual(axes, ["x"] * change + ["y"] * (len(axes) - change))
        self.assertEqual(moves[2 * change - 1][0][:3], (195., 195., 10.))

    def test_stops_within_a_period_and_half_a_second(self) -> None:
        printer = Printer()
        answers = []
        printer.at(101., lambda: answers.append(printer.call("vo_shaketune/hold", stop=True)))
        _, moves = self.hold(printer, AXIS="Y", FREQUENCY=self.HZ, DURATION=60)
        self.assertEqual(answers, [{"running": False}])
        self.assertLessEqual(moves[-1][4] - (101. - 90.), .5 + 1. / self.HZ)
        self.assertEqual(moves[-1][0][:3], (195., 195., 10.))
        self.assert_restored(printer)
        self.assertEqual(printer.call("vo_shaketune/hold", renew=True), {"running": False})

    def test_a_leased_hold_ends_without_renewal(self) -> None:
        printer = Printer()
        for when in (101., 102., 103.):
            printer.at(when, lambda: printer.call("vo_shaketune/hold", renew=True))
        _, moves = self.hold(printer, AXIS="X", FREQUENCY=self.HZ, LEASE=1)
        end = moves[-1][4]
        self.assertGreaterEqual(end, 106. - 90.)
        self.assertLessEqual(end, 106. - 90. + .1 + .5 + 1. / self.HZ)
        self.assert_restored(printer)

    def test_ends_at_its_duration(self) -> None:
        for params, seconds in (({}, 120.), ({"DURATION": 10}, 10.)):
            with self.subTest(params=params):
                printer = Printer()
                _, moves = self.hold(printer, AXIS="X", FREQUENCY=self.HZ, **params)
                self.assertGreaterEqual(moves[-1][4] - moves[0][3], seconds - 1e-9)
                self.assertLess(moves[-1][4] - moves[0][3], seconds + 1. / self.HZ)

    def test_refused_before_any_motion(self) -> None:
        cases = [
            ({}, "Home X, Y and Z", lambda p: setattr(p.toolhead, "homed_axes", "xy")),
            ({}, "during a print", lambda p: setattr(p.print_stats, "state", "printing")),
            ({}, "during a print", lambda p: setattr(p.print_stats, "state", "paused")),
            ({}, "Another Shake&Tune tool", lambda p: p.module.status.update(active=True)),
            ({"AXIS": "Z"}, "AXIS must be X or Y", None),
            ({"FREQUENCY": 4}, "out of range", None),
            ({"FREQUENCY": 140}, "out of range", None),  # above the resonance test's 133.33 Hz
            ({"DURATION": 121}, "out of range", None),
            ({"FREQUENCY": None}, "FREQUENCY is needed", None),
        ]
        for params, message, setup in cases:
            with self.subTest(message=message, params=params):
                printer = Printer()
                if setup is not None:
                    setup(printer)
                full = {k: v for k, v in dict({"AXIS": "X", "FREQUENCY": self.HZ}, **params).items()
                        if v is not None}
                with self.assertRaisesRegex(CommandError, message):
                    printer.run("VO_SHAKETUNE_HOLD", **full)
                self.assertEqual(printer.toolhead.moves, [])
                self.assertEqual(printer.scripts, [])
                self.assertEqual(printer.input_shaper.calls, [])
        # A tool refuses to start during a hold.
        printer = Printer()
        errors = []

        def start_tool():
            try:
                printer.run("COMPARE_BELTS_RESPONSES")
            except CommandError as e:
                errors.append(str(e))
        printer.at(101., start_tool)
        self.hold(printer, AXIS="X", FREQUENCY=self.HZ, DURATION=2)
        self.assertEqual(errors, ["A frequency is being held. Stop it first."])

    def test_restored_after_an_error(self) -> None:
        printer = Printer()
        printer.toolhead.fail_after = 30
        with self.assertRaisesRegex(CommandError, "Move out of range"):
            printer.run("VO_SHAKETUNE_HOLD", AXIS="X", FREQUENCY=self.HZ)
        self.assert_restored(printer)

    def test_the_endpoint_does_nothing_without_a_hold(self) -> None:
        printer = Printer()
        self.assertEqual(printer.call("vo_shaketune/hold", axis="x", freq=30), {"running": False})
        self.assertEqual(printer.call("vo_shaketune/hold", stop=True), {"running": False})
        with self.assertRaisesRegex(CommandError, "axis must be x or y"):
            printer.call("vo_shaketune/hold", axis="z", freq=30)
        self.assertEqual(printer.toolhead.moves, [])


class CaptureRecordsTest(unittest.TestCase):
    """The capture records the analysis reads for WobbleScope's vibrations and axes map corrections: each
    vibrations stroke's constant-speed window, longer strokes from 100 mm/s within the bed, and the axes map's rest
    before and after each move."""

    def strokes(self, printer, speeds):
        """Each vibrations stroke: (speed, start, end, position)."""
        return [(speed, start, end, pos) for (pos, speed, _), (start, end) in zip(printer.toolhead.moves,
                                                                                   printer.toolhead.spans)
                if speed in speeds]

    def test_vibrations_records_each_strokes_cruise(self) -> None:
        printer = Printer()
        printer.run("CREATE_VIBRATIONS_PROFILE", MIN_SPEED=90, MAX_SPEED=150, SPEED_INCREMENT=30, TRAVEL_SPEED=200)
        records = capture_records(printer.captures[0])
        speeds = records[0][1]["params"]["speeds"]
        self.assertEqual(speeds, [90., 120., 150.])
        cruise = [(line, record) for line, record, _ in records if "cruise" in record]
        strokes = self.strokes(printer, speeds)
        names = ["vib_an%d_00sp%d_00" % (angle, speed) for angle in (45, 135) for speed in (90, 120, 150)
                 for _ in range(4 if speed == 150 else 2)]
        self.assertEqual(len(strokes), len(names))
        self.assertEqual([record["m"] for _, record in cruise], names)
        for (line, record), (speed, start, end, _) in zip(cruise, strokes):
            self.assertEqual(line, json.dumps(record, separators=(",", ":")).encode())
            self.assertEqual(list(record), ["m", "cruise"])
            ramp = speed / 3000. + .05
            self.assertAlmostEqual(record["cruise"][0], start + ramp, delta=1e-9)
            self.assertAlmostEqual(record["cruise"][1], end - ramp, delta=1e-9)
        # Each angle's records follow its samples, before the end record.
        kinds = ["cruise" if "cruise" in r else "n" if "n" in r else "end" if r.get("end") else "header"
                 for _, r, _ in records]
        self.assertEqual(kinds[-1], "end")
        self.assertEqual(kinds[-1 - len(names) // 2:-1], ["cruise"] * (len(names) // 2))
        # From 100 mm/s a stroke holds its speed for 0.7 s.
        lengths = {speed: 2. * math.dist(pos[:2], (195., 195.)) for speed, _, _, pos in strokes}
        self.assertAlmostEqual(lengths[90.], 100. * (.2 + .8 * .9))
        self.assertAlmostEqual(lengths[120.], 120. * .8 + 120. ** 2 / 3000.)
        self.assertAlmostEqual(lengths[150.], 150. * .8 + 150. ** 2 / 3000.)
        for (_, record), (speed, _, _, _) in zip(cruise, strokes):
            if speed >= 100.:
                self.assertAlmostEqual(record["cruise"][1] - record["cruise"][0], .7, delta=1e-9)

    def test_vibrations_strokes_stay_on_the_bed(self) -> None:
        # A 300 mm bed (bed center 150) on 390 mm axes: strokes stop 10 mm inside the bed.
        profile = types.SimpleNamespace(variables={"bed_center_x": 150, "bed_center_y": 150})
        printer = Printer(objects={"gcode_macro _vo_printer": profile})
        printer.run("CREATE_VIBRATIONS_PROFILE", MIN_SPEED=270, MAX_SPEED=300, SPEED_INCREMENT=30)
        strokes = self.strokes(printer, (270., 300.))
        for _, _, _, pos in strokes:
            self.assertTrue(10. - 1e-9 <= pos[0] <= 290. + 1e-9 and 10. - 1e-9 <= pos[1] <= 290. + 1e-9, pos)
        self.assertAlmostEqual(max(pos[0] for speed, _, _, pos in strokes if speed == 300.), 290.)
        half = {speed: math.dist(pos[:2], (195., 195.)) for speed, _, _, pos in strokes}
        self.assertAlmostEqual(half[270.], (270. * .8 + 270. ** 2 / 3000.) / 2.)
        self.assertLess(half[300.], (300. * .8 + 300. ** 2 / 3000.) / 2.)

    def test_the_highest_speed_asked_for_is_measured(self) -> None:
        printer = Printer()
        printer.run("CREATE_VIBRATIONS_PROFILE", MIN_SPEED=20, MAX_SPEED=32, SPEED_INCREMENT=5)
        header, measurements, _ = parse_capture(printer.captures[0])
        self.assertEqual(header["params"]["speeds"], [20., 25., 30., 32.])
        self.assertIn("vib_an45_00sp32_00", measurements)

    def test_axes_map_records_rest_before_and_after_each_move(self) -> None:
        printer = Printer()
        printer.run("AXES_MAP_CALIBRATION")
        rests = [(line, record) for line, record, _ in capture_records(printer.captures[0]) if "rest" in record]
        self.assertEqual([record["m"] for _, record in rests], ["axesmap_X", "axesmap_Y", "axesmap_Z"])
        # The move along each axis: the ones after the travel to the start.
        spans = printer.toolhead.spans[1:4]
        for (line, record), (start, end) in zip(rests, spans):
            self.assertEqual(line, json.dumps(record, separators=(",", ":")).encode())
            self.assertEqual(list(record), ["m", "rest"])
            (t0, t1), (t2, t3) = record["rest"]
            for got, want in ((t0, start - .5), (t1, start), (t2, end), (t3, end + .5)):
                self.assertAlmostEqual(got, want, delta=1e-9)


MOVE_FIELDS = ["print_time", "move_t", "start_v", "accel", "x_r", "y_r", "z_r"]


def move_records(raw: bytes):
    """A capture's moves records: [(name, [(print_time, move_t, start_v, accel, x_r, y_r, z_r)])]."""
    offset = 0
    found = []
    while offset < len(raw):
        end = raw.index(b"\n", offset)
        record = json.loads(raw[offset:end])
        offset = end + 1
        size = record.get("n", 0) * 32 + record.get("moves", 0) * 56
        if "moves" in record:
            assert record["fields"] == MOVE_FIELDS, record
            values = struct.unpack("<%dd" % (record["moves"] * 7), raw[offset:offset + size])
            found.append((record["m"], [tuple(values[i:i + 7]) for i in range(0, len(values), 7)]))
        offset += size
    return found


class MovesRecordTest(unittest.TestCase):
    def capture(self, write):
        path = temp_path("vo-moves-") / "c.vost"
        capture = shaketune.accel_capture.Capture(str(path), "input_shaper", {"axis": "x"}, "vo-shaketune-capture", 1)
        capture.samples("X", array.array("d", [1., 2., 3., 4.]))
        write(capture)
        capture.finish()
        return path.read_bytes()

    def test_moves_round_trip(self) -> None:
        rows = [(10., .005, 0., 3000., 1., 0., 0.), (10.005, .005, 15., -3000., 1., 0., 0.)]
        raw = self.capture(lambda c: c.moves("X", [v for row in rows for v in row]))
        self.assertEqual(move_records(raw), [("X", rows)])
        line = (b'{"m":"X","moves":2,"bytes":112,'
                b'"fields":["print_time","move_t","start_v","accel","x_r","y_r","z_r"]}\n')
        self.assertIn(line + struct.pack("<14d", *rows[0], *rows[1]), raw)

    def test_a_capture_without_moves_is_unchanged(self) -> None:
        # Past the header, whose creation time can differ.
        plain = self.capture(lambda c: None).split(b"\n", 1)[1]
        self.assertEqual(self.capture(lambda c: c.moves("X", [])).split(b"\n", 1)[1], plain)


def ideal_rows(seq, start, axis=0):
    """A test sequence as an ideal planner queues it on the trapq: one row per segment, split where the velocity
    changes sign, as the resonance test executor splits the move. Speeds are positive and the direction is in axes_r,
    as trapq_append stores them."""
    rows = []
    v = last_t = 0.
    for next_t, accel, _ in seq:
        pieces = []
        v_end = v + accel * (next_t - last_t)
        if v * v_end < 0:
            t_zero = last_t - v / accel
            pieces = [(last_t, t_zero, v), (t_zero, next_t, 0.)]
        else:
            pieces = [(last_t, next_t, v)]
        for t0, t1, v0 in pieces:
            moving = v0 if v0 else accel
            sign = 1. if moving > 0 else -1.
            axes_r = [0., 0., 0.]
            axes_r[axis] = sign
            rows.append((start + t0, t1 - t0, abs(v0), accel * sign, 0., 0., 0., *axes_r))
        v, last_t = v_end, next_t
    return rows


class MoveReadTest(unittest.TestCase):
    def use_chelper(self, module):
        sys.modules["chelper"] = module
        self.addCleanup(sys.modules.pop, "chelper", None)

    @staticmethod
    def recorded(printer, index=0):
        """The names the moves records of a capture were for, and their rows."""
        records = move_records(printer.captures[index])
        return {name for name, _ in records}, [row for _, block in records for row in block]

    def stream(self, printer, translation=True):
        if translation:
            printer.chip.ffreader = types.SimpleNamespace(clock_sync=types.SimpleNamespace(
                get_time_translation=lambda: (12.5, 4000, 1. / 1600.)))
        path = temp_path("vo-moves-") / "c.vost"
        capture = shaketune.accel_capture.Capture(str(path), "input_shaper", {}, "vo-shaketune-capture", 1)
        stream = shaketune.Stream(printer, printer.chip, capture, record_moves=True)
        stream.start()
        stream.begin("X")
        return stream, capture, path

    @staticmethod
    def pulled(rows):
        return [row[:4] + row[7:] for row in rows]

    def test_both_delivery_paths_record_the_tests_moves(self) -> None:
        for bulk in (True, False):
            with self.subTest(bulk=bulk):
                self.use_chelper(fake_chelper())
                printer = Printer(bulk=bulk, options={"record_moves": True})
                printer.run("AXES_SHAPER_CALIBRATION", AXIS="X", FREQ_START=5, FREQ_END=12)
                names, rows = self.recorded(printer)
                self.assertEqual(names, {"X"})
                # Every move from the start of the test on, oldest first, each once.
                travel_end = printer.toolhead.spans[0][1]
                self.assertGreaterEqual(rows[0][0], travel_end)
                want = [row for row in self.pulled(printer.toolhead.trapq.rows) if row[0] >= rows[0][0]]
                self.assertEqual(rows, want)
                self.assertGreater(len(rows), 100)
                self.assertTrue(all(b[0] > a[0] for a, b in zip(rows, rows[1:])))

    def test_a_batch_of_2500_moves_is_read_whole_and_once(self) -> None:
        self.use_chelper(fake_chelper())
        printer = Printer()
        head = printer.toolhead
        stream, capture, path = self.stream(printer)
        rows = [(10. + i * .001, .001, 1., 1000., 0., 0., 0., 1., 0., 0.) for i in range(2800)]
        head.trapq.rows.extend(rows[:2500])
        head.print_time = 12.5
        printer.chip.deliver(head.print_time)
        # Each call fills at most 1024 rows, so a full one is read on from its oldest row's time.
        self.assertEqual([end for _, end in head.trapq.calls], [math.inf, rows[1476][0], rows[452][0]])
        head.trapq.rows.extend(rows[2500:])
        head.print_time = 12.8
        printer.chip.deliver(head.print_time)
        self.assertEqual(head.trapq.calls[-1], (12.5, math.inf))
        stream.finish(GCmd())
        capture.finish()
        recorded = [r for _, block in move_records(path.read_bytes()) for r in block]
        self.assertEqual(recorded, self.pulled(rows))
        timebase = [r for _, r, _ in capture_records(path.read_bytes()) if "timebase" in r]
        self.assertTrue(timebase)
        self.assertEqual(timebase[0], {"m": "X", "timebase": [12.5, 4000, 1. / 1600.]})

    def test_moves_finalized_after_the_last_sample_are_recorded(self) -> None:
        self.use_chelper(fake_chelper())
        printer = Printer(options={"record_moves": True})
        head = printer.toolhead
        head.finalize_late = True
        wait_moves = head.wait_moves

        def last_batch_then_plan():
            # The accelerometer's last batch comes before the last moves are planned.
            wait_moves()
            printer.chip.next_time = None

        head.wait_moves = last_batch_then_plan
        printer.run("AXES_SHAPER_CALIBRATION", AXIS="X", FREQ_START=5, FREQ_END=12)
        _, rows = self.recorded(printer)
        self.assertEqual(rows[-1], self.pulled(printer.toolhead.trapq.rows)[-1])

    def test_a_real_sweep_reads_back_as_its_sequence(self) -> None:
        # Klipper's test from 10 to 200 Hz at 150 mm/s^2 per Hz and 1 Hz/s, with the sweep on top, as an ideal
        # planner queues it, read in the accelerometer's 0.5 s batches.
        self.use_chelper(fake_chelper())
        printer = Printer()
        head = printer.toolhead
        seq = shaketune.sweeping_test(shaketune.pulse_test(10., 200., 150., 1.), 400., 1.2)
        stream, capture, path = self.stream(printer)
        start = head.print_time
        rows = ideal_rows(seq, start)
        index = 0
        while index < len(rows):
            head.print_time += .5
            while index < len(rows) and rows[index][0] + rows[index][1] <= head.print_time:
                head.trapq.rows.append(rows[index])
                index += 1
            printer.chip.deliver(head.print_time)
        stream.finish(GCmd())
        capture.finish()
        recorded = [r for _, block in move_records(path.read_bytes()) for r in block]
        self.assertEqual(recorded, self.pulled(rows))
        # Acceleration along X: the sequence's, segment by segment.
        accel = [r[3] * r[4] for r in recorded]
        seq_accel = [a for _, a, _ in seq]
        self.assertEqual(sorted(set(accel)), sorted(set(seq_accel)))
        duration = seq[-1][0]
        self.assertAlmostEqual(duration, 190., delta=.1)
        # 487 rows a second, 5.2 MB of moves.
        self.assertAlmostEqual(len(recorded) / duration, 487.2, delta=.1)
        self.assertEqual(len(recorded), 92575)

    def test_no_moves_record_without_the_switch_or_the_symbol(self) -> None:
        captures = []
        # Off by default, and off without the symbol.
        for chelper, options in ((None, {"record_moves": False}), (fake_chelper(), {}),
                                 (fake_chelper(missing=True), {"record_moves": True})):
            if chelper is not None:
                self.use_chelper(chelper)
            printer = Printer(options=options)
            missing = options == {"record_moves": True}
            with self.assertLogs(level="INFO") if missing else contextlib.nullcontext() as logs:
                printer.run("AXES_SHAPER_CALIBRATION", AXIS="X", FREQ_START=5, FREQ_END=12)
            if missing:
                self.assertTrue(any("trapq_extract_old" in line for line in logs.output))
            captures.append(printer.captures[0].split(b"\n", 1)[1])
            sys.modules.pop("chelper", None)
        self.assertEqual(self.recorded_none(captures), True)
        self.assertEqual(captures[0], captures[1])
        self.assertEqual(captures[0], captures[2])

    @staticmethod
    def recorded_none(captures):
        return all(b'"moves"' not in raw and b'"timebase"' not in raw for raw in captures)

    def test_a_failed_read_leaves_the_measurement_without_moves(self) -> None:
        chelper = fake_chelper()
        ffi, _ = chelper.get_ffi()

        def refuse(*args):
            raise TypeError("initializer for ctype 'struct trapq *' must be a cdata pointer")

        self.use_chelper(types.SimpleNamespace(get_ffi=lambda: (ffi, types.SimpleNamespace(trapq_extract_old=refuse))))
        printer = Printer(options={"record_moves": True})
        with self.assertLogs(level="ERROR"):
            printer.run("AXES_SHAPER_CALIBRATION", AXIS="X", FREQ_START=5, FREQ_END=12)
        header, measurements, ended = parse_capture(printer.captures[0])
        self.assertTrue(ended and measurements["X"])
        self.assertEqual(move_records(printer.captures[0]), [])

    def test_a_failed_clock_translation_leaves_the_measurement_without_moves(self) -> None:
        self.use_chelper(fake_chelper())
        printer = Printer()
        stream, capture, path = self.stream(printer)

        def unprimed():
            raise ZeroDivisionError("float division by zero")

        stream.translation = unprimed
        printer.toolhead.trapq.rows.append((10., .1, 0., 1000., 0., 0., 0., 1., 0., 0.))
        printer.toolhead.print_time = 10.5
        with self.assertLogs(level="ERROR"):
            printer.chip.deliver(10.5)
        self.assertIsNone(stream.moves)
        stream.finish(GCmd())
        capture.finish()
        self.assertTrue(parse_capture(path.read_bytes())[2])

    def test_no_timebase_record_without_the_chips_clock_translation(self) -> None:
        self.use_chelper(fake_chelper())
        printer = Printer()
        with self.assertLogs(level="INFO") as logs:
            stream, capture, path = self.stream(printer, translation=False)
        self.assertTrue(any("timebase" in line for line in logs.output))
        printer.toolhead.trapq.rows.append((10., .1, 0., 1000., 0., 0., 0., 1., 0., 0.))
        printer.toolhead.print_time = 10.5
        printer.chip.deliver(10.5)
        stream.finish(GCmd())
        capture.finish()
        raw = path.read_bytes()
        self.assertEqual(len(move_records(raw)[0][1]), 1)
        self.assertNotIn(b'"timebase"', raw)


@unittest.skipUnless(sys.platform.startswith("linux"), "Klipper's C helper builds on Linux")
class TrapqExtractTest(unittest.TestCase):
    """MoveReader against Klipper's own trapq.c (klipper/klippy/chelper, built in a temporary copy)."""

    @classmethod
    def setUpClass(cls):
        import shutil
        root = temp_path("vo-chelper-")
        shutil.copytree(REPO_ROOT / "klipper/klippy/chelper", root / "chelper",
                        ignore=shutil.ignore_patterns("c_helper.so", "__pycache__"))
        cls.chelper = load_source("vo_test_chelper", root / "chelper/__init__.py")
        cls.ffi, cls.lib = cls.chelper.get_ffi()

    def trapq(self, count, finalize_until=None):
        """count moves of 1 ms from print time 10, each a speed-up at 1000 mm/s^2 along X; the moves that end by
        finalize_until moved to the history."""
        tq = self.ffi.gc(self.lib.trapq_alloc(), self.lib.trapq_free)
        for i in range(count):
            self.lib.trapq_append(tq, 10. + i * .001, .001, 0., 0., 0., 0., 0., 1., 0., 0., 1., 1., 1000.)
        if finalize_until is not None:
            self.lib.trapq_finalize_moves(tq, finalize_until, 0.)
        return tq

    def extract(self, tq, start, end, max_rows=4096):
        buf = self.ffi.new("struct pull_move[%d]" % max_rows)
        count = self.lib.trapq_extract_old(tq, buf, max_rows, start, end)
        return [buf[i].print_time for i in range(count)]

    def test_newest_first_and_the_boundary_rule(self) -> None:
        for finalize_until in (None, 11., 100.):
            with self.subTest(finalize_until=finalize_until):
                tq = self.trapq(2500, finalize_until)
                times = self.extract(tq, 0., math.inf)
                self.assertEqual(len(times), 2500)
                self.assertTrue(all(a > b for a, b in zip(times, times[1:])))
                # A move that ended at start_time is not read; one from end_time on is skipped.
                times = self.extract(tq, 10.010, 10.020)
                self.assertAlmostEqual(times[0], 10.019)
                self.assertAlmostEqual(times[-1], 10.010)

    def test_the_reader_reads_past_a_full_buffer(self) -> None:
        accel_capture = shaketune.accel_capture
        for count in (accel_capture.PULL_ROWS, 2500):
            with self.subTest(count=count):
                tq = self.trapq(count, 11.)
                head = types.SimpleNamespace(get_trapq=lambda: tq)
                reader = accel_capture.MoveReader(head, self.ffi, self.lib)
                reader.high_water = 10.
                rows = reader.read()
                times = rows[0::7]
                self.assertEqual(len(times), count)
                self.assertTrue(all(b > a for a, b in zip(times, times[1:])))
                self.assertEqual(list(rows[1:7]), [.001, 1., 1000., 1., 0., 0.])
                # Nothing new: nothing read again.
                self.assertEqual(len(reader.read()), 0)


class UpstreamShakeTuneTest(unittest.TestCase):
    def test_upstream_shaketune_keeps_its_commands(self) -> None:
        upstream = types.SimpleNamespace()
        printer = Printer(objects={"shaketune": upstream})
        self.assertEqual(list(printer.commands), ["VO_SHAKETUNE_APPLY", "VO_SHAKETUNE_HOLD"])


if __name__ == "__main__":
    unittest.main()
