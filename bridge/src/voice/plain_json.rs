/// Every marker in the model's vocabulary, such as `<|im_end|>`, starts with
/// `<` and is read as a marker wherever it appears. In JSON `<` can only be in a
/// string, so escaping it keeps the text and leaves no marker.
pub(super) fn plain_json(json: &str) -> String {
    json.replace('<', "\\u003c")
}
