"""HTTP server for ZONOS3-Small on one Hopper GPU. It knows no GPU company.

Two routes: GET /health and POST /v1/audio/speech (the field names of the authors' zonos3-serve, plus
ref_audio_codes). It exists because zonos3-serve takes a voice only as sound or as a file on its disk.

It keeps nothing of a request: no voice registry, no file, no access log, and an error is logged by its type only.
It has no key check of its own: the company's proxy refuses a caller before a request reaches it.

Settings (environment): ZONOS3_ARTIFACT (folder with the native weights), ZONOS3_PRECISION (q8, nvfp4, bf16), PORT.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import dataclasses
import logging
import os
import time
from typing import Annotated, Literal

import torch
import uvicorn
from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from zonos3 import audio
from zonos3.engine import Engine, Voice
from zonos3.sampling import AUDIO_DEFAULT
from zonos3.stream import Audio

MAX_INPUT_CHARS = 1000
MAX_AUDIO_SECONDS = 120.0
MAX_REQUEST_SECONDS = 180.0
MAX_REF_SECONDS = 60
MAX_REF_FRAMES = MAX_REF_SECONDS * 15
MAX_REF_BASE64 = 16 * 1024 * 1024
CODEBOOK_SIZE = 4096
SAMPLE_RATE = 44_100
REF_RMS = 0.1  # -20 dB

log = logging.getLogger("genesis.zonos3")

Code = Annotated[int, Field(ge=0, lt=CODEBOOK_SIZE)]
Frame = Annotated[list[Code], Field(min_length=10, max_length=10)]


class Speech(BaseModel):
    # An unknown field is refused: a misspelled voice field would otherwise speak with a random voice.
    model_config = ConfigDict(extra="forbid")

    input: str = Field(min_length=1, max_length=MAX_INPUT_CHARS)
    model: str | None = None
    voice: Literal["default"] = "default"
    ref_audio: str | None = Field(None, max_length=MAX_REF_BASE64)
    ref_audio_codes: list[Frame] | None = Field(None, min_length=15, max_length=MAX_REF_FRAMES)
    ref_text: str | None = Field(None, max_length=MAX_INPUT_CHARS)
    language: str | None = Field(None, max_length=64)
    instructions: str | None = Field(None, max_length=MAX_INPUT_CHARS)
    response_format: Literal["wav", "pcm", "mp3", "opus", "flac"] = "wav"
    stream: bool = True
    seed: int | None = Field(None, ge=0, lt=2**63)
    # Classifier-free guidance scales (1 = off), as in the authors' server. Absent: the engine's own default.
    reference_cfg: float | None = Field(None, ge=1.0, le=5.0)
    instruction_cfg: float | None = Field(None, ge=1.0, le=5.0)
    tag_cfg: float | None = Field(None, ge=1.0, le=5.0)


class Refused(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def refusal(status: int, message: str) -> JSONResponse:
    return JSONResponse({"error": {"message": message}}, status)


def sound_of(engine: Engine, codes: list[list[int]]) -> torch.Tensor:
    """The sound that the codes of a voice stand for, by the engine's own decoder.

    The model takes codes as a voice too, and speaks 18 to 30 dB too quietly then: its checkpoint was made for the
    latents of a sound. The decoder has one worker thread and stream, and `_call` is the door to it.
    """
    codec = engine.replicas[0].codec
    decoder = codec.decoder
    frames = torch.tensor(codes, dtype=torch.long).T.unsqueeze(0)

    def decoded() -> torch.Tensor:
        # The gain keeps loud speech from clipping in an answer. A voice is taken at its own level.
        return (decoder.decode(frames)[0] / decoder.headroom_gain).float().cpu()

    return codec._call(decoded).clamp(-1.0, 1.0)


def leveled(wave: torch.Tensor) -> torch.Tensor:
    """A quiet recording gives a quiet voice, so every voice is taken at the same loudness."""
    loud = wave.square().mean().sqrt()
    top = wave.abs().max()

    if loud < 1e-5:
        raise Refused(400, "the voice is silent")

    return wave * min(REF_RMS / float(loud), 0.95 / float(top))


def reference(engine: Engine, body: Speech) -> list[Voice]:
    if body.ref_audio and body.ref_audio_codes:
        raise Refused(400, "give ref_audio or ref_audio_codes, not both")

    if body.ref_audio_codes:
        return [engine.voice(leveled(sound_of(engine, body.ref_audio_codes)), SAMPLE_RATE, body.ref_text)]

    if not body.ref_audio:
        return []

    try:
        wave, rate = audio.decode_any(base64.b64decode(body.ref_audio, validate=True))
    except (binascii.Error, ValueError) as e:
        raise Refused(400, "ref_audio is not base64 sound") from e

    if wave.shape[-1] > rate * MAX_REF_SECONDS:
        raise Refused(400, f"ref_audio is longer than {MAX_REF_SECONDS} s")

    return [engine.voice(leveled(wave), rate, body.ref_text)]


def sampling(seed: int | None):
    if seed is None:
        return None

    return dataclasses.replace(AUDIO_DEFAULT, seed=seed)


def start_speech(engine: Engine, body: Speech):
    return engine.speak(
        body.input,
        voices=reference(engine, body),
        instructions=body.instructions,
        language=body.language,
        sampling=sampling(body.seed),
        max_seconds=MAX_AUDIO_SECONDS,
        **body.model_dump(include={"reference_cfg", "instruction_cfg"}, exclude_none=True),
        # Measured in the trial: the engine's default of 1.5 gave no sound at all for "[whispering] ...".
        tag_cfg=body.tag_cfg or 1.0,
    )


def create_app(engine: Engine) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.exception_handler(RequestValidationError)
    async def invalid(_: Request, exc: RequestValidationError):
        # Never the input itself: pydantic's own message would echo the text and the voice back.
        first = exc.errors()[0]
        return refusal(400, f"{'.'.join(str(p) for p in first['loc'][1:])}: {first['type']}")

    @app.get("/health")
    async def health():
        if reason := engine.health():
            return JSONResponse({"status": "failed", "reason": reason}, 503)

        return {"status": "ok"}

    @app.post("/v1/audio/speech")
    async def speech(body: Speech):
        began = time.monotonic()
        stream = None
        started = False

        try:
            stream = await run_in_threadpool(start_speech, engine, body)
            events = stream.__aiter__()
            head = await asyncio.wait_for(anext(events, None), MAX_REQUEST_SECONDS)
            started = True
        except Refused as e:
            return refusal(e.status, str(e))
        except Exception as e:
            log.error("speech failed before sound: %s", type(e).__name__)
            return refusal(500, f"the engine failed: {type(e).__name__}")
        finally:
            # Ending the wait does not end the engine's work: without this the request keeps its slot.
            if not started and stream is not None:
                stream.cancel()

        encoder = audio.Encoder(body.response_format, None, stream=body.stream)

        async def encoded():
            event = head

            try:
                while event is not None:
                    if isinstance(event, Audio) and (data := encoder.feed(event.pcm)):
                        yield data

                    left = MAX_REQUEST_SECONDS - (time.monotonic() - began)
                    event = await asyncio.wait_for(anext(events, None), left)

                if data := encoder.close():
                    yield data
            finally:
                stream.cancel()

        headers = {"x-sample-rate": str(encoder.sample_rate)}

        if body.stream:
            return StreamingResponse(encoded(), media_type=encoder.content_type, headers=headers)

        try:
            data = b"".join([part async for part in encoded()])
        except Exception as e:
            log.error("speech failed after its start: %s", type(e).__name__)
            return refusal(500, f"the engine failed: {type(e).__name__}")

        return Response(data, media_type=encoder.content_type, headers=headers)

    return app


def main() -> None:
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(name)s %(message)s")
    began = time.monotonic()
    engine = Engine.load(
        os.environ["ZONOS3_ARTIFACT"],
        precision=os.environ.get("ZONOS3_PRECISION", "q8"),
        max_streams=4,
        max_queue=8,
    )
    print(f"engine loaded in {time.monotonic() - began:.1f} s", flush=True)
    # The port opens only now, so the company sends no request to a server that cannot answer it.
    uvicorn.run(
        create_app(engine),
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "8000")),
        access_log=False,
        log_level="warning",
    )


if __name__ == "__main__":
    main()
