"""Compare Hugging Face embedding models for "which client did the employee mean?".

Run with the sidecar's environment (it has sentence-transformers):
    cd services/ai-sidecar
    python -m uv run python ../../local-ai-lab/embedding-compare.py

For each phrase, reports the top client and the margin between the right client and the best wrong
one (bigger is safer). Client names and phrases are synthetic.
"""

from __future__ import annotations

import time

from sentence_transformers import SentenceTransformer

CLIENTS = [
    "Gupta Associates",
    "Gupta Textiles Pvt Ltd",
    "Kapoor Textiles",
    "Mehta Traders",
    "Sharma & Sons",
    "Verma Logistics",
]
TEXTILES = {"Gupta Textiles Pvt Ltd", "Kapoor Textiles"}
# phrase -> set of acceptable clients
PHRASES = {
    "the cloth mill people": TEXTILES,
    "garment client": TEXTILES,
    "the transport company": {"Verma Logistics"},
    "the trucking guys": {"Verma Logistics"},
    "sharma ji's firm": {"Sharma & Sons"},
    "the trading firm": {"Mehta Traders"},
    "kapda mill wale": TEXTILES,  # Hinglish: the cloth mill folks
    "transport wale verma ji": {"Verma Logistics"},
    "sharma ji ka kaam": {"Sharma & Sons"},
    "mehta ji ki dukaan": {"Mehta Traders"},  # Mehta's shop
}
MODELS = {
    "BAAI/bge-small-en-v1.5": ("", ""),
    # e5 models expect these prefixes.
    "intfloat/multilingual-e5-small": ("query: ", "passage: "),
}


def main() -> None:
    for name, (query_prefix, passage_prefix) in MODELS.items():
        started = time.time()
        model = SentenceTransformer(name, device="cpu")
        loaded = time.time() - started
        clients = model.encode([passage_prefix + c for c in CLIENTS], normalize_embeddings=True)
        started = time.time()
        queries = model.encode([query_prefix + p for p in PHRASES], normalize_embeddings=True)
        per_text = (time.time() - started) / len(PHRASES) * 1000
        right_first = 0
        margins = []
        print(f"\n### {name}  (load {loaded:.1f} s, {per_text:.0f} ms per phrase, dims {clients.shape[1]})")
        for (phrase, good), vector in zip(PHRASES.items(), queries):
            scores = sorted(((float(vector @ c), n) for c, n in zip(clients, CLIENTS)), reverse=True)
            best_good = max(s for s, n in scores if n in good)
            best_bad = max(s for s, n in scores if n not in good)
            top = scores[0][1]
            right_first += top in good
            margins.append(best_good - best_bad)
            mark = "ok " if top in good else "MISS"
            print(f"  {mark} {phrase!r:28} top={top} ({scores[0][0]:.2f})  margin={best_good - best_bad:+.2f}")
        print(f"  right client first: {right_first}/{len(PHRASES)}, average margin {sum(margins) / len(margins):+.3f}")


if __name__ == "__main__":
    main()
