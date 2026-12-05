CREATE TABLE secret_records_next (
    id TEXT PRIMARY KEY NOT NULL,
    device_id TEXT NOT NULL,
    creator TEXT NOT NULL,
    name TEXT NOT NULL,
    ttl_seconds INTEGER CHECK (ttl_seconds IS NULL OR ttl_seconds > 0),
    grant_scope TEXT NOT NULL CHECK (grant_scope IN ('agent','project','environment')),
    grant_agent_id TEXT,
    grant_conversation_id TEXT,
    grant_generation TEXT,
    grant_project_id TEXT,
    grant_environment_id TEXT,
    stage_owner_id TEXT,
    stage_conversation_id TEXT,
    stage_generation TEXT,
    stage_draft_id TEXT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    attached_at INTEGER,
    expires_at INTEGER,
    revoked_at INTEGER,
    revocation_reason TEXT CHECK (revocation_reason IS NULL OR revocation_reason IN ('key_lost','revoked','expired')),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    message_operation_id TEXT,
    upload_request_id TEXT,
    upload_digest TEXT,
    blob_present INTEGER NOT NULL CHECK (blob_present IN (0,1)),
    stage_kind TEXT NOT NULL DEFAULT 'thread' CHECK (stage_kind IN ('thread','task','settings_move')),
    stage_project_id TEXT,
    stage_target TEXT,
    stage_task_id TEXT,
    origin TEXT DEFAULT 'browser' CHECK (origin IN ('browser','private')),
    creator_kind TEXT NOT NULL DEFAULT 'device_user' CHECK (creator_kind IN ('device_user','agent')),
    creator_id TEXT GENERATED ALWAYS AS (CASE creator_kind WHEN 'device_user' THEN creator ELSE creator_agent_id END) VIRTUAL,
    creator_agent_id TEXT,
    creator_generation TEXT,
    creator_incarnation TEXT,
    active_blob_id TEXT CHECK (
        active_blob_id IS NULL OR (typeof(active_blob_id)='text'
                                   AND length(CAST(active_blob_id AS BLOB)) BETWEEN 1 AND 128
                                   AND active_blob_id!=id)
    ),
    blob_format INTEGER GENERATED ALWAYS AS (CASE WHEN active_blob_id IS NULL THEN 1 ELSE 2 END) VIRTUAL,
    original_ttl_seconds INTEGER CHECK (
        original_ttl_seconds IS NULL OR (typeof(original_ttl_seconds)='integer' AND original_ttl_seconds>0)
    ),
    predecessor_id TEXT,
    activation_operation_id TEXT,
    activation_actor_id TEXT,
    agent_project_id TEXT,
    agent_owner_id TEXT,
    UNIQUE (device_id, origin, creator, upload_request_id),
    CHECK ((CASE WHEN stage_kind='settings_move' THEN
            origin IS NULL AND upload_request_id IS NULL AND upload_digest IS NULL
        ELSE
            upload_request_id IS NOT NULL AND (
                (origin='browser' AND creator_kind='device_user'
                    AND upload_digest IS NOT NULL AND length(upload_digest)=64
                    AND upload_digest NOT GLOB '*[^0-9A-Fa-f]*')
                OR (origin='private' AND stage_kind='task' AND creator_kind='agent'
                    AND upload_digest IS NULL)
            )
        END) IS TRUE),
    CHECK ((creator_kind='device_user' AND creator_agent_id IS NULL
            AND creator_generation IS NULL AND creator_incarnation IS NULL)
        OR (creator_kind='agent' AND creator_agent_id IS NOT NULL
            AND creator_generation IS NOT NULL AND creator_incarnation IS NOT NULL)),
    CHECK ((stage_kind='thread' AND stage_owner_id IS NOT NULL AND stage_conversation_id IS NOT NULL
            AND stage_generation IS NOT NULL AND stage_project_id IS NULL
            AND stage_target IS NULL AND stage_task_id IS NULL)
        OR (stage_kind='settings_move' AND stage_owner_id IS NULL AND stage_conversation_id IS NULL
            AND stage_generation IS NULL AND stage_draft_id IS NULL AND stage_project_id IS NULL
            AND stage_target IS NULL AND stage_task_id IS NULL)
        OR (stage_kind='task' AND stage_owner_id IS NULL AND stage_conversation_id IS NULL
            AND stage_generation IS NULL AND stage_draft_id IS NOT NULL
            AND grant_scope='project' AND stage_project_id IS NOT NULL AND stage_project_id=grant_project_id
            AND stage_target IS NOT NULL
            AND ((stage_target='new_body' AND stage_task_id IS NULL)
                OR (stage_target IN ('body','comment') AND stage_task_id IS NOT NULL)))),
    CHECK ((grant_scope='agent' AND grant_agent_id IS NOT NULL AND grant_conversation_id IS NOT NULL AND grant_generation IS NOT NULL AND grant_project_id IS NULL AND grant_environment_id IS NULL)
        OR (grant_scope='project' AND grant_agent_id IS NULL AND grant_conversation_id IS NULL AND grant_generation IS NULL AND grant_project_id IS NOT NULL AND grant_environment_id IS NULL)
        OR (grant_scope='environment' AND grant_agent_id IS NULL AND grant_conversation_id IS NULL AND grant_generation IS NULL AND grant_project_id IS NULL AND grant_environment_id IS NOT NULL)),
    CHECK ((CASE WHEN stage_kind='settings_move' THEN
            attached_at=created_at AND message_operation_id IS NULL AND active_blob_id IS NOT NULL
            AND original_ttl_seconds IS NULL
            AND length(predecessor_id) BETWEEN 1 AND 128 AND predecessor_id!=id
            AND length(activation_operation_id)=36 AND length(activation_actor_id) BETWEEN 1 AND 128
            AND ((grant_scope='agent' AND length(agent_project_id) BETWEEN 1 AND 128
                        AND length(agent_owner_id) BETWEEN 1 AND 128)
                OR (grant_scope!='agent' AND agent_project_id IS NULL AND agent_owner_id IS NULL))
        ELSE
            predecessor_id IS NULL AND activation_operation_id IS NULL AND activation_actor_id IS NULL
            AND agent_project_id IS NULL AND agent_owner_id IS NULL
            AND ((attached_at IS NULL AND expires_at IS NULL AND message_operation_id IS NULL)
                OR (attached_at IS NOT NULL AND message_operation_id IS NOT NULL))
        END) IS TRUE),
    -- Leave legacy validation to its existing reader. A selected edit version
    -- always has a real activation and a consistent effective deadline.
    CHECK (active_blob_id IS NOT NULL OR original_ttl_seconds IS NULL),
    CHECK ((active_blob_id IS NULL OR (
        typeof(created_at)='integer' AND typeof(attached_at)='integer' AND attached_at>=created_at
        AND typeof(revision)='integer'
        AND ((expires_at IS NULL AND ttl_seconds IS NULL)
            OR (typeof(expires_at)='integer' AND typeof(ttl_seconds)='integer'
                AND expires_at>attached_at AND expires_at-attached_at=ttl_seconds))
        AND ((revoked_at IS NULL)=(revocation_reason IS NULL))
    )) IS TRUE)
);
