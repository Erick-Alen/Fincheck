"""Generate the proposed ordered-pair inventory from the current intent catalog.

Run from any directory with Python 3. Use --check to detect stale artifacts.
This describes a proposal; it does not enable runtime actions or run app tests.
"""

import argparse
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
DOC = ROOT / "docs/chat-action-combinations.md"
DATA = ROOT / "docs/chat-action-combinations.json"
START = "<!-- BEGIN GENERATED MATRIX -->"
END = "<!-- END GENERATED MATRIX -->"
READS = {"list_transactions", "get_balance", "list_accounts", "list_categories", "view_profile"}
WRITES = {"create_expense", "delete_expense", "create_income", "delete_income", "update_transaction", "create_account", "update_account", "delete_account"}
CONTROLS = {"show_amounts", "hide_amounts", "open_filters"}
TERMINAL = {"sign_out", "sign_in", "register"}


def classify(first, second):
    if first in TERMINAL:
        return "X", "session_ends_before_second_step"
    if second in TERMINAL:
        return "T", "session_action_must_run_last"
    if {first, second} == {"show_amounts", "hide_amounts"}:
        return "C", "clarify_opposing_visibility_requests"
    if "open_filters" in (first, second):
        return "H", "wait_for_manual_filter_handoff"
    if first in WRITES or second in WRITES:
        return "P", "validate_targets_and_confirm_each_write"
    return "S", "sequential_reads_or_dashboard_controls"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    source = (ROOT / "api/src/modules/transaction-chat/expense-intent.ts").read_text()
    block = re.search(r"const INTENT_KINDS = \[(.*?)\] as const;", source, re.S)
    if block is None:
        raise SystemExit("Cannot find INTENT_KINDS. Update the catalog reader.")
    actions = re.findall(r"'([^']+)'", block.group(1))
    actions = [action for action in actions if action != "unsupported"]
    if len(set(actions)) != len(actions) or set(actions) != READS | WRITES | CONTROLS | TERMINAL:
        raise SystemExit("Intent catalog changed. Review the groups and combination rules.")
    pairs = []
    rows = ["| First action / second action | " + " | ".join(str(i + 1) for i in range(len(actions))) + " |",
            "| --- | " + " | ".join("---" for _ in actions) + " |"]
    for i, first in enumerate(actions, 1):
        codes = []
        for second in actions:
            code, rule = classify(first, second)
            codes.append(code)
            pairs.append({"first": first, "second": second, "classification": code, "rule": rule})
        rows.append(f"| {i}. `{first}` | " + " | ".join(codes) + " |")
    inventory = {"status": "proposed_not_implemented", "scope": "two_actions_in_one_message",
                 "actions": actions, "pair_count": len(pairs), "pairs": pairs}
    data = json.dumps(inventory, indent=2) + "\n"
    original = DOC.read_text()
    before, marker, tail = original.partition(START)
    generated, end_marker, after = tail.partition(END)
    if not marker or not end_marker:
        raise SystemExit("Missing matrix markers in documentation.")
    updated = before + START + "\n\n" + "\n".join(rows) + "\n\n" + END + after
    if args.check:
        if updated != original or not DATA.exists() or DATA.read_text() != data:
            raise SystemExit("Combination inventory is stale. Run the generator without --check.")
    else:
        DOC.write_text(updated)
        DATA.write_text(data)
    print(f"{'Verified' if args.check else 'Generated'} {len(actions)} actions and {len(pairs)} ordered pairs. Runtime behavior was not tested.")


if __name__ == "__main__":
    main()
