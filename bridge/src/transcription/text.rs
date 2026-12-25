//! What a transcriber answered, checked before anyone sees it.

use super::{TranscribeError, MAX_TEXT_BYTES};

/// The words in `answer`: plain text, trimmed, with ordinary line ends.
pub(super) fn words(answer: &[u8]) -> Result<String, TranscribeError> {
    if answer.len() > MAX_TEXT_BYTES {
        return Err(TranscribeError::AnswerTooLarge);
    }
    let text = std::str::from_utf8(answer).map_err(|_| TranscribeError::AnswerInvalid)?;
    let text = text.trim().replace("\r\n", "\n").replace('\r', "\n");
    let unreadable = |character: char| character.is_control() && !matches!(character, '\n' | '\t');
    if text.chars().any(unreadable) {
        return Err(TranscribeError::AnswerInvalid);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_plain_text_and_trims_it() {
        assert_eq!(words(b"  one\r\ntwo\tthree \n").unwrap(), "one\ntwo\tthree");
        assert_eq!(words("déjà vu".as_bytes()).unwrap(), "déjà vu");
        assert_eq!(words(b" \n").unwrap(), "");
    }

    #[test]
    fn refuses_what_is_not_text() {
        for answer in [&b"\xff\xfe"[..], b"\x1b[31mred", b"a\0b"] {
            assert_eq!(words(answer), Err(TranscribeError::AnswerInvalid));
        }
        let long = vec![b'a'; MAX_TEXT_BYTES + 1];
        assert_eq!(words(&long), Err(TranscribeError::AnswerTooLarge));
    }
}
