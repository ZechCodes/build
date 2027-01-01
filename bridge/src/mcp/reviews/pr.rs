//! Strict PR tool contracts. These accept saved identities and leases only;
//! the app adapter supplies the actor, project and filesystem locations.

use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};

use super::super::{BridgeAction, Handled};
use crate::api::v1::reviews::{
    ReviewCancelOpeningParams, ReviewCloseParams, ReviewMergeParams, ReviewOpenParams,
    ReviewPushParams, ReviewRetryDeliveryParams, ReviewUpdateParams, ReviewVersionParams,
};
use crate::renamed_ids::current_id;

fn string() -> Value {
    json!({"type":"string","minLength":1})
}

fn version() -> Value {
    json!({"type":"integer","minimum":0,"description":"The latest version from get_review. A stale version is refused."})
}

fn head() -> Value {
    json!({"type":"string","pattern":"^[0-9a-fA-F]{40}$","description":"A full 40-character Git commit OID."})
}

fn bases(minimum: usize) -> Value {
    json!({
        "type":"array","minItems":minimum,"maxItems":100,
        "description":if minimum == 0 { "Optional comparison bases by directory ID. Each branch must exist as a local branch in the project source repository. Omit this field to use the configured base for each included Git directory." } else { "Select unique Git directory IDs and their new local source base branches." },
        "items":{"type":"object","additionalProperties":false,
            "properties":{"directory_id":string(),"branch":string()},
            "required":["directory_id","branch"]}
    })
}

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({"name":name,"description":description,"inputSchema":{
        "type":"object","additionalProperties":false,"properties":properties,"required":required
    }})
}

pub(super) fn tools() -> Vec<Value> {
    vec![
        tool("open_review", "Open a PR task from a managed workspace in your project. Commit the work you want to review in that workspace. Build publishes its committed HEAD for each included Git directory on a dedicated review branch. Omit bases to use the configured comparison targets. An override must name a local branch in the project source repository. Explicitly exclude any Git directory outside the PR. Non-Git directories stay live. Reuse request_id only for the identical opening to recover a lost response. Use cancel_review_opening to abandon a failed or interrupted opening. Use the optional reviewer parameter to assign the user or an agent in this project as the deciding reviewer. Don't create a workspace just to review. Default to a project worker for a saved review. If no project worker is idle, add one first with `add_project_agent`. Tell it to leave the shared sources unchanged and use `get_review` and `read_review`. Use the existing workspace if the reviewer needs to build or run its code or inspect newer or uncommitted changes. Build dispatches agent reviewers after publication. Pass for_task_id naming the open, non-review task this work is for: the review becomes its sub-task, not a separate top-level task. Read the returned push instructions before your next push.", json!({
            "workspace_id":string(),"request_id":string(),
            "for_task_id":{"type":"string","minLength":1,"maxLength":200,"description":"An open non-review task in your project. The new review task links to it as its parent."},
            "title":{"type":"string","minLength":1,"description":format!("{} One nonempty line, at most 200 UTF-8 bytes.", super::super::TITLE_GUIDANCE)},
            "description":{"type":"string","description":"Task description, at most 32000 UTF-8 bytes."},
            "reviewer":{"description":"Use `project_agent` for the Project Builder. Use `agent` with `agent_id` for a specific project worker or workspace agent. Use `user` to assign the user.","oneOf":[
                {"type":"null"},
                {"type":"object","additionalProperties":false,"properties":{"kind":{"const":"user"}},"required":["kind"]},
                {"type":"object","additionalProperties":false,"properties":{"kind":{"const":"project_agent"}},"required":["kind"]},
                {"type":"object","additionalProperties":false,"properties":{"kind":{"const":"agent"},"agent_id":string()},"required":["kind","agent_id"]}
            ]},
            "bases":bases(0),
            "excluded_git_directory_ids":{"type":"array","maxItems":100,"uniqueItems":true,"items":string(),"description":"Git directory IDs intentionally excluded from this PR. Non-Git directories are included as live context."}
        }), &["workspace_id","request_id","title","description"]),
        tool("cancel_review_opening", "Cancel an unpublished opening using the workspace_id and request_id from open_review. The creator or Project Builder can unwind Build's saved setup and release its workspace claim. Once cancelled, use a new request_id to open another review. For a published review use close_review.", json!({"workspace_id":string(),"request_id":string()}), &["workspace_id","request_id"]),
        tool("push_review", "Publish selected bound PR branches into Build's local review receivers. Supply the exact working expected_head from your checkout and latest expected_received_head from get_review; force_with_lease explicitly permits a rewrite against that received head. Each source has its own recorded outcome. Read get_review after an interrupted or partial result before trying again.", json!({
            "task_id":string(),"expected_version":version(),
            "sources":{"type":"array","minItems":1,"maxItems":100,"items":{
                "type":"object","additionalProperties":false,
                "properties":{"directory_id":string(),"expected_head":head(),"expected_received_head":{"type":["string","null"],"pattern":"^[0-9a-fA-F]{40}$"},"force_with_lease":{"type":"boolean","default":false}},
                "required":["directory_id","expected_head"]
            }}
        }), &["task_id","expected_version","sources"]),
        tool("merge_review", "Merge the selected published PR snapshot into its recorded source base branches. Agent calls require the current review status to be Approved. Only the review task's assignee and the user decide, and other agents' opinions are advisory. Read get_review first and supply each exact expected_base_head. Optional publication to a named remote and branch follows integration; a failed push keeps the completed integration recorded. Successful integration marks the PR merged and moves its task to Done. Inspect recorded outcomes before retrying partial or interrupted work.", json!({
            "task_id":string(),"expected_version":version(),"snapshot_id":string(),
            "sources":{"type":"array","minItems":1,"maxItems":100,"items":{
                "type":"object","additionalProperties":false,
                "properties":{"directory_id":string(),"expected_base_head":head(),"push":{
                    "type":["object","null"],"additionalProperties":false,
                    "properties":{"remote":string(),"branch":string()},"required":["remote","branch"]
                }},"required":["directory_id","expected_base_head"]
            }}
        }), &["task_id","expected_version","snapshot_id","sources"]),
        tool("close_review", "Close an active PR without merging it, record your factual description, and move the task to Done. The workspace and saved review history remain available. Read get_review for the current version first.", json!({
            "task_id":string(),"expected_version":version(),
            "description":{"type":"string","minLength":1,"description":"A factual description, at most 2000 UTF-8 bytes after trimming."}
        }), &["task_id","expected_version","description"]),
        tool("reopen_review", "Reopen a Closed or Rejected, unmerged PR whose managed workspace is retained. Build verifies its recorded placement and receiver health before moving it to In review. This preserves the review history; it does not unlock branch bindings.", json!({"task_id":string(),"expected_version":version()}), &["task_id","expected_version"]),
        tool("retry_review_delivery", "Retry a failed verdict delivery to the review author. Read get_review for the frozen verdict comment and delivery state first. This preserves the verdict batch and never repeats a delivered verdict. A superseded failed verdict is delivered as historical context with current status, without repeating its stale action instruction.", json!({"task_id":string(),"comment_id":string()}), &["task_id","comment_id"]),
        tool("refresh_review", "Refresh a PR's received refs and health, including a terminal PR with a retained workspace. Build records a new immutable snapshot when published work changes and the PR is active. Terminal review history stays saved; get_review returns the resulting state.", json!({"task_id":string(),"expected_version":version()}), &["task_id","expected_version"]),
        tool("update_review_base", "Change selected comparison base branches for an active PR. Build resolves local branches from the recorded source and saves a new immutable snapshot; opinions on older snapshots remain historical. Read get_review for the latest version and directory IDs first.", json!({"task_id":string(),"expected_version":version(),"bases":bases(1)}), &["task_id","expected_version","bases"]),
    ]
}

fn params<T: DeserializeOwned + Serialize>(params: Option<&Value>) -> Result<T, String> {
    crate::api::v1::parse_params(super::arguments(params)?)
        .map_err(|error| error.message().to_string())
}

pub(super) fn handle_call(id: &Value, name: &str, arguments: Option<&Value>) -> Option<Handled> {
    let action = match name {
        "open_review" => params::<ReviewOpenParams>(arguments).and_then(|mut params| {
            params.for_task_id = params.for_task_id.map(|task_id| current_id(&task_id));
            params.validate()?;
            Ok(BridgeAction::TrackerOpenReview { params })
        }),
        "cancel_review_opening" => {
            params::<ReviewCancelOpeningParams>(arguments).and_then(|params| {
                params.validate()?;
                Ok(BridgeAction::TrackerCancelReviewOpening { params })
            })
        }
        "push_review" => params::<ReviewPushParams>(arguments).and_then(|mut params| {
            params.task_id = current_id(&params.task_id);
            params.validate()?;
            Ok(BridgeAction::TrackerPushReview { params })
        }),
        "merge_review" => params::<ReviewMergeParams>(arguments).and_then(|mut params| {
            params.task_id = current_id(&params.task_id);
            params.validate()?;
            Ok(BridgeAction::TrackerMergeReview { params })
        }),
        "close_review" => params::<ReviewCloseParams>(arguments).and_then(|mut params| {
            params.task_id = current_id(&params.task_id);
            params.validate()?;
            Ok(BridgeAction::TrackerCloseReview { params })
        }),
        "reopen_review" => {
            version_params(arguments).map(|params| BridgeAction::TrackerReopenReview { params })
        }
        "retry_review_delivery" => {
            params::<ReviewRetryDeliveryParams>(arguments).and_then(|mut params| {
                params.task_id = current_id(&params.task_id);
                params.comment_id = current_id(&params.comment_id);
                params.validate()?;
                Ok(BridgeAction::TrackerRetryReviewDelivery { params })
            })
        }
        "refresh_review" => {
            version_params(arguments).map(|params| BridgeAction::TrackerRefreshReview { params })
        }
        "update_review_base" => params::<ReviewUpdateParams>(arguments).and_then(|mut params| {
            params.task_id = current_id(&params.task_id);
            params.validate()?;
            Ok(BridgeAction::TrackerUpdateReviewBase { params })
        }),
        _ => return None,
    };
    Some(match action {
        Ok(action) => super::super::acted(id.clone(), action),
        Err(error) => super::super::refused(id.clone(), error),
    })
}

fn version_params(arguments: Option<&Value>) -> Result<ReviewVersionParams, String> {
    let mut params = params::<ReviewVersionParams>(arguments)?;
    params.task_id = current_id(&params.task_id);
    params.validate()?;
    Ok(params)
}
