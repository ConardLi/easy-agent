import copy
import unittest
from buildplan import plan


class Build(unittest.TestCase):
    def test_union_closure_but_current_order(self):
        old = {'app':['mid'], 'mid':['removed'], 'removed':['stamp'], 'untouched':[], 'lib':['clean'], 'clean':[], 'z':[]}
        new = {'app':['mid'], 'mid':['lib'], 'untouched':[], 'lib':['clean','extra'], 'clean':[], 'z':[], 'added':['mid']}
        frozen = copy.deepcopy((old,new))
        self.assertEqual(plan(old,new,['stamp','z']),['lib','mid','added','app','z'])
        self.assertEqual((old,new), frozen)

    def test_external_duplicate_and_reordered_edges(self):
        g = {'ab':['a','src'], 'a':['src','src'], 'z':['src'], 'x':['loop'], 'loop':['x'], 'clean':[]}
        same = {k:list(reversed(v)) for k,v in g.items()}
        same['a']=['src']
        self.assertEqual(plan(g,same,[]),[])
        self.assertEqual(plan(g,same,['src','nonexistent']),['a','ab','z'])
        with self.assertRaisesRegex(ValueError,'cycle'):
            plan(g,same,['loop'])

    def test_deep_and_self_cycle(self):
        size=3000
        gs={str(i):[str(i-1)] for i in range(size)}
        self.assertEqual(plan(gs,gs,['-1']),[str(i) for i in range(size)])
        with self.assertRaisesRegex(ValueError,'cycle'):
            plan({}, {'root':['root']}, [])
