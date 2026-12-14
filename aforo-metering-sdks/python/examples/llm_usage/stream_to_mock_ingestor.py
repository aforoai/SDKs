"""Meters a fake streamed OpenAI call end to end, with no network and no keys.

    pip install -e ".[dev]" openai     # from the python/ directory
    python examples/llm_usage/stream_to_mock_ingestor.py

It starts the repo's mock ingestor (needs node) and a local server that
answers like OpenAI from contract/llm-fixtures/openai-chat-stream.sse, wraps a
real ``openai`` client, streams one completion, and prints the compound event
and the per-token-type rows the mock ingestor stored.
"""

from __future__ import annotations

import json
import subprocess
import shutil
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from openai import OpenAI

from aforo.llm import AforoLlmMeter, aforo_context, customer_from_context

REPO = Path(__file__).resolve().parents[3]
FIXTURE = (REPO / "contract" / "llm-fixtures" / "openai-chat-stream.sse").read_bytes()


class FakeOpenAI(BaseHTTPRequestHandler):
    """A stand-in for api.openai.com: every chat request gets the recorded stream."""

    def do_POST(self):  # noqa: N802
        self.rfile.read(int(self.headers.get("content-length") or 0))
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("content-length", str(len(FIXTURE)))
        self.end_headers()
        self.wfile.write(FIXTURE)

    def log_message(self, *args):
        pass


def main() -> None:
    provider = ThreadingHTTPServer(("127.0.0.1", 0), FakeOpenAI)
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    provider_url = f"http://127.0.0.1:{provider.server_address[1]}/v1"

    node = shutil.which("node")
    if node is None:
        raise SystemExit("node is needed to run the mock ingestor")
    mock = subprocess.Popen([node, str(REPO / "mock-ingestor" / "bin" / "mock-ingestor.mjs"), "--port", "0"],
                            stdout=subprocess.PIPE, text=True)
    ingestor_url = json.loads(mock.stdout.readline())["url"]

    try:
        # The local fake stands in for api.openai.com, whose response ids are trusted;
        # without trusted_response_id_hosts its calls would each get a new correlation id.
        meter = AforoLlmMeter(api_key="sk_test_example", base_url=ingestor_url, allow_insecure_http=True,
                              trusted_response_id_hosts=["127.0.0.1"])
        client = meter.wrap_openai(OpenAI(api_key="not-a-real-key", base_url=provider_url),
                                   customer=customer_from_context)

        with aforo_context(customer_id="cust_example", session_id="conversation_1"):
            stream = client.chat.completions.create(
                model="gpt-4.1", messages=[{"role": "user", "content": "Why is the sky blue?"}], stream=True)
            text = "".join(chunk.choices[0].delta.content or "" for chunk in stream if chunk.choices)
        print("model answered:", text)

        meter.shutdown()
        with urllib.request.urlopen(ingestor_url + "/__control/state") as response:
            state = json.loads(response.read())
        print("compound event:", json.dumps(state["compoundEvents"][0], indent=2))
        print("stored rows:")
        for row in state["measurements"]:
            print(f"  {row['tokenType']:<11} {row['quantity']:>5}  {row['metricName']}  (key {row['key']})")
    finally:
        mock.terminate()
        provider.shutdown()


if __name__ == "__main__":
    main()
