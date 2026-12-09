"""Timesight AI sidecar: open-source models served next to Timesight on our own server.

Day 2: text embeddings with a Hugging Face sentence-transformers model. Timesight sends short texts
(client aliases, names as an employee wrote them) and gets vectors back for similarity search in
PostgreSQL (pgvector).
Day 3: a LangGraph extraction flow offered as an OpenAI-compatible model (`timesight-extract-graph`)
that calls the local Ollama model, checks its answer and asks it to repair problems.
Texts are never logged or stored here.
"""

from __future__ import annotations

import os
import time
import uuid
from functools import lru_cache
from typing import Protocol

import httpx
from fastapi import Depends, FastAPI
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.graph import Llm, run_extraction

MODEL_NAME = os.environ.get("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5")
MAX_TEXTS = 256
MAX_CHARS = 512
GRAPH_MODEL = "timesight-extract-graph"
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
GRAPH_LLM = os.environ.get("GRAPH_LLM", "qwen3.5:4b")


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


def ollama_llm(max_tokens: int = 2048, model: str | None = None) -> Llm:
    """The graph's LLM: the local Ollama model, with thinking off and the caller's JSON schema."""

    def call(messages, response_format):
        body = {
            "model": model or GRAPH_LLM,
            "messages": messages,
            "temperature": 0,
            "max_completion_tokens": max_tokens,
            "reasoning_effort": "none",
        }
        if response_format:
            body["response_format"] = response_format
        response = httpx.post(f"{OLLAMA_URL}/v1/chat/completions", json=body, timeout=180)
        response.raise_for_status()
        data = response.json()
        usage = data.get("usage") or {}
        content = data["choices"][0]["message"].get("content") or ""
        return content, int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0)

    return call


def get_llm_factory():
    return ollama_llm


@app.post("/v1/chat/completions")
def chat_completions(body: dict, llm_factory=Depends(get_llm_factory)):
    """OpenAI Chat Completions shape, so Timesight's existing adapter can call the graph."""
    # "timesight-extract-graph" uses GRAPH_LLM; "timesight-extract-graph:qwen2.5:7b" picks the Ollama model.
    requested = str(body.get("model") or "")
    name, _, llm_model = requested.partition(":")
    if name != GRAPH_MODEL:
        return JSONResponse({"error": {"message": f"Unknown model; this server offers {GRAPH_MODEL}"}}, 404)
    messages = [
        {"role": str(m.get("role")), "content": str(m.get("content") or "")}
        for m in body.get("messages") or []
        if isinstance(m, dict)
    ]
    if not messages:
        return JSONResponse({"error": {"message": "messages are required"}}, 400)
    max_tokens = int(body.get("max_completion_tokens") or body.get("max_tokens") or 2048)
    try:
        state = run_extraction(llm_factory(max_tokens, llm_model or None), messages, body.get("response_format"))
    except httpx.HTTPError:
        return JSONResponse({"error": {"message": "The local model is not reachable"}}, 503)
    return {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": requested,
        "choices": [{"index": 0, "message": {"role": "assistant", "content": state["answer"]}, "finish_reason": "stop"}],
        "usage": {
            "prompt_tokens": state["prompt_tokens"],
            "completion_tokens": state["completion_tokens"],
            "total_tokens": state["prompt_tokens"] + state["completion_tokens"],
        },
        # Not part of the OpenAI shape; adapters ignore it. Node names and counts only, no content.
        "graph": {"trace": state["trace"], "repairs": state["repairs"], "open_problems": len(state["problems"])},
    }
