import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from warehouse.store import apply


class Ledger(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = str(Path(temp.name) / "data.sqlite")

    def test_legacy_and_cross_process_replay(self):
        with sqlite3.connect(self.path) as db:
            db.execute("CREATE TABLE stock (sku TEXT PRIMARY KEY, qty INTEGER NOT NULL)")
            db.execute("INSERT INTO stock VALUES ('tea', 7)")
        moves = [('01', 'tea', -7), ('02', 'mug', 4)]
        result = subprocess.run([sys.executable, 'example.py', self.path], input=json.dumps(moves), text=True, capture_output=True, check=True)
        self.assertEqual(json.loads(result.stdout), {'tea': 0, 'mug': 4})
        self.assertEqual(apply(self.path, moves + moves), {'tea': 0, 'mug': 4})
        for changes in [[('01','tea',-6)], [('01','mug',-7)], [('03','tea',2), ('03','tea',1)]]:
            with self.assertRaisesRegex(ValueError,'conflict'):
                apply(self.path, changes)
        self.assertEqual(apply(self.path,[('03','tea',1)]),{'tea':1,'mug':4})

    def test_order_and_rollback_on_iterator_failure(self):
        apply(self.path, [('open','a',2)])
        with self.assertRaisesRegex(ValueError,'shortage'):
            apply(self.path, [('x','b',1),('y','a',-3),('z','a',9)])
        def interrupted():
            yield ('x','b',7)
            raise OSError('incomplete')
        with self.assertRaisesRegex(OSError,'incomplete'):
            apply(self.path,interrupted())
        self.assertEqual(apply(self.path, []),{'a':2})
        self.assertEqual(apply(self.path,[('x','b',0),('x','b',0)]),{'a':2,'b':0})
