"""The questions that agents ask the user in Build. They are other people's words."""
SOMEONE = "an agent"


def short(words, most):
    """No longer than that, cut between two words."""
    return words if len(words) <= most else words[:most].rsplit(" ", 1)[0].rstrip(" ,.;:") + "…"


class Question:
    SHOWN = 400   # Characters of it that Dory is given.

    def __init__(self, row):
        self.id, self.text = row["id"], str(row.get("request", ""))
        by_task = row.get("number") and "about" not in row   # The older app gives a task's question the task's name.
        self.by = str(row.get("asked_by") or row.get("assignee" if by_task else "name") or SOMEONE)
        self.about = f"#{row['number']} {row.get('name', '')}" if by_task else str(row.get("about") or row.get("task") or "")
        self.options = [str(option) for option in row.get("options") or []]
