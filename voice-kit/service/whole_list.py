"""One of Build's lists, page by page, and whether that is certainly all of it.

A list may change between two pages. Then a row is missing or there twice, though every page looks right by itself. It only counts as whole if
every page follows the one before, all of them give the same total, and that many different rows have come.
"""
import math, re
from typing import NamedTuple

GAPS = re.compile(r"may be missing|not loaded")   # What Build says of a list that it doesn't have all of.
CHANGED = "The list changed while it was read, so some may be missing."


class Listed(NamedTuple):
    """`answer`: the last page that Build gave. `error`: why it gave no other. `whole`: these are all rows there are. `changed`: the pages don't fit together."""
    rows: list
    answer: dict
    error: dict = {}
    whole: bool = False
    changed: bool = False


async def read_all(ask, most, enough=math.inf, start=0):
    """`ask`: Build's answer for the page at an offset. No more than `most` pages, and no more once there are `enough` rows.
    Pages that don't fit together are read once more. Nothing else would be better the second time."""
    found = await read_once(ask, most, enough, start)
    return await read_once(ask, most, enough, start) if found.changed else found


async def read_once(ask, most, enough, start):
    rows, answer, offset, total = {}, {}, start, None
    for page in range(most):
        given = await ask(offset) or {"error": "failed"}   # The user talked over a reply, or Build is busy.
        if "error" in given: return Listed(list(rows.values()), answer, given)
        answer, total = given, total if page else given.get("total")
        for row in answer.get("rows") or []: rows.setdefault(row.get("id"), row)
        offset += len(answer.get("rows") or [])
        following = answer.get("next_offset")
        if GAPS.search(str(answer.get("note", ""))): return Listed(list(rows.values()), answer)
        if answer.get("total") != total or None in rows or len(rows) != offset - start or (following or total) != offset: return Listed(list(rows.values()), answer, changed=True)
        if not following: return Listed(list(rows.values()), answer, whole=True)
        if len(rows) >= enough: break
    return Listed(list(rows.values()), answer)
