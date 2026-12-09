import json

from fastapi.testclient import TestClient

from app.graph import MAX_REPAIRS, find_problems, run_extraction
from app.main import GRAPH_MODEL, app, get_llm_factory

EMAIL = "Worked 3 hours on Sharma & Sons audit today. Then 1h call with Mehta Traders."
MESSAGES = [
    {"role": "system", "content": "Extract entries."},
    {"role": "user", "content": f"<categories>\n- Audit: audits\n</categories>\n<email>\n{EMAIL}\n</email>"},
]
SCHEMA = {
    "type": "object",
    "properties": {"entries": {"type": "array", "items": {"type": "object", "required": ["evidence"]}}},
    "required": ["entries"],
}
FORMAT = {"type": "json_schema", "json_schema": {"name": "timesheet_entries", "schema": SCHEMA}}


def entry(client, hours, evidence, description="work"):
    return {"client": client, "hours_text": hours, "evidence": evidence, "description": description}


def answer(*entries):
    return json.dumps({"entries": list(entries)})


GOOD = answer(
    entry("Sharma & Sons", "3 hours", "Worked 3 hours on Sharma & Sons audit today."),
    entry("Mehta Traders", "1h", "Then 1h call with Mehta Traders."),
)


class ScriptedLlm:
    def __init__(self, *replies: str) -> None:
        self.replies = list(replies)
        self.calls: list[list[dict]] = []

    def __call__(self, messages, response_format):
        self.calls.append(messages)
        return self.replies.pop(0), 100, 20


def test_a_good_first_answer_is_returned_without_repair():
    llm = ScriptedLlm(GOOD)
    state = run_extraction(llm, MESSAGES, FORMAT)
    assert state["trace"] == ["extract", "check"]
    assert state["answer"] == GOOD
    assert state["problems"] == []
    assert (state["prompt_tokens"], state["completion_tokens"]) == (100, 20)


def test_a_missing_client_is_repaired_with_the_problem_spelled_out():
    first = answer(
        entry(None, "3 hours", "Worked 3 hours on Sharma & Sons audit today."),
        entry("Mehta Traders", "1h", "Then 1h call with Mehta Traders."),
    )
    llm = ScriptedLlm(first, GOOD)
    state = run_extraction(llm, MESSAGES, FORMAT)
    assert state["trace"] == ["extract", "check", "repair", "check"]
    assert state["answer"] == GOOD and state["repairs"] == 1
    feedback = llm.calls[1][-1]["content"]
    assert "Entry 1: client is null" in feedback
    assert llm.calls[1][-2] == {"role": "assistant", "content": first}  # the model sees its own answer
    assert (state["prompt_tokens"], state["completion_tokens"]) == (200, 40)


def test_invented_evidence_and_hours_not_in_the_quote_are_problems():
    made_up = answer(
        entry("Sharma & Sons", "5 hours", "Worked 3 hours on Sharma & Sons audit today."),
        entry("Gupta", "2h", "Spent 2h on Gupta."),
    )
    problems = find_problems(made_up, EMAIL, SCHEMA, first_round=False)
    assert any('hours_text "5 hours"' in p for p in problems)
    assert any("Entry 2: evidence must be copied" in p for p in problems)


def test_a_client_not_written_in_its_evidence_is_a_problem():
    # qwen2.5:7b answered "Gupta Traders" for "worked with mehta traders".
    invented = answer(entry("Gupta Traders", "1h", "Then 1h call with Mehta Traders."))
    problems = find_problems(invented, EMAIL, SCHEMA, first_round=False)
    assert problems == [
        'Entry 1: client "Gupta Traders" is not written in its evidence ("gupta" is missing). '
        "Copy the client name exactly as the evidence writes it."
    ]
    # Informal and short names written in the evidence are fine.
    assert find_problems(answer(entry("mehta", "1h", "Then 1h call with Mehta Traders.")), EMAIL, SCHEMA, False) == []
    assert find_problems(answer(entry("MT", None, "Then 1h call with Mehta Traders.")), EMAIL, SCHEMA, False) == []


def test_repeats_non_json_and_schema_errors_are_problems():
    twice = answer(
        entry("Mehta Traders", "1h", "Then 1h call with Mehta Traders."),
        entry("Mehta Traders", "1h", "Then 1h call with Mehta Traders."),
    )
    assert any("repeats" in p for p in find_problems(twice, EMAIL, SCHEMA, first_round=False))
    assert "not valid JSON" in find_problems("Sure! Here you go", EMAIL, SCHEMA, first_round=False)[0]
    assert "does not match the schema" in find_problems('{"rows": []}', EMAIL, SCHEMA, first_round=False)[0]
    assert find_problems("```json\n" + GOOD + "\n```", EMAIL, SCHEMA, first_round=False) == []


def test_a_client_left_empty_is_asked_about_once_only():
    no_client = answer(entry(None, "1h", "Then 1h call with Mehta Traders."))
    assert find_problems(no_client, EMAIL, SCHEMA, first_round=True)
    assert find_problems(no_client, EMAIL, SCHEMA, first_round=False) == []


def test_repairs_stop_after_the_limit_and_the_last_answer_is_returned():
    bad = answer(entry("Sharma & Sons", "9 hours", "Worked 3 hours on Sharma & Sons audit today."))
    llm = ScriptedLlm(bad, bad, bad, bad)
    state = run_extraction(llm, MESSAGES, FORMAT)
    assert state["repairs"] == MAX_REPAIRS
    assert len(llm.calls) == 1 + MAX_REPAIRS
    assert state["problems"]  # Timesight's own validation decides what happens next
    assert state["answer"] == bad


def test_the_endpoint_speaks_openai_chat_completions():
    llm = ScriptedLlm(GOOD)
    picked: list = []
    app.dependency_overrides[get_llm_factory] = lambda: (lambda max_tokens, model: picked.append(model) or llm)
    try:
        client = TestClient(app)
        response = client.post(
            "/v1/chat/completions",
            json={"model": GRAPH_MODEL, "messages": MESSAGES, "response_format": FORMAT, "max_completion_tokens": 4000},
        )
        assert response.status_code == 200
        body = response.json()
        assert body["choices"][0]["message"]["content"] == GOOD
        assert body["usage"] == {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}
        assert body["graph"] == {"trace": ["extract", "check"], "repairs": 0, "open_problems": 0}
        assert picked == [None]  # GRAPH_LLM by default
        llm.replies.append(GOOD)
        chosen = client.post("/v1/chat/completions", json={"model": f"{GRAPH_MODEL}:qwen2.5:7b", "messages": MESSAGES})
        assert picked[-1] == "qwen2.5:7b" and chosen.json()["model"] == f"{GRAPH_MODEL}:qwen2.5:7b"
        assert client.post("/v1/chat/completions", json={"model": "gpt-4", "messages": MESSAGES}).status_code == 404
        assert client.post("/v1/chat/completions", json={"model": GRAPH_MODEL, "messages": []}).status_code == 400
    finally:
        app.dependency_overrides.clear()
