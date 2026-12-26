"""Recognize one WAV using an already cached, trusted GigaAM v4 RNNT checkpoint."""
from pathlib import Path
import contextlib
import sys
import wave

cache = Path(sys.argv[1]).expanduser().resolve()
model = "v4_rnnt"
for name in (f"{model}.ckpt", f"{model}_e2e_tokenizer.model", f"{model}_raw_tokenizer.model"):
    if not (cache / name).is_file():
        raise SystemExit("Local GigaAM cache is incomplete")

with contextlib.redirect_stdout(sys.stderr):
    import gigaam
    import torch

    torch.set_num_threads(4)

    def offline_file(_url, path):
        if not Path(path).is_file():
            raise FileNotFoundError("Required file is missing from the local cache")
        return path

    def local_pcm(path):
        # The board writes canonical PCM WAV, so the adapter needs no ffmpeg process.
        with wave.open(path, "rb") as audio:
            if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, 16000):
                raise ValueError("Expected 16 kHz mono PCM16")
            frames = audio.getnframes()
            if not 0 < frames <= 480000:
                raise ValueError("Recording duration is out of bounds")
            pcm = bytearray(audio.readframes(frames))
        return torch.frombuffer(pcm, dtype=torch.int16).float() / 32768

    gigaam.model.load_audio = local_pcm

    # GigaAM 1.0 uses this helper for its named model and both tokenizer files.
    gigaam._download_file = offline_file
    recognizer = gigaam.load_model(model, download_root=str(cache), device="cpu", fp16_encoder=False)
    result = recognizer.transcribe(sys.argv[2])
    if isinstance(result, dict):
        result = result["e2e"]

print(result.text)
