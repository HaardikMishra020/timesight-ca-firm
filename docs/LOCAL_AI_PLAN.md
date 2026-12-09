# Local AI with open-source models: research and POC plan

**Ask (demo feedback, 9 Dec 2026):** show that Timesight can run on open-source models, with
Ollama, LangGraph and Hugging Face, on our own servers, so that both the AI and the data stay
in-house. Build general knowledge of applying open-source models to use cases.

**Decisions:**

- Deliver both a Timesight integration and a small, reusable learning sandbox.
- The target server is unknown, so plan for the development laptop and include sizing guidance.
- Python AI sidecar for LangGraph and Hugging Face.
- About one week.

## 1. Goals and success criteria

| #   | Goal                                          | Done when                                                                                                                              |
| --- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | Every Timesight AI task runs on a local model | Text extraction, layout mapping, client matching, category classification, Ask and summaries pass on Ollama, with no external call     |
| G2  | Semantic matching with local embeddings       | Client aliases and confirmed examples are embedded with a Hugging Face model into the existing pgvector tables and used for candidates |
| G3  | One real LangGraph workflow                   | Text extraction runs as a graph with an extract, validate and repair loop, behind the existing gateway                                 |
| G4  | Evidence, not opinion                         | A benchmark compares Groq with 2–3 local models on the 25 example emails: accuracy, JSON validity, latency                             |
| G5  | Knowledge others can reuse                    | A research write-up and a sandbox of 4 short, runnable examples                                                                        |
| G6  | Data residency                                | With the local profile, no request leaves the machine. Verified with outbound network blocked                                          |

**Non-goals for this week:** fine-tuning, multi-GPU serving, production hardening of the sidecar.

## 2. What does not change

Local models are just another provider behind the existing AI gateway. Every existing safeguard
stays as it is:

- **Validation:** strict zod schemas, evidence quotes checked against the email, picks limited to
  candidate lists, AI confidence capped at 0.9, and numbers in AI wording checked against SQL.
- **Numbers:** reports and arithmetic still come from SQL only.
- **No workarounds:** a weaker model may produce more review items, never more auto-confirmed
  mistakes. Validation is not loosened to make a small model pass.
- **Privacy:** raw email content stays out of logs on the sidecar too.

## 3. Starting point (checked 9 Dec 2026)

**Development machine:**

- NVIDIA RTX 4050 Laptop GPU with 6 GB of GPU memory, 16 GB of RAM, Intel Core 5 210H, 142 GB
  free disk, Windows 11.
- Python 3.13 is installed; Ollama is not.

**Timesight:**

- **OpenAI-compatible adapter** (`apps/api/src/ai/openai-compatible.ts`) already accepts
  `http://localhost` base URLs. Ollama serves an OpenAI-compatible API at
  `http://localhost:11434/v1`, so G1 may need only configuration, plus fixes for whatever
  differs.
- **Embedding tables** `embedding_models` and `text_embeddings` (pgvector, one row per client
  alias or learned example, per model) already exist from migration 0001 and are empty. G2 needs
  no schema change.
- **Measurement tooling:** `test/email-scenarios.int.spec.ts` (25 scenarios) and
  `pnpm pilot:eval` (golden labels) give an evaluation base.

## 4. Target architecture

```
                       ┌────────────────────────────── one server, no outbound calls ─────────────────────────────┐
 Gmail ──► Worker ──►  │ AI gateway (unchanged checks)                                                            │
 Web  ──►  API    ──►  │   ├─ connection "Local Ollama"  ──► Ollama :11434 /v1 ──► GGUF models (Qwen, Llama, …)    │
                       │   └─ connection "Local sidecar" ──► Python sidecar :8100 /v1                              │
                       │                                        ├─ LangGraph graphs, exposed as model names        │
                       │                                        │    e.g. "timesight-extract-graph"                │
                       │                                        ├─ /embed  (sentence-transformers, Hugging Face)    │
                       │                                        └─ calls Ollama for generation                     │
                       │ PostgreSQL + pgvector (embeddings live next to the data)                                  │
                       └──────────────────────────────────────────────────────────────────────────────────────────┘
```

**Why this shape:**

- **One adapter.** The sidecar speaks the same OpenAI-compatible protocol, so Timesight needs no
  new provider adapter for chat. A LangGraph workflow appears to the gateway as a "model" and is
  routed per task in Settings, like any other.
- **One small new client for embeddings.** `/embed` returns vectors; Timesight stores them in
  pgvector itself.
- **Reusable for other projects.** The sidecar is a standalone FastAPI service, so a future use
  case can reuse the same local stack.
- **Contained.** The sidecar and Ollama bind to `127.0.0.1` only. Hugging Face runs offline
  (`HF_HUB_OFFLINE=1`) after the first model download.

## 5. Model choices (candidates; confirm the current versions on day 1)

6 GB of GPU memory fits roughly a 7–8B model at 4-bit quantization with a modest context, or a
3–4B model comfortably.

| Role                       | Candidates                                                                                      | Notes                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Main LLM (JSON extraction) | Qwen2.5 7B Instruct (Q4_K_M), Llama 3.1 8B Instruct (Q4_K_M)                                    | Qwen is known for good structured output and has an Apache 2.0 license. Llama 8B fits tightly. |
| Fast or small LLM          | Qwen2.5 3B, Llama 3.2 3B, Phi-3.5-mini                                                          | For matching and classification, where prompts are short                                       |
| Embeddings                 | `BAAI/bge-small-en-v1.5` (384 dimensions), `intfloat/multilingual-e5-small`, `nomic-embed-text` | Multilingual helps with Indian names and Hinglish ("Sharma ji ka kaam")                        |
| Non-LLM baseline           | A Hugging Face zero-shot classifier (an NLI model) for categories                               | Shows when a small classic model is enough                                                     |

The Ollama library and Hugging Face move fast; newer families may beat these. Day 1 starts by
checking what is current and noting each model's license (Apache 2.0 or MIT vs the Llama
community license) for the write-up.

**Downloads needed (to be approved before downloading):**

- Ollama for Windows (about 1 GB).
- Two or three GGUF models, about 2–5 GB each.
- One or two embedding models, under 0.5 GB.
- Python packages: FastAPI, LangGraph, sentence-transformers and PyTorch with CUDA (about 3 GB).

The total is roughly 10–15 GB of the 142 GB free.

## 6. Work plan (5 days)

### Day 1: Ollama on every task (G1, G6)

1. **Set up Ollama.** Install it, pull the candidate models and restrict it to localhost
   (`OLLAMA_HOST=127.0.0.1`).
2. **Connect it.** In Settings, add an OpenAI-compatible connection at
   `http://localhost:11434/v1`, test it and route all tasks to it.
3. **Run and fix the gaps.** Run the 25 scenario emails and the Ask and summary flows. Expected
   gaps to fix in the adapter, with tests:
   - **Schemas:** `json_schema` support on Ollama's OpenAI endpoint. The existing fallback to
     `json_object` may be enough, or the native `format` option may be needed.
   - **Timing:** the 60-second gateway timeout and `max_tokens` for slower local generation.
   - **Keys:** a placeholder API key, because Ollama ignores keys.
4. **Prove residency.** Block outbound network for Node and repeat the run.

### Day 2: Python sidecar and local embeddings (G2)

1. **Create the sidecar.** Add `services/ai-sidecar/` (FastAPI, managed with `uv`): `/health`,
   `/embed` (sentence-transformers on the GPU) and an OpenAI-compatible `/v1/chat/completions`
   that passes through to Ollama.
2. **Store embeddings.** Add a Timesight embedding client and a backfill job that embeds every
   client alias and learned example into `text_embeddings`, with a model row in
   `embedding_models`. New aliases and examples are embedded when they are created.
3. **Use them.** Add the vector neighbours to the client-candidate list in `ai-assist.ts`, keeping
   the cap, the tie rule and the threshold. Category classification receives the nearest confirmed
   examples.
4. **Test.** Add Jest tests with a fake embedding service.

### Day 3: LangGraph extraction graph (G3)

The graph, in the sidecar, is exposed as model `timesight-extract-graph`:

```
extract (LLM) ──► validate (deterministic: schema, quotes in email, hours in quote)
     ▲                    │ ok ──► classify categories (LLM, from the fixed list) ──► return JSON
     └── repair (LLM, given the validation errors; at most 2 rounds) ◄── failed
```

- **Why LangGraph:** it shows the core idea of state, conditional edges, a bounded retry loop and
  deterministic tools inside an agent flow.
- **Validation still runs in Timesight.** The sidecar's validation only improves the first-pass
  success rate; Timesight still validates the final output as it does today.
- **Tests:** graph unit tests in Python (pytest), plus a Timesight integration test against a
  recorded sidecar response.

### Day 4: Benchmark (G4)

A script runs the same scenario emails through each configuration: Groq (baseline), Qwen 7B,
Llama 8B, a 3B model, and the LangGraph graph over the best local model. It reports:

| Metric                                                  | Why                                   |
| ------------------------------------------------------- | ------------------------------------- |
| Field accuracy (client, hours, date, category)          | Quality                               |
| Correct auto-confirmations and wrong auto-confirmations | The safety metric that matters        |
| JSON validity and evidence-rejection rate               | How well the model follows the format |
| Review rate                                             | How much work is left for people      |
| Latency per email (p50, p95), GPU memory                | Feasibility on the hardware           |

Results go in `docs/LOCAL_AI.md` as a table, with a recommendation for each task.

### Day 5: Sandbox and write-up (G5)

- **Sandbox** (`local-ai-lab/`, kept separate from the app):
  1. `01_ollama_structured_output`: prompting a local model for schema-valid JSON, and how to
     validate it.
  2. `02_local_rag_pgvector`: Hugging Face embeddings, pgvector and retrieval-augmented answers
     over sample documents.
  3. `03_langgraph_agent`: tools, a conditional loop and a human-approval step (interrupt and
     resume).
  4. `04_hf_pipelines`: zero-shot classification and entity extraction with `transformers`, plus
     a note on quantization (GGUF vs GPTQ vs AWQ).
- **Write-up** (`docs/LOCAL_AI.md`): how it works, the benchmark results, model licenses, serving
  options, server sizing, security notes and the next steps.
- **Demo:** turn off the network and process an email end to end.

## 7. Serving options and server sizing (research for the write-up)

| Option                      | Best for                                           | Notes                                                                     |
| --------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------- |
| **Ollama**                  | Development, small teams, quick model switching    | Simple; serves GGUF through llama.cpp; OpenAI-compatible API              |
| **llama.cpp server**        | CPU-only or edge servers                           | Lowest overhead; same model files                                         |
| **vLLM**                    | Production with a GPU and many concurrent requests | High throughput and native structured output; Linux only (WSL on Windows) |
| **Hugging Face TGI or TEI** | Production LLM serving and embedding serving       | Docker-first; TEI suits embeddings well                                   |

Rough sizing for a future server, to be validated by the day-4 measurements:

| Workload                                   | Suggested hardware                                             |
| ------------------------------------------ | -------------------------------------------------------------- |
| One firm, tens of emails a day, 7–8B model | One GPU with 12–16 GB, or a strong CPU with 32 GB RAM (slower) |
| Several firms or larger models (14–32B)    | One GPU with 24–48 GB                                          |
| High concurrency and 70B-class models      | 80 GB GPUs or several GPUs, with vLLM                          |

## 8. Risks

| Risk                                                               | Mitigation                                                                                  |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Small local models make more extraction errors                     | Validation sends them to review; the benchmark measures it; per-task routing can mix models |
| 6 GB of GPU memory limits model size and context                   | 4-bit quantization; 3B models for short tasks; keep prompts short                           |
| Ollama's OpenAI endpoint lacks a feature (for example json_schema) | Use the existing json_object fallback, or the native Ollama API in the sidecar              |
| Slower responses hit the 60-second timeout                         | A configurable timeout for local connections                                                |
| Model licences restrict commercial use                             | Prefer Apache 2.0 or MIT models; record each licence in the write-up                        |
| Python sidecar adds an operational piece                           | Optional: Ollama alone covers G1; the sidecar is needed only for embeddings and LangGraph   |

## 9. Open questions for later

- Which server (GPU or CPU, memory) will host production? This decides between Ollama and vLLM
  and the model size.
- Should local and cloud AI be selectable per firm or per task in production, or local only?
- Is fine-tuning on the firm's confirmed entries in scope later? A small LoRA adapter on a 7B
  model could raise accuracy; the review queue already produces labelled data.
