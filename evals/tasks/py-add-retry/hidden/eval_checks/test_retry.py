import unittest

from retry import retry


class Flaky:
    """Fails `failures` times with `error`, then returns "done"."""

    def __init__(self, failures, error=RuntimeError):
        self.failures = failures
        self.error = error
        self.calls = 0

    def __call__(self, *args, **kwargs):
        self.calls += 1
        if self.calls <= self.failures:
            raise self.error("failure %d" % self.calls)
        return "done"


class RetryCheck(unittest.TestCase):
    def test_success_without_failure_does_not_sleep(self):
        waits = []
        target = Flaky(0)
        self.assertEqual(retry(3, 1, sleep=waits.append)(target)(), "done")
        self.assertEqual((target.calls, waits), (1, []))

    def test_delays_grow_by_the_factor(self):
        waits = []
        target = Flaky(3)
        self.assertEqual(retry(times=5, base_delay=0.5, sleep=waits.append)(target)(), "done")
        self.assertEqual(target.calls, 4)
        self.assertEqual(waits, [0.5, 1.0, 2.0])

    def test_custom_factor_and_cap(self):
        waits = []
        target = Flaky(4)
        retry(times=5, base_delay=1, factor=3, max_delay=10, sleep=waits.append)(target)()
        self.assertEqual(waits, [1, 3, 9, 10])

    def test_last_exception_is_raised_without_a_final_sleep(self):
        waits = []
        target = Flaky(10)
        with self.assertRaises(RuntimeError) as caught:
            retry(times=3, base_delay=1, sleep=waits.append)(target)()
        self.assertEqual(str(caught.exception), "failure 3")
        self.assertEqual(target.calls, 3)
        self.assertEqual(waits, [1, 2])

    def test_one_attempt_means_no_retry(self):
        waits = []
        target = Flaky(1)
        with self.assertRaises(RuntimeError):
            retry(times=1, base_delay=1, sleep=waits.append)(target)()
        self.assertEqual((target.calls, waits), (1, []))

    def test_other_exceptions_are_not_retried(self):
        waits = []
        target = Flaky(1, error=KeyError)
        with self.assertRaises(KeyError):
            retry(times=3, base_delay=1, exceptions=(ValueError, OSError), sleep=waits.append)(target)()
        self.assertEqual((target.calls, waits), (1, []))
        matching = Flaky(1, error=OSError)
        self.assertEqual(retry(times=3, base_delay=1, exceptions=(ValueError, OSError), sleep=waits.append)(matching)(), "done")

    def test_times_below_one_is_rejected_when_decorating(self):
        with self.assertRaises(ValueError):
            retry(times=0, base_delay=1)

    def test_function_identity_and_arguments(self):
        @retry(times=2, base_delay=0, sleep=lambda seconds: None)
        def add(a, b=0, *, scale=1):
            """Add and scale."""
            return (a + b) * scale

        self.assertEqual(add.__name__, "add")
        self.assertEqual(add.__doc__, "Add and scale.")
        self.assertEqual(add(1, b=2, scale=3), 9)


if __name__ == "__main__":
    unittest.main()
