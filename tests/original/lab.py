from contextlib import contextmanager
from http.cookies import SimpleCookie
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Lock, Thread
from urllib.parse import urlsplit
import json
import sys


@contextmanager
def hosting(root):
    root = Path(root).resolve()
    manifest = json.loads((root/'lab.json').read_text(encoding='utf-8'))
    notes = manifest['notes']
    denied = False
    approved = []
    lock = Lock()

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args):
            super().__init__(*args, directory=str(root))

        def log_message(self, *args):
            pass

        def is_reviewer(self):
            session = SimpleCookie(self.headers.get('Cookie', ''))
            role = session.get('sample_project')
            return role is not None and role.value=='alpha'

        def state(self):
            return {'withdrawn':denied, 'approved':approved[:]}

        def reply(self,status,result):
            body = json.dumps(result, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header('Content-Type','application/json')
            self.send_header('Cache-Control','no-store')
            self.send_header('Content-Length',str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = urlsplit(self.path).path
            if path in ('/', '/index.html', '/app.js') or path=='/sample-bundle.json' and (root/'sample-bundle.json').is_file():
                super().do_GET()
                return
            if not path.startswith('/materials/'):
                self.reply(404, {})
                return
            if not self.is_reviewer():
                self.reply(403, {})
                return
            name = path.removeprefix('/materials/')
            with lock:
                if name=='state':
                    result=self.state()
                elif name=='collection':
                    result={key:text for key,text in notes.items() if key!='E17' or not denied}
                elif name in notes and (name!='E17' or not denied):
                    result={name:notes[name]}
                else:
                    result=None
            self.reply(404 if result is None else 200, result or {})

        def do_POST(self):
            nonlocal denied
            if not self.is_reviewer():
                self.reply(403, {})
                return
            path = urlsplit(self.path).path
            if path=='/materials/withdraw':
                with lock:
                    denied=True
                    result=self.state()
                self.reply(200,result)
                return
            if path!='/materials/confirm':
                self.reply(404,{})
                return
            try:
                submission=json.loads(self.rfile.read(int(self.headers.get('Content-Length',0))))
                slot=submission['card']
            except (ValueError, KeyError, TypeError):
                self.reply(400,{})
                return
            with lock:
                if denied:
                    status=409
                elif slot not in ('one','two') or slot=='one' and submission.get('qualified') is not True:
                    status=422
                else:
                    if slot not in approved:
                        approved.append(slot)
                    status=200
                result=self.state()
            self.reply(status,result)

        def do_HEAD(self):
            self.reply(405,{})

    with ThreadingHTTPServer(('127.0.0.1',0),Handler) as server:
        thread=Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join()


if __name__=='__main__':
    with hosting(sys.argv[1] if len(sys.argv)>1 else 'dist') as url:
        print(url,flush=True)
        Event().wait()
