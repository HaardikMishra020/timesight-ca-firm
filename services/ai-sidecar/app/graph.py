"""LangGraph flow for Timesight's email extraction: extract, check, repair (bounded), return.

    extract (LLM) --> check (deterministic) --ok--> END
                         |  ^
                  problems  |  (at most MAX_REPAIRS rounds, then END with the last answer)
                         v  |
                      repair (LLM, told exactly what is wrong)

The checks mirror Timesight's own rules (valid JSON matching the schema, evidence copied from the
email, hours inside the evidence, the client named in the evidence, no repeated entries) so a small local model gets a second chance
before Timesight sees the answer. Timesight still validates the final answer itself: this flow only
raises the first-pass success rate, it is not a trust boundary.
"""

from __future__ import annotations

import json
import re
from typing import Callable, TypedDict

import jsonschema
from langgraph.graph import END, START, StateGraph

MAX_REPAIRS = 2

Message = dict[str, str]
# (messages, response_format) -> (assistant text, prompt tokens, completion tokens)
Llm = Callable[[list[Message], dict | None], tuple[str, int, int]]


class ExtractState(TypedDict, total=False):
    messages: list[Message]  # the request from Timesight: system + user (with the <email> block)
    response_format: dict | None
    schema: dict | None
    email: str
    answer: str  # latest assistant text
    problems: list[str]
    repairs: int
    prompt_tokens: int
    completion_tokens: int
    trace: list[str]  # node names visited, for the response and tests (no email content)


def squash(text: str) -> str:
    return re.sub(r"\s+", " ", text.lower()).strip()


def email_text(messages: list[Message]) -> str:
    user = next((m["content"] for m in reversed(messages) if m.get("role") == "user"), "")
    match = re.search(r"<email>\n?(.*?)\n?</email>", user, re.S)
    return match.group(1) if match else user


def parse_json(text: str):
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.I)
    return json.loads(cleaned)


def find_problems(answer: str, email: str, schema: dict | None, first_round: bool) -> list[str]:
    """Deterministic checks; each problem is phrased as an instruction the model can act on."""
    try:
        data = parse_json(answer)
    except (ValueError, TypeError):
        return ["The answer is not valid JSON. Return one JSON object only."]
    if schema:
        try:
            jsonschema.validate(data, schema)
        except jsonschema.ValidationError as error:
            where = "/".join(str(p) for p in error.absolute_path) or "the top level"
            return [f"The JSON does not match the schema at {where}: {error.message[:200]}"]
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return ['Return an object with an "entries" array.']
    body = squash(email)
    problems: list[str] = []
    seen: set[str] = set()
    for number, entry in enumerate(entries, start=1):
        if not isinstance(entry, dict):
            continue
        evidence = squash(str(entry.get("evidence") or ""))
        if not evidence or evidence not in body:
            problems.append(
                f"Entry {number}: evidence must be copied word for word from the email; it is not."
            )
            continue
        hours = entry.get("hours_text")
        if hours and squash(str(hours)) not in evidence:
            problems.append(
                f'Entry {number}: hours_text "{hours}" does not appear in its evidence. '
                "Use the duration exactly as written in the evidence, or null."
            )
        client = str(entry.get("client") or "")
        missing = [w for w in re.findall(r"[a-z0-9]{3,}", client.lower()) if w not in evidence]
        if missing:
            problems.append(
                f'Entry {number}: client "{client}" is not written in its evidence '
                f'("{", ".join(missing)}" is missing). Copy the client name exactly as the evidence writes it.'
            )
        # A client left empty is asked about once: the work may really have no client.
        if first_round and not entry.get("client"):
            problems.append(
                f"Entry {number}: client is null. If the evidence names a client, firm or person the "
                "work was for, put that name in client exactly as written; otherwise keep null."
            )
        key = json.dumps(
            [evidence, squash(str(entry.get("client") or "")), str(hours), str(entry.get("description"))]
        )
        if key in seen:
            problems.append(f"Entry {number} repeats an earlier entry. Remove the repeat.")
        seen.add(key)
    return problems


def build_graph(llm: Llm):
    def call(state: ExtractState, messages: list[Message]) -> ExtractState:
        text, prompt, completion = llm(messages, state.get("response_format"))
        return {
            "answer": text,
            "prompt_tokens": state.get("prompt_tokens", 0) + prompt,
            "completion_tokens": state.get("completion_tokens", 0) + completion,
        }

    def extract(state: ExtractState) -> ExtractState:
        return {**call(state, state["messages"]), "trace": [*state.get("trace", []), "extract"]}

    def check(state: ExtractState) -> ExtractState:
        problems = find_problems(
            state["answer"], state["email"], state.get("schema"), first_round=state.get("repairs", 0) == 0
        )
        return {"problems": problems, "trace": [*state.get("trace", []), "check"]}

    def repair(state: ExtractState) -> ExtractState:
        feedback = "\n".join(f"- {problem}" for problem in state["problems"])
        messages = [
            *state["messages"],
            {"role": "assistant", "content": state["answer"]},
            {
                "role": "user",
                "content": "Your JSON has these problems:\n"
                + feedback
                + "\nReturn the corrected, complete JSON object only. Keep the entries that were right.",
            },
        ]
        return {
            **call(state, messages),
            "repairs": state.get("repairs", 0) + 1,
            "trace": [*state.get("trace", []), "repair"],
        }

    def route(state: ExtractState) -> str:
        if not state["problems"] or state.get("repairs", 0) >= MAX_REPAIRS:
            return "done"
        return "repair"

    graph = StateGraph(ExtractState)
    graph.add_node("extract", extract)
    graph.add_node("check", check)
    graph.add_node("repair", repair)
    graph.add_edge(START, "extract")
    graph.add_edge("extract", "check")
    graph.add_conditional_edges("check", route, {"repair": "repair", "done": END})
    graph.add_edge("repair", "check")
    return graph.compile()


def run_extraction(llm: Llm, messages: list[Message], response_format: dict | None) -> ExtractState:
    schema = None
    if response_format and response_format.get("type") == "json_schema":
        schema = (response_format.get("json_schema") or {}).get("schema")
    return build_graph(llm).invoke(
        {
            "messages": messages,
            "response_format": response_format,
            "schema": schema,
            "email": email_text(messages),
            "repairs": 0,
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "trace": [],
        }
    )
