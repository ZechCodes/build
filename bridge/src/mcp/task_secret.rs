//! Reference-only schema and version-distinct tracker mutations.
use super::*;
use crate::store::secrets::{validate_body_ref_ids, MAX_TASK_SECRET_REFS};

pub(super) const ATTACH_TOOL: &str = "attach_task_secrets";

const INVALID: &str = "invalid MCP task secret arguments";
const FIELDS: &[&str] = &["secret_ids", "draft_id", "operation_id"];

/// The inner mutation keeps the established tracker inputs and defaults.
/// Its exact verb is checked before it can reach the writer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Write {
    pub(crate) mutation: Box<BridgeAction>,
    pub(crate) refs: References,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct References {
    pub(crate) secret_ids: Vec<String>,
    pub(crate) draft_id: String,
    pub(crate) operation_id: String,
}

impl References {
    pub(crate) fn validate(&self) -> Result<(), String> {
        validate_additions(&self.secret_ids, &self.draft_id, &self.operation_id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Attach {
    task_id: String,
    secret_ids: Vec<String>,
    expected_secret_ids: Vec<String>,
    draft_id: String,
    operation_id: String,
}

impl Attach {
    pub(crate) fn normalize(&mut self) -> Result<(), String> {
        let task_id = self.task_id.trim();
        if task_id.is_empty() {
            return Err(INVALID.into());
        }
        validate_additions(&self.secret_ids, &self.draft_id, &self.operation_id)?;
        validate_body_ref_ids(&self.expected_secret_ids).map_err(|_| INVALID)?;
        self.task_id = current_id(task_id);
        Ok(())
    }
}

fn validate_additions(ids: &[String], draft_id: &str, operation_id: &str) -> Result<(), String> {
    if ids.is_empty()
        || validate_body_ref_ids(ids).is_err()
        || [draft_id, operation_id]
            .iter()
            .any(|id| crate::secrets::validate_uuid(id).is_err())
    {
        return Err(INVALID.into());
    }
    Ok(())
}

fn ref_list_schema(min_items: usize, description: &str) -> Value {
    json!({
        "type":"array", "minItems":min_items, "maxItems":MAX_TASK_SECRET_REFS, "uniqueItems":true,
        "items":{"type":"string", "pattern":"^sec_[0-9a-f-]{36}$"},
        "description":description
    })
}

fn add_reference_fields(properties: &mut Value) {
    properties["secret_ids"] = ref_list_schema(
        1,
        "IDs of secrets you staged for this exact draft and target.",
    );
    properties["draft_id"] = json!({
        "type":"string", "format":"uuid", "description":"The UUID used to stage these secrets."
    });
    properties["operation_id"] = json!({
        "type":"string", "format":"uuid", "description":"Use the same UUID to retry the exact call."
    });
}

pub(super) fn attach_tool() -> Value {
    let mut properties = json!({
        "task_id": {"type":"string", "description":"An existing task in your project."},
        "expected_secret_ids": ref_list_schema(0, "Existing body secret IDs in the order returned by task detail. Pass an empty array for a body with no attachments.")
    });
    add_reference_fields(&mut properties);
    json!({
        "name": ATTACH_TOOL,
        "description": "Attach new staged project secrets to an existing task body. Use buildctl --env <channel> secrets stage-task via stdin with target body, the task ID and a shared draft UUID. Pass the returned IDs and the current body secret IDs in order. This preserves the body text and every existing attachment. A body can hold up to ten secrets.",
        "inputSchema": {
            "type":"object",
            "properties":properties,
            "required":["task_id","secret_ids","expected_secret_ids","draft_id","operation_id"],
            "additionalProperties":false
        }
    })
}

pub(super) fn extend_tools(tools: &mut Value) {
    for tool in tools.as_array_mut().expect("tools are an array") {
        let (target, ordinary_required, suffix) = match tool["name"].as_str() {
            Some("create_task") => ("new_body", json!({}), ""),
            Some("comment_task") => (
                "comment",
                json!({"required":["body"]}),
                " A secret-bearing comment may omit its body.",
            ),
            _ => continue,
        };
        let description = tool["description"].as_str().expect("tool has description");
        tool["description"] = json!(format!(
            "{description} To attach staged project secrets, use buildctl --env <channel> secrets stage-task with target {target} via stdin. Pass only the returned secret IDs, their shared draft ID and an operation UUID.{suffix}"
        ));
        let schema = &mut tool["inputSchema"];
        add_reference_fields(&mut schema["properties"]);
        if target == "comment" {
            schema["required"] = json!(["task_id"]);
        }
        schema["if"] = json!({"anyOf":[
            {"required":["secret_ids"]}, {"required":["draft_id"]}, {"required":["operation_id"]}
        ]});
        schema["then"] = json!({"required":FIELDS});
        schema["else"] = ordinary_required;
    }
}

pub(super) fn handle_call(
    id: Value,
    surface: McpSurface,
    name: &str,
    params: Option<&Value>,
) -> Handled {
    if !surface.supports_task_secret_attachments() {
        return refused(id, TASK_SECRET_MCP_UNAVAILABLE);
    }
    match parse_call(name, params.cloned().unwrap_or_default()) {
        Ok(action) => acted(id, action),
        Err(error) => refused(id, error),
    }
}

fn parse_call(name: &str, mut params: Value) -> Result<BridgeAction, String> {
    if name == ATTACH_TOOL {
        let mut attach =
            serde_json::from_value::<Attach>(params["arguments"].take()).map_err(|_| INVALID)?;
        attach.normalize()?;
        return Ok(BridgeAction::TrackerAttachTaskSecrets(attach));
    }
    let args = params["arguments"].as_object_mut().ok_or(INVALID)?;
    let refs = serde_json::from_value::<References>(Value::Object(
        FIELDS
            .iter()
            .filter_map(|field| args.remove(*field).map(|value| (field.to_string(), value)))
            .collect(),
    ))
    .map_err(|_| INVALID)?;
    refs.validate()?;
    validate_attachments(&params["arguments"])?;
    let mutation = if name == "create_task" {
        DoneServer::handle_task_tools_call(&Value::Null, name, Some(&params))
            .and_then(|handled| handled.action)
            .ok_or(INVALID)?
    } else {
        secret_comment(&params)?
    };
    let write = Write {
        mutation: Box::new(mutation),
        refs,
    };
    Ok(if name == "create_task" {
        BridgeAction::TrackerCreateTaskWithSecrets(write)
    } else {
        BridgeAction::TrackerCommentTaskWithSecrets(write)
    })
}

fn secret_comment(params: &Value) -> Result<BridgeAction, String> {
    let args = params["arguments"].as_object().ok_or(INVALID)?;
    const ALLOWED: &[&str] = &[
        "task_id",
        "body",
        "attachments",
        "refs",
        "track",
        "notify_user",
        "mention_user",
        "anchor",
        "reply_to",
        "opinion",
    ];
    if args.keys().any(|key| !ALLOWED.contains(&key.as_str())) {
        return Err(INVALID.into());
    }
    let body = match args.get("body") {
        None => String::new(),
        Some(body) => body.as_str().ok_or(INVALID)?.trim().to_owned(),
    };
    let task_id = current_id(&required_argument(Some(params), "task_id")?);
    comment_task_with_body(Some(params), task_id, body).map_err(|_| INVALID.into())
}

pub(crate) fn validate_attachments(args: &Value) -> Result<(), String> {
    let Some(files) = args.get("attachments") else {
        return Ok(());
    };
    let files = files.as_array().ok_or(INVALID)?;
    for file in files {
        let fields = file.as_object().ok_or(INVALID)?;
        if fields
            .keys()
            .any(|key| !matches!(key.as_str(), "path" | "name"))
            || !file["path"].is_string()
            || fields.get("name").is_some_and(|name| !name.is_string())
        {
            return Err(INVALID.into());
        }
    }
    Ok(())
}
