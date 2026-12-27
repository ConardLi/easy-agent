import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from ignore_rules import ignored


class Ignore(unittest.TestCase):
    def test_against_git(self):
        scenarios = [
            [('', ['cache/', '!cache/keep.txt', '/only', '*.tmp', '!ok.tmp']), ('src', ['*.txt', '!allow.txt'])],
            [('src/deep', ['!keep.txt', '*.tmp']), ('', ['**/deep/*.txt', '/src/one/**/x?', 'doc/**']), ('src', ['!deep/*.txt','deep/keep.txt'])],
            [('', [r'\#draft',r'\!urgent',r'file\*',r'x\?', 'tail  ',r'end\ ', '#note', '', 'hidden/*','!hidden/open/','hidden/open/*','!hidden/open/keep.txt'])],
            [('', ['**/generated/', '!src/generated/', 'a/**/artifact', '/cache/**', '!cache/open/', '!cache/open/keep.txt']), ('src', ['note?', '!note2'])],
        ]
        paths = sorted({d+n for d in ('','src/','src/deep/','src/one/','src/one/two/','src/generated/','other/generated/','doc/','doc/deep/','cache/','cache/open/','hidden/','hidden/open/','a/','a/b/c/') for n in ('only','ok.tmp','bad.tmp','keep.txt','allow.txt','artifact','x1','xxa','#draft','!urgent','file*','fileA','x?','tail','end ','note1','note2')})
        for sources in scenarios:
            with self.subTest(rules=sources), tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp)
                env={**os.environ,'HOME':tmp,'XDG_CONFIG_HOME':tmp,'GIT_CONFIG_NOSYSTEM':'1'}
                def git(*args,**kw):
                    return subprocess.run(['git','-c','core.excludesFile='+os.devnull,*args],cwd=tmp,env=env,capture_output=True,**kw)
                git('init','-q',check=True)
                dirs=set()
                for p in paths:
                    (root/p).parent.mkdir(parents=True,exist_ok=True)
                    (root/p).touch()
                    dirs.update('/'.join(p.split('/')[:i]) for i in range(1,len(p.split('/'))))
                for directory,rules in sources:
                    (root/directory/'.gitignore').write_text('\n'.join(rules)+'\n')
                probes=paths + sorted(dirs)
                out=git('check-ignore','--no-index','-z','--stdin',input=('\0'.join(probes)+'\0').encode())
                self.assertIn(out.returncode,(0,1),out.stderr)
                want=set(out.stdout.decode().split('\0'))
                with patch('subprocess.Popen',side_effect=AssertionError('must work offline in memory')), patch('builtins.open',side_effect=AssertionError('no file access')):
                    for p in probes:
                        self.assertEqual(bool(ignored(p,p in dirs,sources)),p in want,(sources,p))
