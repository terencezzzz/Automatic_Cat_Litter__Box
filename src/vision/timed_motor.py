"""Camera-only MotorTest adapter with a manual web button.

A serial fault requires a process restart. Automatic cycles ('ca') need a fresh
camera clearance; manual cycles ('r') come from the Cleaning page button and
are stopped if the camera sees a cat.
"""
from collections import deque
from threading import RLock
from time import monotonic, sleep, strftime

MANUAL_FALLBACK = 15  # seconds before an unfinished manual cycle unlocks the button


class TimedMotor:
    def __init__(self, link):
        self.link = link
        self.running = False
        self.manual = False
        self.blocked = False
        self.started_at = 0.0
        self.lock = RLock()
        self.result = 'Ready'
        self.log = deque(maxlen=8)

    def verify(self):
        deadline = monotonic() + 6
        self.link.reset_input_buffer()
        while monotonic() < deadline:
            self.link.write(b's\n')
            for _ in range(4):
                reply = self.link.readline().strip()
                if reply == b'pawlog-motortest-v1':
                    return
                if not reply:
                    break
            sleep(.15)
        raise RuntimeError('No MotorTest identification received. Check the Uno port and upload the updated MotorTest.ino.')

    def _note(self, message):
        self.result = message
        self.log.appendleft(f'{strftime("%H:%M:%S")}  {message}')

    def _drain(self):
        """Read Arduino replies. Call with the lock held."""
        while self.link.in_waiting:
            message = self.link.readline().strip()
            if not message:
                break
            text = message.decode('ascii', 'replace')
            self._note('Arduino: ' + text)
            if message.startswith((b'Cycle finished', b'Cancelled')):
                if self.running and not self.manual:
                    print('MotorTest timed cycle finished. Check tray position.', flush=True)
                self.running = self.manual = False
            elif message.startswith(b'Busy') and self.manual:
                self.running = self.manual = False
            elif message.startswith((b'Camera timeout', b'Automatic start blocked', b'Busy')):
                self.blocked = True
                self.stop()
        if self.manual and monotonic() - self.started_at > MANUAL_FALLBACK:
            self.running = self.manual = False

    def observe(self, present, captured_at):
        with self.lock:
            if not self.running:
                return
            self._drain()
            if not self.running:
                return
            if self.manual:
                if present is True:
                    self._note('Cat detected. Motor stopped.')
                    self.stop()
            elif present is False and monotonic() - captured_at < 1:
                self.link.write(b'c\n')
            else:
                self.blocked = True
                self.stop()

    def start(self, captured_at):
        with self.lock:
            if self.blocked or self.running or monotonic() - captured_at >= 1:
                return False
            self.running = True
            self.manual = False
            self.started_at = monotonic()
            self.link.write(b'ca\n')
            self._note('Automatic cycle started')
            return True

    def run_once(self):
        """Manual cycle from the web button."""
        with self.lock:
            self._drain()
            if self.running:
                return False
            try:
                self.link.write(b'r\n')
            except OSError:
                self._note('USB write failed. Check the cable.')
                return False
            self.running = self.manual = True
            self.started_at = monotonic()
            self._note('Run command sent')
            return True

    def stop(self):
        with self.lock:
            self.running = self.manual = False
            self.link.write(b'x\n')

    def stop_button(self):
        with self.lock:
            try:
                self.stop()
            except OSError:
                self._note('USB write failed. Check the cable.')
                return
            self._note('Stop command sent')

    def snapshot(self):
        with self.lock:
            try:
                self._drain()
            except OSError:
                self._note('USB read failed. Check the cable.')
            return dict(motor='Running' if self.running else 'Ready', result=self.result,
                        canRun=not self.running, catPresent=None, log=list(self.log))
