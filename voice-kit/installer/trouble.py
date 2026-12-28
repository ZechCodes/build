"""What is wrong, for the user: in a sentence, and with the part of SETUP.md that helps."""

# The headings in SETUP.md
COMPUTER = "Your computer"
SPEECH = "The speech files"
CHAT = "The chat server"
SETTINGS = "The settings file"
PROFILE = "Your own prompt"
INSTALL = "Install"
REGISTER = "Let Build find it"
WRONG = "When something is wrong"


class Trouble(Exception):
    def __init__(self, what, help):
        super().__init__(what)
        self.help = help

    def __str__(self): return f'{self.args[0]}\n     See "{self.help}" in SETUP.md.'
