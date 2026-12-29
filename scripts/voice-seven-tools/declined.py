"""What the user turned down on the screen, in a sentence of ours: that they declined it, and what wasn't done.

It isn't Dory's to write. Of a declined message it said "I couldn't send that. Could you tell me the correct name for that agent?"
"""
DECLINED = {"error": "declined"}
NO_MORE = {"error": "not_asked", "hint": "Nothing was done, because the user has just declined a part of this request. Don't ask about it."}
# What each tool didn't do. One that isn't here keeps its own wording.
NOT_DONE = {"send_message": "sent the message", "create_task": "filed the task", "answer_request": "given that answer", "submit_verdict": "given the verdict",
            "open": "opened it", "search": "looked it up", "read": "looked it up"}


def sentence(tool): return f"You declined that, so I haven't {NOT_DONE[tool]}." if tool in NOT_DONE else None


def was_declined(call): return bool(call.outcome) and call.outcome.get("error") == "declined" and call.name in NOT_DONE
