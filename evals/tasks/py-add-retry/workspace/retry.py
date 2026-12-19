"""Retry a function that fails.

    @retry(times=3, base_delay=0.5)
    def fetch(): ...

retry(times, base_delay, factor=2, max_delay=None, exceptions=(Exception,), sleep=time.sleep)

  * `times` is the largest number of calls made, the first one included. It
    must be at least 1, otherwise ValueError is raised when the decorator is
    created.
  * After a failed call that will be followed by another, the decorator sleeps:
    `base_delay` seconds after the first failure, then `factor` times longer
    after each further failure. With `max_delay`, no sleep is longer than it.
    There is no sleep after the last failed call.
  * Only the exception types in `exceptions` are retried; any other exception
    leaves the function at once.
  * When every call fails, the exception of the last call is raised.
  * `sleep` is the function used to wait, so tests can pass their own.
  * The decorated function keeps its name and docstring, and its arguments and
    return value pass through unchanged.
"""

import time


def retry(times, base_delay, factor=2, max_delay=None, exceptions=(Exception,), sleep=time.sleep):
    raise NotImplementedError("retry is not implemented yet")
