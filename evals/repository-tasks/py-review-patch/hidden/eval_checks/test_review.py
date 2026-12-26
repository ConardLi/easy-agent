import os
import random
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch as mock
from review import apply_patch


class Review(unittest.TestCase):
    def test_git_roundtrip(self):
        rng=random.Random(20261220)
        pairs=[(b'',b'x'),(b'x',b''),(b'\n',b''),(b'x',b'x\n'),(b'+++\n--- old\n@@ test\n',b'@@\r\n---new'),
               (b'a\r\nb\r\nlast', b'a\r\nb\nX\r\nlast'),(b'a\xfe\r\nx',b'a\xfd\r\nZ\n')]
        for _ in range(20):
            rows=[bytes([97+i%20])+str(i).encode()+rng.choice([b'\r\n',b'\n']) for i in range(45)]
            out=rows[:];del out[3:7];out[14:14]=[b'\r\n',b'+++ x\n'];out[-2:]=[b'tail']
            pairs.append((b''.join(rows),b''.join(out)))
        with tempfile.TemporaryDirectory() as d:
            p,q=Path(d)/'old',Path(d)/'new'
            for old,new in pairs:
                p.write_bytes(old);q.write_bytes(new)
                for context in [0,2,5]:
                    cmd=['git','-c','core.autocrlf=false','diff','--no-index','--no-ext-diff','--text','--unified='+str(context),'--',str(p),str(q)]
                    proc=subprocess.run(cmd,capture_output=True,env={**os.environ,'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':os.devnull})
                    self.assertEqual(proc.returncode,1,proc.stderr)
                    with mock('subprocess.Popen',side_effect=AssertionError('query must be in memory')):
                        self.assertEqual(apply_patch(old,proc.stdout),new)
                        self.assertEqual(apply_patch(new,proc.stdout,reverse=True),old)
    def test_reject_mismatches_without_fuzzy_relocation(self):
        source=b'keep\nold\nold\nend\n'
        self.assertEqual(apply_patch(source,b''),source)
        for delta in [b'@@ -1 +1 @@\n-old\n+new\n',b'@@ -2,2 +2,1 @@\n-old\n+new\n',
                      b'@@ -5,0 +6 @@\n+x\n', b'@@ -2 +1 @@\n-old\n+x\n',
                      b'@@ -2 +2 @@\n-old\n+x\n@@ -2 +2 @@\n-old\n+y\n',
                      b'@@ -2,2 +2,2 @@\n wrong\n-old\n+x\n']:
            with self.assertRaises(ValueError):
                apply_patch(source,delta)
