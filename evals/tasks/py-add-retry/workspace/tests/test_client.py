import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from client import Unavailable, make_fetcher


class ClientTest(unittest.TestCase):
    def test_retries_until_it_works(self):
        attempts = []

        def transport(path):
            attempts.append(path)
            if len(attempts) < 3:
                raise Unavailable()
            return "body of " + path

        waits = []
        fetch = make_fetcher(transport, waits.append)
        self.assertEqual(fetch("/a"), "body of /a")
        self.assertEqual(len(attempts), 3)
        self.assertEqual(len(waits), 2)


if __name__ == "__main__":
    unittest.main()
