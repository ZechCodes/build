//! Pi's blocking extension UI requests have no equivalent in headless chat.

use serde_json::{json, Value};

use super::Error;

#[derive(Clone, Copy)]
enum Dialog {
    Confirm,
    Select,
    Input,
    Editor,
    Unknown,
}

impl Dialog {
    fn from_event(event: &Value) -> Option<Self> {
        if event["type"] != "extension_ui_request" {
            return None;
        }
        match event["method"].as_str()? {
            "confirm" => Some(Self::Confirm),
            "select" => Some(Self::Select),
            "input" => Some(Self::Input),
            "editor" => Some(Self::Editor),
            "notify" | "setStatus" | "setTitle" | "setWidget" | "set_editor_text" => None,
            _ => Some(Self::Unknown),
        }
    }

    fn decline(self, id: &str) -> Value {
        match self {
            Self::Confirm => json!({"type": "extension_ui_response", "id": id, "confirmed": false}),
            Self::Select | Self::Input | Self::Editor | Self::Unknown => {
                json!({"type": "extension_ui_response", "id": id, "cancelled": true})
            }
        }
    }

    fn notice(self) -> &'static str {
        match self {
            Self::Confirm => "Pi requested confirmation in an extension. Build declined it because this headless session cannot show the dialog.",
            Self::Select => "Pi requested a selection in an extension. Build cancelled it because this headless session cannot show the dialog.",
            Self::Input => "Pi requested input in an extension. Build cancelled it because this headless session cannot show the dialog.",
            Self::Editor => "Pi requested an editor in an extension. Build cancelled it because this headless session cannot show the dialog.",
            Self::Unknown => "Pi requested an unsupported extension dialog. Build cancelled it.",
        }
    }
}

pub(super) fn decline(event: &Value) -> Result<Option<Value>, Error> {
    let Some(dialog) = Dialog::from_event(event) else {
        return Ok(None);
    };
    let id = event["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or(Error::Protocol)?;
    Ok(Some(dialog.decline(id)))
}

pub(super) fn notice(event: &Value) -> Option<&'static str> {
    Dialog::from_event(event).map(Dialog::notice)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declines_each_blocking_dialog_without_echoing_its_payload() {
        for method in ["confirm", "select", "input", "editor", "unknown"] {
            let event = json!({
                "type": "extension_ui_request",
                "method": method,
                "id": "pi-original-id",
                "title": "private extension title",
                "message": "private extension text"
            });
            let response = decline(&event).unwrap().unwrap();
            assert_eq!(response["id"], "pi-original-id");
            assert_eq!(response["type"], "extension_ui_response");
            if method == "confirm" {
                assert_eq!(response["confirmed"], false);
            } else {
                assert_eq!(response["cancelled"], true);
            }
            assert_eq!(response.as_object().unwrap().len(), 3);
            assert!(!notice(&event).unwrap().contains("private extension"));
        }
    }

    #[test]
    fn notifications_require_no_reply_and_malformed_dialogs_are_rejected() {
        for method in [
            "notify",
            "setStatus",
            "setTitle",
            "setWidget",
            "set_editor_text",
        ] {
            let event = json!({"type": "extension_ui_request", "method": method, "id": "notice"});
            assert_eq!(decline(&event), Ok(None));
            assert_eq!(notice(&event), None);
        }
        let malformed = json!({"type": "extension_ui_request", "method": "confirm"});
        assert_eq!(decline(&malformed), Err(Error::Protocol));
    }
}
