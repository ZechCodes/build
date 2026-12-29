import unittest

from as_written import as_written
from wording import TENS, UNITS

DIGITS = {number: word for word, number in UNITS.items() if number < 10}


def written(text, names=()):
    words = text.split()
    for start, end, new in reversed(as_written(words, names)): words[start:end] = [new]
    return " ".join(words)


def below_hundred(number):
    if number in UNITS.values(): return next(word for word, value in UNITS.items() if value == number)
    ten = next(word for word, value in TENS.items() if value == number // 10 * 10)
    return f"{ten} {DIGITS[number % 10]}" if number % 10 else ten


def ways(number):
    """How people say the number of a task."""
    if number < 100: return {below_hundred(number)}
    said, (high, low) = {" ".join(DIGITS[int(digit)] for digit in str(number))}, divmod(number, 100)
    after = {f" {below_hundred(low)}", f" and {below_hundred(low)}"} if low else {""}
    if high % 10: said |= {f"{below_hundred(high)} hundred{end}" for end in after}
    if low > 9: said.add(f"{below_hundred(high)} {below_hundred(low)}")
    elif low: said.add(f"{below_hundred(high)} oh {DIGITS[low]}")
    if number > 999:
        hundreds = f" {DIGITS[high % 10]} hundred" if high % 10 else ""
        said |= {f"{DIGITS[high // 10]} thousand{hundreds}{end}" for end in after}
    return said


class Tasks(unittest.TestCase):
    def test_every_way_to_say_a_tasks_number(self):
        for number in [*range(10, 1000), *range(1000, 10_000, 7)]:
            for said in ways(number):
                with self.subTest(said=said): self.assertEqual(written(f"Move task {said} to review"), f"Move task {number} to review")

    def test_several_tasks(self):
        for said, right in {"Compare task three sixteen and three thirty": "Compare task 316 and 330",
                            "link task two twelve to twenty one oh one": "link task 212 to 2101",
                            "tasks forty eight, two oh two and task nine eighty": "tasks 48, 202 and task 980"}.items():
            with self.subTest(said): self.assertEqual(written(said), right)

    def test_a_list_stays_in_words_when_two_of_its_numbers_may_be_one(self):
        for said in ("finish tasks twelve sixteen and twenty first", "tasks twelve sixteen and twenty", "close tasks twelve sixteen", "task twelve sixteen and twenty", "tasks twelve sixteen, and twenty",
                     "tasks twenty, twelve sixteen and thirty", "tasks two three and twelve", "ten twenty five and fifty dollars", "twelve sixteen or twenty agents", "tasks two twelve sixteen and three thirty"):
            with self.subTest(said): self.assertEqual(written(said), said)

    def test_a_list_of_numbers_that_can_only_be_one_each(self):
        for said, right in {"tasks four oh six and four oh eight": "tasks 406 and 408", "tasks two one two and three sixteen": "tasks 212 and 316", "tasks twenty oh one and twenty oh two": "tasks 2001 and 2002",
                            "tasks four oh six and twenty one twenty five": "tasks 406 and 2125", "task twenty one twenty five and tell Mira": "task 2125 and tell Mira",
                            "tasks two hundred and twelve and two hundred and sixteen": "tasks 212 and 216",
                            "tasks twelve sixteen and twenty. Then open task two twelve.": "tasks twelve sixteen and twenty. Then open task 212."}.items():
            with self.subTest(said): self.assertEqual(written(said), right)

    def test_a_number_ends_where_the_sentence_does(self):
        for said, right in {"tasks twelve, sixteen and twenty": "tasks 12, 16 and 20", "tasks two, twelve": "tasks two, 12", "tasks two ten, three thirty": "tasks 210, 330",
                            "Open task twelve. Sixteen agents work.": "Open task 12. 16 agents work.", "Open task twelve. Three thirty is too late.": "Open task 12. Three thirty is too late.",
                            "look at index. Dot rs": "look at index. Dot rs"}.items():
            with self.subTest(said): self.assertEqual(written(said), right)

    def test_a_number_that_sounds_like_a_time_is_one_after_task(self):
        for said, right in {"Open task three thirty.": "Open task 330.", "close number seven forty five": "close number 745", "issue one oh five": "issue 105"}.items():
            with self.subTest(said): self.assertEqual(written(said), right)

    def test_marks_around_it_stay(self):
        for said, right in {"Open task two hundred and two?": "Open task 202?", "What is task three sixteen's title": "What is task 316's title",
                            'the one called "Three sixteen."': 'the one called "316."', 'Create "Clean up main dot py."': 'Create "Clean up main.py."'}.items():
            with self.subTest(said): self.assertEqual(written(said), right)

    def test_a_sigh_is_no_nought(self): self.assertEqual(written("Open task twelve oh wait"), "Open task 12 oh wait")


class Others(unittest.TestCase):
    def test_other_numbers(self):
        for said, right in {"wait ten minutes": "wait 10 minutes", "fifteen agents": "15 agents", "ten of them": "10 of them", "three hundred and thirty": "330",
                            "open three sixteen": "open 316", "nineteen eighty": "1980", "three one five": "315", "fifty percent": "50 percent", "the one twenty people use": "the one 20 people use",
                            "by twelve": "by 12"}.items():
            with self.subTest(said): self.assertEqual(written(said), right)

    def test_what_stays_in_words(self):
        for said in ("one of them", "the last one", "two agents", "close task two", "open the one", "a hundred", "a second one", "three point five", "version two point eleven",
                     "the twenty first", "one or two of them", "in one hour"):
            with self.subTest(said): self.assertEqual(written(said), said)

    def test_times_stay_in_words(self):
        for said in ("three thirty", "Move the call to three thirty.", "schedule it for two forty five", "remind me at nine fifteen", "it ends three oh five", "eight ten tomorrow"):
            with self.subTest(said): self.assertEqual(written(said), said)

    def test_a_name_stays_as_it_is(self):
        self.assertEqual(written("tell Studio Nineteen to open task nineteen", ["Studio Nineteen", "Mira"]), "tell Studio Nineteen to open task 19")


class Files(unittest.TestCase):
    def test_a_files_name(self):
        for said, right in {"Look at index dot rs.": "Look at index.rs.", "Is README dot MD done": "Is README.MD done", "plain_mode dot py and app dot tsx": "plain_mode.py and app.tsx"}.items():
            with self.subTest(said): self.assertEqual(written(said), right)

    def test_what_is_no_files_name(self):
        for said in ("the dot go away", "connect the dots", "a dot is missing", "dot dot rs", "vite dot com"):
            with self.subTest(said): self.assertEqual(written(said), said)


if __name__ == "__main__": unittest.main()
