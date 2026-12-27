import ast, re, unittest
from pathlib import Path

HERE = Path(__file__).parent


def installed():
    """The files that setup.sh copies."""
    return set(re.search(r"^for file in (.*?); do$", (HERE / "setup.sh").read_text(), re.S | re.M)[1].replace("\\", " ").split())


def used_by(file):
    """The files of this folder that a program imports, or names because it starts or serves them."""
    if not file.endswith(".py"): return set()
    names = set()
    for node in ast.walk(ast.parse((HERE / file).read_text())):
        if isinstance(node, ast.Import): names |= {f"{name.name}.py" for name in node.names}
        elif isinstance(node, ast.ImportFrom): names.add(f"{node.module}.py")
        elif isinstance(node, ast.Constant) and isinstance(node.value, str): names |= {node.value, node.value.split("/")[-1], f"{node.value.split('/')[-1]}.py"}
    return {name for name in names if re.fullmatch(r"\w[\w./-]*", name) and (HERE / name).is_file()}


def needed(start):
    found, left = set(), {start}
    while left:
        file = left.pop()
        found.add(file)
        left |= used_by(file) - found
    return found


class SetupTest(unittest.TestCase):
    def test_everything_that_the_program_uses_is_installed(self):
        files = needed("front.py")
        self.assertLessEqual({"cut_off.py", "prompt_folder.py", "remembered.py", "profiles/standard.json", "speech.py", "ears.py", "page.html", "sandbox.sh"}, files)
        self.assertEqual(files - installed(), set())


if __name__ == "__main__": unittest.main()
