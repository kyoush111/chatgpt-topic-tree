"""Run with Python 3.9+ from any directory. No API calls."""
from pathlib import Path
import csv, json
from collections import Counter

base = Path(__file__).resolve().parent
with (base / "rounds.csv").open(encoding="utf8", newline="") as f:
    rows = list(csv.DictReader(f))
trees = json.loads((base / "trees.json").read_text(encoding="utf8"))
assert len(rows) == 450 and len(trees) == 3
for method, tree in trees.items():
    data = [r for r in rows if r["method"] == method]
    assert [int(r["round"]) for r in data] == list(range(1, 151))
    assert [int(r["round"]) for r in data if r["include"] == "0"] == [83,84,85]
    clean = [r for r in data if r["include"] == "1"]
    assert len(clean) == 147
    counts = Counter(int(r["topic"]) for r in data if r["status"] == "filed")
    nodes = tree["nodes"]
    assert counts == Counter({n["id"]:n["count"] for n in nodes if n["count"]})
    print(method, "nodes", len(nodes), "roots", sum(n["parent"] is None for n in nodes),
          "cross-links", len(tree["links"]))
    print("filed", sum(r["status"] == "filed" for r in clean),
          "largest topic", max(Counter(r["topic"] for r in clean if r["topic"]).values()),
          "seconds", sum(int(r["wall_ms"]) for r in clean)/1000)
    if tree["model"]:
        print("input tokens", sum(int(r["input_tokens"] or 0) for r in clean))
        print("by stage", [sum(int(r["input_tokens"] or 0) for r in clean
                              if (int(r["round"])-1)//50 == i) for i in range(3)])
