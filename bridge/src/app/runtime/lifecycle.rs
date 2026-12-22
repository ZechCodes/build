mod app_api;
mod claims;
pub(in crate::app) use claims::{LifecycleClaim, LifecycleClaims};
mod compat;
mod continuations;
mod runner;
mod settlements;

pub use compat::{
    BranchDispatched, BranchJoined, DiscardSettlement, ImplementationAdopted, ImplementationOpened,
    ImplementationRefused, PlanWorkspaceOpened, PlanWorkspaceRefused, ProjectAdded,
    ProjectRemoteSet, RestoredCheckout, RunAdopted, RunAdoptionSettled, WorktreeCreated,
};
pub use continuations::{ImplementationCaller, PlanSessionOpening};
pub(in crate::app) use runner::{AppReservation, WorktreeLifecycleJob};
pub(in crate::app) use runner::{LifecycleOutcome, LifecycleSettlement};
pub(in crate::app) use settlements::{
    AbandonSettlement, AdoptImplementationSettlement, AdoptionSettlement, CreateWorktreeSettlement,
    DispatchSettlement, InitializeRepositorySettlement, OpenImplementationSettlement,
    PlanWorkspaceSettlement, ProjectRegistrationSettlement, RestoreImplementationSettlement,
    SetRemoteSettlement,
};
