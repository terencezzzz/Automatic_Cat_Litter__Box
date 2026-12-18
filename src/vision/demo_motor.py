"""Manual motor button for prototype demos.

Works with the MotorTest or LimitSwitchMotor sketch on the Uno (9600 baud):
r = run one cycle, x = stop. No camera or occupancy check: the person pressing
the button must watch the tray.
"""
from collections import deque
from threading import Event, Lock
from time import monotonic, strftime

RUNNING = ('tilting', 'pause', 'returning', 'tilt reached', 'tilt already active')
FINISHED = ('cycle finished', 'return timer finished', 'cancelled', 'fault')
RUN_FALLBACK = 20  # seconds without a finish message before the button unlocks again


class DemoMotor:
    def __init__(self, port):
        self.port = port
        self.lock = Lock()
        self.closed = Event()
        self.link = None
        self.status = 'Disconnected'
        self.result = 'Connecting to Arduino…'
        self.log = deque(maxlen=8)
        self.started_at = 0.0

    def _note(self, message):
        self.result = message
        self.log.appendleft(f'{strftime("%H:%M:%S")}  {message}')

    def snapshot(self):
        with self.lock:
            return dict(motor=self.status, result=self.result, canRun=self.status == 'Ready',
                        catPresent=None, demo=True, port=self.port, log=list(self.log))

    def _send(self, command):
        try:
            self.link.write(command)
            return True
        except Exception:  # noqa: BLE001 - any serial failure means the link is gone
            self._note('USB write failed. Check the cable.')
            return False

    def run_once(self):
        with self.lock:
            if self.status != 'Ready' or self.link is None or not self._send(b'r\n'):
                return False
            self.status = 'Running'
            self.started_at = monotonic()
            self._note('Run command sent')
            return True

    def stop(self):
        with self.lock:
            if self.link is None:
                return False
            sent = self._send(b'x\n')
            if sent:
                self._note('Stop command sent')
            return sent

    def _handle(self, text):
        lower = text.lower()
        self._note('Arduino: ' + text)
        if lower.startswith(RUNNING):
            self.status = 'Running'
            self.started_at = monotonic()
        elif lower.startswith(FINISHED):
            self.status = 'Ready'

    def loop(self):
        import serial

        while not self.closed.is_set():
            try:
                with serial.Serial(self.port, 9600, timeout=.2, write_timeout=.5) as link:
                    # Opening the port resets the Uno; give it time to boot.
                    if self.closed.wait(2):
                        break
                    link.reset_input_buffer()
                    with self.lock:
                        self.link = link
                        self.status = 'Ready'
                        self._note(f'Connected on {self.port}')
                    while not self.closed.is_set():
                        line = link.readline().decode('ascii', 'replace').strip()
                        with self.lock:
                            if line:
                                self._handle(line)
                            elif self.status == 'Running' and monotonic() - self.started_at > RUN_FALLBACK:
                                self.status = 'Ready'
                    try:
                        link.write(b'x\n')
                    except Exception:  # noqa: BLE001
                        pass
            except Exception:  # noqa: BLE001 - port missing, unplugged or busy
                pass
            with self.lock:
                if self.status != 'Disconnected':
                    self._note('Arduino disconnected. Reconnecting…')
                elif not self.log:
                    self.result = f'Cannot open {self.port}. Check the USB port and close Serial Monitor.'
                self.link = None
                self.status = 'Disconnected'
            self.closed.wait(2)
