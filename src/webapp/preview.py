"""Local PawLog dashboard with optional camera and USB monitoring.

Run: python -m src.webapp.preview
"""
import argparse
import json
import re
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Lock, Thread
from urllib.parse import urlsplit

WEB = Path(__file__).resolve().parent
VISITS = WEB.parents[1] / 'outputs' / 'vision'
VISIT_ID = re.compile(r'auto-\d{8}-\d{6}-\d{6}')
IMAGES = ('cat.jpg', 'waste-original.png', 'detection.jpg')
EXTRA_IMAGES = ('waste-extra-1.jpg', 'waste-extra-2.jpg')
# Local dashboard copy of the cat profiles and visit assignments (the hosted site keeps them in D1).
IDENTITIES = VISITS / '.pawlog-identities.json'
CAT_ID = re.compile(r'[A-Za-z0-9-]{1,64}')
PHOTO = re.compile(r'data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}|/static/assets/[a-z0-9-]+\.(jpg|png)')
identity_lock = Lock()
LOCAL_HOSTS = ('127.0.0.1', 'localhost', '[::1]')


def load_identities():
    try:
        data = json.loads(IDENTITIES.read_text(encoding='utf-8'))
        if isinstance(data.get('cats'), list) and isinstance(data.get('assignments'), dict):
            return data
    except (OSError, ValueError, AttributeError):
        pass
    return {'cats': [], 'assignments': {}}


def save_identities(data):
    VISITS.mkdir(parents=True, exist_ok=True)
    pending = IDENTITIES.with_suffix('.tmp')
    pending.write_text(json.dumps(data), encoding='utf-8')
    pending.replace(IDENTITIES)


def valid_cat(cat):
    if not isinstance(cat, dict):
        return None
    name = cat.get('name').strip() if isinstance(cat.get('name'), str) else ''
    breed = cat.get('breed').strip() if isinstance(cat.get('breed'), str) else ''
    photo = cat.get('photo') if isinstance(cat.get('photo'), str) else ''
    age = cat.get('age')
    age = None if age in ('', None) else age
    if not name or len(name) > 60 or len(breed) > 60:
        return None
    if age is not None and (isinstance(age, bool) or not isinstance(age, (int, float)) or not 0 <= age <= 35):
        return None
    if photo and (len(photo) > 250_000 or not PHOTO.fullmatch(photo)):
        return None
    return {'name': name, 'age': '' if age is None else age, 'breed': breed, 'photo': photo}


def visit_records():
    records = []
    assignments = load_identities()['assignments']
    for folder in sorted(VISITS.glob('auto-*'), reverse=True):
        if not VISIT_ID.fullmatch(folder.name) or folder.is_symlink():
            continue
        try:
            report = json.loads((folder / 'result.json').read_text(encoding='utf-8'))
            captured_at = report['waste_photo_at']
            detected = report['waste_detected']
            if not isinstance(captured_at, str) or not isinstance(detected, bool):
                continue
            if not all((folder / name).is_file() for name in IMAGES):
                continue
        except (OSError, ValueError, KeyError, TypeError):
            continue
        records.append({'id': folder.name, 'capturedAt': captured_at, 'wasteDetected': detected,
                        'catId': assignments.get(folder.name, '')})
        presence = report.get('observed_presence_seconds')
        if isinstance(presence, (int, float)) and not isinstance(presence, bool):
            records[-1]['presenceSeconds'] = presence
        try:
            observation = json.loads((folder / '.pawlog-health-observation.json').read_text(encoding='utf-8'))
            if isinstance(observation, dict):
                records[-1]['observation'] = observation
        except (OSError, ValueError):
            pass
    return records


class PreviewHandler(SimpleHTTPRequestHandler):
    def send_json(self, payload, status=200):
        data = json.dumps(payload).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def local_origin(self):
        # Any loopback name is fine (127.0.0.1, localhost, [::1]); the exact
        # Host + Origin match still blocks other websites and DNS rebinding.
        port = self.server.server_port
        host = self.headers.get('Host', '')
        if host not in {f'{name}:{port}' for name in LOCAL_HOSTS} or self.headers.get('Origin') != f'http://{host}':
            self.send_json({'error': f'Open PawLog on this PC at http://127.0.0.1:{port} or http://localhost:{port}.'}, 403)
            return False
        return True

    def read_json(self, limit):
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            length = 0
        if not 0 < length <= limit:
            self.send_json({'error': 'Invalid request size'}, 413)
            return None
        try:
            return json.loads(self.rfile.read(length))
        except ValueError:
            self.send_json({'error': 'Invalid JSON'}, 400)
            return None

    def do_PUT(self):
        if not self.local_origin():
            return
        path = urlsplit(self.path).path
        parts = path.split('/')
        if len(parts) == 4 and parts[1:3] == ['api', 'cats'] and CAT_ID.fullmatch(parts[3]):
            body = self.read_json(300_000)
            if body is None:
                return
            cat = valid_cat(body)
            if cat is None:
                self.send_json({'error': 'Invalid cat profile'}, 400)
                return
            with identity_lock:
                data = load_identities()
                others = [item for item in data['cats'] if item.get('id') != parts[3]]
                if len(others) >= 20:
                    self.send_json({'error': 'Too many cats'}, 409)
                    return
                existing = next((index for index, item in enumerate(data['cats']) if item.get('id') == parts[3]), None)
                if existing is None:
                    data['cats'].append({'id': parts[3], **cat})
                else:
                    data['cats'][existing] = {'id': parts[3], **cat}
                save_identities(data)
            self.send_json({'id': parts[3]})
            return
        if len(parts) == 5 and parts[1:3] == ['api', 'vision-visits'] and VISIT_ID.fullmatch(parts[3]) and parts[4] == 'cat':
            body = self.read_json(200)
            if body is None:
                return
            cat_id = body.get('catId') if isinstance(body, dict) else None
            if cat_id != '' and (not isinstance(cat_id, str) or not CAT_ID.fullmatch(cat_id)):
                self.send_json({'error': 'Invalid cat'}, 400)
                return
            if not (VISITS / parts[3] / 'result.json').is_file():
                self.send_json({'error': 'Visit not found'}, 404)
                return
            with identity_lock:
                data = load_identities()
                if cat_id and not any(item.get('id') == cat_id for item in data['cats']):
                    self.send_json({'error': 'Cat not found'}, 404)
                    return
                if cat_id:
                    data['assignments'][parts[3]] = cat_id
                else:
                    data['assignments'].pop(parts[3], None)
                save_identities(data)
            self.send_json({'id': parts[3], 'catId': cat_id})
            return
        self.send_json({'error': 'Not found'}, 404)

    def do_POST(self):
        if not self.local_origin():
            return
        cleaning = self.server.cleaning or self.server.demo
        if not cleaning or self.path not in ('/api/local/run', '/api/local/stop'):
            self.send_json({'error': 'USB controls are unavailable.'}, 404)
        elif self.path == '/api/local/stop':
            getattr(cleaning, 'stop_button', cleaning.stop)()
            self.send_json({'message': 'Stop requested'})
        elif cleaning.run_once():
            self.send_json({'message': 'Start requested'})
        elif cleaning is self.server.demo:
            self.send_json({'error': 'Motor is busy or the Arduino is not connected.'}, 409)
        else:
            self.send_json({'error': 'Start blocked. Check the camera, occupancy sensor and tray position.'}, 409)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/api/local/device':
            cleaning = self.server.cleaning or self.server.demo
            self.send_json(cleaning.snapshot() if cleaning else {})
            return
        if path == '/api/vision-visits':
            self.send_json(visit_records())
            return
        if path == '/api/cats':
            self.send_json(load_identities()['cats'])
            return
        if path.startswith('/visit-image/'):
            parts = path.split('/')
            if len(parts) == 4 and VISIT_ID.fullmatch(parts[2]) and parts[3] in IMAGES + EXTRA_IMAGES:
                image = VISITS / parts[2] / parts[3]
                if image.is_file() and image.resolve() == image:
                    data = image.read_bytes()
                    self.send_response(200)
                    self.send_header('Content-Type', self.guess_type(str(image)))
                    self.send_header('Content-Length', str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
            self.send_error(404)
            return
        if path in ('/', '/index.html'):
            self.path = '/templates/index.html'
        elif not path.startswith('/static/'):
            self.send_error(404)
            return
        resolved = Path(self.translate_path(self.path)).resolve()
        allowed = (WEB / 'templates' / 'index.html',)
        if resolved not in allowed and not resolved.is_relative_to(WEB / 'static'):
            self.send_error(404)
            return
        super().do_GET()

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Security-Policy', "default-src 'self'; img-src 'self' blob: data: http: https:; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        super().end_headers()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8080)
    parser.add_argument('--camera', help='ESP32-CAM LAN address')
    ports = parser.add_mutually_exclusive_group()
    ports.add_argument('--arduino', help='USB port for PawLogController, e.g. COM3')
    ports.add_argument('--motor-test', metavar='COM_PORT', help='Start one timed MotorTest cycle after each camera-confirmed visit')
    ports.add_argument('--demo-motor', metavar='COM_PORT',
                       help='Demo mode: enable the Cleaning page button to run the MotorTest or LimitSwitchMotor sketch')
    parser.add_argument('--empty-range', nargs=2, type=int, metavar=('MIN_CM', 'MAX_CM'))
    parser.add_argument('--auto-clean', action='store_true')
    parser.add_argument('--sync', action=argparse.BooleanOptionalAction, default=None,
                        help='Sync completed visits to hosted PawLog when monitoring (enabled by default)')
    args = parser.parse_args()
    if args.arduino and (not args.camera or not args.empty_range):
        parser.error('--arduino requires --camera and a measured --empty-range')
    if args.motor_test and (not args.camera or args.auto_clean):
        parser.error('--motor-test requires --camera and enables its own automatic mode')
    if args.empty_range and (not args.arduino or not 2 <= args.empty_range[0] < args.empty_range[1] <= 400):
        parser.error('--empty-range requires --arduino and increasing bounds from 2 to 400 cm')
    if args.auto_clean and not args.arduino:
        parser.error('--auto-clean requires --arduino')
    if args.sync and not args.camera:
        parser.error('--sync requires --camera')

    server = ThreadingHTTPServer(('127.0.0.1', args.port), partial(PreviewHandler, directory=str(WEB)))
    server.cleaning = None
    server.demo = None
    workers = []
    done = Event()
    link = None
    motor = None
    if args.demo_motor:
        import sys

        sys.path.insert(0, str(WEB.parent / 'vision'))
        from demo_motor import DemoMotor

        server.demo = DemoMotor(args.demo_motor)
        workers.append(Thread(target=server.demo.loop, daemon=True))
    if args.camera:
        from .vision import camera_address, fetch_photo
        import sys

        sys.path.insert(0, str(WEB.parent / 'vision'))
        from monitor_camera import cv2, monitor
        import numpy as np

        source = camera_address(args.camera)

        def fetch(source):
            return cv2.imdecode(np.frombuffer(fetch_photo(source), dtype=np.uint8), cv2.IMREAD_COLOR)

        if args.arduino:
            from cleaning import Cleaning

            server.cleaning = Cleaning(args.arduino, args.empty_range)
            workers.append(Thread(target=server.cleaning.loop, daemon=True))
        def monitor_camera():
            options = dict(cleaning=server.cleaning, automatic=args.auto_clean,
                           stop=done, sync=args.sync is not False, fetch=fetch)
            try:
                monitor(source, timed_motor=motor, **options)
            finally:
                if motor:
                    motor.stop()

        workers.append(Thread(target=monitor_camera, daemon=True))
    started_workers = []
    try:
        if args.motor_test:
            import serial
            from timed_motor import TimedMotor

            try:
                link = serial.Serial(args.motor_test, 9600, timeout=.25, write_timeout=.2)
                motor = TimedMotor(link)
                motor.verify()
            except (OSError, RuntimeError) as error:
                parser.exit(1, f'MotorTest ({args.motor_test}): {error}\n')
            print(f'MotorTest verified on {args.motor_test}.', flush=True)
            server.demo = motor
        print(f'PawLog UI preview: http://127.0.0.1:{args.port}', flush=True)
        if server.demo:
            print(f'Motor button: open http://127.0.0.1:{args.port}/#cleaning', flush=True)
        print('Local vision records are loaded from outputs/vision. Ctrl+C to stop.', flush=True)
        for worker in workers:
            worker.start()
            started_workers.append(worker)
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        done.set()
        if server.cleaning:
            server.cleaning.closed.set()
        if server.demo:
            server.demo.closed.set()
        for worker in started_workers:
            worker.join(timeout=2)
        if link is not None:
            link.close()
        server.server_close()


if __name__ == '__main__':
    main()
