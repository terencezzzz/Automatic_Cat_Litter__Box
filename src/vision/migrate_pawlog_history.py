"""Import existing hosted visit metadata into D1 without moving photos."""
import json
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from src.vision.upload_pawlog import ENDPOINT, KEY


def migrate():
    key = KEY.read_text(encoding='utf-8').strip()
    cursor = None
    total = 0
    while True:
        url = ENDPOINT.replace('/api/vision-visits', '/api/history-migrate')
        if cursor:
            url += '?' + urlencode({'cursor': cursor})
        request = Request(url, data=b'', method='POST', headers={
            'Authorization': 'Bearer ' + key, 'User-Agent': 'PawLog-Monitor/1.0'})
        with urlopen(request, timeout=60) as response:
            page = json.load(response)
        total += page['imported']
        cursor = page['cursor']
        if not cursor:
            break
    print(f'Imported {total} existing visits into History database. Photos preserved.')


if __name__ == '__main__':
    migrate()
