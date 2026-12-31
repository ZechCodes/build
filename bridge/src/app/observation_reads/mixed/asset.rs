use super::*;
use crate::app::asset_reads::{AssetKind, AssetSource};

impl MixedReadContext {
    pub(in crate::app) fn asset_attachment(
        &self,
        kind: AssetKind,
        params: &Value,
        path: &str,
        transaction: &ReadTransaction<'_>,
    ) -> Result<(AssetSource, MixedFence), ApiError> {
        match kind {
            AssetKind::ThreadAttachment => self.thread_asset(params, path, transaction),
            AssetKind::TaskAttachment => self.task_asset(params, path, transaction),
            AssetKind::File | AssetKind::ProjectAsset => unreachable!("expected an attachment"),
        }
    }

    fn thread_asset(
        &self,
        params: &Value,
        path: &str,
        transaction: &ReadTransaction<'_>,
    ) -> Result<(AssetSource, MixedFence), ApiError> {
        let owner = require_str(params, "entity_id").map_err(thread_error)?;
        let fence = self.threads.prepare(&owner, params).map_err(thread_error)?;
        let owns = transaction
            .thread_owns_attachment(fence.conversation(), fence.generation(), path)
            .map_err(|_| unavailable())?;
        if !owns {
            return Err(missing());
        }
        let homes = self
            .homes
            .get(&owner, &self.attachment_root)
            .ok_or_else(missing)?;
        Ok((AssetSource::Thread(homes), MixedFence::Thread(fence)))
    }

    fn task_asset(
        &self,
        params: &Value,
        path: &str,
        transaction: &ReadTransaction<'_>,
    ) -> Result<(AssetSource, MixedFence), ApiError> {
        let task = require_str(params, "task_id").map_err(task_error)?;
        let fence = self
            .tasks
            .validate_scope(transaction, "tasks.attachment", params)
            .map_err(task_error)?;
        let owns = transaction
            .task_owns_attachment(&task, path)
            .map_err(|_| unavailable())?;
        if !owns {
            return Err(missing());
        }
        Ok((
            AssetSource::Task(self.attachment_root.clone()),
            MixedFence::Task(fence),
        ))
    }
}

fn missing() -> ApiError {
    ApiError::not_found("attachment not found")
}

fn unavailable() -> ApiError {
    ApiError::unavailable("attachment ownership unavailable")
}
