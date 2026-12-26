import json
import sys
from warehouse.store import apply

print(json.dumps(apply(sys.argv[1], json.load(sys.stdin)), sort_keys=True))
