"""Timesight AI sidecar: open-source models served next to Timesight on our own server.

Day 2: text embeddings with a Hugging Face sentence-transformers model. Timesight sends short texts
(client aliases, names as an employee wrote them) and gets vectors back for similarity search in
PostgreSQL (pgvector). Texts are never logged or stored here.
"""

from __future__ import annotations

import os
from functools import lru_cache
from typing import Protocol

from fastapi import Depends, FastAPI
from pydantic import BaseModel, Field

MODEL_NAME = os.environ.get("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5")
MAX_TEXTS = 256
MAX_CHARS = 512


class Embedder(Protocol):
    name: str
    dimensions: int

    def embed(self, texts: list[str]) -> list[list[float]]: ...


class SentenceTransformerEmbedder:
    """Loads the model once. After the first download it is read from the local Hugging Face cache;
    set HF_HUB_OFFLINE=1 on a server so it never reaches the internet."""

    def __init__(self, name: str) -> None:
        from sentence_transformers import SentenceTransformer

        self.name = name
        self._model = SentenceTransformer(name, device=os.environ.get("EMBEDDING_DEVICE", "cpu"))
        self.dimensions = int(self._model.get_sentence_embedding_dimension())

    def embed(self, texts: list[str]) -> list[list[float]]:
        # Unit-length vectors: cosine similarity is then a plain dot product.
        vectors = self._model.encode(texts, normalize_embeddings=True, batch_size=64)
        return [[round(float(x), 6) for x in vector] for vector in vectors]


@lru_cache(maxsize=1)
def get_embedder() -> Embedder:
    return SentenceTransformerEmbedder(MODEL_NAME)


class EmbedRequest(BaseModel):
    texts: list[str] = Field(min_length=1, max_length=MAX_TEXTS)


class EmbedResponse(BaseModel):
    model: str
    dimensions: int
    vectors: list[list[float]]


app = FastAPI(title="Timesight AI sidecar", version="0.1.0", docs_url=None, redoc_url=None)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/embed/info")
def embed_info(embedder: Embedder = Depends(get_embedder)) -> dict[str, object]:
    return {"model": embedder.name, "dimensions": embedder.dimensions}


@app.post("/embed", response_model=EmbedResponse)
def embed(request: EmbedRequest, embedder: Embedder = Depends(get_embedder)) -> EmbedResponse:
    texts = [" ".join(text.split())[:MAX_CHARS] for text in request.texts]
    return EmbedResponse(model=embedder.name, dimensions=embedder.dimensions, vectors=embedder.embed(texts))
