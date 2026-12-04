use super::SecretSessionAuthority;
use crate::app::read_context::ReadContextSlot;
use crate::app::AppState;
use crate::secrets::SecretCaller;

/// Resource-free authority handle for private release workers, outside AppState.
#[derive(Clone)]
pub(crate) struct SecretReleaseAuthority {
    sessions: SecretSessionAuthority,
    committed: ReadContextSlot,
    resets: super::McpReadAuthority,
}

impl SecretReleaseAuthority {
    pub(crate) fn authenticate(&self, agent: &str, token: &str) -> Option<SecretCaller> {
        let caller = self.sessions.authenticate(agent, token)?;
        self.revalidate(&caller).then_some(caller)
    }

    pub(in crate::app) fn authenticate_stage(
        &self,
        agent: &str,
        token: &str,
    ) -> Option<SecretCaller> {
        let caller = self.sessions.authenticate_stage(agent, token)?;
        self.stage_project_key(&caller)?;
        Some(caller)
    }

    pub(in crate::app) fn stage_principal(
        &self,
        issued: &crate::app::read_context::IssuedCodingAddress,
    ) -> Option<SecretCaller> {
        let caller = self.sessions.stage_principal(&issued.agent)?;
        (caller.owner_id == issued.owner
            && caller.canonical_owner_id == issued.canonical_owner
            && caller.conversation_id == issued.conversation
            && caller.thread_id == issued.thread_id
            && caller.generation_revision == issued.generation)
            .then_some(caller)
    }

    pub(in crate::app) fn stage_project_key(&self, caller: &SecretCaller) -> Option<String> {
        if !self.sessions.is_stage_current(caller)
            || self.resets.load().is_resetting(&caller.conversation_id)
        {
            return None;
        }
        self.committed
            .load()
            .as_ref()?
            .secret_stage_project_key(caller)
            .map(str::to_owned)
    }

    pub(crate) fn revalidate(&self, caller: &SecretCaller) -> bool {
        self.sessions.is_current(caller)
            && !self.resets.load().is_resetting(&caller.conversation_id)
            && self
                .committed
                .load()
                .as_ref()
                .is_some_and(|context| context.validates_secret_caller(caller))
    }
}

impl AppState {
    pub(crate) fn secret_release_authority(&self) -> super::SecretReleaseAuthority {
        self.initialize_read_context();
        SecretReleaseAuthority {
            sessions: self.session_registry.secret_authority(),
            committed: self.read_context.clone(),
            resets: self.session_registry.mcp_read_authority(),
        }
    }

    pub(in crate::app) fn mint_secret_launch(
        &mut self,
        issuer: &super::McpIssuer,
        project: &str,
    ) -> Option<crate::harness::SecretLaunchEnvironment> {
        self.mint_secret_launch_for_stage(
            issuer,
            project,
            crate::execution::dispatch::task_secret_writes_enabled(),
        )
    }

    pub(in crate::app) fn mint_secret_launch_for_stage(
        &mut self,
        issuer: &super::McpIssuer,
        project: &str,
        stage_enabled: bool,
    ) -> Option<crate::harness::SecretLaunchEnvironment> {
        let super::McpIssuer::Coding(address) = issuer else {
            return None;
        };
        let (device, channel, socket) = self.session_registry.secret_launch_context()?;
        // A canonical alias cannot turn another project's conversation into a grant.
        if self.projects.project_id_of(&address.canonical_owner) != Some(project) {
            return None;
        }
        let token = uuid::Uuid::new_v4().to_string();
        let caller = SecretCaller {
            device_id: device.into(),
            channel: channel.into(),
            project_id: project.into(),
            owner_id: address.owner.clone(),
            canonical_owner_id: address.canonical_owner.clone(),
            agent_id: address.agent.clone(),
            conversation_id: address.conversation.clone(),
            generation: address.thread_id.clone(),
            thread_id: address.thread_id.clone(),
            generation_revision: address.generation,
            session_incarnation: uuid::Uuid::new_v4().to_string(),
        };
        let mut launch = crate::harness::SecretLaunchEnvironment::new(
            socket.into(),
            channel.into(),
            address.agent.clone(),
            address.owner.clone(),
            token.clone(),
            self.bridge_exe.to_str()?.into(),
        );
        let stage_token = if stage_enabled && self.can_issue_stage_token(&caller) {
            let stage_socket = self.session_registry.secret_stage_socket()?;
            let stage_token = uuid::Uuid::new_v4().to_string();
            launch = launch.with_stage(stage_socket.into(), stage_token.clone());
            Some(stage_token)
        } else {
            None
        };
        self.session_registry
            .install_secret_token(token, stage_token, caller);
        Some(launch)
    }

    fn can_issue_stage_token(&self, caller: &SecretCaller) -> bool {
        self.secret_service().is_some()
            && self
                .secret_release_authority()
                .committed
                .load()
                .as_ref()
                .is_some_and(|context| context.secret_stage_project_key(caller).is_some())
    }
}
