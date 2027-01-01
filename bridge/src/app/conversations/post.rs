use super::attachment_types::AttachmentAuthor;
use super::inputs::{
    append_operation_reviewer_messages, normalize_post_viewing_contexts, optional_choice_revision,
    optional_operation_id, parse_option_choice, parse_thread_post_messages, parse_viewing_context,
    required_operation_id, with_post_receipt, PostOrigin, ReviewerMessage, WebhookPost,
};
use super::operation_ledger::PendingOperationAcceptance;
use super::read::thread_detail;
use super::{AppState, ConversationAddress};
use crate::app::transactions::AgentWrite;
use crate::app::{
    named_agent_id, plan_state_str, require_str, run_state_str, ImplementationTarget,
    PendingAgentTurn, PlanDraftingStarted, TurnText,
};
use crate::models::ModelChoice;
use crate::operation::OperationPayload;
use crate::operation::{
    thread_post_request_hash, DeliveryIntent, OperationReceipt, OperationRequester,
    OperationStatus, THREAD_POST_METHOD,
};
use crate::plan::{PlanEvent, PlanState};
use crate::run::{RunEvent, RunState};
use serde_json::Value;

mod reply;

pub(in crate::app) fn post_operation_value(receipt: &OperationReceipt) -> Value {
    let mut value = receipt.wire_value();
    let object = value
        .as_object_mut()
        .expect("an operation receipt serializes as an object");
    let status = object
        .remove("status")
        .expect("an operation receipt carries status");
    object.insert("operation_status".to_string(), status);
    value
}

pub(in crate::app) fn with_operation_error(mut value: Value, error: String) -> Value {
    if let Some(object) = value.as_object_mut() {
        object.insert("operation_error".to_string(), Value::String(error));
    }
    value
}

impl AppState {
    /// Post a reviewer message to a run's conversation. The message is durable
    /// before delivery; the addressed agent receives its text in the turn's
    /// prompt, whether that turn reaches a live PTY or opens a new session.
    /// A parked run resumes on reply. A post to a retired plan is refused.
    pub(crate) fn thread_post(&mut self, params: &Value) -> Result<Value, String> {
        self.post_to_thread(params, PostOrigin::default())
    }

    /// Only the authenticated browser entry may bind staged secret references.
    pub(crate) fn thread_post_authenticated(
        &mut self,
        params: &Value,
        context: &crate::execution::CallContext,
    ) -> Result<Value, String> {
        let origin = self.authenticated_post_origin(params, context)?;
        self.post_to_thread(params, origin)
    }

    fn authenticated_post_origin(
        &self,
        params: &Value,
        context: &crate::execution::CallContext,
    ) -> Result<PostOrigin, String> {
        if super::secrets::secret_ids(params)?.is_empty() {
            return Ok(PostOrigin::default());
        }
        Ok(PostOrigin {
            authenticated_user: Some(self.secret_user_context(context)?),
            ..PostOrigin::default()
        })
    }

    #[cfg(test)]
    /// `thread.post`, asked for by an agent rather than by the human.
    ///
    /// The same write, with two things added: the message wears the sender, so
    /// the agent reading it can tell a hand-off from the user speaking, and the
    /// operation remembers who asked for it.
    pub(in crate::app) fn thread_post_from_agent(
        &mut self,
        params: &Value,
        requester: OperationRequester,
    ) -> Result<Value, String> {
        AgentWrite::inline(self).thread_post_from_agent(params, requester)
    }

    /// `thread.post`, sent by the webhook inbox for one hook's call. The
    /// message wears the hook's provenance; the post moves no attention
    /// anchor and never resumes a parked run.
    pub(in crate::app) fn thread_post_from_webhook(
        &mut self,
        params: &Value,
        webhook: WebhookPost,
    ) -> Result<Value, String> {
        // The hook targets an agent across clears. Bind the post to its
        // current conversation only when the inbox admits the message.
        let params = self.current_thread_params(params)?;
        self.post_to_thread(&params, PostOrigin::relaying_webhook(webhook))
    }

    /// Admit a deferred task using its persisted conversation generation and origin.
    #[cfg(test)]
    pub(in crate::app) fn thread_post_frozen_task(
        &mut self,
        frozen: &Value,
    ) -> Result<Value, String> {
        AgentWrite::inline(self).thread_post_frozen_task(frozen)
    }

    fn post_to_thread(&mut self, params: &Value, origin: PostOrigin) -> Result<Value, String> {
        let wake_workspace = origin.from_webhook.is_none();
        let posted = AgentWrite::inline(self).prepare_post(params, origin, wake_workspace)?;
        self.accept_post(params, posted)
    }
}

impl AgentWrite<'_> {
    pub(in crate::app) fn thread_post_frozen_task(
        &mut self,
        frozen: &Value,
    ) -> Result<Value, String> {
        let origin = PostOrigin {
            operation_id: None,
            authenticated_user: None,
            secret_claim: None,
            secret_metadata: Vec::new(),
            from_task: Some(
                serde_json::from_value(frozen["envelope"].clone()).map_err(|e| e.to_string())?,
            ),
            from_agent: serde_json::from_value(frozen["sender"].clone())
                .map_err(|e| e.to_string())?,
            requested_by: serde_json::from_value(frozen["requester"].clone())
                .map_err(|e| e.to_string())?,
            from_webhook: None,
        };
        let params = &frozen["params"];
        let posted = self.prepare_post(params, origin, false)?;
        self.accept_post(params, posted)
    }
}

/// Stamps, deliveries and the response are produced only after the SQL
/// result is known. A retry already has its complete answer.
enum Posted {
    Answer(Value),
    Committed(Box<CommittedPost>),
}

struct CommittedPost {
    followup: Option<Result<(), String>>,
    address: ConversationAddress,
    is_the_user: bool,
    resumes_startup: bool,
    resume: bool,
    legacy_delivery: Option<DeliveryIntent>,
    posted_sequence: Option<u64>,
    receipt: Option<OperationReceipt>,
}

impl AgentWrite<'_> {
    pub(in crate::app) fn thread_post_from_agent(
        &mut self,
        params: &Value,
        requester: OperationRequester,
    ) -> Result<Value, String> {
        let sender = self.sender_identity(&requester.entity_id, &requester.agent_id);
        let params = self.current_thread_params(params)?;
        let posted = self.prepare_post(&params, PostOrigin::asked_by(requester, sender), true)?;
        self.accept_post(&params, posted)
    }

    fn prepare_post(
        &mut self,
        params: &Value,
        origin: PostOrigin,
        wake_workspace: bool,
    ) -> Result<Posted, String> {
        let normalized_params = normalize_post_viewing_contexts(params)?;
        let params = &normalized_params;
        super::secrets::require_secret_user(params, &origin)?;
        let entity_id = require_str(params, "entity_id")?;
        self.refuse_run_recovery(&entity_id)?;
        if self.plans.contains_key(&entity_id) {
            return Err(crate::app::tasks::TASKS_RETIRED_ERROR.to_string());
        }
        if !self.plans.contains_key(&entity_id) && !self.runs.contains_key(&entity_id) {
            return Err("unknown conversation owner".to_string());
        }
        let origin = PostOrigin {
            operation_id: optional_operation_id(params)?,
            ..origin
        };
        let addressed = named_agent_id(params)?;
        if self.entity_agents(&entity_id)?.is_empty() {
            if addressed.is_some() || params.get("conversation_id").is_some() {
                return Err("thread.post: addressed agent does not exist".to_string());
            }
            self.ensure_primary_agent(&entity_id)?;
        }
        let address = self.resolve_conversation_params(&entity_id, params)?;
        self.guard_mutation_thread_id(&address, params.get("thread_id"))?;
        if let Some(retry) =
            self.retry_thread_post(params, origin.operation_id.as_deref(), &address)?
        {
            return Ok(Posted::Answer(retry));
        }
        if let Some(expected) = optional_choice_revision(params)? {
            let current = self
                .entity_agents(&address.entity_id)?
                .resolve(Some(&address.agent_id))?
                .choice_revision;
            if expected != current {
                return Err(format!(
                    "stale choice_revision {expected}; agent {} is at {current}",
                    address.agent_id
                ));
            }
        }
        let mut origin = origin;
        if let Some((claim, metadata)) = self.prepare_post_secrets(params, &address, &origin)? {
            origin.secret_claim = Some(claim);
            origin.secret_metadata = metadata;
        }
        let choice = parse_option_choice(params)?;
        let interrupt = params
            .get("interrupt")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if self.plans.contains_key(&entity_id) {
            return self
                .thread_post_plan(params, address, origin.operation_id, choice, interrupt)
                .map(Posted::Answer);
        }
        if self.runs.contains_key(&entity_id) {
            return self.thread_post_run(
                params,
                address,
                origin,
                choice,
                interrupt,
                wake_workspace,
            );
        }
        Err("unknown conversation owner".to_string())
    }
}

impl AgentWrite<'_> {
    pub(in crate::app) fn operation_receipt(
        &mut self,
        id: &str,
    ) -> Result<Option<OperationReceipt>, String> {
        self.with_store(|store| {
            #[cfg(test)]
            crate::app::transactions::save_probe::before_lookup();
            store
                .operation(id)
                .map_err(|error| format!("operation store: {error}"))
        })
        .unwrap_or_else(|| Ok(self.operation_ledger.cached(id).cloned()))
    }
    fn retry_thread_post(
        &mut self,
        params: &Value,
        operation_id: Option<&str>,
        address: &ConversationAddress,
    ) -> Result<Option<Value>, String> {
        let Some(operation_id) = operation_id else {
            return Ok(None);
        };
        let Some(receipt) = self.operation_receipt(operation_id)? else {
            return Ok(None);
        };
        let request_hash = thread_post_request_hash(
            params,
            &address.entity_id,
            &address.agent_id,
            &address.conversation_id,
        );
        if !receipt.matches_request(THREAD_POST_METHOD, &request_hash)
            || receipt.entity_id != address.entity_id
            || receipt.agent_id != address.agent_id
            || receipt.conversation_id != address.conversation_id
        {
            return Err("thread.post: operation_id already used with different request".into());
        }
        Ok(Some(post_operation_value(&receipt)))
    }
}

impl AppState {
    pub(in crate::app) fn thread_post_plan(
        &mut self,
        params: &Value,
        address: ConversationAddress,
        operation_id: Option<String>,
        choice: Option<crate::thread::OptionChoice>,
        interrupt: bool,
    ) -> Result<Value, String> {
        let entity_id = address.entity_id.clone();
        let active = self.plans.get(&entity_id).ok_or("unknown plan_id")?;
        if active.plan.state.is_terminal() {
            return Err(format!(
                "thread.post: plan is {} — the conversation is closed",
                plan_state_str(&active.plan.state)
            ));
        }
        let attachments =
            self.parse_message_attachments(&entity_id, params, AttachmentAuthor::User)?;
        let messages = match &choice {
            Some(choice) => vec![ReviewerMessage {
                body: active
                    .agents
                    .resolve(Some(&address.conversation_id))?
                    .thread
                    .option_reply_text(choice)?,
                anchor: None,
                viewing_context: parse_viewing_context(params.get("viewing_context"))?,
                from_agent: None,
                from_task: None,
                from_webhook: None,
                reply_to: None,
            }],
            None => parse_thread_post_messages(
                params,
                crate::thread::ArtifactKind::Plan,
                !attachments.is_empty(),
            )?,
        };
        let resume = matches!(
            active.plan.state,
            PlanState::Blocked | PlanState::Failed | PlanState::IdleUnreported
        );
        let choice_revision = active
            .agents
            .resolve(Some(&address.agent_id))?
            .choice_revision;
        let implementation = named_agent_id(params)?
            .is_none()
            .then(|| {
                self.current_task_implementation_id(&entity_id)
                    .and_then(|run_id| {
                        self.runs.get(&run_id).and_then(|run| {
                            run.agents
                                .agents()
                                .iter()
                                .find(|agent| agent.conversation_id() == address.conversation_id)
                                .map(|agent| ImplementationTarget {
                                    run_id,
                                    worktree_path: run.worktree.path.clone(),
                                    agent_id: agent.id.clone(),
                                    model_choice: agent.choice.clone(),
                                    choice_revision: agent.choice_revision,
                                })
                        })
                    })
            })
            .flatten();
        let mut active = self.take_plan(&entity_id)?;
        let previous_thread = active
            .agents
            .resolve(Some(&address.conversation_id))?
            .thread
            .clone();
        let previous_state = active.plan.state;
        let inert = active.plan.state == PlanState::Created && active.workspace.is_none();
        let mut delivery = if inert {
            let project_id = self.project_of(&entity_id)?;
            Some(DeliveryIntent {
                root: self.repo_path_for(&project_id)?,
                owner_id: entity_id.clone(),
                agent_id: address.agent_id.clone(),
                model_choice: active.agents.sole().choice.clone(),
                choice_revision: active.agents.sole().choice_revision,
                interrupt,
                payload: None,
            })
        } else if let Some(target) = implementation.as_ref() {
            Some(DeliveryIntent {
                root: target.worktree_path.clone(),
                owner_id: target.run_id.clone(),
                agent_id: target.agent_id.clone(),
                model_choice: target.model_choice.clone(),
                choice_revision: target.choice_revision,
                interrupt,
                payload: None,
            })
        } else {
            active.workspace.as_ref().map(|workspace| DeliveryIntent {
                root: workspace.checkout.clone(),
                owner_id: entity_id.clone(),
                agent_id: address.agent_id.clone(),
                model_choice: active.agents.sole().choice.clone(),
                choice_revision: active.agents.sole().choice_revision,
                interrupt,
                payload: None,
            })
        };
        if operation_id.is_some() && delivery.is_none() {
            self.plans.insert(entity_id.clone(), active);
            return Err(
                "thread.post: this Task has no execution session; reopen or revise it before sending"
                    .to_string(),
            );
        }
        let (posted_sequence, payload) = append_operation_reviewer_messages(
            &mut active
                .agents
                .resolve_mut(Some(&address.conversation_id))?
                .thread,
            messages,
            attachments,
            choice.as_ref(),
            operation_id.as_deref(),
        );
        if let Some(delivery) = delivery.as_mut() {
            delivery.root = Self::canonical_root(&delivery.root);
            delivery.payload = payload;
        }
        if resume {
            active
                .plan
                .apply(PlanEvent::Reply)
                .expect("parked plan reply");
        }
        let acceptance = Self::stage_post_acceptance(
            params,
            PostOrigin::human(operation_id),
            &address,
            choice_revision,
            posted_sequence,
            delivery.clone(),
            None,
        )?;
        let (view, persisted) = self.answer_plan_post(
            entity_id.clone(),
            active,
            thread_detail(params),
            acceptance.as_ref(),
        );
        if let Err(error) = persisted {
            let active = self
                .plans
                .get_mut(&entity_id)
                .expect("failed finish still restores the plan");
            active
                .agents
                .resolve_mut(Some(&address.conversation_id))?
                .thread = previous_thread;
            active.plan.state = previous_state;
            return Err(error);
        }
        let receipt = acceptance.map(|accepted| accepted.receipt);
        self.note_user_message(&entity_id);
        if !inert {
            if let Some(delivery) = delivery {
                self.queue_message_delivery(&delivery, receipt.as_ref());
            }
        }
        if inert {
            match self.reserve_plan_drafting(
                &entity_id,
                Box::new(PlanDraftingStarted {
                    task_id: entity_id.clone(),
                    detail: thread_detail(params),
                    posted_sequence,
                    receipt: receipt.clone(),
                }),
            ) {
                // `prepare_post` refuses every plan before this, so no
                // drafting job reaches here; one that did would have no drain.
                Ok(Some(_)) => return Err(crate::app::tasks::TASKS_RETIRED_ERROR.to_string()),
                Ok(None) => {}
                Err(error) => {
                    if let Some(receipt) = receipt.as_ref() {
                        return Ok(self.settle_accepted_operation_error(receipt, error));
                    }
                    return Err(error);
                }
            }
        }
        if let Some(run_id) = implementation.map(|target| target.run_id).filter(|run_id| {
            self.runs.get(run_id).is_some_and(|run| {
                matches!(
                    run.run.state,
                    RunState::Blocked | RunState::Failed | RunState::IdleUnreported
                )
            })
        }) {
            let mut run = self.take_run(&run_id)?;
            run.run.apply(RunEvent::Reply).expect("parked run reply");
            if let Err(error) = self.finish_run_mutation(run_id, run) {
                if let Some(receipt) = receipt.as_ref() {
                    return Ok(with_operation_error(
                        with_post_receipt(view, posted_sequence, Some(receipt)),
                        error,
                    ));
                }
                return Err(error);
            }
        }
        Ok(with_post_receipt(view, posted_sequence, receipt.as_ref()))
    }
}

impl AgentWrite<'_> {
    fn thread_post_run(
        &mut self,
        params: &Value,
        address: ConversationAddress,
        origin: PostOrigin,
        choice: Option<crate::thread::OptionChoice>,
        interrupt: bool,
        wake_workspace: bool,
    ) -> Result<Posted, String> {
        let entity_id = address.entity_id.clone();
        let active = self.runs.get(&entity_id).ok_or("unknown run_id")?;
        if active.run.state.is_terminal() {
            return Err(format!(
                "thread.post: run is {} — the conversation is closed",
                run_state_str(&active.run.state)
            ));
        }
        let attachments =
            self.parse_message_attachments(&entity_id, params, origin.attachment_author())?;
        let mut messages = match &choice {
            Some(choice) => vec![ReviewerMessage {
                body: self.conversation_at(&address)?.option_reply_text(choice)?,
                anchor: None,
                viewing_context: parse_viewing_context(params.get("viewing_context"))?,
                from_agent: None,
                from_task: None,
                from_webhook: None,
                reply_to: None,
            }],
            None => parse_thread_post_messages(
                params,
                crate::thread::ArtifactKind::Diff,
                !attachments.is_empty() || origin.secret_claim.is_some(),
            )?,
        };
        let agent_choice = active.agents.turn_choice(&address.agent_id)?;
        self.quote_chat_reply(params, &address, agent_choice.provider, &mut messages)?;
        let refused = refused_command(&agent_choice, &origin, choice.as_ref(), &messages)
            .or_else(|| self.refused_recording(&agent_choice, &origin, &attachments));
        if let Some(error) = refused {
            return self
                .refuse_local_command(params, address, origin, messages, attachments, error)
                .map(Posted::Answer);
        }
        if wake_workspace {
            self.resume_workspace_for(&entity_id)?;
        }
        let is_the_user = origin.is_the_user();
        let resumes_startup =
            is_the_user && origin.from_task.is_none() && origin.requested_by.is_none();
        let messages = origin.dress(messages);
        let active = self.runs.get(&entity_id).ok_or("unknown run_id")?;
        let resume = origin.answers_a_parked_run()
            && matches!(
                active.run.state,
                RunState::Blocked | RunState::Failed | RunState::IdleUnreported
            );
        let choice_revision = active
            .agents
            .resolve(Some(&address.agent_id))?
            .choice_revision;
        let raw = active.worktree.path.clone();
        let delivery = DeliveryIntent {
            root: self.delivery_root(&raw),
            owner_id: entity_id.clone(),
            agent_id: address.agent_id.clone(),
            model_choice: agent_choice,
            choice_revision,
            interrupt,
            payload: None,
        };
        let legacy_delivery = origin.operation_id.is_none().then(|| delivery.clone());
        let (posted_sequence, receipt) = self.append_addressed_post(
            params,
            &address,
            choice_revision,
            origin,
            messages,
            attachments,
            choice.as_ref(),
            Some(delivery),
            None,
        )?;
        let followup = (self.uses_candidate()
            && (resume || address.conversation_entity_id != entity_id))
            .then(|| self.save_followup(&entity_id, &address.agent_id, resume));
        Ok(Posted::Committed(Box::new(CommittedPost {
            followup,
            address,
            is_the_user,
            resumes_startup,
            resume,
            legacy_delivery,
            posted_sequence,
            receipt,
        })))
    }
}

impl AppState {
    fn accept_post(&mut self, params: &Value, posted: Posted) -> Result<Value, String> {
        match posted {
            Posted::Answer(answer) => Ok(answer),
            Posted::Committed(committed) => self.finish_addressed_post(params, *committed),
        }
    }

    fn finish_addressed_post(
        &mut self,
        params: &Value,
        committed: CommittedPost,
    ) -> Result<Value, String> {
        let CommittedPost {
            followup,
            address,
            is_the_user,
            resumes_startup,
            resume,
            legacy_delivery,
            posted_sequence,
            receipt,
        } = committed;
        let entity_id = address.entity_id.clone();
        // Only the human's own words are the human being here. One agent
        // handing work to another must not move the inbox anchor under the
        // reader — the same rule a dispatch an agent made follows.
        if is_the_user {
            self.note_user_message(&entity_id);
            if address.conversation_entity_id != entity_id {
                self.note_user_message(&address.conversation_entity_id);
            }
        }
        if let Some(delivery) = receipt
            .as_ref()
            .and_then(|receipt| receipt.delivery.as_ref())
        {
            self.queue_message_delivery(delivery, receipt.as_ref());
        } else if let Some(delivery) = legacy_delivery {
            self.queue_message_delivery(&delivery, None);
        }
        let persisted = match followup {
            Some(result) => result,
            None if resume || address.conversation_entity_id != entity_id => {
                let mut active = self.take_run(&entity_id)?;
                if resume {
                    active.run.apply(RunEvent::Reply).expect("parked run reply");
                }
                self.finish_run_mutation(entity_id.clone(), active)
            }
            None => Ok(()),
        };
        // A native receipt means the post was accepted even if its later owner
        // save failed. A replay or a local command refusal never reaches here.
        if resumes_startup && (persisted.is_ok() || receipt.is_some()) {
            self.delivery_queue.resume_paused_startup(
                &entity_id,
                &address.agent_id,
                &address.conversation_id,
            );
        }
        let active = self.runs.get(&entity_id).ok_or("unknown run_id")?;
        let view = self.run_view(
            &entity_id,
            active,
            thread_detail(params),
            crate::app::DigestScope::Detail,
        );
        if let Err(error) = persisted {
            if let Some(receipt) = receipt.as_ref() {
                return Ok(with_operation_error(
                    with_post_receipt(view, posted_sequence, Some(receipt)),
                    error,
                ));
            }
            return Err(error);
        }
        Ok(with_post_receipt(view, posted_sequence, receipt.as_ref()))
    }
}

/// Why a command the user typed cannot run on their agent.
fn refused_command(
    agent_choice: &ModelChoice,
    origin: &PostOrigin,
    choice: Option<&crate::thread::OptionChoice>,
    messages: &[ReviewerMessage],
) -> Option<String> {
    let typed = choice.is_none()
        && origin.from_agent.is_none()
        && origin.requested_by.is_none()
        && origin.from_task.is_none();
    let [message] = messages else { return None };
    let command = typed
        .then(|| crate::harness::unsupported_slash_command(agent_choice.provider, &message.body))
        .flatten()?;
    Some(format!("`{command}` isn't supported on Codex agents yet, so it wasn't sent. Use a Claude agent, or write out what you want."))
}

impl AgentWrite<'_> {
    /// Why the user's voice message cannot be given to their agent.
    fn refused_recording(
        &self,
        agent_choice: &ModelChoice,
        origin: &PostOrigin,
        attachments: &[crate::thread::MessageAttachment],
    ) -> Option<String> {
        let spoken = origin.is_the_user()
            && attachments
                .iter()
                .any(crate::voice_message::is_voice_message);
        spoken
            .then(|| {
                crate::harness::installed::held_recording_refusal(&self.cli_readings, agent_choice)
            })
            .flatten()
    }

    fn refuse_local_command(
        &mut self,
        params: &Value,
        address: ConversationAddress,
        origin: PostOrigin,
        messages: Vec<ReviewerMessage>,
        attachments: Vec<crate::thread::MessageAttachment>,
        error: String,
    ) -> Result<Value, String> {
        // Legacy callers receive an explicit refusal without accepting input.
        origin
            .operation_id
            .as_deref()
            .ok_or_else(|| error.clone())?;
        let choice_revision = self
            .entity_agents(&address.entity_id)?
            .resolve(Some(&address.agent_id))?
            .choice_revision;
        let (sequence, receipt) = self.append_addressed_post(
            params,
            &address,
            choice_revision,
            origin,
            messages,
            attachments,
            None,
            None,
            Some(&error),
        )?;
        let active = self.runs.get(&address.entity_id).ok_or("unknown run_id")?;
        let view = self.run_view(
            &address.entity_id,
            active,
            thread_detail(params),
            crate::app::DigestScope::Detail,
        );
        Ok(with_post_receipt(view, sequence, receipt.as_ref()))
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::app) fn append_addressed_post(
        &mut self,
        params: &Value,
        address: &ConversationAddress,
        choice_revision: u64,
        origin: PostOrigin,
        messages: Vec<ReviewerMessage>,
        attachments: Vec<crate::thread::MessageAttachment>,
        choice: Option<&crate::thread::OptionChoice>,
        mut delivery: Option<DeliveryIntent>,
        local_refusal: Option<&str>,
    ) -> Result<(Option<u64>, Option<OperationReceipt>), String> {
        let owner = &address.conversation_entity_id;
        let environment = self.secret_environment();
        let mut roster = self.roster_copy(owner)?;
        let thread = &mut roster.resolve_mut(Some(&address.conversation_id))?.thread;
        let working = thread.conversation_is_working();
        let (sequence, mut payload) = append_operation_reviewer_messages(
            thread,
            messages,
            attachments,
            choice,
            origin.operation_id.as_deref(),
        );
        super::secrets::attach_post_metadata(thread, &mut payload, &origin, environment)?;
        if let Some(error) = local_refusal {
            thread.post_local_refusal(
                origin.operation_id.as_deref().expect("refusal operation"),
                sequence.expect("refusal message"),
                error,
                working,
                &crate::store::now_rfc3339(),
            );
        }
        if let Some(delivery) = delivery.as_mut() {
            delivery.payload = payload;
        }
        let acceptance = AppState::stage_post_acceptance(
            params,
            origin,
            address,
            choice_revision,
            sequence,
            delivery,
            local_refusal,
        )?;
        self.persist_post(address, roster, acceptance.as_ref())?;
        Ok((sequence, acceptance.map(|accepted| accepted.receipt)))
    }

    fn persist_post(
        &mut self,
        address: &ConversationAddress,
        roster: crate::agent::AgentRoster,
        acceptance: Option<&PendingOperationAcceptance>,
    ) -> Result<(), String> {
        let owner = address.conversation_entity_id.as_str();
        if self.uses_candidate() {
            return self.save_roster(owner, &address.conversation_id, roster, acceptance);
        }
        let (old, result) = if self.plans.contains_key(owner) {
            let mut active = self.take_plan(owner)?;
            let old = std::mem::replace(&mut active.agents, roster);
            (old, self.finish_plan_post(owner.into(), active, acceptance))
        } else {
            let mut active = self.take_run(owner)?;
            let old = std::mem::replace(&mut active.agents, roster);
            (old, self.finish_run_post(owner.into(), active, acceptance))
        };
        if result.is_err() {
            if let Some(plan) = self.plans.get_mut(owner) {
                plan.agents = old;
            } else if let Some(run) = self.runs.get_mut(owner) {
                run.agents = old;
            }
        }
        result
    }
}

impl AppState {
    pub(in crate::app) fn stage_post_acceptance(
        params: &Value,
        origin: PostOrigin,
        address: &ConversationAddress,
        choice_revision: u64,
        posted_sequence: Option<u64>,
        delivery: Option<DeliveryIntent>,
        execution_error: Option<&str>,
    ) -> Result<Option<PendingOperationAcceptance>, String> {
        let Some(operation_id) = origin.operation_id else {
            return Ok(None);
        };
        let posted_sequence = posted_sequence.ok_or("thread.post did not append a message")?;
        let receipt = OperationReceipt {
            operation_id,
            method: THREAD_POST_METHOD.to_string(),
            entity_id: address.entity_id.clone(),
            agent_id: address.agent_id.clone(),
            conversation_id: address.conversation_id.clone(),
            choice_revision,
            posted_sequence,
            message_start_sequence: delivery
                .as_ref()
                .and_then(|delivery| delivery.payload.as_ref())
                .map(|payload| payload.start_sequence)
                .unwrap_or(posted_sequence),
            status: if execution_error.is_some() {
                OperationStatus::Delivered
            } else {
                OperationStatus::Queued
            },
            execution_error: execution_error.map(str::to_string),
            request_hash: thread_post_request_hash(
                params,
                &address.entity_id,
                &address.agent_id,
                &address.conversation_id,
            ),
            delivery,
            requested_by: origin.requested_by,
        };
        Ok(Some(PendingOperationAcceptance {
            conversation_owner_id: address.conversation_entity_id.clone(),
            receipt,
            secrets: origin.secret_claim,
            webhook: origin.from_webhook.map(|post| post.admission),
        }))
    }

    pub(in crate::app) fn queue_message_delivery(
        &mut self,
        delivery: &DeliveryIntent,
        receipt: Option<&OperationReceipt>,
    ) {
        let operation_id = receipt.map(|receipt| receipt.operation_id.clone());
        // A queued legacy turn snapshots pending messages just before sending.
        // An in-flight turn already froze its input, so a later post needs its
        // own follow-up even while the same session is still opening/writing.
        if operation_id.is_none()
            && self.delivery_queue.queued().any(|turn| {
                turn.operation_id.is_none()
                    && turn.owner == delivery.owner_id
                    && turn.agent_id == delivery.agent_id
            })
        {
            return;
        }
        let conversation_id = receipt
            .map(|receipt| receipt.conversation_id.clone())
            .or_else(|| {
                self.resolve_conversation_address(&delivery.owner_id, Some(&delivery.agent_id))
                    .ok()
                    .map(|address| address.conversation_id)
            })
            .unwrap_or_default();
        let operation_prompt = receipt.and_then(|receipt| {
            delivery.payload.as_ref().map(|payload| {
                let payload = OperationPayload {
                    tells_sender_context: self
                        .is_project_coordinator(&delivery.owner_id, &delivery.agent_id),
                    ..self.payload_for_reader(&delivery.owner_id, payload.clone())
                };
                TurnText::for_operation(
                    &payload,
                    &receipt.operation_id,
                    delivery.model_choice.provider,
                )
            })
        });
        self.delivery_queue.enqueue(PendingAgentTurn {
            operation_id,
            root: delivery.root.clone(),
            owner: delivery.owner_id.clone(),
            agent_id: delivery.agent_id.clone(),
            conversation_id,
            model_choice: delivery.model_choice.clone(),
            choice_revision: delivery.choice_revision,
            interrupt: delivery.interrupt,
            say: operation_prompt
                .or_else(|| Some(TurnText::reading_unread(delivery.model_choice.provider))),
            phase: "revive",
            wants_catch_up: receipt.is_none(),
            survives_refusal: receipt.is_some(),
        });
    }

    pub(crate) fn thread_operation(&self, params: &Value) -> Result<Value, String> {
        let entity_id = require_str(params, "entity_id")?;
        self.resolve_conversation_params(&entity_id, params)?;
        let operation_id = required_operation_id(params)?;
        let receipt = self
            .operation_receipt(&operation_id)?
            .ok_or_else(|| format!("unknown operation_id: {operation_id}"))?;
        if receipt.entity_id != entity_id {
            return Err("thread.operation: operation does not belong to entity".into());
        }
        if let Some(agent_id) = named_agent_id(params)? {
            if receipt.agent_id != agent_id {
                return Err("thread.operation: operation does not belong to agent".into());
            }
        }
        Ok(receipt.wire_value())
    }

    pub(in crate::app) fn operation_receipt(
        &self,
        operation_id: &str,
    ) -> Result<Option<OperationReceipt>, String> {
        match self.store.as_ref() {
            Some(store) => store
                .operation(operation_id)
                .map_err(|error| format!("operation store: {error}")),
            None => Ok(self.operation_ledger.cached(operation_id).cloned()),
        }
    }

    pub(in crate::app) fn transition_delivery_operation(
        &mut self,
        operation_id: &str,
        expected: OperationStatus,
        next: OperationStatus,
        execution_error: Option<&str>,
    ) -> Result<bool, String> {
        AgentWrite::inline(self).transition_delivery_operation(
            operation_id,
            expected,
            next,
            execution_error,
        )
    }
}

impl AgentWrite<'_> {
    pub(in crate::app) fn transition_delivery_operation(
        &mut self,
        operation_id: &str,
        expected: OperationStatus,
        next: OperationStatus,
        execution_error: Option<&str>,
    ) -> Result<bool, String> {
        let changed = self
            .with_store(|store| {
                #[cfg(test)]
                crate::app::transactions::save_probe::before_lookup();
                store
                    .transition_operation(operation_id, expected, next, execution_error)
                    .map_err(|error| format!("operation store: {error}"))
            })
            .transpose()?
            .unwrap_or_else(|| {
                self.operation_ledger
                    .cached_has_status(operation_id, expected)
            });
        if changed {
            // Store success is authoritative. This update is unconditional with
            // respect to stale cached status and absent cache is not a failure.
            if let Some(entity_id) = self.operation_ledger.record_transition_if_cached(
                operation_id,
                next,
                execution_error,
            ) {
                if self.store.is_none() {
                    self.publish_read_operations();
                }
                self.note_entity_changed(&entity_id);
            }
            let status = match (next, execution_error) {
                (OperationStatus::Uncertain, _) => {
                    Some(crate::thread::MessageDeliveryStatus::Uncertain)
                }
                (_, Some(_)) => Some(crate::thread::MessageDeliveryStatus::Failed),
                _ => None,
            };
            if let Some(status) = status {
                if let Err(error) = self.record_operation_delivery_status(operation_id, status) {
                    eprintln!("record delivery status {operation_id}: {error}");
                }
            }
        }
        Ok(changed)
    }
}

impl AppState {
    pub(in crate::app) fn settle_accepted_operation_error(
        &mut self,
        receipt: &OperationReceipt,
        error: String,
    ) -> Value {
        let _ = self.transition_delivery_operation(
            &receipt.operation_id,
            OperationStatus::Queued,
            OperationStatus::Delivered,
            Some(&error),
        );
        let settled = self
            .operation_receipt(&receipt.operation_id)
            .ok()
            .flatten()
            .unwrap_or_else(|| {
                let mut settled = receipt.clone();
                settled.status = OperationStatus::Delivered;
                settled.execution_error = Some(error.clone());
                settled
            });
        with_operation_error(post_operation_value(&settled), error)
    }
}

/// Use the same v1 parser, error refinement and reply check as the ordinary
/// handler, including authenticated posts to suspended workspaces.
/// Nothing is enqueued by preparation. The queue and attention scopes belong
/// entirely to the final hold, including any replay or parked-run reply.
impl AgentWrite<'_> {
    pub(in crate::app) fn post_reserved(
        &mut self,
        params: &Value,
        context: &crate::execution::CallContext,
    ) -> Result<Value, crate::api::ApiError> {
        use crate::api::v1::{
            self,
            thread::{refine, PostReceipt, ThreadPostParams},
        };
        let wire = v1::normalize_as::<ThreadPostParams>(params)?;
        let origin = self
            .authenticated_post_origin(&wire, context)
            .map_err(|error| refine(crate::api::ApiError::classify(error)))?;
        let prepared = self.prepare_post(&wire, origin, true);
        self.with_rpc_post_attention(THREAD_POST_METHOD, |app| {
            let mark = app.delivery_queue.checkpoint();
            app.device_lifecycle_holds += 1;
            let outcome = prepared.and_then(|post| app.accept_post(&wire, post));
            app.device_lifecycle_holds -= 1;
            if outcome.is_err() {
                app.delivery_queue.refuse_since(mark);
            }
            app.settle_device_lifecycle();
            let answer = v1::answer::<PostReceipt>(outcome).map_err(refine)?;
            app.stamp_interaction_for(THREAD_POST_METHOD, params);
            Ok(v1::V1Reply::into_reply(answer)?.expect_answered(THREAD_POST_METHOD))
        })
    }
}
