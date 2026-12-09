from fastapi.testclient import TestClient

from app.main import app, get_embedder


class FakeEmbedder:
    name = "fake-model"
    dimensions = 3

    def __init__(self) -> None:
        self.seen: list[str] = []

    def embed(self, texts: list[str]) -> list[list[float]]:
        self.seen.extend(texts)
        return [[1.0, 0.0, float(len(text))] for text in texts]


def client_with(fake: FakeEmbedder) -> TestClient:
    app.dependency_overrides[get_embedder] = lambda: fake
    return TestClient(app)


def test_health() -> None:
    assert TestClient(app).get("/health").json() == {"status": "ok"}


def test_embed_returns_one_vector_per_text_with_model_and_dimensions() -> None:
    fake = FakeEmbedder()
    response = client_with(fake).post("/embed", json={"texts": ["Sharma & Sons", "Mehta Traders"]})
    assert response.status_code == 200
    body = response.json()
    assert body["model"] == "fake-model"
    assert body["dimensions"] == 3
    assert len(body["vectors"]) == 2


def test_embed_squashes_whitespace_and_trims_long_text() -> None:
    fake = FakeEmbedder()
    client_with(fake).post("/embed", json={"texts": ["  Gupta \n  Textiles  ", "x" * 2000]})
    assert fake.seen[0] == "Gupta Textiles"
    assert len(fake.seen[1]) == 512


def test_embed_rejects_empty_and_oversized_batches() -> None:
    client = client_with(FakeEmbedder())
    assert client.post("/embed", json={"texts": []}).status_code == 422
    assert client.post("/embed", json={"texts": ["a"] * 257}).status_code == 422
