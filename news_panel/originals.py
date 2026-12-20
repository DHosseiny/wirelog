"""Best-effort retrieval of missing originals from the selected news feeds."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import replace

import requests

from .sources.base import HTTP, Post
from .sources.post_links import post_key


UNAVAILABLE = "Repost kept because the original post or its publication time could not be verified."
NOT_FOUND = "Repost kept because the original post is no longer available at the source link."
OUTSIDE_RANGE = "Repost kept because the original was published outside the requested date range."


def _fetch(key, adapter, http, start, cutoff):
    channel, native_id = key
    try:
        post = adapter.fetch_post(native_id, http)
        if (not isinstance(post, Post) or (post.channel, str(post.native_id)) != key
                or post_key(post.link) != key or not post.text.strip()
                or type(post.timestamp) is not int or not 0 < post.timestamp <= cutoff):
            return None, UNAVAILABLE
        if post.timestamp < start:
            return None, OUTSIDE_RANGE
        return post, ""
    except requests.HTTPError as error:
        if error.response is not None and error.response.status_code in (404, 410):
            return None, NOT_FOUND
        return None, UNAVAILABLE
    except (OSError, ValueError, RuntimeError, TypeError, KeyError, IndexError, AttributeError, OverflowError):
        # A missing page, transport error or unexpected publisher response
        # must not discard the only copy of a story or fail a whole job.
        return None, UNAVAILABLE


def _lookup(keys, adapters, http, start, cutoff, progress, report, check):
    results = {}
    with ExitStack() as stack:
        # Reuse connections without sharing a requests session between threads.
        clients = [http]
        if isinstance(http, HTTP):
            clients.extend(stack.enter_context(HTTP()) for _ in range(min(4, len(keys)) - 1))
        pool = stack.enter_context(ThreadPoolExecutor(max_workers=len(clients)))
        for offset in range(0, len(keys), len(clients)):
            check()
            progress["activity"] = f"Checking original posts · {offset} of {len(keys)}"
            report(progress)
            batch = {key: pool.submit(_fetch, key, adapters[key[0]], client, start, cutoff)
                     for key, client in zip(keys[offset:offset + len(clients)], clients)}
            for key, future in batch.items():
                results[key] = future.result()
    check()
    return results


def recover(posts, adapters, http, start, cutoff, progress, report, check, cache):
    """Replace each linked repost once. Multiple copies share one lookup and one result."""
    links = {}
    for key, post in posts.items():
        if key in cache or post.repost_note:
            continue
        source = post_key(post.source_link)
        if (source and source not in posts and source[0] in progress["sources"]
                and hasattr(adapters[source[0]], "fetch_post")):
            links[key] = source

    missing = list(dict.fromkeys(source for source in links.values() if source not in cache))
    if missing:
        found = _lookup(missing, adapters, http, start, cutoff, progress, report, check)
        cache.update(found)
        for (channel, _), (original, _) in found.items():
            if original is not None:
                progress["sources"][channel]["seen"] += 1
    changed = False
    for key, source in links.items():
        original, reason = cache[source]
        if original is None:
            posts[key] = replace(posts[key], repost_note=reason)
        else:
            del posts[key]
            posts[source] = original
            changed = True
    return changed
