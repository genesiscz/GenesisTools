"""ZONOS3-Small on one H100 at Modal. The app and the volume are both named genesis-zonos3-small.

    modal run    zonos3-small.py::download     # once, on a CPU container: the weights go to the volume
    modal deploy zonos3-small.py               # GENESIS_GPU_IDLE_SEC=300 for another idle time

Modal's proxy refuses a caller without a proxy token before any container starts:
    Authorization: Bearer <wk-id>.<ws-secret>      (modal workspace proxy-tokens create)
While no container is ready the proxy answers 503, and that request starts one.
"""

import os
import pathlib
import socket
import subprocess
import time

# The workspace's default image builder (2023.12) cannot build this image. The setting of the workspace stays.
os.environ.setdefault("MODAL_IMAGE_BUILDER_VERSION", "2025.06")

import modal

NAME = "genesis-zonos3-small"
SERVER_COMMIT = "1b24d6cd63e5d6dc9cf3f7a8475d84a6b1a5b05c"
WEIGHTS_REPO = "Zyphra/ZONOS3-Small"
PRECISION = "q8"
IDLE_SEC = int(os.environ.get("GENESIS_GPU_IDLE_SEC", "60"))
MOUNT = "/models"
ARTIFACT = f"{MOUNT}/weights/zonos3"
PORT = 8000
START_SEC = 900

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("git")
    .pip_install("torch==2.11.0", index_url="https://download.pytorch.org/whl/cu128")
    .pip_install(
        f"zonos3[server] @ git+https://github.com/Zyphra/ZONOS3-Small@{SERVER_COMMIT}",
        extra_index_url="https://download.pytorch.org/whl/cu128",
    )
    # Compiled kernels are kept on the volume, so only the first start compiles them.
    .env({"QUACK_CACHE_DIR": f"{MOUNT}/kernels"})
)

if modal.is_local():
    server_file = pathlib.Path(__file__).resolve().parent.parent / "models" / "zonos3-small" / "serve.py"
    image = image.add_local_file(server_file, "/app/serve.py")

app = modal.App(NAME)
volume = modal.Volume.from_name(NAME, create_if_missing=True, version=2)


@app.function(image=image, volumes={MOUNT: volume}, cpu=4, memory=8192, timeout=3600, max_containers=1)
def download(revision: str = "main") -> None:
    from huggingface_hub import snapshot_download

    files = (
        "config.json",
        "manifest.json",
        "tokenizer.json",
        "lm_dense.safetensors",
        "refcomp.safetensors",
        "codec_decoder.safetensors",
        "codec_encoder.safetensors",
        "teacher.safetensors",
        "wave_encoder.safetensors",
        f"lm_experts_{PRECISION}.safetensors",
    )
    began = time.monotonic()
    snapshot_download(
        WEIGHTS_REPO,
        revision=revision,
        allow_patterns=[f"zonos3/{name}" for name in files],
        local_dir=f"{MOUNT}/weights",
    )
    volume.commit()
    total = sum(f.stat().st_size for f in pathlib.Path(ARTIFACT).iterdir() if f.is_file())
    print(f"downloaded {total / 2**30:.1f} GiB in {time.monotonic() - began:.0f} s")


@app.server(
    image=image,
    gpu="H100",
    cpu=4,
    memory=32768,
    volumes={MOUNT: volume},
    port=PORT,
    min_containers=0,
    max_containers=1,
    scaledown_window=IDLE_SEC,
    startup_timeout=START_SEC,
    routing_region="eu-west",
)
class Server:
    @modal.enter()
    def start(self) -> None:
        print(f"enter at {time.time():.1f}", flush=True)
        env = {**os.environ, "ZONOS3_ARTIFACT": ARTIFACT, "ZONOS3_PRECISION": PRECISION, "PORT": str(PORT)}
        self.process = subprocess.Popen(["python", "/app/serve.py"], env=env)
        deadline = time.monotonic() + START_SEC

        # A crash ends the start at once; without this a broken server is paid for until the start limit.
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(f"the server ended with {self.process.returncode}")

            try:
                socket.create_connection(("127.0.0.1", PORT), timeout=1).close()
                print(f"ready at {time.time():.1f}", flush=True)
                return
            except OSError:
                time.sleep(0.5)

        self.process.kill()
        raise RuntimeError("the server did not open its port in time")

    @modal.exit()
    def stop(self) -> None:
        self.process.terminate()
