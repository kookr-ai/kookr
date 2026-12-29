import importlib.util
import sys
import types
from pathlib import Path

import pytest
import torch
from fastapi.testclient import TestClient


def load_server_module():
    sys.modules.setdefault("torchaudio", types.ModuleType("torchaudio"))

    pocket_tts = types.ModuleType("pocket_tts")
    pocket_tts.TTSModel = object
    sys.modules["pocket_tts"] = pocket_tts

    server_path = Path(__file__).parents[1] / "src" / "server.py"
    spec = importlib.util.spec_from_file_location("tts_server", server_path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def server():
    return load_server_module()


class FakeModel:
    device = torch.device("cpu")
    sample_rate = 24_000

    def __init__(self):
        self.voice_calls = []
        self.generate_calls = []

    def get_state_for_audio_prompt(self, voice):
        self.voice_calls.append(voice)
        return {"voice": voice}

    def generate_audio(self, voice_state, text, *, frames_after_eos):
        self.generate_calls.append((voice_state, text, frames_after_eos))
        return torch.zeros(24, dtype=torch.float32)


@pytest.mark.parametrize("text", ["", "   ", "\n\t"])
def test_synthesize_rejects_blank_text_before_model_work(server, text):
    fake_model = FakeModel()
    server.model = fake_model

    response = TestClient(server.app).post("/synthesize", json={"text": text})

    assert response.status_code == 400
    assert "must not be blank" in response.json()["detail"]
    assert fake_model.voice_calls == []
    assert fake_model.generate_calls == []


def test_synthesize_rejects_text_above_configured_character_limit(server, monkeypatch):
    fake_model = FakeModel()
    server.model = fake_model
    monkeypatch.setattr(server, "MAX_TEXT_LENGTH", 4)

    response = TestClient(server.app).post("/synthesize", json={"text": "abcde"})

    assert response.status_code == 413
    assert response.json()["detail"] == "Text exceeds maximum length of 4 characters"
    assert fake_model.voice_calls == []
    assert fake_model.generate_calls == []


def test_maximum_text_length_is_configurable_from_environment(monkeypatch):
    monkeypatch.setenv("TTS_MAX_TEXT_LENGTH", "123")

    server = load_server_module()

    assert server.MAX_TEXT_LENGTH == 123


def test_synthesize_accepts_text_at_configured_character_limit(server, monkeypatch):
    fake_model = FakeModel()
    server.model = fake_model
    monkeypatch.setattr(server, "MAX_TEXT_LENGTH", 4)

    response = TestClient(server.app).post("/synthesize", json={"text": "éabc"})

    assert response.status_code == 200
    assert response.json()["audioBase64"]
    assert response.json()["durationMs"] == pytest.approx(1.0)
    assert fake_model.generate_calls == [({"voice": "alba"}, "éabc", None)]


class FakeKokoroResult:
    def __init__(self, audio):
        self.audio = audio


class FakeKokoroPipeline:
    """Stands in for kokoro.KPipeline: one result per call, 12 samples each, plus one empty result."""

    def __init__(self):
        self.calls = []

    def __call__(self, text, *, voice, speed):
        self.calls.append((text, voice, speed))
        return [
            FakeKokoroResult(torch.zeros(12, dtype=torch.float32)),
            FakeKokoroResult(None),
            FakeKokoroResult(torch.zeros(12, dtype=torch.float32)),
        ]


@pytest.mark.parametrize("voice", ["af_heart", "af_sky", "af_sarah"])
def test_kokoro_voices_are_synthesized_by_kokoro_not_pocket(server, voice):
    fake_model = FakeModel()
    fake_pipeline = FakeKokoroPipeline()
    server.model = fake_model
    server.kokoro_pipeline = fake_pipeline

    response = TestClient(server.app).post("/synthesize", json={"text": "Tests pass. It is merged.", "voice": voice})

    assert response.status_code == 200
    # Softened text, the requested voice, and the pace the voices were chosen at.
    assert fake_pipeline.calls == [("Tests pass... It is merged.", voice, 0.88)]
    # Two 12-sample chunks at 24 kHz; the empty result is skipped.
    assert response.json()["durationMs"] == pytest.approx(1.0)
    assert response.json()["audioBase64"]
    assert fake_model.voice_calls == []
    assert fake_model.generate_calls == []


@pytest.mark.parametrize("voice", ["alba", "marius"])
def test_allowed_pocket_voices_still_go_to_pocket(server, voice):
    fake_model = FakeModel()
    fake_pipeline = FakeKokoroPipeline()
    server.model = fake_model
    server.kokoro_pipeline = fake_pipeline

    response = TestClient(server.app).post("/synthesize", json={"text": "Tests pass. It is merged.", "voice": voice})

    assert response.status_code == 200
    assert fake_pipeline.calls == []
    # Pocket gets the text as written: the softening is a Kokoro rule.
    assert fake_model.generate_calls == [({"voice": voice}, "Tests pass. It is merged.", None)]


def test_voice_file_inside_voices_dir_is_canonicalized_and_cached(server, monkeypatch, tmp_path):
    voices_dir = tmp_path / "voices"
    voices_dir.mkdir()
    (voices_dir / "sub").mkdir()
    clip = voices_dir / "custom.mp3"
    clip.write_bytes(b"fake-audio")
    monkeypatch.setattr(server, "VOICES_DIR", voices_dir)
    fake_model = FakeModel()
    server.model = fake_model
    client = TestClient(server.app)

    res1 = client.post("/synthesize", json={"text": "Hello.", "voice": str(clip)})
    res2 = client.post("/synthesize", json={"text": "Again.", "voice": f"{voices_dir}/./sub/../custom.mp3"})
    res3 = client.post("/synthesize", json={"text": "Relative.", "voice": "custom.mp3"})

    assert res1.status_code == 200
    assert res2.status_code == 200
    assert res3.status_code == 200
    assert fake_model.voice_calls == [clip.resolve()]
    assert list(server.voice_states.keys()) == [str(clip.resolve())]


@pytest.mark.parametrize(
    "voice",
    [
        "/etc/passwd",
        "/clips/a-voice-that-is-not-on-disk.mp3",
        "does_not_exist_voice",
        "af_bella",
        "AF_HEART",
        "../outside.mp3",
        "notes.txt",
        "bad\x00name.mp3",
        "",
    ],
)
def test_disallowed_voices_return_uniform_400_without_touching_model(server, monkeypatch, tmp_path, voice):
    voices_dir = tmp_path / "voices"
    voices_dir.mkdir()
    (voices_dir / "notes.txt").write_text("secret")
    (tmp_path / "outside.mp3").write_bytes(b"outside")
    monkeypatch.setattr(server, "VOICES_DIR", voices_dir)
    fake_model = FakeModel()
    server.model = fake_model

    response = TestClient(server.app).post("/synthesize", json={"text": "Hello.", "voice": voice})

    assert response.status_code == 400
    assert response.json() == {"detail": "Unsupported voice"}
    assert fake_model.voice_calls == []
    assert fake_model.generate_calls == []


def test_symlink_escaping_voices_dir_and_non_regular_files_are_rejected(server, monkeypatch, tmp_path):
    voices_dir = tmp_path / "voices"
    voices_dir.mkdir()
    outside = tmp_path / "outside.mp3"
    outside.write_bytes(b"outside")
    escape = voices_dir / "escape.mp3"
    escape.symlink_to(outside)
    dir_with_ext = voices_dir / "dir.wav"
    dir_with_ext.mkdir()
    monkeypatch.setattr(server, "VOICES_DIR", voices_dir)
    fake_model = FakeModel()
    server.model = fake_model
    client = TestClient(server.app)

    for candidate in (str(escape), str(dir_with_ext)):
        response = client.post("/synthesize", json={"text": "Hello.", "voice": candidate})
        assert response.status_code == 400
        assert response.json() == {"detail": "Unsupported voice"}

    assert fake_model.voice_calls == []


def test_disallowed_voice_does_not_trigger_lazy_model_load(server, monkeypatch, tmp_path):
    monkeypatch.setattr(server, "VOICES_DIR", tmp_path)
    loads = []
    monkeypatch.setattr(server, "load_model", lambda: loads.append(1))
    server.model = None

    response = TestClient(server.app).post("/synthesize", json={"text": "Hello.", "voice": "/etc/passwd"})

    assert response.status_code == 400
    assert response.json() == {"detail": "Unsupported voice"}
    assert loads == []


@pytest.mark.parametrize("frames", [-999, -1, 51, 10_000_000])
def test_out_of_range_frames_after_eos_is_rejected(server, frames):
    fake_model = FakeModel()
    server.model = fake_model

    response = TestClient(server.app).post(
        "/synthesize",
        json={"text": "Hello.", "voice": "alba", "params": {"framesAfterEos": frames}},
    )

    assert response.status_code == 422
    assert fake_model.generate_calls == []


@pytest.mark.parametrize("frames", [0, 50])
def test_boundary_frames_after_eos_is_accepted(server, frames):
    fake_model = FakeModel()
    server.model = fake_model

    response = TestClient(server.app).post(
        "/synthesize",
        json={"text": "Hello.", "voice": "alba", "params": {"framesAfterEos": frames}},
    )

    assert response.status_code == 200
    assert fake_model.generate_calls == [({"voice": "alba"}, "Hello.", frames)]


def test_docker_compose_binds_tts_to_localhost_by_default():
    compose = (Path(__file__).parents[1] / "docker-compose.yml").read_text()
    assert '"${KOOKR_TTS_BIND_HOST:-127.0.0.1}:${KOOKR_TTS_PORT:-8004}:8000"' in compose


def test_pocket_requests_serialize_cuda_cpu_voice_loading_and_generation(server):
    import threading
    import time

    started_load = threading.Event()

    class CudaCheckedModel:
        sample_rate = 24_000

        def __init__(self):
            self.device = torch.device("cuda:0")
            self.moves = []
            self.in_flight = 0
            self.max_in_flight = 0
            self._state_lock = threading.Lock()

        def cpu(self):
            with self._state_lock:
                self.moves.append("cpu")
                self.device = torch.device("cpu")
            return self

        def to(self, device):
            with self._state_lock:
                self.moves.append(f"to({device})")
                self.device = torch.device(device)
            return self

        def get_state_for_audio_prompt(self, voice):
            with self._state_lock:
                self.in_flight += 1
                self.max_in_flight = max(self.max_in_flight, self.in_flight)
            try:
                if self.device.type != "cpu":
                    raise RuntimeError(f"Expected cpu during voice load, got {self.device}")
                started_load.set()
                time.sleep(0.05)
                return {"voice": voice}
            finally:
                with self._state_lock:
                    self.in_flight -= 1

        def generate_audio(self, voice_state, text, *, frames_after_eos):
            with self._state_lock:
                self.in_flight += 1
                self.max_in_flight = max(self.max_in_flight, self.in_flight)
            try:
                if self.device != torch.device("cuda:0"):
                    raise RuntimeError(f"Expected model on cuda:0, got {self.device}")
                time.sleep(0.02)
                return torch.zeros(24, dtype=torch.float32)
            finally:
                with self._state_lock:
                    self.in_flight -= 1

    fake_model = CudaCheckedModel()
    server.model = fake_model
    server.voice_states["marius"] = {"voice": "marius"}
    client = TestClient(server.app)
    results = {}

    def run_req(name, voice):
        results[name] = client.post("/synthesize", json={"text": f"Hello from {name}.", "voice": voice})

    thread_a = threading.Thread(target=run_req, args=("uncached", "alba"))
    thread_b = threading.Thread(target=run_req, args=("cached", "marius"))
    thread_a.start()
    assert started_load.wait(timeout=2.0)
    thread_b.start()
    thread_a.join(timeout=5.0)
    thread_b.join(timeout=5.0)

    assert not thread_a.is_alive() and not thread_b.is_alive()
    assert results["uncached"].status_code == 200, results["uncached"].text
    assert results["cached"].status_code == 200, results["cached"].text
    assert fake_model.moves == ["cpu", "to(cuda:0)"]
    assert fake_model.device == torch.device("cuda:0")
    assert fake_model.max_in_flight == 1


def test_pocket_restores_cuda_device_when_voice_load_fails(server):
    class FailingCudaModel:
        sample_rate = 24_000

        def __init__(self):
            self.device = torch.device("cuda:0")
            self.moves = []

        def cpu(self):
            self.moves.append("cpu")
            self.device = torch.device("cpu")
            return self

        def to(self, device):
            self.moves.append(f"to({device})")
            self.device = torch.device(device)
            return self

        def get_state_for_audio_prompt(self, voice):
            raise RuntimeError("decode failed")

        def generate_audio(self, voice_state, text, *, frames_after_eos):
            if self.device != torch.device("cuda:0"):
                raise RuntimeError(f"Expected model on cuda:0, got {self.device}")
            return torch.zeros(24, dtype=torch.float32)

    fake_model = FailingCudaModel()
    server.model = fake_model
    server.voice_states["marius"] = {"voice": "marius"}
    client = TestClient(server.app)

    failed = client.post("/synthesize", json={"text": "Hello.", "voice": "alba"})
    assert failed.status_code == 400
    assert fake_model.moves == ["cpu", "to(cuda:0)"]
    assert fake_model.device == torch.device("cuda:0")

    ok = client.post("/synthesize", json={"text": "Still works.", "voice": "marius"})
    assert ok.status_code == 200


@pytest.mark.parametrize(
    "text,expected",
    [
        ("One. Two.", "One... Two."),
        ("One.\nTwo.  Three", "One... Two... Three"),
        ("Version 2.5 is out", "Version 2.5 is out"),
        ("No full stop here", "No full stop here"),
    ],
)
def test_soften_for_kokoro_lengthens_only_the_pause_between_sentences(server, text, expected):
    assert server.soften_for_kokoro(text) == expected


@pytest.mark.parametrize(
    "raw,expected",
    [("1.0", 1.0), (" 0.95 ", 0.95), ("", 0.88), ("fast", 0.88), ("0", 0.88), ("-1", 0.88),
     ("nan", 0.88), ("inf", 0.88), ("-inf", 0.88), ("Infinity", 0.88)],
)
def test_kokoro_speed_comes_from_the_environment_and_a_bad_value_falls_back(monkeypatch, raw, expected):
    monkeypatch.setenv("TTS_KOKORO_SPEED", raw)

    server = load_server_module()

    assert server.KOKORO_SPEED == expected


def test_kokoro_speed_defaults_to_the_pace_the_voices_were_chosen_at(monkeypatch):
    monkeypatch.delenv("TTS_KOKORO_SPEED", raising=False)

    server = load_server_module()

    assert server.KOKORO_SPEED == 0.88


@pytest.mark.parametrize(
    "default_voice,expected",
    [("af_heart", ["kokoro"]), ("/app/voices/matilda.mp3", ["pocket"]), ("alba", ["pocket"])],
)
def test_only_the_engine_for_the_default_voice_loads_at_startup(server, monkeypatch, default_voice, expected):
    loaded = []
    monkeypatch.setattr(server, "DEFAULT_VOICE", default_voice)
    monkeypatch.setattr(server, "ensure_kokoro", lambda: loaded.append("kokoro"))
    monkeypatch.setattr(server, "ensure_pocket_model", lambda: loaded.append("pocket"))

    server.load_default_engine()

    assert loaded == expected


def test_default_voice_comes_from_the_environment(monkeypatch):
    monkeypatch.setenv("TTS_VOICE", "af_sky")

    server = load_server_module()

    assert server.DEFAULT_VOICE == "af_sky"


def test_health_is_ok_with_only_kokoro_loaded_and_503_with_neither(server):
    client = TestClient(server.app)
    server.model = None
    server.kokoro_pipeline = None
    assert client.get("/health").status_code == 503

    server.kokoro_pipeline = FakeKokoroPipeline()
    assert client.get("/health").status_code == 200


def test_health_lists_the_kokoro_voices_the_service_can_speak(server):
    server.model = FakeModel()
    server.kokoro_pipeline = None

    body = TestClient(server.app).get("/health").json()

    assert body == {"status": "ok", "kokoro_voices": ["af_heart", "af_sky", "af_sarah"]}


def test_a_kokoro_voice_that_yields_no_audio_is_a_server_error(server):
    class EmptyPipeline:
        def __call__(self, text, *, voice, speed):
            return [FakeKokoroResult(None)]

    server.kokoro_pipeline = EmptyPipeline()

    response = TestClient(server.app).post("/synthesize", json={"text": "Hello.", "voice": "af_heart"})

    assert response.status_code == 500
    assert "no audio" in response.json()["detail"]


def test_kokoro_audio_is_a_24_khz_wav_of_the_joined_chunks(server):
    import base64
    import io

    import scipy.io.wavfile

    server.kokoro_pipeline = FakeKokoroPipeline()

    response = TestClient(server.app).post("/synthesize", json={"text": "Hello.", "voice": "af_sky"})

    rate, samples = scipy.io.wavfile.read(io.BytesIO(base64.b64decode(response.json()["audioBase64"])))
    assert rate == 24_000
    assert len(samples) == 24


def test_kokoro_is_constructed_once_for_us_english_and_reused(server, monkeypatch):
    constructed = []

    class FakeKPipeline(FakeKokoroPipeline):
        def __init__(self, **kwargs):
            super().__init__()
            constructed.append(kwargs)

    kokoro = types.ModuleType("kokoro")
    kokoro.KPipeline = FakeKPipeline
    monkeypatch.setitem(sys.modules, "kokoro", kokoro)
    monkeypatch.setattr(server.torch.cuda, "is_available", lambda: False)
    server.kokoro_pipeline = None

    first = server.ensure_kokoro()
    second = server.ensure_kokoro()

    assert first is second
    assert constructed == [{"lang_code": "a", "repo_id": "hexgrad/Kokoro-82M", "device": "cpu"}]


def test_a_pocket_voice_loads_pocket_on_first_use(server, monkeypatch):
    fake_model = FakeModel()
    loads = []

    def fake_load():
        loads.append(1)
        server.model = fake_model

    server.model = None
    monkeypatch.setattr(server, "load_model", fake_load)
    client = TestClient(server.app)

    assert client.post("/synthesize", json={"text": "Hello.", "voice": "alba"}).status_code == 200
    assert client.post("/synthesize", json={"text": "Again.", "voice": "alba"}).status_code == 200
    assert loads == [1]
    assert [call[1] for call in fake_model.generate_calls] == ["Hello.", "Again."]


def test_a_failing_default_engine_stops_startup(server, monkeypatch):
    def boom():
        raise RuntimeError("no weights")

    monkeypatch.setattr(server, "DEFAULT_VOICE", "af_heart")
    monkeypatch.setattr(server, "ensure_kokoro", boom)

    with pytest.raises(RuntimeError, match="no weights"):
        server.load_default_engine()


def test_load_model_publishes_the_pocket_model_only_once_it_is_on_the_gpu(server, monkeypatch):
    seen_during_move = []

    class LoadedModel:
        device = torch.device("cpu")

        def cuda(self):
            # A concurrent request reads the global without the lock; mid-move it must
            # still see no model, not this half-moved one.
            seen_during_move.append(server.model)
            return on_gpu

    class OnGpu:
        device = "cuda:0"

    on_gpu = OnGpu()
    server.model = None
    monkeypatch.setattr(server, "TTSModel", types.SimpleNamespace(load_model=lambda **_: LoadedModel()))
    monkeypatch.setattr(server.torch.cuda, "is_available", lambda: True)

    server.load_model()

    assert seen_during_move == [None]
    assert server.model is on_gpu
