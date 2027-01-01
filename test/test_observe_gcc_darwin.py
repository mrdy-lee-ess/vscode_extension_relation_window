"""Exercise the Darwin helper's live-lookup rules without sampling real processes."""
import io
import os
from pathlib import Path
import runpy
import sys
import unittest
from unittest.mock import Mock, patch


@unittest.skipUnless(sys.platform == 'darwin', 'requires libproc')
class CompilerLookup(unittest.TestCase):
    def setUp(self):
        script = Path(__file__).resolve().parents[1] / 'scripts' / 'observe-gcc-darwin.py'
        with patch('select.select', return_value=([], [], [])):
            self.observer = runpy.run_path(str(script))
        self.output = io.BytesIO()
        self.observer['seen'].add(42)

    def reply(self, data):
        read, write = os.pipe()
        os.close(write)
        self.observer['pending'][read] = (7, 42, 10, 0, bytearray(data))
        with patch('os.waitpid', return_value=(7, 0)), patch('sys.stdout', buffer=self.output):
            self.observer['receive'](read, False)

    def eligible(self, parent=10, exe=b'/bin/gcc'):
        api = Mock()
        self.observer['pids'][0] = 42
        self.observer['name'].value = exe
        api.proc_listchildpids.return_value = 1
        with patch.dict(self.observer['compilers'].__globals__, api=api):
            return list(self.observer['compilers'](parent))

    def test_retry_requires_same_build_parent_and_live_compiler(self):
        self.reply(b'42 10 (gcc)\n')
        self.assertEqual(self.eligible(11), [])
        self.assertEqual(self.eligible(exe=b'/bin/other'), [])
        self.assertEqual(self.eligible(), [(42, 10)])
        self.assertEqual(self.output.getvalue(), b'')
        self.observer['seen'].add(42)
        self.reply(b'42 10 gcc -c a.c -o a.o\n')
        self.assertEqual(self.output.getvalue(), b'42 gcc -c a.c -o a.o\n')
        self.assertEqual(self.eligible(), [])

    def test_empty_reply_is_retried_at_most_once(self):
        self.reply(b'')
        self.assertEqual(self.eligible(), [(42, 10)])
        self.observer['seen'].add(42)
        self.reply(b'')
        self.assertEqual(self.eligible(), [])

    def test_mismatched_parent_cannot_publish_or_trigger_retry(self):
        self.reply(b'42 11 gcc -c a.c -o a.o\n')
        self.assertEqual(self.output.getvalue(), b'')
        self.assertEqual(self.eligible(), [])


if __name__ == '__main__':
    unittest.main()
