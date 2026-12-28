"""Is it certain that a list is all there is? `python -m unittest test_whole_list`."""
import itertools, random, unittest

from whole_list import read_all

MOVES = {
    "one comes first": lambda rows, new: [new, *rows],
    "one comes last": lambda rows, new: [*rows, new],
    "the first one goes": lambda rows, new: rows[1:],
    "the last one goes": lambda rows, new: rows[:-1],
    "the last one is first": lambda rows, new: [rows[-1], *rows[:-1]],
    "the first two change places with the last": lambda rows, new: [*rows[-2:], *rows[2:-2], *rows[:2]],
}


class Pages:
    """A list in pages, of which one row or another comes, goes or moves right after a first page was given, `times` times."""
    def __init__(self, rows, size=2, move=None, times=0, new=None): self.rows, self.size, self.move, self.times, self.new, self.asked = list(rows), size, move, times, new or {"id": "new", "name": "New"}, []

    def __call__(self, given):
        offset = given.get("offset", 0)
        self.asked.append(offset)
        page, total = self.rows[offset:offset + self.size], len(self.rows)
        if not offset and self.times and total > self.size:
            self.times -= 1
            self.rows = MOVES[self.move](self.rows, {**self.new, "id": f"{self.new['id']}-{self.times}"})
        return {"status": "looked_up", "rows": page, "total": total, **({"next_offset": offset + self.size} if offset + self.size < total else {})}


def rows(number): return [{"id": f"row-{n}"} for n in range(number)]


class WholeListTest(unittest.IsolatedAsyncioTestCase):
    async def read(self, pages, most=20, **more):
        async def ask(offset): return pages({"offset": offset})
        return await read_all(ask, most, **more)

    async def test_every_page_once(self):
        for number, size in itertools.product((0, 1, 2, 5, 6), (1, 2, 3, 9)):
            with self.subTest(number=number, size=size):
                pages = Pages(rows(number), size)
                found = await self.read(pages)
                self.assertEqual((found.rows, found.whole, pages.asked), (rows(number), True, list(range(0, max(number, 1), size))))

    async def test_a_list_that_moves_is_never_taken_for_whole(self):
        """However it has moved: if it counts as whole, it is what Build has now."""
        pick, whole = random.Random(43), {1: 0, 2: 0}
        for _ in range(300):
            move, times = pick.choice([*MOVES]), pick.choice([1, 2])
            pages = Pages(rows(pick.randint(6, 9)), pick.randint(1, 3), move, times)
            with self.subTest(move, times=times, size=pages.size):
                found = await self.read(pages)
                if found.whole: self.assertEqual({row["id"] for row in found.rows}, {row["id"] for row in pages.rows})
                self.assertEqual((pages.asked.count(0), found.whole), (2, times == 1))
                whole[times] += found.whole
        self.assertGreater(whole[1], 100)

    async def test_pages_that_do_not_fit(self):
        first, last = {"rows": rows(2), "total": 3, "next_offset": 2}, {"rows": [{"id": "row-2"}], "total": 3}
        fine = {0: first, 2: last}
        self.assertTrue((await self.read(lambda given: fine[given["offset"]])).whole)
        for what, page, wrong in (("no total", 0, {"total": None}), ("another total", 2, {"total": 4}), ("no total on the last page", 2, {"total": None}), ("a gap between two pages", 0, {"next_offset": 3}),
                                  ("the same page again", 0, {"next_offset": 0}), ("a row twice", 2, {"rows": rows(1)}), ("a row without an ID", 2, {"rows": [{"name": "Mira"}]}), ("a row too few", 2, {"rows": []}),
                                  ("a row too many", 2, {"rows": [{"id": "row-2"}, {"id": "row-3"}]}), ("more to come after the last", 2, {"next_offset": 3}), ("Build's own doubts", 2, {"note": "Some tasks may be missing."})):
            with self.subTest(what):
                wrong_pages = {**fine, 3: last, page: {**fine[page], **wrong}}
                self.assertFalse((await self.read(lambda given: wrong_pages[given["offset"]])).whole)

    async def test_only_what_does_not_fit_is_read_again(self):
        for what, last, reads in (("nothing", None, 1), ("a refusal", {"error": "denied"}, 1), ("doubts", {"rows": rows(3)[2:], "total": 3, "note": "Some tasks may be missing."}, 1), ("another total", {"rows": rows(3)[2:], "total": 4}, 2)):
            with self.subTest(what):
                asked = []

                def page(given):
                    asked.append(given["offset"])
                    return last if given["offset"] else {"rows": rows(2), "total": 3, "next_offset": 2}
                found = await self.read(page)
                self.assertEqual((asked, found.whole, found.changed, bool(found.error)), ([0, 2] * reads, False, reads == 2, reads == 1 and what != "doubts"))

    async def test_a_limit_is_no_end(self):
        for limits in ({"most": 2}, {"enough": 4}):
            with self.subTest(limits):
                pages = Pages(rows(9))
                found = await self.read(pages, **limits)
                self.assertEqual((pages.asked, len(found.rows), found.whole, found.changed), ([0, 2], 4, False, False))

    async def test_from_a_row_on(self):
        found = await self.read(Pages(rows(5)), start=2)
        self.assertEqual((found.rows, found.whole), (rows(5)[2:], True))


if __name__ == "__main__": unittest.main()
