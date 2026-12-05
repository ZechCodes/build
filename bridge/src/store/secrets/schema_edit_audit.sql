CREATE TABLE secret_audit_next (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    secret_id TEXT NOT NULL,
    creator TEXT,
    project_id TEXT,
    owner_id TEXT,
    agent_id TEXT,
    conversation_id TEXT,
    generation TEXT,
    session_incarnation TEXT,
    request_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count > 0),
    last_occurred_at INTEGER NOT NULL DEFAULT 0,
    outcome TEXT NOT NULL CHECK (outcome IN ('released','secret_unavailable','secret_expired','secret_revoked','created','attached','expired','revoked','edited','move_retired','move_activated')),
    environment_id TEXT,
    stage_kind TEXT NOT NULL DEFAULT 'thread' CHECK (stage_kind IN ('thread','task','settings_edit','settings_move')),
    task_id TEXT,
    comment_id TEXT,
    actor_kind TEXT,
    actor_id TEXT,
    actor_generation TEXT,
    actor_incarnation TEXT,
    edit_device_id TEXT,
    edit_operation_id TEXT,
    edit_origin_kind TEXT CHECK (edit_origin_kind IN ('thread','task','settings_move')),
    edit_grant_scope TEXT CHECK (edit_grant_scope IN ('agent','project','environment')),
    edit_previous_revision INTEGER,
    edit_revision INTEGER,
    edit_value_changed INTEGER,
    edit_expiry_changed INTEGER,
    edit_previous_expires_at INTEGER,
    edit_expires_at INTEGER,
    CHECK ((stage_kind='settings_edit')=(outcome IN ('edited','move_retired','move_activated'))),
    CHECK ((stage_kind='settings_edit') OR (
        (stage_kind='settings_move' OR project_id IS NOT NULL)
        AND edit_device_id IS NULL AND edit_operation_id IS NULL
        AND edit_origin_kind IS NULL AND edit_grant_scope IS NULL
        AND edit_previous_revision IS NULL AND edit_revision IS NULL
        AND edit_value_changed IS NULL AND edit_expiry_changed IS NULL
        AND edit_previous_expires_at IS NULL AND edit_expires_at IS NULL
    )),
    CHECK (stage_kind IN ('settings_edit','settings_move') OR (stage_kind='thread' AND owner_id IS NOT NULL AND agent_id IS NOT NULL
            AND conversation_id IS NOT NULL AND generation IS NOT NULL AND session_incarnation IS NOT NULL
            AND task_id IS NULL AND comment_id IS NULL AND actor_kind IS NULL AND actor_id IS NULL
            AND actor_generation IS NULL AND actor_incarnation IS NULL)
        OR (stage_kind='task' AND owner_id IS NULL AND agent_id IS NULL
            AND conversation_id IS NULL AND generation IS NULL AND session_incarnation IS NULL
            AND environment_id IS NULL AND (comment_id IS NULL OR task_id IS NOT NULL)
            AND (outcome!='attached' OR task_id IS NOT NULL)
            AND actor_kind IS NOT NULL AND actor_id IS NOT NULL
            AND ((actor_kind IN ('device_user','system') AND actor_generation IS NULL AND actor_incarnation IS NULL)
                OR (actor_kind='agent' AND actor_generation IS NOT NULL AND actor_incarnation IS NOT NULL))
            AND (outcome!='revoked' OR actor_kind IN ('device_user','system')))),
    CHECK ((stage_kind!='settings_move' OR (
        creator IS NOT NULL AND occurred_at>=0 AND task_id IS NULL AND comment_id IS NULL AND (
            (outcome IN ('released','secret_unavailable','secret_expired','secret_revoked')
                AND project_id IS NOT NULL AND owner_id IS NOT NULL AND agent_id IS NOT NULL
                AND conversation_id IS NOT NULL AND generation IS NOT NULL AND session_incarnation IS NOT NULL
                AND actor_kind IS NULL AND actor_id IS NULL AND actor_generation IS NULL AND actor_incarnation IS NULL)
            OR (outcome IN ('revoked','expired')
                AND actor_kind='system' AND actor_id='build' AND actor_generation IS NULL
                AND actor_incarnation IS NULL AND session_incarnation IS NULL
                AND ((owner_id IS NULL AND agent_id IS NULL AND conversation_id IS NULL AND generation IS NULL
                        AND ((project_id IS NULL)!=(environment_id IS NULL)))
                    OR (owner_id IS NOT NULL AND agent_id IS NOT NULL AND conversation_id IS NOT NULL
                        AND generation IS NOT NULL AND project_id IS NOT NULL AND environment_id IS NULL)))
        )
    )) IS TRUE),
    CHECK ((stage_kind!='settings_edit' OR (
        actor_kind='device_user' AND length(actor_id) BETWEEN 1 AND 128
        AND actor_generation IS NULL AND actor_incarnation IS NULL AND session_incarnation IS NULL
        AND creator IS NOT NULL AND occurred_at>=0
        AND length(edit_device_id) BETWEEN 1 AND 128 AND length(edit_operation_id)=36
        AND ((edit_origin_kind='task' AND task_id IS NOT NULL AND edit_grant_scope='project')
            OR (edit_origin_kind IN ('thread','settings_move') AND task_id IS NULL AND comment_id IS NULL))
        AND ((edit_grant_scope='project' AND project_id IS NOT NULL AND environment_id IS NULL
                AND owner_id IS NULL AND agent_id IS NULL AND conversation_id IS NULL AND generation IS NULL)
            OR (edit_grant_scope='environment' AND environment_id IS NOT NULL AND project_id IS NULL
                AND owner_id IS NULL AND agent_id IS NULL AND conversation_id IS NULL AND generation IS NULL)
            OR (edit_grant_scope='agent' AND project_id IS NOT NULL AND environment_id IS NULL
                AND owner_id IS NOT NULL AND agent_id IS NOT NULL AND conversation_id IS NOT NULL AND generation IS NOT NULL))
        AND edit_value_changed IN (0,1) AND edit_expiry_changed IN (0,1)
        AND (edit_previous_expires_at IS NULL OR
            (typeof(edit_previous_expires_at)='integer' AND edit_previous_expires_at>=0))
        AND (edit_expires_at IS NULL OR (typeof(edit_expires_at)='integer' AND edit_expires_at>occurred_at))
        AND typeof(edit_revision)='integer'
        AND (CASE outcome
            WHEN 'move_activated' THEN edit_origin_kind='settings_move' AND edit_revision=1
                AND edit_previous_revision IS NULL AND edit_previous_expires_at IS NULL
            ELSE typeof(edit_previous_revision)='integer' AND edit_previous_revision>=1
                AND edit_revision=edit_previous_revision+1
                AND (CASE outcome
                    WHEN 'move_retired' THEN edit_expires_at IS NULL
                    ELSE edit_expiry_changed=(edit_previous_expires_at IS NOT edit_expires_at)
                        AND (edit_value_changed=1 OR edit_expiry_changed=1)
                    END)
            END)
    )) IS TRUE)
);
