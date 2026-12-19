"""A client whose calls are retried."""

from retry import retry


class Unavailable(Exception):
    pass


def make_fetcher(transport, sleep):
    @retry(times=3, base_delay=0.1, exceptions=(Unavailable,), sleep=sleep)
    def fetch(path):
        """Fetch a path through the transport."""
        return transport(path)

    return fetch
