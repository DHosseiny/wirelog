from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

import requests


class FeedError(RuntimeError):
    """A publisher response could not supply a valid page of messages."""


DISPLAY_ZONE = timezone(timedelta(hours=3, minutes=30))
HEADERS = ["Post text", "Post timestamp (UTC+03:30)", "Post source channel", "Post link",
           "Post source link", "isImportant", "Post ID", "Original publisher", "Asset tickers"]
CHANNELS = {"tree": "Tree News", "blockbeats": "BlockBeats", "odaily": "Odaily", "bitget": "Bitget"}


def format_timestamp(epoch_ms: int) -> str:
    seconds, milliseconds = divmod(epoch_ms, 1000)
    when = datetime.fromtimestamp(seconds, DISPLAY_ZONE) + timedelta(milliseconds=milliseconds)
    return when.isoformat(timespec="milliseconds")


@dataclass
class Post:
    channel: str
    native_id: str
    timestamp: int
    text: str
    link: str
    source_link: str = ""
    important: bool | None = None
    publisher: str = ""
    tickers: tuple[str, ...] = ()
    raw: dict = field(default_factory=dict)
    source_timestamp: int | None = None
    repost_note: str = ""

    def cells(self):
        return [self.text, format_timestamp(self.timestamp),
                CHANNELS[self.channel], self.link, self.source_link, self.important,
                str(self.native_id), self.publisher, ", ".join(self.tickers)]


class HTTP(requests.Session):
    def request(self, method, url, **kwargs):
        kwargs.setdefault("timeout", (8, 25))
        response = super().request(method, url, **kwargs)
        response.raise_for_status()
        return response
