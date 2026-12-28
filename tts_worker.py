# Persistent edge-tts worker.
#
# One Python process stays alive across TTS requests with a single asyncio loop,
# avoiding both interpreter startup delay and repeated ProactorEventLoop teardown.
#
# Protocol with the Node server (server.mjs):
#   Node -> worker stdin : one JSON object per line  {"text", "voice", "rate"}
#   Node <- worker stdout : one framed MP3 per request  [4-byte big-endian length][MP3 bytes]
import asyncio
import json
import sys

import edge_tts


def write_frame(data):
    sys.stdout.buffer.write(len(data).to_bytes(4, "big") + data)
    sys.stdout.buffer.flush()


async def read_request(loop):
    line = await loop.run_in_executor(None, sys.stdin.buffer.readline)
    if not line:
        return None
    try:
        return json.loads(line.decode("utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError):
        return {}


async def synthesize(req):
    text = (req.get("text") or "").strip()
    if not text:
        return b""
    voice = req.get("voice") or "en-US-AvaMultilingualNeural"
    rate = req.get("rate") or "+0%"
    comm = edge_tts.Communicate(text, voice, rate=rate)
    out = bytearray()
    async for chunk in comm.stream():
        if chunk.get("type") == "audio":
            out.extend(chunk["data"])
    return bytes(out)


async def main_async():
    loop = asyncio.get_running_loop()
    while True:
        req = await read_request(loop)
        if req is None:
            break
        try:
            data = await synthesize(req)
            write_frame(data)
        except Exception as exc:
            print(f"tts_worker: {exc}", file=sys.stderr, flush=True)
            write_frame(b"")


if __name__ == "__main__":
    asyncio.run(main_async())
