# Valve Oil's accelerometer capture files and streaming recorder, shared by
# vo_shaketune and vo_phase_correction. Installed as vo_accel_capture.py.
#
# Klipper never holds a measurement's samples. Each batch the accelerometer
# delivers is written to the capture file as it arrives, and the analysis
# runs in its own process (vo-services) on the finished file.
#
# The capture format is Shake&Tune's record format
# (rust/vo-services/src/shaketune/README.md): JSON records, each sample record
# followed by its samples as little-endian doubles (time, x, y, z).
#
# This file may be distributed under the terms of the GNU GPLv3 license.

import array
import bisect
import datetime
import itertools
import json
import logging
import os
import shutil
import sys
import time

# How long to wait after the last move for the accelerometer's batch that
# covers it; batches come every 0.5 s.
TAIL_SECONDS = 2.
# A moves record's fields, Klipper's struct pull_move without start_x/y/z.
MOVE_FIELDS = ("print_time", "move_t", "start_v", "accel", "x_r", "y_r",
               "z_r")
# Where those fields are among struct pull_move's 10 doubles.
PULL_COLUMNS = (0, 1, 2, 3, 7, 8, 9)
PULL_DOUBLES = 10
# Rows read from the trapq per call.
PULL_ROWS = 1024


def remove(path):
    try:
        os.remove(path)
    except OSError:
        pass


def _encode(header, payload=b""):
    return json.dumps(header, separators=(",", ":")).encode() + b"\n" \
        + payload


def _sample_bytes(values):
    if sys.byteorder != "little":
        values = array.array("d", values)
        values.byteswap()
    return values.tobytes()


def _header(fmt, version, tool, params):
    created = datetime.datetime.now().astimezone().isoformat(
        timespec="seconds")
    return {"format": fmt, "version": version, "tool": tool,
            "created": created, "params": params}


class Capture:
    """A capture file whose first record, with the parameters, is written
    when it is opened."""
    def __init__(self, path, tool, params, fmt, version):
        self.path = path
        self.file = open(path, "wb")
        self.finished = False
        self.file.write(_encode(_header(fmt, version, tool, params)))
    def samples(self, name, values):
        count = len(values) // 4
        if not count:
            return
        self.file.write(_encode({"m": name, "n": count},
                                _sample_bytes(values)))
    def cruise(self, name, start, end):
        """A vibrations stroke's constant-speed window, in print time."""
        self.file.write(_encode({"m": name, "cruise": [start, end]}))
    def rest(self, name, windows):
        """An axes map move's rest windows before and after it."""
        self.file.write(_encode({"m": name,
                                 "rest": [list(w) for w in windows]}))
    def moves(self, name, values):
        """The toolhead's planned moves during a measurement: MOVE_FIELDS
        of each move as little-endian doubles, oldest first."""
        count = len(values) // len(MOVE_FIELDS)
        if not count:
            return
        # bytes lets a reader that doesn't know the record skip it.
        self.file.write(_encode({"m": name, "moves": count,
                                 "bytes": count * 8 * len(MOVE_FIELDS),
                                 "fields": list(MOVE_FIELDS)},
                                _sample_bytes(array.array("d", values))))
    def timebase(self, name, translation):
        """The accelerometer's clock translation (time base, chip clock,
        seconds per chip tick) when a batch arrived."""
        self.file.write(_encode({"m": name, "timebase": list(translation)}))
    def finish(self):
        self.file.write(_encode({"end": True}))
        self.file.close()
        self.finished = True
    def discard(self):
        try:
            self.file.close()
        except Exception:
            pass
        remove(self.path)


class SpooledCapture:
    """A capture file whose parameters are known only after its samples,
    such as the bytes a move sent. The samples are spooled to a hidden file
    beside it, and finish() writes the file with its parameters first."""
    def __init__(self, path, tool, fmt, version):
        self.path = path
        self.tool, self.fmt, self.version = tool, fmt, version
        folder, name = os.path.split(path)
        self.spool_path = os.path.join(folder, "." + name + ".spool")
        self.file = open(self.spool_path, "wb")
        self.finished = False
    def samples(self, name, values):
        count = len(values) // 4
        if not count:
            return
        self.file.write(_encode({"m": name, "n": count},
                                _sample_bytes(values)))
    def finish(self, params):
        self.file.close()
        try:
            with open(self.path, "wb") as out:
                out.write(_encode(_header(self.fmt, self.version, self.tool,
                                          params)))
                with open(self.spool_path, "rb") as spool:
                    shutil.copyfileobj(spool, out)
                out.write(_encode({"end": True}))
        finally:
            remove(self.spool_path)
        self.finished = True
    def discard(self):
        try:
            self.file.close()
        except Exception:
            pass
        remove(self.spool_path)
        remove(self.path)


class MoveReader:
    """Reads the moves Klipper planned from the toolhead's trapq with the C
    helper's trapq_extract_old, each move once, oldest first. Klipper keeps
    30 s of history, so it is read with each accelerometer batch."""
    def __init__(self, toolhead, ffi_main, ffi_lib):
        self.extract = ffi_lib.trapq_extract_old
        self.trapq = toolhead.get_trapq()
        self.ffi = ffi_main
        self.buf = ffi_main.new("struct pull_move[%d]" % (PULL_ROWS,))
        self.row_bytes = ffi_main.sizeof("struct pull_move")
        # The end of the newest move read, the next read's start, and that
        # move's start: a move starting there or earlier was read before.
        self.high_water = None
        self.newest = float("-inf")
        self.reads = 0
        self.rows = 0
        self.seconds_max = self.seconds_total = 0.
    def read(self):
        """The fields of MOVE_FIELDS of each move since the last read, row
        after row. A move still planned is read whole; one that ended by
        the last read is not read again."""
        start = self.high_water
        blocks = []
        end = float("inf")
        while True:
            # Newest first; a full buffer is read on from its oldest move,
            # which trapq_extract_old skips as print_time >= end_time
            # (trapq.c), so no move is read twice.
            count = self.extract(self.trapq, self.buf, PULL_ROWS, start, end)
            if count <= 0:
                break
            block = array.array("d")
            block.frombytes(self.ffi.buffer(self.buf, count * self.row_bytes))
            blocks.append(block)
            if count < PULL_ROWS:
                break
            end = block[(count - 1) * PULL_DOUBLES]
        columns = [array.array("d") for _ in PULL_COLUMNS]
        for block in reversed(blocks):
            for column, index in zip(columns, PULL_COLUMNS):
                column.extend(block[index::PULL_DOUBLES][::-1])
        times = columns[0]
        if not times:
            return array.array("d")
        first = bisect.bisect_right(times, self.newest)
        self.high_water = max(start, times[-1] + columns[1][-1])
        self.newest = max(self.newest, times[-1])
        return array.array("d", itertools.chain.from_iterable(
            zip(*(column[first:] for column in columns))))


def _move_reader(toolhead, owner):
    """A MoveReader for the toolhead, or None where the C helper can't
    read the trapq."""
    try:
        import chelper
        ffi_main, ffi_lib = chelper.get_ffi()
    except Exception:
        logging.info("%s: no C helper, so no moves are recorded", owner)
        return None
    if not hasattr(ffi_lib, 'trapq_extract_old') \
            or not hasattr(toolhead, 'get_trapq'):
        logging.info("%s: the C helper has no trapq_extract_old, so no"
                     " moves are recorded", owner)
        return None
    return MoveReader(toolhead, ffi_main, ffi_lib)


class Stream:
    """Records one accelerometer into a capture while it runs. Each
    measurement is a window of print time; samples outside every window are
    dropped. Each batch is written as it arrives, and no sample is kept."""
    def __init__(self, printer, chip, capture, record_moves=False):
        self.printer = printer
        self.reactor = printer.get_reactor()
        self.toolhead = printer.lookup_object('toolhead')
        self.chip = chip
        self.capture = capture
        self.windows = []
        self.index = 0
        self.last_time = None
        self.done = False
        self.finishing = False
        self.counts = {}
        self.helper = self.timer = None
        # With record_moves, each batch also records the moves Klipper
        # planned since the last one, and the chip's clock translation.
        self.moves = self.translation = None
        if record_moves:
            self.moves = _move_reader(self.toolhead, "vo_accel_capture")
        if self.moves is not None:
            clock_sync = getattr(getattr(chip, 'ffreader', None),
                                 'clock_sync', None)
            self.translation = getattr(clock_sync, 'get_time_translation',
                                       None)
            if self.translation is None:
                logging.info("vo_accel_capture: %s has no clock translation,"
                             " so the capture has no timebase record",
                             getattr(chip, 'name', 'the accelerometer'))
    def start(self):
        bulk = getattr(self.chip, 'batch_bulk', None)
        if bulk is not None and hasattr(bulk, 'add_client'):
            bulk.add_client(self._client)
        else:
            # An accelerometer without Klipper's bulk helper gets its own
            # client, drained to the file every 100 ms.
            self.helper = self.chip.start_internal_client()
            self.timer = self.reactor.register_timer(
                self._drain, self.reactor.monotonic() + .1)
    def begin(self, name):
        self.windows.append(
            [name, self.toolhead.get_last_move_time(), None])
        if self.moves is not None and self.moves.high_water is None:
            self.moves.high_water = self.windows[-1][1]
        self.counts.setdefault(name, 0)
    def end(self):
        self.windows[-1][2] = self.toolhead.get_last_move_time()
    def _client(self, msg):
        if self.done:
            return False
        self._take(msg)
        return not self.done
    def _drain(self, eventtime):
        msgs, self.helper.msgs = self.helper.msgs, []
        for msg in msgs:
            if self.done:
                break
            self._take(msg)
        if self.done:
            # stop() unregisters the timer.
            self.helper.is_finished = True
            return self.reactor.NEVER
        return eventtime + .1
    def _record_moves(self):
        if self.moves is None or not self.windows:
            return
        moves = self.moves
        try:
            began = time.perf_counter()
            name = self.windows[min(self.index, len(self.windows) - 1)][0]
            rows = moves.read()
            self.capture.moves(name, rows)
            if self.translation is not None:
                self.capture.timebase(name, [float(v) for v in
                                             self.translation()][:3])
        except Exception:
            # The measurement goes on without its moves.
            logging.exception("vo_accel_capture: recording the moves failed")
            self.moves = None
            return
        spent = time.perf_counter() - began
        moves.reads += 1
        moves.rows += len(rows) // len(MOVE_FIELDS)
        moves.seconds_total += spent
        moves.seconds_max = max(moves.seconds_max, spent)
    def _take(self, msg):
        self._record_moves()
        data = msg.get('data') if isinstance(msg, dict) else None
        if not data:
            return
        windows = self.windows
        if self.index < len(windows) and len(data[0]) == 4:
            # The whole batch inside the current window, flattened in C.
            values = array.array("d", itertools.chain.from_iterable(data))
            window = windows[self.index]
            times = values[0::4]
            if len(values) == 4 * len(data) and min(times) >= window[1] \
                    and (window[2] is None or max(times) <= window[2]):
                self.last_time = data[-1][0]
                self._write(window[0], values)
                self._check_done()
                return
        values = array.array("d")
        name = None
        for sample in data:
            t = sample[0]
            self.last_time = t
            while (self.index < len(windows)
                   and windows[self.index][2] is not None
                   and t > windows[self.index][2]):
                if values:
                    self._write(name, values)
                    values = array.array("d")
                self.index += 1
            if self.index >= len(windows):
                continue
            window = windows[self.index]
            if t < window[1]:
                continue
            name = window[0]
            values.extend(sample[:4])
        if values:
            self._write(name, values)
        self._check_done()
    def _check_done(self):
        windows = self.windows
        # Done once a sample is past the last measurement's end, after the
        # last measurement has begun and ended.
        if self.finishing and self.last_time is not None \
                and self.last_time >= windows[-1][2]:
            self.done = True
    def _write(self, name, values):
        self.capture.samples(name, values)
        self.counts[name] += len(values) // 4
    def finish(self, gcmd):
        """After the last window's moves: wait for the batch that covers
        them, then stop the accelerometer."""
        if self.windows and self.windows[-1][2] is None:
            self.end()
        self.toolhead.wait_moves()
        # The last moves are planned only once wait_moves flushed them,
        # which can be after the batch that ends the last window.
        self._record_moves()
        self.finishing = bool(self.windows)
        deadline = self.reactor.monotonic() + TAIL_SECONDS
        while not self.done:
            now = self.reactor.monotonic()
            if now >= deadline:
                break
            self.reactor.pause(now + .05)
        self.stop()
        moves = self.moves
        if moves is not None and moves.reads:
            logging.info("vo_accel_capture: read %d moves in %d reads,"
                         " %.2f ms at most, %.2f ms on average", moves.rows,
                         moves.reads, moves.seconds_max * 1000.,
                         moves.seconds_total * 1000. / moves.reads)
        empty = [name for name, count in self.counts.items() if not count]
        if empty:
            raise gcmd.error(
                "The accelerometer '%s' measured no data for %s."
                % (getattr(self.chip, 'name', 'accelerometer'),
                   ", ".join(empty)))
    def stop(self):
        """Stop recording: the client unregisters on the next batch."""
        self.done = True
        if self.helper is not None:
            self.helper.is_finished = True
            if self.timer is not None:
                self.reactor.unregister_timer(self.timer)
                self.timer = None


class Limits:
    """The toolhead's limits and input shaping as a measurement found them,
    put back by restore() however the measurement ends. owner names the
    module in the log."""
    def __init__(self, printer, disable_shaping, owner):
        self.printer = printer
        self.owner = owner
        self.gcode = printer.lookup_object('gcode')
        toolhead = printer.lookup_object('toolhead')
        status = toolhead.get_status(printer.get_reactor().monotonic())
        self.saved = {key: status[key] for key in (
            'max_velocity', 'max_accel', 'minimum_cruise_ratio',
            'square_corner_velocity') if key in status}
        self.input_shaper = None
        if disable_shaping:
            self.input_shaper = printer.lookup_object('input_shaper', None)
            if self.input_shaper is not None:
                self.input_shaper.disable_shaping()
    def set(self, accel, scv=None):
        script = "SET_VELOCITY_LIMIT ACCEL=%.3f" % (accel,)
        if 'minimum_cruise_ratio' in self.saved:
            script += " MINIMUM_CRUISE_RATIO=0"
        if scv is not None:
            script += " SQUARE_CORNER_VELOCITY=%.3f" % (scv,)
        self.gcode.run_script_from_command(script)
    def restore(self):
        names = (("VELOCITY", 'max_velocity'), ("ACCEL", 'max_accel'),
                 ("MINIMUM_CRUISE_RATIO", 'minimum_cruise_ratio'),
                 ("SQUARE_CORNER_VELOCITY", 'square_corner_velocity'))
        script = "SET_VELOCITY_LIMIT" + "".join(
            " %s=%.3f" % (param, self.saved[key])
            for param, key in names if key in self.saved)
        try:
            self.gcode.run_script_from_command(script)
        except Exception:
            logging.exception("%s: restoring %s failed", self.owner, script)
        if self.input_shaper is not None:
            try:
                self.input_shaper.enable_shaping()
            except Exception:
                logging.exception("%s: re-enabling input shaping failed",
                                  self.owner)
