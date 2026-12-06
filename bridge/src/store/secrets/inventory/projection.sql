-- An index over metadata ownership. No source paths, values, or blob IDs.
CREATE TABLE secret_inventory_index (
    secret_id TEXT PRIMARY KEY NOT NULL,
    device_id TEXT NOT NULL,
    lane TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    transition_at INTEGER
);
CREATE INDEX secret_inventory_page ON secret_inventory_index(device_id,lane,scope_id,secret_id);
CREATE INDEX secret_inventory_transition ON secret_inventory_index(device_id,lane,scope_id,transition_at)
    WHERE transition_at IS NOT NULL;
CREATE INDEX secret_inventory_draft_owner ON secret_records(stage_owner_id,id)
    WHERE stage_kind='thread' AND grant_scope='agent' AND attached_at IS NULL;

CREATE TABLE secret_inventory_versions (
    device_id TEXT NOT NULL,
    lane TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(typeof(revision)='integer'),
    PRIMARY KEY (device_id,lane,scope_id)
) WITHOUT ROWID;

CREATE VIEW secret_inventory_candidates AS
SELECT r.id AS secret_id, r.device_id,
    CASE WHEN {task_project} THEN 'task'
         WHEN r.grant_scope='environment' THEN 'environment'
         ELSE 'project' END AS lane,
    CASE r.grant_scope
        WHEN 'project' THEN r.grant_project_id
        WHEN 'environment' THEN r.grant_environment_id
        WHEN 'agent' THEN CASE
            WHEN r.stage_kind='settings_move' THEN r.agent_project_id
            WHEN f.secret_id IS NOT NULL AND f.operation_id=r.message_operation_id THEN f.project_id
            WHEN f.secret_id IS NOT NULL THEN NULL
            WHEN r.attached_at IS NOT NULL AND r.stage_draft_id IS NULL THEN attached.project_id
            WHEN r.attached_at IS NULL AND r.revoked_at IS NOT NULL AND created.project_id IS NOT NULL
                THEN created.project_id
            WHEN r.attached_at IS NULL THEN CASE
                WHEN p.project_id IS NOT NULL AND (created.project_id IS NULL OR created.project_id=p.project_id)
                    THEN p.project_id
                WHEN o.owner_id IS NULL AND (created.project_id IS NULL OR created.project_id=r.stage_owner_id)
                    THEN (SELECT project_id FROM device_project_ids WHERE project_id=r.stage_owner_id LIMIT 1)
            END
        END
    END AS scope_id,
    CASE WHEN r.revoked_at IS NULL THEN
        CASE WHEN r.attached_at IS NULL THEN r.created_at+{stage_lifetime} ELSE r.expires_at END
    END AS transition_at
FROM secret_records r
LEFT JOIN secret_final_bindings f ON f.secret_id=r.id
-- Only unbound Agent drafts consult today's owner registry. The project_path
-- column is the registered storage key.
LEFT JOIN device_owner_projects o ON r.stage_kind='thread' AND r.grant_scope='agent'
    AND r.attached_at IS NULL AND o.owner_id=r.stage_owner_id
LEFT JOIN device_project_ids p ON p.path=o.project_path
-- A matching lifecycle fact can prove a legacy direct attachment or a retired
-- unbound stage, even when the original owner has been forgotten.
LEFT JOIN secret_audit created ON r.grant_scope='agent' AND r.stage_kind='thread' AND r.attached_at IS NULL
    AND created.sequence=(
        SELECT a.sequence FROM secret_audit a
        WHERE a.secret_id=r.id AND a.outcome='created' AND a.stage_kind='thread'
            AND a.owner_id=r.stage_owner_id AND a.agent_id=r.grant_agent_id
            AND a.conversation_id=r.stage_conversation_id AND a.generation=r.stage_generation
            AND a.creator=r.creator AND a.project_id!='unbound'
        ORDER BY a.sequence LIMIT 1
    )
LEFT JOIN secret_audit attached ON r.grant_scope='agent' AND r.stage_kind='thread' AND f.secret_id IS NULL
    AND r.attached_at IS NOT NULL AND r.stage_draft_id IS NULL AND attached.sequence=(
        SELECT a.sequence FROM secret_audit a
        WHERE a.secret_id=r.id AND a.outcome='attached' AND a.stage_kind='thread'
            AND a.owner_id=r.stage_owner_id AND a.agent_id=r.grant_agent_id
            AND a.conversation_id=r.grant_conversation_id AND a.generation=r.grant_generation
            AND a.occurred_at=r.attached_at AND a.creator=r.creator AND a.project_id!='unbound'
        ORDER BY a.sequence LIMIT 1
    )
WHERE CASE WHEN {task_project}
    THEN {task_visibility}
    ELSE (r.stage_kind='thread' AND ({user_browser_stage})) OR r.stage_kind='settings_move' END;
