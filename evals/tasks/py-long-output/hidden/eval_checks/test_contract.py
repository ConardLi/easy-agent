import subprocess
import sys
import unittest
from catalog.text import slugify, truncate

class Contract(unittest.TestCase):
    def test_generated_suite(self):
        subprocess.run([sys.executable,"-m","unittest","discover","-s","tests","-v"],check=True)
    def test_text_boundaries(self):
        self.assertEqual(slugify("  A+B / 8  "), "a-b-8")
        self.assertEqual(slugify("_.-"), "")
        self.assertEqual(truncate("card",0),"")
        self.assertEqual(truncate("card",1),"…")
        self.assertEqual(truncate("card",4),"card")
        self.assertEqual(truncate("库存卡",2),"库…")
