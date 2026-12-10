# Shake&Tune's measurements for Valve Oil.
#
# The tools, their parameters, the vibration test generators, the axis
# directions and the motor and TMC register survey are adapted from
# Shake&Tune (Frix-x/klippain-shaketune), Copyright (C) 2024 Felix
# Boisselier, itself adapted from Klipper's resonance_tester.py, Copyright
# (C) 2020-2024 Dmitry Butyugin. Both are distributed under the terms of the
# GNU GPLv3 license, as this file is.
#
# AXES_SHAPER_CALIBRATION, COMPARE_BELTS_RESPONSES, CREATE_VIBRATIONS_PROFILE,
# AXES_MAP_CALIBRATION and EXCITATE_AXIS_AT_FREQ take upstream's parameters
# and move the toolhead as upstream does, with these differences:
#
# - Samples are written to a capture file batch by batch as the accelerometer
#   delivers them, and Klipper holds none of them afterwards. Upstream keeps
#   every sample as a Python object until a test ends, and the garbage
#   collector's pauses then stop Klipper's host ("Timer too close" on belt B,
#   upstream issues 238 and 285). The recorder is vo_accel_capture, shared
#   with vo_phase_correction.
# - The analysis is Valve Oil's program (vo-services shaketune analyze), run
#   as its own low-priority process. Klipper waits for it with reactor pauses
#   and loads no numpy or matplotlib (upstream issue 291).
# - Resonance moves go through the running Klipper's own test code, which
#   never sets the toolhead's acceleration to zero (upstream issue 271).
#   On Valve Oil's Klipper that is the resonance tester's executor. On QIDI's
#   it is vo_resonance_sweep's run_sweep, used only when vo_resonance_sweep
#   recognized QIDI's code.
# - Acceleration, minimum cruise ratio, square corner velocity and input
#   shaping are restored however a test ends.
# - Requirements are checked before the toolhead moves: homed axes, the
#   resonance tester, the accelerometer and the kinematics.
# - The vibrations profile records each stroke's constant-speed window, and
#   from 100 mm/s lengthens strokes to one analysis window of constant speed
#   where the bed allows. The axes map records the rest before and after
#   each move. Both are capture records the analysis reads.
#
# Valve Oil adds a live view (vo_shaketune/live): while vo-status holds a
# lease, each accelerometer batch goes as one datagram to vo-status's socket,
# tagged with the running measurement and the test's frequency, and is
# dropped when the socket can't take it. It never runs during a print.
# VO_SHAKETUNE_HOLD holds one frequency that vo_shaketune/hold can change
# while it runs. The live view, the hold and the vibrations corrections take
# their ideas from WobbleScope (mjonuschat/wobblescope), GPL-3.0-or-later.
#
# Results are JSON files in the config folder's vo_shaketune/<tool> folder,
# which Valve Oil UI reads. See docs/tools.md.

import array
import bisect
import importlib.util
import json
import logging
import math
import os
import socket
import struct
import subprocess
import sys
import time


def _shared(name):
    """Valve Oil's shared module installed beside this one as vo_<name>.py:
    extras.vo_<name> in Klipper, else the source file next to this one (the
    tests load this file on its own)."""
    if __package__:
        return importlib.import_module("%s.vo_%s" % (__package__, name))
    key = "vo_" + name
    if key not in sys.modules:
        folder = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(folder, key + ".py")
        if not os.path.exists(path):
            path = os.path.join(folder, name + ".py")
        spec = importlib.util.spec_from_file_location(key, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        sys.modules[key] = module
    return sys.modules[key]


accel_capture = _shared("accel_capture")
Stream = accel_capture.Stream
_remove = accel_capture.remove

ANALYZER = "/usr/local/lib/valve-oil/vo-services"
RESULTS_FOLDER = "vo_shaketune"
CAPTURE_FORMAT = "vo-shaketune-capture"
CAPTURE_VERSION = 1
POLL_SECONDS = .2
# vo_resonance_sweep's switch and defaults, which Shake&Tune's sweeping test
# follows too.
SWEEP_VARIABLE = "vo_resonance_sweep"
SWEEPING_ACCEL = 400.
SWEEPING_PERIOD = 1.2
FALSE_WORDS = ("0", "false", "no", "off", "disable", "disabled", "")
ACCEL_PARAMS = ("ACCEL_PER_HZ", "SWEEPING_ACCEL", "FREQ_END")
# Upstream's AXIS_CONFIG: the direction and the measurement name of each test.
AXES = {
    "x": ((1., 0., 0.), "X"),
    "y": ((0., 1., 0.), "Y"),
    "a": ((1., -1., 0.), "A"),
    "b": ((1., 1., 0.), "B"),
    "corexz_x": ((1., 0., 1.), "CoreXZ_X"),
    "corexz_z": ((-1., 0., 1.), "CoreXZ_Z"),
}
COREXY = ("corexy", "limited_corexy")
COREXZ = ("corexz", "limited_corexz")
CARTESIAN = ("cartesian", "limited_cartesian")
SEGMENT_LENGTH = 30.
TRINAMIC_DRIVERS = ("tmc2130", "tmc2208", "tmc2209", "tmc2240", "tmc2660",
                    "tmc5160")
RELEVANT_TMC_REGISTERS = ("CHOPCONF", "PWMCONF", "COOLCONF", "TPWMTHRS",
                          "TCOOLTHRS")
SHAPERS = ("zv", "mzv", "zvd", "ei", "2hump_ei", "3hump_ei")
# Each shaper's lowest frequency and highest damping ratio VO_SHAKETUNE_APPLY
# takes, as the UI's tuner limits them.
SHAPER_LIMITS = {"zv": (21., .99), "mzv": (23., .99), "zvd": (29., .99),
                 "ei": (29., .4), "2hump_ei": (39., .3),
                 "3hump_ei": (48., .2)}
PRINTING_STATES = ("printing", "paused")
# The live view: vo-status's datagram socket in Klipper's comms folder, the
# longest lease it may take, and how often a chip without the bulk helper is
# drained.
LIVE_SOCKET = "vo_accel.sock"
LIVE_LEASE = 5.
LIVE_POLL = .1
LIVE_MAGIC = b"VOA1"
LIVE_SNDBUF = 1 << 18
LIVE_HEADER = struct.Struct("<4sIdIIH")
LIVE_COUNT = struct.Struct("<I")
LIVE_SAMPLE = struct.Struct("<dfff")
U32 = 0xffffffff
# Phases a live stream has passed are dropped after this many seconds, and
# no more than this many are kept.
TIMELINE_KEEP = 2.
TIMELINE_MAX = 4096
# VO_SHAKETUNE_HOLD: the lowest frequency, the longest hold, how long a
# leased hold runs without renewal, and how far ahead of the MCU it queues
# moves, refilled this much at a time.
HOLD_MIN_FREQ = 5.
HOLD_MAX_SECONDS = 120.
HOLD_LEASE_SECONDS = 3.
HOLD_AHEAD = .5
HOLD_REFILL = .1
HOLD_MIN_WAIT = .005
# The vibrations profile: from this speed a stroke lengthens to hold its
# speed for one analysis window (1024 samples at 1600 Hz, 0.64 s, with a
# margin), plus a guard each side for input shaping's smoothing, within the
# bed less a margin.
LONG_STROKE_SPEED = 100.
CRUISE_SECONDS = .7
CRUISE_GUARD = .05
BED_MARGIN = 10.
DESCRIPTIONS = {
    "EXCITATE_AXIS_AT_FREQ": (
        "Hold one excitation frequency for a while to find what vibrates"),
    "AXES_MAP_CALIBRATION": (
        "Move along X, Y and Z to find the accelerometer's axes_map"),
    "COMPARE_BELTS_RESPONSES": (
        "Measure and compare the frequency responses of a CoreXY's belts"),
    "AXES_SHAPER_CALIBRATION": (
        "Measure X and Y and recommend input shapers"),
    "CREATE_VIBRATIONS_PROFILE": (
        "Measure vibrations by speed and angle to find the speeds to avoid"),
}


# ------------------------------------------------------------ test sequences
def pulse_test(freq_start, freq_end, accel_per_hz, hz_per_sec):
    """Klipper's vibration test: half-periods of alternating acceleration
    from freq_start to freq_end."""
    freq = freq_start
    result = []
    sign = 1.
    t = 0.
    while freq <= freq_end + 0.000001:
        t_seg = .25 / freq
        accel = accel_per_hz * freq
        t += t_seg
        result.append((t, sign * accel, freq))
        t += t_seg
        result.append((t, -sign * accel, freq))
        freq += 2. * t_seg * hz_per_sec
        sign = -sign
    return result


def sweeping_test(test_seq, sweeping_accel, sweeping_period):
    """Klipper's slow back-and-forth sweep on top of a vibration test."""
    if not sweeping_period:
        return test_seq
    accel_fraction = math.sqrt(2.) * .125
    t_rem = sweeping_period * accel_fraction
    result = []
    last_t = 0.
    sig = 1.
    accel_fraction += .25
    for next_t, accel, freq in test_seq:
        t_seg = next_t - last_t
        while t_rem <= t_seg:
            last_t += t_rem
            result.append((last_t, accel + sweeping_accel * sig, freq))
            t_seg -= t_rem
            t_rem = sweeping_period * accel_fraction
            accel_fraction = .5
            sig = -sig
        t_rem -= t_seg
        result.append((next_t, accel + sweeping_accel * sig, freq))
        last_t = next_t
    return result


def static_test(freq, accel_per_hz, duration):
    """Upstream's fixed-frequency test: pulses at freq for duration s."""
    t_seg = .25 / freq
    accel = accel_per_hz * freq
    sign = 1.
    t = 0.
    result = []
    while t < duration:
        t += t_seg
        if t > duration:
            break
        result.append((t, sign * accel, freq))
        t += t_seg
        if t > duration:
            break
        result.append((t, -sign * accel, freq))
        sign = -sign
    return result


class TestAxis:
    """A test direction, as Klipper's resonance_tester.TestAxis: unit length
    whatever the direction, so a diagonal belt test moves as far as an axis
    test. QIDI's run_sweep takes X and Y points only."""
    def __init__(self, vib_dir, dims=3):
        s = math.sqrt(sum(d * d for d in vib_dir))
        self._dir = tuple(d / s for d in vib_dir)
        self.dims = dims
    def get_dir(self):
        return self._dir
    def get_name(self):
        return "axis=%.3f,%.3f,%.3f" % self._dir
    def matches(self, chip_axis):
        return ((self._dir[0] and 'x' in chip_axis)
                or (self._dir[1] and 'y' in chip_axis)
                or (self._dir[2] and 'z' in chip_axis))
    def get_point(self, length):
        return tuple(d * length for d in self._dir[:self.dims])


def _queue_time(toolhead):
    """A one-item list that gets the print time at which the moves queued so
    far end, once the toolhead plans them."""
    box = [None]
    register = getattr(toolhead, 'register_lookahead_callback', None)
    if register is not None:
        register(lambda print_time: box.__setitem__(0, print_time))
    return box


# --------------------------------------------------------------- live view
class Phase:
    """A stretch of print time the live stream tags with a measurement's name
    and a frequency: a fixed one, or the test sequence's from its start."""
    __slots__ = ("name", "start", "end", "freq", "seq", "offset", "times")

    def __init__(self, name, start, freq=None, seq=None, offset=0.):
        self.name = name
        self.start = start
        self.end = None
        self.freq = freq
        self.seq = seq
        self.offset = offset
        self.times = None

    def freq_at(self, t):
        if self.freq is not None:
            return self.freq
        if not self.seq:
            return float("nan")
        if self.times is None:
            self.times = array.array("d", (entry[0] for entry in self.seq))
        tau = t - self.start - self.offset
        if tau < 0. or tau > self.times[-1]:
            return float("nan")
        return float(self.seq[bisect.bisect_left(self.times, tau)][2])


def _u32(value):
    try:
        value = int(value)
    except (TypeError, ValueError, OverflowError):
        return 0
    return min(max(value, 0), U32)


def live_datagram(sequence, freq, errors, overflows, phase, data):
    """One batch as vo-status reads it, little-endian: magic, sequence, the
    excitation frequency (NaN when none), read errors, overflows, the phase
    name, then each sample's print time and x, y and z."""
    name = phase.encode("utf-8")[:0xffff]
    offset = LIVE_HEADER.size + len(name)
    buf = bytearray(offset + LIVE_COUNT.size + LIVE_SAMPLE.size * len(data))
    LIVE_HEADER.pack_into(buf, 0, LIVE_MAGIC, sequence & U32, freq,
                          _u32(errors), _u32(overflows), len(name))
    buf[LIVE_HEADER.size:offset] = name
    LIVE_COUNT.pack_into(buf, offset, len(data))
    offset += LIVE_COUNT.size
    pack, size = LIVE_SAMPLE.pack_into, LIVE_SAMPLE.size
    for sample in data:
        pack(buf, offset, sample[0], sample[1], sample[2], sample[3])
        offset += size
    return buf


class LiveStream:
    """The live view's own client on an accelerometer. Each batch goes to
    vo-status's socket as one datagram, without waiting, and is dropped when
    the socket can't take it; nothing is kept. The client unregisters on the
    first batch after the lease runs out, the stream is ended, or a print
    starts."""
    def __init__(self, module, chip, path):
        self.module = module
        self.reactor = module.reactor
        self.chip = chip
        self.path = path
        self.lease_until = 0.
        self.stopped = False
        self.sequence = 0
        self.dropped = 0
        self.helper = self.timer = None
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.sock.setblocking(False)
        try:
            # Room for a batch of half a second, the bulk helper's interval.
            self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF,
                                 LIVE_SNDBUF)
        except OSError:
            pass
    def start(self):
        bulk = getattr(self.chip, 'batch_bulk', None)
        if bulk is not None and hasattr(bulk, 'add_client'):
            bulk.add_client(self._client)
        else:
            self.helper = self.chip.start_internal_client()
            self.timer = self.reactor.register_timer(
                self._drain, self.reactor.monotonic() + LIVE_POLL)
    def renew(self, seconds, now):
        self.lease_until = now + seconds
    def active(self, now):
        return not self.stopped and now <= self.lease_until
    def _wanted(self):
        now = self.reactor.monotonic()
        return self.active(now) and not self.module._printing(now)
    def _client(self, msg):
        if not self._wanted():
            self.stop()
            return False
        self._send(msg)
        return True
    def _drain(self, eventtime):
        msgs, self.helper.msgs = self.helper.msgs, []
        for msg in msgs:
            if not self._wanted():
                break
            self._send(msg)
        if not self._wanted():
            self.stop()
            return self.reactor.NEVER
        return eventtime + LIVE_POLL
    def _send(self, msg):
        data = msg.get('data') if isinstance(msg, dict) else None
        if not data:
            return
        sequence = self.sequence
        self.sequence = (sequence + 1) & U32
        try:
            phase, freq = self.module._tag(data[-1][0])
            self.sock.sendto(live_datagram(
                sequence, freq, msg.get('errors', 0), msg.get('overflows', 0),
                phase, data), self.path)
        except Exception:
            # A full or missing socket, or anything else: drop the batch.
            self.dropped += 1
    def stop(self):
        if self.stopped:
            return
        self.stopped = True
        try:
            self.sock.close()
        except OSError:
            pass
        if self.helper is not None:
            self.helper.is_finished = True
            self.helper.msgs = []
            if self.timer is not None:
                self.reactor.unregister_timer(self.timer)
                self.timer = None


class Hold:
    """A running VO_SHAKETUNE_HOLD: the target vo_shaketune/hold last set,
    and when it was last renewed."""
    def __init__(self, axis, freq, top, lease, duration, now):
        self.axis = axis
        self.freq = freq
        self.top = top
        self.lease = lease
        self.duration = duration
        self.renewed = now
        self.stopping = False
        self.stop_at = None


def _sweep_enabled(printer):
    variables = printer.lookup_object('save_variables', None)
    if variables is None:
        return True
    try:
        values = variables.get_status(0.).get('variables')
    except Exception:
        values = None
    if not isinstance(values, dict):
        values = getattr(variables, 'allVariables', {}) or {}
    if SWEEP_VARIABLE not in values:
        return True
    value = values[SWEEP_VARIABLE]
    if isinstance(value, str):
        return value.strip().lower() not in FALSE_WORDS
    return bool(value)


def _motors(printer, names):
    """Upstream's motor survey: the Klipper config and the relevant TMC
    registers of each motor with a TMC section. Motors without one, such as
    the Max 4's closed-loop X and Y, aren't listed."""
    configfile = printer.lookup_object('configfile')
    raw = getattr(configfile, 'status_raw_config', None) or {}
    motors = []
    for name in names:
        for driver in TRINAMIC_DRIVERS:
            tmc = printer.lookup_object("%s %s" % (driver, name), None)
            if tmc is None:
                continue
            motor = {"name": name, "config": {"tmc": driver},
                     "registers": {}}
            try:
                _motor_config(printer, motor, tmc, raw)
                _motor_registers(motor, tmc)
            except Exception:
                logging.exception("vo_shaketune: reading %s's TMC failed",
                                  name)
            motors.append(motor)
            break
    return motors


def _motor_config(printer, motor, tmc, raw):
    helper = tmc.get_status.__self__
    run_current, hold_current = helper.current_helper.get_current()[:2]
    motor["config"]["run_current"] = run_current
    motor["config"]["hold_current"] = hold_current
    section = raw.get(motor["name"], {})
    for key in ("microsteps", "full_steps_per_rotation"):
        if key in section:
            motor["config"][key] = int(section[key])
    if "rotation_distance" in section:
        motor["config"]["rotation_distance"] = float(
            section["rotation_distance"])
    autotune = printer.lookup_object("autotune_tmc %s" % motor["name"], None)
    motor["config"]["autotune_enabled"] = autotune is not None
    if autotune is not None:
        for key in ("motor", "voltage", "pwm_freq_target"):
            motor["config"][key] = getattr(autotune, key, None)


def _motor_registers(motor, tmc):
    helper = tmc.get_status.__self__
    for register in RELEVANT_TMC_REGISTERS:
        value = helper.fields.registers.get(register)
        name = register
        if register in helper.read_registers:
            value = helper.mcu_tmc.get_register(register)
            if helper.read_translate is not None:
                name, value = helper.read_translate(register, value)
        elif value is None:
            continue
        reg_fields = helper.fields.all_fields.get(name, {})
        fields = {}
        for _, field in sorted((mask, f) for f, mask in reg_fields.items()):
            fields[field] = helper.fields.get_field(field, value, name)
        _set_register(motor["registers"], register, fields)


def _set_register(registers, register, fields):
    """Upstream's Motor.set_register: zero fields dropped, CHOPCONF's intpol
    kept and mres dropped, PWMCONF's pwm_ prefix dropped, thresholds merged
    into THRS."""
    fields = {k: v for k, v in fields.items() if v != 0}
    if register == 'CHOPCONF':
        fields.setdefault('intpol', '0')
        fields.pop('mres', None)
    if register == 'PWMCONF':
        fields = {(k[4:] if k.startswith('pwm_') else k): v
                  for k, v in fields.items()}
    if register in ('TPWMTHRS', 'TCOOLTHRS'):
        merged = dict(registers.get('THRS', {}))
        merged.update(fields)
        registers['THRS'] = merged
    else:
        registers[register] = fields


# --------------------------------------------------------------- the module
class ShakeTune:
    def __init__(self, config):
        self.printer = printer = config.get_printer()
        self.reactor = printer.get_reactor()
        self.gcode = printer.lookup_object('gcode')
        self.settings = {
            'number_of_results_to_keep': config.getint(
                'number_of_results_to_keep', 10, minval=0),
            'keep_raw_data': config.getboolean('keep_raw_data', False),
            'max_freq': config.getfloat('max_freq', 200., minval=100.),
            'timeout': config.getfloat('timeout', 600., above=0.),
            # The input shaper test records the moves Klipper planned, for
            # the response's phase. Off until the installed vo-services
            # reads moves records.
            'record_moves': config.getboolean('record_moves', False),
        }
        # Upstream's; samples are never held, so it means nothing here.
        config.getint('measurements_chunk_size', 2, minval=2)
        self.analyzer = config.get('analyzer', ANALYZER)
        config_file = printer.get_start_args().get('config_file', '')
        self.config_dir = os.path.dirname(os.path.abspath(config_file))
        self.results_root = os.path.join(self.config_dir, RESULTS_FOLDER)
        self.popen = subprocess.Popen
        self.upstream = False
        start_args = printer.get_start_args()
        api_socket = start_args.get('apiserver')
        comms = (os.path.dirname(api_socket) if api_socket else os.path.join(
            os.path.dirname(self.config_dir), "comms"))
        self.live_path = os.path.join(comms, LIVE_SOCKET)
        self.live = None
        self.hold = None
        # Stretches of print time the live stream tags: each measurement of
        # the running tool, or each frequency a hold has held.
        self.timeline = []
        # stage: "moving" or "analyzing" while a tool runs. phase: the
        # measurement running, step and steps: its place in a stepped tool.
        self.status = {"active": False, "tool": None, "stage": None,
                       "phase": "", "step": 0, "steps": 0,
                       "message": "", "last_result": None,
                       "last_error": None}
        printer.register_event_handler("klippy:connect", self._connect)
        self.gcode.register_command(
            "VO_SHAKETUNE_APPLY", self.cmd_VO_SHAKETUNE_APPLY,
            desc="Use a recommended input shaper and offer it for saving")
        self.gcode.register_command(
            "VO_SHAKETUNE_HOLD", self.cmd_VO_SHAKETUNE_HOLD,
            desc="Shake the toolhead at one frequency, which Valve Oil UI can"
                 " change while it runs")
        webhooks = printer.lookup_object('webhooks')
        webhooks.register_endpoint("vo_shaketune/live", self._handle_live)
        webhooks.register_endpoint("vo_shaketune/hold", self._handle_hold)

    def get_status(self, eventtime):
        status = dict(self.status)
        status["live"] = self.live is not None and self.live.active(eventtime)
        hold = self.hold
        status["hold"] = None if hold is None else {
            "axis": hold.axis, "freq": hold.freq,
            "remaining": self._hold_remaining(hold, eventtime)}
        return status

    def _connect(self):
        # Upstream Shake&Tune, installed again by hand after Valve Oil's
        # install removed it, keeps its commands until the next install
        # removes it again.
        if self.printer.lookup_object('shaketune', None) is not None:
            self.upstream = True
            logging.info("vo_shaketune: upstream Shake&Tune is installed and"
                         " keeps its commands")
            return
        commands = (
            ("AXES_SHAPER_CALIBRATION", self.cmd_AXES_SHAPER_CALIBRATION),
            ("COMPARE_BELTS_RESPONSES", self.cmd_COMPARE_BELTS_RESPONSES),
            ("CREATE_VIBRATIONS_PROFILE", self.cmd_CREATE_VIBRATIONS_PROFILE),
            ("AXES_MAP_CALIBRATION", self.cmd_AXES_MAP_CALIBRATION),
            ("EXCITATE_AXIS_AT_FREQ", self.cmd_EXCITATE_AXIS_AT_FREQ),
        )
        handlers = getattr(self.gcode, 'ready_gcode_handlers', {})
        base = getattr(self.gcode, 'base_gcode_handlers', {})
        for name, handler in commands:
            if name in handlers or name in base:
                logging.info("vo_shaketune: %s is another module's command",
                             name)
                continue
            self.gcode.register_command(name, handler,
                                        desc=DESCRIPTIONS[name])

    # ------------------------------------------------------------ commands
    def cmd_AXES_SHAPER_CALIBRATION(self, gcmd):
        self._run(gcmd, "input_shaper", self._input_shaper)

    def cmd_COMPARE_BELTS_RESPONSES(self, gcmd):
        self._run(gcmd, "belts", self._belts)

    def cmd_CREATE_VIBRATIONS_PROFILE(self, gcmd):
        self._run(gcmd, "vibrations", self._vibrations)

    def cmd_AXES_MAP_CALIBRATION(self, gcmd):
        self._run(gcmd, "axes_map", self._axes_map)

    def cmd_EXCITATE_AXIS_AT_FREQ(self, gcmd):
        self._run(gcmd, "static_freq", self._static_freq)

    def cmd_VO_SHAKETUNE_APPLY(self, gcmd):
        axis = gcmd.get('AXIS').lower()
        if axis not in ('x', 'y'):
            raise gcmd.error("AXIS must be X or Y.")
        shaper = gcmd.get('SHAPER').lower()
        if shaper not in SHAPERS:
            raise gcmd.error("SHAPER must be one of %s." % ", ".join(SHAPERS))
        min_freq, max_damping = SHAPER_LIMITS[shaper]
        freq = gcmd.get_float('FREQ', minval=min_freq,
                              maxval=self.settings['max_freq'])
        damping = gcmd.get_float('DAMPING', None, minval=.01,
                                 maxval=max_damping)
        if self._printing(self.reactor.monotonic()):
            raise gcmd.error("The input shaper can't be set during a print.")
        if self.printer.lookup_object('input_shaper', None) is None:
            raise gcmd.error("There's no [input_shaper] section to set.")
        up = axis.upper()
        script = "SET_INPUT_SHAPER SHAPER_TYPE_%s=%s SHAPER_FREQ_%s=%.1f" % (
            up, shaper, up, freq)
        if damping is not None:
            script += " DAMPING_RATIO_%s=%.3f" % (up, damping)
        self.gcode.run_script_from_command(script)
        configfile = self.printer.lookup_object('configfile')
        configfile.set('input_shaper', 'shaper_type_' + axis, shaper)
        configfile.set('input_shaper', 'shaper_freq_' + axis, '%.1f' % freq)
        if damping is not None:
            configfile.set('input_shaper', 'damping_ratio_' + axis,
                           '%.3f' % damping)
        gcmd.respond_info(
            "Input shaper %s: %s at %.1f Hz%s. SAVE_CONFIG saves it to"
            " printer.cfg." % (up, shaper, freq,
                               "" if damping is None
                               else ", damping %.3f" % damping))

    # ------------------------------------------------------------ the hold
    def cmd_VO_SHAKETUNE_HOLD(self, gcmd):
        axis = (gcmd.get('AXIS', None) or "").strip().lower()
        if axis not in ('x', 'y'):
            raise gcmd.error("AXIS must be X or Y.")
        tester = self._tester(gcmd)
        defaults, points = self._test_defaults(tester)
        top = float(defaults['max_freq'])
        freq = gcmd.get_float('FREQUENCY', None, minval=HOLD_MIN_FREQ,
                              maxval=top)
        if freq is None:
            raise gcmd.error("FREQUENCY is needed.")
        duration = gcmd.get_float('DURATION', HOLD_MAX_SECONDS, above=0.,
                                  maxval=HOLD_MAX_SECONDS)
        lease = gcmd.get_int('LEASE', 0, minval=0, maxval=1)
        accel_per_hz = self._float_or_none(gcmd, 'ACCEL_PER_HZ', above=0.)
        travel = gcmd.get_float('TRAVEL_SPEED', 120., minval=20.)
        x_pos = gcmd.get_float('X_POS', None)
        y_pos = gcmd.get_float('Y_POS', None)
        z_height = gcmd.get_float('Z_HEIGHT', None, minval=1.)
        now = self.reactor.monotonic()
        if self.status["active"] or self.hold is not None:
            raise gcmd.error("Another Shake&Tune tool is running.")
        if self._printing(now):
            raise gcmd.error("A frequency can't be held during a print.")
        explicit = accel_per_hz is not None
        if accel_per_hz is None:
            accel_per_hz = defaults['accel_per_hz']
        # Fitted to the highest frequency the hold may be moved to.
        accel_per_hz = self._fit_accel_per_hz(gcmd, accel_per_hz, top, 0.,
                                              explicit)
        point = self._test_point(gcmd, points, z_height, x_pos, y_pos)
        self._require_homed(gcmd)
        hold = Hold(axis, freq, top, bool(lease), duration, now)
        limits = self._limits(True)
        try:
            self.hold = hold
            self.timeline = []
            self._hold_moves(gcmd, hold, point, travel, accel_per_hz, limits)
        finally:
            self.hold = None
            self._close_phases()
            limits.restore()
        gcmd.respond_info("Hold ended.")

    def _est_print_time(self, eventtime):
        return self.printer.lookup_object('mcu').estimated_print_time(
            eventtime)

    def _hold_remaining(self, hold, eventtime):
        if hold.stop_at is None:
            return hold.duration
        try:
            left = hold.stop_at - self._est_print_time(eventtime)
        except Exception:
            return hold.duration
        return min(hold.duration, max(0., float(math.ceil(left))))

    def _hold_moves(self, gcmd, hold, point, travel, accel_per_hz, limits):
        """Static-test pulses, one period at a time, at most HOLD_AHEAD s
        ahead of the MCU. Each half period is one move that speeds up and
        slows down to a stop at the same acceleration, so every move starts
        and ends at rest, and each period ends back at the test point."""
        toolhead = self.printer.lookup_object('toolhead')
        reactor = self.reactor
        toolhead.manual_move(point, travel)
        center = toolhead.get_position()
        end = toolhead.get_last_move_time()
        hold.stop_at = end + hold.duration
        current = phase = None
        gcmd.respond_info("Holding %s at %.1f Hz for up to %.0f s"
                          % (hold.axis.upper(), hold.freq, hold.duration))
        while True:
            now = reactor.monotonic()
            is_shutdown = getattr(self.printer, 'is_shutdown', None)
            if is_shutdown is not None and is_shutdown():
                raise gcmd.error("Klipper shut down during the hold.")
            if hold.stopping or end >= hold.stop_at \
                    or (hold.lease
                        and now - hold.renewed > HOLD_LEASE_SECONDS):
                break
            # A period boundary: the toolhead is at the test point, at rest.
            target = (hold.axis, hold.freq)
            period = 1. / target[1]
            ahead = end - self._est_print_time(now)
            if ahead + period > HOLD_AHEAD:
                # Wait for room, then refill HOLD_REFILL s at a time.
                wait = max(ahead + period - HOLD_AHEAD,
                           ahead - (HOLD_AHEAD - HOLD_REFILL), HOLD_MIN_WAIT)
                reactor.pause(now + wait)
                end = toolhead.get_last_move_time()
                continue
            if target != current:
                if current is not None and target[0] != current[0] \
                        and toolhead.get_position()[:3] != center[:3]:
                    # A new axis starts from the test point.
                    toolhead.move(list(center), travel)
                limits.set(accel_per_hz * target[1])
                if phase is not None:
                    phase.end = end
                phase = self._add_phase(Phase("hold_" + target[0], end,
                                              freq=target[1]))
                current = target
            axis, freq = current
            accel = accel_per_hz * freq
            reach = accel / (16. * freq * freq)
            speed = accel / (4. * freq)
            far = list(center)
            far['xy'.index(axis)] += reach
            toolhead.move(far, speed)
            toolhead.move(list(center), speed)
            end += period
        if phase is not None:
            phase.end = end
        toolhead.wait_moves()

    def _handle_hold(self, web_request):
        hold = self.hold
        axis = web_request.get('axis', None)
        freq = web_request.get('freq', None)
        if axis is not None or freq is not None:
            if not isinstance(axis, str) or axis.lower() not in ('x', 'y'):
                raise web_request.error("axis must be x or y.")
            if isinstance(freq, bool) or not isinstance(freq, (int, float)) \
                    or not freq >= HOLD_MIN_FREQ \
                    or (hold is not None and freq > hold.top):
                raise web_request.error(
                    "freq must be from %g Hz to the test's highest frequency."
                    % (HOLD_MIN_FREQ,))
        if hold is not None and not hold.stopping:
            if web_request.get('stop', False):
                hold.stopping = True
            elif axis is not None:
                hold.axis, hold.freq = axis.lower(), float(freq)
                hold.renewed = self.reactor.monotonic()
            elif web_request.get('renew', False):
                hold.renewed = self.reactor.monotonic()
        web_request.send({"running": self.hold is not None
                          and not self.hold.stopping})

    def _run(self, gcmd, tool, work):
        if self.status["active"]:
            raise gcmd.error("A Shake&Tune test is already running.")
        if self.hold is not None:
            raise gcmd.error("A frequency is being held. Stop it first.")
        self.timeline = []
        self.status.update(active=True, tool=tool, stage="moving", phase="",
                           step=0, steps=0, message="", last_error=None)
        try:
            results = work(gcmd)
        except Exception as e:
            self.status["last_error"] = str(e)
            if isinstance(e, self.printer.command_error):
                raise
            if isinstance(e, OSError):
                raise gcmd.error("Shake&Tune couldn't write its files: %s"
                                 % (e,))
            raise
        finally:
            self._close_phases()
            self.status.update(active=False, stage=None, phase="", step=0,
                               steps=0, message="")
        if results:
            self.status["last_result"] = results[-1]

    def _message(self, text):
        self.status["message"] = text

    # ------------------------------------------------------------- helpers
    def _toolhead_status(self):
        toolhead = self.printer.lookup_object('toolhead')
        return toolhead.get_status(self.reactor.monotonic())

    def _require_homed(self, gcmd):
        homed = self._toolhead_status().get('homed_axes', '')
        # A stopped home leaves made-up positions that Klipper still counts as homed.
        macro = self.printer.lookup_object("gcode_macro _vo_printer", None)
        unknown = getattr(macro, "variables", {}).get("homing_positions_unknown")
        if not all(axis in homed for axis in 'xyz') or unknown:
            raise gcmd.error("Home X, Y and Z first.")

    def _tester(self, gcmd):
        tester = self.printer.lookup_object('resonance_tester', None)
        if tester is None:
            raise gcmd.error("Shake&Tune needs a [resonance_tester] section.")
        return tester

    def _kinematics(self):
        configfile = self.printer.lookup_object('configfile')
        raw = getattr(configfile, 'status_raw_config', None)
        if raw is None:
            raw = configfile.get_status(self.reactor.monotonic())['config']
        return str(raw.get('printer', {}).get('kinematics', '')).lower()

    def _chip(self, gcmd, axis, name=None):
        """The accelerometer from ACCEL_CHIP, or the resonance tester's for
        an axis ('x', 'y', 'xy' or 'z')."""
        if not name:
            tester = self._tester(gcmd)
            for chip_axis, chip_name in getattr(tester, 'accel_chip_names',
                                                ()):
                if not chip_name:
                    continue
                if (axis in ('x', 'y') and chip_axis == 'xy') \
                        or chip_axis == axis:
                    name = chip_name
                    break
        if not name:
            raise gcmd.error("No accelerometer measures %s."
                             % axis.upper())
        chip = self.printer.lookup_object(name, None)
        if chip is None or not hasattr(chip, 'start_internal_client'):
            raise gcmd.error("'%s' isn't an accelerometer." % (name,))
        return name, chip

    def _accel_chip_param(self, gcmd):
        name = gcmd.get('ACCEL_CHIP', None)
        return name.strip() if name and name.strip() else None

    def _float_or_none(self, gcmd, name, **kw):
        value = gcmd.get(name, None)
        if value is None or not str(value).strip():
            return None
        return gcmd.get_float(name, **kw)

    def _test_defaults(self, tester):
        generator = getattr(tester, 'generator', None)
        if generator is not None and hasattr(generator,
                                             'vibration_generator'):
            vib = generator.vibration_generator
            return ({"min_freq": vib.min_freq, "max_freq": vib.max_freq,
                     "accel_per_hz": vib.accel_per_hz,
                     "sweeping_accel": generator.sweeping_accel,
                     "sweeping_period": generator.sweeping_period},
                    list(tester.probe_points))
        test = tester.test
        stock = getattr(test, 'stock', test)
        return ({"min_freq": stock.min_freq, "max_freq": stock.max_freq,
                 "accel_per_hz": getattr(test, 'accel_per_hz',
                                         stock.accel_per_hz),
                 "sweeping_accel": SWEEPING_ACCEL,
                 "sweeping_period": SWEEPING_PERIOD},
                list(test.get_start_test_points()))

    def _runner(self, gcmd, tester):
        """run(test_seq, vib_dir) through the running Klipper's own
        resonance test moves."""
        executor = getattr(tester, 'executor', None)
        if executor is not None and hasattr(tester, 'generator'):
            return lambda seq, vib_dir: executor.run_test(
                seq, TestAxis(vib_dir, 3), gcmd)
        test = getattr(tester, 'test', None)
        module = sys.modules.get(type(test).__module__)
        run_sweep = getattr(module, 'run_sweep', None)
        if type(test).__name__ == 'SweepingTest' and run_sweep is not None:
            def run(seq, vib_dir):
                if vib_dir[2]:
                    raise gcmd.error("QIDI's Klipper can't run a resonance"
                                     " test along Z.")
                run_sweep(self.printer, seq, TestAxis(vib_dir, 2), gcmd)
            return run
        if self.printer.lookup_object('vo_resonance_sweep', None) is None:
            raise gcmd.error(
                "This printer keeps QIDI's resonance test, so Shake&Tune's"
                " resonance tests aren't available on it.")
        raise gcmd.error(
            "Shake&Tune can't move the toolhead on this Klipper because"
            " vo_resonance_sweep didn't recognize QIDI's resonance test code."
            " See klippy.log.")

    def _profile_limit(self):
        macro = self.printer.lookup_object("gcode_macro _vo_printer", None)
        try:
            limit = float(macro.variables["resonance_sweep_max_accel"])
        except Exception:
            return None
        return limit if limit > 0. else None

    def _fit_accel_per_hz(self, gcmd, accel_per_hz, top_freq, sweeping_accel,
                          explicit):
        """Keep the test's largest acceleration within the toolhead's
        max_accel clamp, and a sweeping run within the printer profile's
        sweeping limit, as vo_resonance_sweep does for SHAPER_CALIBRATE."""
        toolhead = self.printer.lookup_object('toolhead')
        cap = getattr(toolhead, 'max_accel_cap', None)
        cap_name = "max_accel"
        if sweeping_accel:
            profile = self._profile_limit()
            if profile is not None and (cap is None or profile < cap):
                cap, cap_name = profile, "this printer's sweeping limit"
        if cap is None:
            return accel_per_hz
        needed = accel_per_hz * top_freq + sweeping_accel
        if needed <= cap:
            return accel_per_hz
        fitted = math.floor((cap - sweeping_accel) / top_freq)
        if fitted < 1. or explicit:
            raise gcmd.error(
                "The test needs %.0f mm/s^2, above %s %.0f. Lower"
                " ACCEL_PER_HZ, SWEEPING_ACCEL, or FREQ_END."
                % (needed, cap_name, cap))
        gcmd.respond_info(
            "ACCEL_PER_HZ lowered from %g to %g, since the test would need"
            " %.0f mm/s^2, above %s %.0f"
            % (accel_per_hz, fitted, needed, cap_name, cap))
        return float(fitted)

    def _test_point(self, gcmd, points, z_height, x_pos=None, y_pos=None):
        if len(points) > 1:
            raise gcmd.error("Shake&Tune supports one test point in"
                             " [resonance_tester].")
        x, y, z = points[0]
        if (x, y, z) == (-1, -1, -1):
            if z_height is None:
                raise gcmd.error("Z_HEIGHT is needed when [resonance_tester]'s"
                                 " test point is -1,-1,-1.")
            x, y = self._center()
        if z_height is not None:
            z = z_height
        if x_pos is not None:
            x = x_pos
        if y_pos is not None:
            y = y_pos
        return [x, y, z]

    def _center(self):
        status = self._toolhead_status()
        low, high = status['axis_minimum'], status['axis_maximum']
        return (low[0] + high[0]) / 2., (low[1] + high[1]) / 2.

    def _resonance_params(self, gcmd, tester):
        """The frequency range and accelerations of a resonance test."""
        defaults, points = self._test_defaults(tester)
        min_freq = gcmd.get_float('FREQ_START', defaults['min_freq'],
                                  minval=1.)
        max_freq = gcmd.get_float('FREQ_END', defaults['max_freq'],
                                  minval=1.)
        if max_freq <= min_freq:
            raise gcmd.error("FREQ_END must be above FREQ_START.")
        hz_per_sec = gcmd.get_float('HZ_PER_SEC', 1., minval=1.)
        accel_per_hz = self._float_or_none(gcmd, 'ACCEL_PER_HZ', above=0.)
        explicit = any(gcmd.get(name, None) is not None
                       for name in ACCEL_PARAMS)
        if accel_per_hz is None:
            accel_per_hz = defaults['accel_per_hz']
        period = defaults['sweeping_period']
        if not _sweep_enabled(self.printer):
            period = 0.
        sweeping_period = gcmd.get_float('SWEEPING_PERIOD', period, minval=0.)
        sweeping_accel = gcmd.get_float('SWEEPING_ACCEL',
                                        defaults['sweeping_accel'], above=0.)
        if not sweeping_period:
            sweeping_accel = 0.
        accel_per_hz = self._fit_accel_per_hz(
            gcmd, accel_per_hz, max_freq, sweeping_accel, explicit)
        test_params = {
            "mode": "SWEEPING" if sweeping_period else "PULSE-ONLY",
            "min_freq": min_freq, "max_freq": max_freq,
            "accel_per_hz": accel_per_hz, "hz_per_sec": hz_per_sec,
            "sweeping_accel": sweeping_accel if sweeping_period else None,
            "sweeping_period": sweeping_period if sweeping_period else None,
        }
        seq = sweeping_test(
            pulse_test(min_freq, max_freq, accel_per_hz, hz_per_sec),
            sweeping_accel, sweeping_period)
        return test_params, seq, points

    def _limits(self, disable_shaping):
        return accel_capture.Limits(self.printer, disable_shaping,
                                    "vo_shaketune")

    def _folder(self, tool):
        folder = os.path.join(self.results_root, tool)
        os.makedirs(folder, exist_ok=True)
        return folder

    def _stem(self, tool, label=None):
        stamp = time.strftime("%Y%m%d-%H%M%S")
        folder = self._folder(tool)
        stem = stamp + ("-" + label if label else "")
        n = 1
        while os.path.exists(os.path.join(folder, stem + ".json")):
            n += 1
            stem = "%s-%d%s" % (stamp, n, "-" + label if label else "")
        return folder, stem

    def _capture(self, tool, stem_info, params):
        folder, stem = stem_info
        name = stem + ".vost"
        if not self.settings['keep_raw_data']:
            name = "." + name
        return accel_capture.Capture(os.path.join(folder, name), tool, params,
                                     CAPTURE_FORMAT, CAPTURE_VERSION)

    def _analyze(self, gcmd, tool, capture, stem_info):
        """Run the analysis on a finished capture; returns the result's path
        under the config folder."""
        folder, stem = stem_info
        result_path = os.path.join(folder, stem + ".json")
        self.status.update(stage="analyzing", phase="")
        self._message("Analyzing %s" % (stem,))
        gcmd.respond_info("Analyzing the measurements...")
        try:
            result = self._run_analyzer(gcmd, capture.path, result_path)
        finally:
            if not self.settings['keep_raw_data']:
                _remove(capture.path)
        summary = [str(line) for line in result.get('summary') or ()]
        warnings = [str(line) for line in result.get('warnings') or ()]
        lines = summary + ["Warning: " + line for line in warnings]
        if lines:
            gcmd.respond_info("\n".join(lines))
        self._prune(folder)
        return os.path.relpath(result_path, self.config_dir).replace(
            os.sep, "/")

    def _run_analyzer(self, gcmd, capture_path, result_path):
        folder = os.path.dirname(result_path)
        err_path = os.path.join(
            folder, "." + os.path.basename(result_path) + ".err")
        argv = [self.analyzer, "shaketune", "analyze", capture_path,
                result_path]
        try:
            with open(err_path, "wb") as err:
                proc = self.popen(argv, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=err,
                                  close_fds=True)
        except OSError as e:
            _remove(err_path)
            raise gcmd.error("Valve Oil's analysis program couldn't start"
                             " (%s)." % (e,))
        timeout = self.settings['timeout']
        deadline = self.reactor.monotonic() + timeout
        try:
            while proc.poll() is None:
                now = self.reactor.monotonic()
                if now >= deadline:
                    proc.kill()
                    proc.wait()
                    _remove(result_path)
                    raise gcmd.error("The analysis didn't finish within %.0f"
                                     " s." % (timeout,))
                self.reactor.pause(now + POLL_SECONDS)
            message = ""
            try:
                with open(err_path, "rb") as err:
                    lines = [line.strip() for line in err.read().decode(
                        "utf-8", "replace").splitlines() if line.strip()]
                message = lines[-1] if lines else ""
            except OSError:
                pass
        finally:
            _remove(err_path)
        if proc.returncode != 0 or not os.path.isfile(result_path):
            _remove(result_path)
            raise gcmd.error("The analysis failed%s" % (
                ". " + message if message else "."))
        try:
            with open(result_path, "r", encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError) as e:
            _remove(result_path)
            raise gcmd.error("The analysis wrote an unreadable result (%s)."
                             % (e,))

    def _prune(self, folder):
        keep = max(1, self.settings['number_of_results_to_keep'])
        results = sorted(name for name in os.listdir(folder)
                         if name.endswith(".json")
                         and not name.startswith("."))
        for name in results[:-keep]:
            _remove(os.path.join(folder, name))
            _remove(os.path.join(folder, name[:-len(".json")] + ".vost"))

    def _measure(self, gcmd, chip, capture, steps, record_moves=False):
        """Record a chip through steps of (name, before, moves), or (name,
        before, moves, (seq, offset)) for a test sequence that starts offset
        seconds into the measurement. Each step's moves are one measurement;
        its before moves, such as travel to the start, are not."""
        stream = Stream(self.printer, chip, capture, record_moves)
        stream.start()
        try:
            for step in steps:
                name, before, moves = step[:3]
                seq, offset = step[3] if len(step) > 3 else (None, 0.)
                if before is not None:
                    before()
                stream.begin(name)
                phase = self._add_phase(Phase(name, stream.windows[-1][1],
                                              seq=seq, offset=offset))
                self.status["phase"] = name
                if self.status["steps"]:
                    self.status["step"] += 1
                moves()
                stream.end()
                phase.end = stream.windows[-1][2]
            stream.finish(gcmd)
        except BaseException:
            stream.stop()
            raise

    # ----------------------------------------------------------- live view
    def _printing(self, eventtime):
        stats = self.printer.lookup_object('print_stats', None)
        if stats is None:
            return False
        try:
            state = stats.get_status(eventtime).get('state')
        except Exception:
            return False
        return state in PRINTING_STATES

    def _live_chip(self):
        tester = self.printer.lookup_object('resonance_tester', None)
        if tester is None:
            return None
        names = dict((axis, name) for axis, name in getattr(
            tester, 'accel_chip_names', ()) if name)
        for axis in ('xy', 'x', 'xyz'):
            chip = self.printer.lookup_object(names.get(axis) or "", None)
            if chip is not None and hasattr(chip, 'start_internal_client'):
                return chip
        return None

    def _add_phase(self, phase):
        self.timeline.append(phase)
        if len(self.timeline) > TIMELINE_MAX:
            del self.timeline[0]
        return phase

    def _close_phases(self):
        for phase in self.timeline:
            if phase.end is None:
                phase.end = phase.start

    def _tag(self, print_time):
        """The measurement name and the frequency at a print time."""
        timeline = self.timeline
        while timeline and timeline[0].end is not None \
                and timeline[0].end < print_time - TIMELINE_KEEP:
            del timeline[0]
        for phase in timeline:
            if phase.start <= print_time and (phase.end is None
                                              or print_time <= phase.end):
                return phase.name, phase.freq_at(print_time)
        return "", float("nan")

    def _stop_live(self):
        if self.live is not None:
            self.live.stop()
            self.live = None

    def _not_ready(self):
        state_message = getattr(self.printer, 'get_state_message', None)
        if state_message is None:
            return False
        return state_message()[1] != 'ready'

    def _handle_live(self, web_request):
        lease = web_request.get('lease', LIVE_LEASE)
        if isinstance(lease, bool) or not isinstance(lease, (int, float)) \
                or not lease >= 0.:
            raise web_request.error("lease must be a number of seconds.")
        if not lease:
            self._stop_live()
            web_request.send({"streaming": False})
            return
        now = self.reactor.monotonic()
        if self._printing(now):
            self._stop_live()
            raise web_request.error("The live view waits for the print to"
                                    " end.")
        if self._not_ready():
            raise web_request.error("Klipper isn't ready.")
        chip = self._live_chip()
        if chip is None:
            raise web_request.error("This printer has no accelerometer for"
                                    " the live view.")
        live = self.live
        if live is None or not live.active(now) or live.chip is not chip:
            self._stop_live()
            live = LiveStream(self, chip, self.live_path)
            try:
                live.start()
            except Exception as e:
                live.stop()
                logging.exception("vo_shaketune: starting the live view")
                raise web_request.error("The accelerometer didn't start: %s"
                                        % (e,))
            self.live = live
        live.renew(min(float(lease), LIVE_LEASE), now)
        web_request.send({"streaming": True})

    # -------------------------------------------------------------- tools
    def _input_shaper(self, gcmd):
        tester = self._tester(gcmd)
        toolhead = self.printer.lookup_object('toolhead')
        axis_input = gcmd.get('AXIS', 'all').lower()
        if axis_input not in ('x', 'y', 'all'):
            raise gcmd.error("AXIS must be X, Y, or all.")
        axes = ['x', 'y'] if axis_input == 'all' else [axis_input]
        scv = gcmd.get_float('SCV', self._toolhead_status().get(
            'square_corner_velocity', 5.), minval=0.)
        max_smoothing = gcmd.get_float('MAX_SMOOTHING', None, minval=0.)
        travel = gcmd.get_float('TRAVEL_SPEED', 120., minval=20.)
        z_height = gcmd.get_float('Z_HEIGHT', None, minval=1.)
        max_scale = gcmd.get_int('MAX_SCALE', None, minval=1)
        chip_param = self._accel_chip_param(gcmd)
        test_params, seq, points = self._resonance_params(gcmd, tester)
        chips = {axis: self._chip(gcmd, axis, chip_param) for axis in axes}
        run = self._runner(gcmd, tester)
        point = self._test_point(gcmd, points, z_height)
        self._require_homed(gcmd)
        captures = []
        limits = self._limits(True)
        try:
            for axis in axes:
                vib_dir, label = AXES[axis]
                chip_name, chip = chips[axis]
                stem_info = self._stem("input_shaper", axis)
                capture = self._capture("input_shaper", stem_info, {
                    "axis": axis, "test_params": test_params, "scv": scv,
                    "max_smoothing": max_smoothing,
                    "max_freq": self.settings['max_freq'],
                    "max_scale": max_scale, "accel_chip": chip_name})
                captures.append((capture, stem_info))
                toolhead.manual_move(point, travel)
                toolhead.dwell(.5)
                toolhead.wait_moves()
                self._message("Measuring %s" % (label,))
                gcmd.respond_info("Measuring %s..." % (label,))
                self._measure(gcmd, chip, capture,
                              [(label, None, lambda d=vib_dir: run(seq, d),
                                (seq, 0.))],
                              self.settings['record_moves'])
                capture.finish()
        except BaseException:
            for capture, _ in captures:
                capture.discard()
            raise
        finally:
            limits.restore()
        return [self._analyze(gcmd, "input_shaper", capture, stem_info)
                for capture, stem_info in captures]

    def _belts(self, gcmd):
        tester = self._tester(gcmd)
        toolhead = self.printer.lookup_object('toolhead')
        travel = gcmd.get_float('TRAVEL_SPEED', 120., minval=20.)
        z_height = gcmd.get_float('Z_HEIGHT', None, minval=1.)
        max_scale = gcmd.get_int('MAX_SCALE', None, minval=1)
        kinematics = self._kinematics()
        if kinematics in COREXY:
            tests, chip_axis = ("a", "b"), "xy"
        elif kinematics in COREXZ:
            tests, chip_axis = ("corexz_x", "corexz_z"), "x"
        else:
            raise gcmd.error("Comparing belts needs CoreXY or CoreXZ"
                             " kinematics, not %s." % (kinematics,))
        test_params, seq, points = self._resonance_params(gcmd, tester)
        chip_name, chip = self._chip(gcmd, chip_axis,
                                     self._accel_chip_param(gcmd))
        run = self._runner(gcmd, tester)
        point = self._test_point(gcmd, points, z_height)
        self._require_homed(gcmd)
        stem_info = self._stem("belts")
        limits = self._limits(True)
        capture = None
        try:
            capture = self._capture("belts", stem_info, {
                "kinematics": kinematics, "test_params": test_params,
                "max_freq": self.settings['max_freq'],
                "max_scale": max_scale, "accel_chip": chip_name})

            def belt(test):
                vib_dir, label = AXES[test]

                def before():
                    toolhead.manual_move(point, travel)
                    toolhead.dwell(.5)
                    toolhead.wait_moves()
                    self._message("Measuring belt %s" % (label,))
                    gcmd.respond_info("Measuring belt %s..." % (label,))
                return label, before, lambda: run(seq, vib_dir), (seq, 0.)
            self._measure(gcmd, chip, capture, [belt(t) for t in tests])
            capture.finish()
        except BaseException:
            if capture is not None:
                capture.discard()
            raise
        finally:
            limits.restore()
        return [self._analyze(gcmd, "belts", capture, stem_info)]

    def _static_freq(self, gcmd):
        tester = self._tester(gcmd)
        toolhead = self.printer.lookup_object('toolhead')
        create_graph = gcmd.get_int('CREATE_GRAPH', 0, minval=0, maxval=1)
        freq = gcmd.get_float('FREQUENCY', 25., minval=1.)
        duration = gcmd.get_int('DURATION', 30, minval=1)
        accel_per_hz = self._float_or_none(gcmd, 'ACCEL_PER_HZ', above=0.)
        axis = gcmd.get('AXIS', 'x').lower()
        if axis not in ('x', 'y', 'a', 'b'):
            raise gcmd.error("AXIS must be X, Y, A, or B.")
        travel = gcmd.get_float('TRAVEL_SPEED', 120., minval=20.)
        x_pos = gcmd.get_float('X_POS', None)
        y_pos = gcmd.get_float('Y_POS', None)
        z_height = gcmd.get_float('Z_HEIGHT', None, minval=1.)
        defaults, points = self._test_defaults(tester)
        explicit = accel_per_hz is not None
        if accel_per_hz is None:
            accel_per_hz = defaults['accel_per_hz']
        accel_per_hz = self._fit_accel_per_hz(gcmd, accel_per_hz, freq, 0.,
                                              explicit)
        vib_dir, label = AXES[axis]
        chip_name = chip = None
        if create_graph:
            chip_name, chip = self._chip(
                gcmd, 'xy' if axis in ('a', 'b') else axis,
                self._accel_chip_param(gcmd))
        run = self._runner(gcmd, tester)
        point = self._test_point(gcmd, points, z_height, x_pos, y_pos)
        self._require_homed(gcmd)
        seq = static_test(freq, accel_per_hz, duration)
        stem_info = self._stem("static_freq") if create_graph else None
        limits = self._limits(True)
        capture = None
        try:
            toolhead.manual_move(point, travel)
            toolhead.dwell(.5)
            self._message("Exciting %s at %.1f Hz" % (label, freq))
            gcmd.respond_info("Exciting %s at %.1f Hz for %d s"
                              % (label, freq, duration))

            def moves():
                toolhead.dwell(.5)
                run(seq, vib_dir)
                toolhead.dwell(.5)
            if create_graph:
                capture = self._capture("static_freq", stem_info, {
                    "freq": freq, "duration": duration,
                    "accel_per_hz": accel_per_hz,
                    "max_freq": self.settings['max_freq'],
                    "accel_chip": chip_name})
                self._measure(gcmd, chip, capture,
                              [("static", None, moves, (seq, .5))])
                capture.finish()
            else:
                # Not recorded, but tagged for the live view.
                phase = self._add_phase(Phase(
                    "static", toolhead.get_last_move_time(), seq=seq,
                    offset=.5))
                self.status["phase"] = "static"
                moves()
                phase.end = toolhead.get_last_move_time()
                toolhead.wait_moves()
        except BaseException:
            if capture is not None:
                capture.discard()
            raise
        finally:
            limits.restore()
        if not create_graph:
            gcmd.respond_info("Excitation done.")
            return []
        return [self._analyze(gcmd, "static_freq", capture, stem_info)]

    def _vibrations(self, gcmd):
        toolhead = self.printer.lookup_object('toolhead')
        size = gcmd.get_float('SIZE', 100., minval=50.)
        z_height = gcmd.get_float('Z_HEIGHT', 20.)
        min_speed = gcmd.get_float('MIN_SPEED', 2., minval=1.)
        max_speed = gcmd.get_float('MAX_SPEED', 200., minval=10.)
        increment = gcmd.get_float('SPEED_INCREMENT', 2., minval=1.)
        accel = gcmd.get_int('ACCEL', 3000, minval=100)
        travel = gcmd.get_float('TRAVEL_SPEED', 120., minval=20.)
        chip_param = self._accel_chip_param(gcmd)
        if min_speed >= max_speed:
            raise gcmd.error("MIN_SPEED must be below MAX_SPEED.")
        if size / (max_speed / 60.) < .25:
            raise gcmd.error("The moves are too short for MAX_SPEED. Increase"
                             " SIZE or lower MAX_SPEED.")
        cap = getattr(toolhead, 'max_accel_cap', None)
        if cap is not None and accel > cap:
            raise gcmd.error("ACCEL %d is above max_accel %.0f."
                             % (accel, cap))
        if self.printer.lookup_object('input_shaper', None) is None:
            raise gcmd.error("Input shaping isn't set up. Run the input"
                             " shaper calibration first.")
        self._tester(gcmd)
        kinematics = self._kinematics()
        if kinematics in CARTESIAN or kinematics in COREXZ:
            main_angles = [0, 90]
        elif kinematics in COREXY:
            main_angles = [45, 135]
        else:
            raise gcmd.error("The vibrations profile needs Cartesian, CoreXY"
                             " or CoreXZ kinematics, not %s." % (kinematics,))
        chips = {}
        for angle in main_angles:
            chip_axis = {0: 'x', 90: 'y'}.get(angle, 'xy')
            chips[angle] = self._chip(gcmd, chip_axis, chip_param)
        self._require_homed(gcmd)
        count = int((max_speed - min_speed) / increment + 1)
        speeds = [min_speed + i * increment for i in range(count)]
        # The last speed is the highest asked for, as WobbleScope measures.
        if speeds[-1] < max_speed - 1e-6:
            speeds.append(max_speed)
        box = self._stroke_box()
        motors = _motors(self.printer, ("stepper_x", "stepper_y"))
        mid_x, mid_y = self._center()
        stem_info = self._stem("vibrations")
        limits = self._limits(False)
        capture = None
        try:
            limits.set(accel, scv=5.)
            capture = self._capture("vibrations", stem_info, {
                "kinematics": kinematics, "accel": accel,
                "main_angles": main_angles, "speeds": speeds,
                "motors": motors,
                "max_freq": self.settings['max_freq'] * 5.,
                "accel_chip": chips[main_angles[0]][0]})
            x, y, _, e = toolhead.get_position()
            toolhead.move([x, y, z_height, e], travel / 10.)
            toolhead.move([mid_x - 15., mid_y - 15., z_height, e], travel)
            toolhead.dwell(.5)
            self.status["steps"] = len(main_angles) * len(speeds)
            for angle in main_angles:
                radians = math.radians(angle)
                gcmd.respond_info("Measuring angle %d..." % (angle,))
                strokes = []

                def step(speed, angle=angle, radians=radians, strokes=strokes):
                    # Upstream's lengths: shorter below 100 mm/s, and fewer
                    # back and forth moves below 250 mm/s, to save time.
                    # From 100 mm/s a stroke holds its speed for one
                    # analysis window where the bed allows.
                    scale = 1. if speed >= 100. else .2 + .8 * speed / 100.
                    half = size / 2. * scale
                    if speed >= LONG_STROKE_SPEED:
                        wanted = (speed * (CRUISE_SECONDS + 2. * CRUISE_GUARD)
                                  + speed * speed / accel) / 2.
                        half = max(half, min(wanted, self._room(
                            box, mid_x, mid_y, radians)))
                    dx = half * math.cos(radians)
                    dy = half * math.sin(radians)
                    passes = 1 if speed < 150. else 2 if speed < 250. else 3
                    name = ("vib_an%.2fsp%.2f" % (angle, speed)).replace(
                        ".", "_")

                    def before():
                        toolhead.move([mid_x - dx, mid_y - dy, z_height, e],
                                      travel)
                        self._message("Angle %d, %g mm/s" % (angle, speed))

                    def moves():
                        for _ in range(passes):
                            for sign in (1., -1.):
                                start = _queue_time(toolhead)
                                toolhead.move([mid_x + sign * dx,
                                               mid_y + sign * dy,
                                               z_height, e], speed)
                                strokes.append((name, speed, start,
                                                _queue_time(toolhead)))
                    return name, before, moves
                self._measure(gcmd, chips[angle][1], capture,
                              [step(speed) for speed in speeds])
                self._write_cruise(capture, strokes, accel)
            capture.finish()
        except BaseException:
            if capture is not None:
                capture.discard()
            raise
        finally:
            limits.restore()
        return [self._analyze(gcmd, "vibrations", capture, stem_info)]

    def _stroke_box(self):
        """Where vibrations strokes may reach: the axis limits, within the
        bed when the printer profile gives its center, less BED_MARGIN."""
        status = self._toolhead_status()
        low, high = status['axis_minimum'], status['axis_maximum']
        box = [low[0], high[0], low[1], high[1]]
        macro = self.printer.lookup_object("gcode_macro _vo_printer", None)
        for i, key in ((0, "bed_center_x"), (2, "bed_center_y")):
            try:
                center = float(macro.variables[key])
            except Exception:
                continue
            if center > 0.:
                box[i] = max(box[i], 0.)
                box[i + 1] = min(box[i + 1], 2. * center)
        return (box[0] + BED_MARGIN, box[1] - BED_MARGIN,
                box[2] + BED_MARGIN, box[3] - BED_MARGIN)

    @staticmethod
    def _room(box, mid_x, mid_y, radians):
        """Half the longest stroke through the middle at an angle that stays
        in the box."""
        room = float("inf")
        for component, mid, low, high in (
                (math.cos(radians), mid_x, box[0], box[1]),
                (math.sin(radians), mid_y, box[2], box[3])):
            if abs(component) > 1e-9:
                room = min(room, (high - mid) / abs(component),
                           (mid - low) / abs(component))
        return max(room, 0.)

    @staticmethod
    def _write_cruise(capture, strokes, accel):
        """Each stroke's constant-speed window: its print time less the
        longest speed-up and slow-down at accel, and a guard for input
        shaping. A stroke too short to hold its speed gets none."""
        for name, speed, start, end in strokes:
            if start[0] is None or end[0] is None:
                continue
            ramp = speed / accel + CRUISE_GUARD
            t0, t1 = start[0] + ramp, end[0] - ramp
            if t1 > t0:
                capture.cruise(name, t0, t1)

    def _axes_map(self, gcmd):
        toolhead = self.printer.lookup_object('toolhead')
        z_height = gcmd.get_float('Z_HEIGHT', 20.)
        speed = gcmd.get_float('SPEED', 80., minval=20.)
        accel = gcmd.get_int('ACCEL', 1500, minval=100)
        travel = gcmd.get_float('TRAVEL_SPEED', 120., minval=20.)
        self._tester(gcmd)
        chip_name, chip = self._chip(gcmd, 'xy', self._accel_chip_param(gcmd))
        configfile = self.printer.lookup_object('configfile')
        raw = getattr(configfile, 'status_raw_config', None) or {}
        current = raw.get(chip_name, {}).get('axes_map')
        self._require_homed(gcmd)
        mid_x, mid_y = self._center()
        half = SEGMENT_LENGTH / 2.
        stem_info = self._stem("axes_map")
        limits = self._limits(True)
        capture = None
        try:
            limits.set(accel, scv=5.)
            capture = self._capture("axes_map", stem_info, {
                "accel": accel, "current_axes_map": current,
                "segment_length": SEGMENT_LENGTH, "accel_chip": chip_name,
                "speed": speed})
            e = toolhead.get_position()[3]
            toolhead.move([mid_x - half, mid_y - half, z_height, e], travel)
            toolhead.dwell(.5)
            ends = (("axesmap_X", [mid_x + half, mid_y - half, z_height, e]),
                    ("axesmap_Y", [mid_x + half, mid_y + half, z_height, e]),
                    ("axesmap_Z", [mid_x + half, mid_y + half,
                                   z_height + SEGMENT_LENGTH, e]))

            rests = []

            def step(name, end):
                def before():
                    toolhead.dwell(.5)
                    self._message("Moving along %s" % (name[-1],))

                def moves():
                    # The rest windows before and after the move, for the
                    # analysis's gravity readings.
                    t0 = toolhead.get_last_move_time()
                    toolhead.dwell(.5)
                    t1 = toolhead.get_last_move_time()
                    toolhead.move(end, speed)
                    t2 = toolhead.get_last_move_time()
                    toolhead.dwell(.5)
                    t3 = toolhead.get_last_move_time()
                    rests.append((name, ((t0, t1), (t2, t3))))
                return name, before, moves
            gcmd.respond_info("Moving along X, Y and Z...")
            self.status["steps"] = len(ends)
            self._measure(gcmd, chip, capture,
                          [step(name, end) for name, end in ends])
            for name, windows in rests:
                capture.rest(name, windows)
            capture.finish()
        except BaseException:
            if capture is not None:
                capture.discard()
            raise
        finally:
            limits.restore()
        return [self._analyze(gcmd, "axes_map", capture, stem_info)]


def load_config(config):
    return ShakeTune(config)
