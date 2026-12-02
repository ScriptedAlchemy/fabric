import json
import os
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer

instance = str(uuid.uuid4())
calls = 0

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        global calls
        calls += 1
        body = json.dumps(dict(runtime="python", pid=os.getpid(), instance=instance, calls=calls)).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

server = HTTPServer(("127.0.0.1", 8080), Handler)
with open("/tmp/service-ready", "w") as ready:
    print("ready", file=ready)
server.serve_forever()
