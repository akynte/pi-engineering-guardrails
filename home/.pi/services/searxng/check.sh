#!/bin/sh
# Is web search working? Prints the result count and any engine that is failing.
curl -fsS -m 30 'http://127.0.0.1:8888/search?q=golang+release+notes&format=json' | python3 -I -c '
import json,sys
d=json.load(sys.stdin); r=d["results"]
print(len(r),"results from",sorted({e for x in r for e in x.get("engines",[])}))
print("failing engines:",d.get("unresponsive_engines") or "none")
sys.exit(0 if r else 1)'
