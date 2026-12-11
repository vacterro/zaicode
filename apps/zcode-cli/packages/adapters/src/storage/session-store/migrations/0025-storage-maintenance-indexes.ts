export const STORAGE_MAINTENANCE_INDEXES_MIGRATION_SQL = `
  create index if not exists session_time_updated_id_idx on session(time_updated, id);
  create index if not exists dwf_run_parent_session_status_idx on dwf_run(parent_session_id, status);
  create index if not exists dwf_actor_session_run_idx on dwf_actor(session_id, run_id);
  create index if not exists session_task_link_parent_session_child_idx on session_task_link(parent_session_id, child_session_id);
`;
