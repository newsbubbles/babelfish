#!/usr/bin/env python3
"""
Local sink for Babelfish debug records.

The extension runs in Firefox, whose console nobody else can read. With
"Send debug log to localhost" ticked in Settings, the background worker POSTs
one JSON record per API exchange here, and this appends them to
debug.log.jsonl next to the extension.

    python tools/debug-sink.py [--fresh]

Nothing leaves the machine. The port is only reachable from localhost, and the
extension only talks to it when the setting is on.
"""
import argparse
import datetime
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = 8816
LOG = Path(__file__).resolve().parent.parent / "debug.log.jsonl"


def summary(rec):
    """One readable line per record, for watching it live."""
    kind = rec.get("kind", "?")
    if kind == "reply":
        asked, got = rec.get("asked", 0), rec.get("got", 0)
        flag = "ok " if asked == got else "GAP"
        return (f"{flag} {got}/{asked} strings |{rec.get('tokens', 0)} tok"
                f" |finish={rec.get('finish') or '-'} |{rec.get('model') or '-'}")
    if kind == "run":
        return (f"RUN \"{rec.get('instruction', '')[:40]}\" |{rec.get('done', 0)}/{rec.get('total', 0)}"
                f" |{rec.get('failed', 0)} skipped |{rec.get('tokens', 0)} tok"
                f"{' |ABORTED' if rec.get('aborted') else ''}")
    if kind in ("http-error", "network-error"):
        return f"ERR {rec.get('status', '')} {str(rec.get('message', ''))[:120]}"
    return f"{kind}: {json.dumps(rec, ensure_ascii=False)[:160]}"


class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("access-control-allow-origin", "*")
        self.send_header("access-control-allow-headers", "content-type")
        self.send_header("access-control-allow-methods", "POST, GET, OPTIONS")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length)
        self.send_response(204)
        self._cors()
        self.end_headers()

        try:
            rec = json.loads(raw)
        except Exception:
            rec = {"kind": "unparsed", "raw": raw.decode("utf-8", "replace")}
        rec["at"] = datetime.datetime.now().isoformat(timespec="seconds")

        with LOG.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
        print(summary(rec), flush=True)

    def do_GET(self):
        body = LOG.read_bytes() if LOG.exists() else b"(nothing logged yet)\n"
        self.send_response(200)
        self.send_header("content-type", "text/plain; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass    # the summary line is the log


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fresh", action="store_true", help="truncate the log first")
    ap.add_argument("--port", type=int, default=PORT)
    args = ap.parse_args()

    if args.fresh and LOG.exists():
        LOG.unlink()

    print(f"babelfish debug sink on http://localhost:{args.port}  ->  {LOG}", flush=True)
    print("tick 'Send debug log to localhost' in the extension's Settings\n", flush=True)
    try:
        ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()
    except KeyboardInterrupt:
        print("\nstopped", flush=True)
        sys.exit(0)


if __name__ == "__main__":
    main()
