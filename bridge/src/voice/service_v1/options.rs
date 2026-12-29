use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::{field_turn, Fault, ToolDefinitions};
use crate::voice::tools::{call_id, ARGUMENT_BYTES, MAX_OPEN_CALLS};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(in crate::voice) struct Features {
    pub(super) tools: bool,
    pub(super) context: bool,
    pub(super) announcements: bool,
    pub(super) local_debug: bool,
}

impl Features {
    pub(in crate::voice) fn offered(value: &Value) -> Self {
        let has = |name: &str| {
            value
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item == name))
        };
        Self {
            tools: has("tools"),
            context: has("context"),
            announcements: has("announcements"),
            local_debug: has("local_debug"),
        }
    }

    pub(super) fn select(self, tools: &ToolDefinitions) -> Self {
        let has_tools = self.tools && !tools.provider_schema().is_empty();
        Self {
            tools: has_tools,
            context: has_tools && self.context && tools.offered("get_context"),
            announcements: tools.supplied() && self.announcements,
            local_debug: self.local_debug,
        }
    }

    pub(in crate::voice) fn names(self) -> Vec<&'static str> {
        let mut app = self.app_names();
        if self.local_debug {
            app.push("local_debug");
        }
        app
    }

    pub(super) fn app_names(self) -> Vec<&'static str> {
        [
            (self.tools, "tools"),
            (self.context, "context"),
            (self.announcements, "announcements"),
        ]
        .into_iter()
        .filter_map(|(enabled, name)| enabled.then_some(name))
        .collect()
    }

    pub(super) fn is_offered_by(self, offered: Self) -> bool {
        (!self.tools || offered.tools)
            && (!self.context || offered.context)
            && (!self.announcements || offered.announcements)
    }
}

pub(super) struct Proposal {
    pub(super) turn: u64,
    pub(super) id: String,
    pub(super) name: String,
    pub(super) arguments: Map<String, Value>,
}

pub(super) enum RoundEvent {
    Proposal(Proposal),
    Withdrawal { turn: u64, ids: Vec<String> },
    Overflow { turn: u64 },
}

impl RoundEvent {
    pub(super) fn parse(event: &Value) -> Result<Self, Fault> {
        let turn = field_turn(event)?;
        match event["type"].as_str() {
            Some("response.function_call_arguments.done") => Ok(Self::Proposal(Proposal {
                turn,
                id: id_of(&event["call_id"])?,
                name: event["name"].as_str().ok_or(Fault::Protocol)?.to_owned(),
                arguments: arguments_of(&event["arguments"])?,
            })),
            Some("tools.cancel") => Ok(Self::Withdrawal {
                turn,
                ids: withdrawal_ids(&event["call_ids"])?,
            }),
            Some("error") if event["code"] == "results_too_long" => Ok(Self::Overflow { turn }),
            _ => Err(Fault::Protocol),
        }
    }
}

fn id_of(value: &Value) -> Result<String, Fault> {
    value
        .as_str()
        .filter(|id| call_id(id))
        .map(str::to_owned)
        .ok_or(Fault::Protocol)
}

fn arguments_of(value: &Value) -> Result<Map<String, Value>, Fault> {
    let args = value.as_object().ok_or(Fault::Protocol)?;
    if value.to_string().len() > ARGUMENT_BYTES {
        return Err(Fault::Protocol);
    }
    Ok(args.clone())
}

fn withdrawal_ids(value: &Value) -> Result<Vec<String>, Fault> {
    let list = value
        .as_array()
        .filter(|ids| (1..=MAX_OPEN_CALLS).contains(&ids.len()))
        .ok_or(Fault::Protocol)?;
    let ids = list.iter().map(id_of).collect::<Result<Vec<_>, _>>()?;
    if ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
        return Err(Fault::Protocol);
    }
    Ok(ids)
}
