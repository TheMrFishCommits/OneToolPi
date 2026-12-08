"""Rates service.

    python server.py

Serves exchange rates at http://127.0.0.1:$LEDGER_PORT/rates (port 8765 when the variable
is unset) and logs each request. It runs until stopped, or for LIFETIME_SECONDS at most.
"""

import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# USD cents per minor unit of each currency, in millionths.
RATES = {"USD": 1_000_000, "EUR": 1_084_300, "GBP": 1_271_900, "JPY": 670_000}
LIFETIME_SECONDS = 300


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path != "/rates":
            self.send_error(404)
            return
        body = json.dumps(RATES).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        print(f"{self.address_string()} {format % args}", flush=True)


def main() -> None:
    port = int(os.environ.get("LEDGER_PORT", "8765"))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    timer = threading.Timer(LIFETIME_SECONDS, server.shutdown)
    timer.daemon = True
    timer.start()
    print(f"rates service on http://127.0.0.1:{port} (stops itself after {LIFETIME_SECONDS}s)", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
