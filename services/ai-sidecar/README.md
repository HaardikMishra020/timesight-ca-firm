# Timesight AI sidecar

A small Python service that runs open-source models next to Timesight, on our own server.

- **Day 2:** `POST /embed`, text embeddings from a Hugging Face sentence-transformers model
  (`BAAI/bge-small-en-v1.5`, MIT licence, 384 dimensions, CPU). Timesight uses them to suggest
  clients by meaning ("the cloth mill people" → the textile clients). A client found only this way
  is always a suggestion for review, never auto-confirmed.
- **Day 3:** `POST /v1/chat/completions` with model `timesight-extract-graph`, a LangGraph flow
  (extract → check → repair, at most 2 rounds) on the local Ollama model, in the OpenAI shape.

Texts sent to the sidecar are not logged or stored.

## Run

```powershell
cd services/ai-sidecar
python -m pip install --user uv     # once
python -m uv sync                   # creates .venv and installs packages
python -m uv run uvicorn app.main:app --host 127.0.0.1 --port 8100 --no-access-log
```

The first start downloads the model (~130 MB) into the Hugging Face cache. After that, set
`HF_HUB_OFFLINE=1` so it never reaches the internet. On a server without internet, copy the cache
folder (`%USERPROFILE%\.cache\huggingface`, `~/.cache/huggingface` on Linux) from a machine that has it.

Then, in `apps/api/.env`: `EMBEDDING_SERVICE_URL=http://127.0.0.1:8100`, and restart the API and
worker. Client aliases are embedded automatically the next time an email needs AI matching.

| Setting            | Default                  | Meaning                                                                                     |
| ------------------ | ------------------------ | ------------------------------------------------------------------------------------------- |
| `EMBEDDING_MODEL`  | `BAAI/bge-small-en-v1.5` | Any sentence-transformers model on Hugging Face                                             |
| `EMBEDDING_DEVICE` | `cpu`                    | `cuda` with a CUDA build of PyTorch                                                         |
| `OLLAMA_URL`       | `http://127.0.0.1:11434` | Ollama server used by the graph                                                             |
| `GRAPH_LLM`        | `qwen3.5:4b`             | Ollama model the graph calls; a request for `timesight-extract-graph:<model>` picks another |

## Endpoints

| Method | Path                   | Purpose                                                    |
| ------ | ---------------------- | ---------------------------------------------------------- |
| GET    | `/health`              | Liveness                                                   |
| GET    | `/embed/info`          | Model name and dimensions                                  |
| POST   | `/v1/chat/completions` | model `timesight-extract-graph` (OpenAI shape)             |
| POST   | `/embed`               | `{"texts": [...]}` (1–256, 512 chars each) → `{"vectors"}` |

## Test

```powershell
python -m uv run pytest -q
```
