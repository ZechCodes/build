"""Shared model boundary for the Build v1 speech pipeline."""

MISSING_AUDIO = "[Some microphone audio was not heard. The incomplete words were discarded. Ask the user to repeat the request.]"


class ResultsTooLong(Exception):
    """The current tool results do not fit in the model's available context."""


class ReplyFailed(Exception):
    """The decision backend could not complete this reply."""
