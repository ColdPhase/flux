-- What a v0.2.4 install holds about its maps beyond the rows a release's dump has (#1841, migration 0129): a map of a space with thoughts and a
-- link, and every row of another table that names it. Run on a dump after the migrations up to 0128, in one transaction. Synthetic content only.
CREATE TEMP TABLE ctx AS SELECT p.workspace_id AS ws, p.id AS project,
  (SELECT id FROM project_work_items WHERE project_id = p.id ORDER BY id LIMIT 1) AS work,
  (SELECT id FROM project_messages WHERE project_id = p.id ORDER BY id LIMIT 1) AS msg,
  (SELECT user_id FROM workspace_members WHERE workspace_id = p.workspace_id ORDER BY user_id LIMIT 1) AS person,
  (SELECT id FROM agents WHERE workspace_id = p.workspace_id ORDER BY id LIMIT 1) AS agent,
  (SELECT id FROM agent_connections ORDER BY id LIMIT 1) AS connection,
  '10000000-0000-4000-8000-000000000001'::uuid AS sketch, '10000000-0000-4000-8000-000000000002'::uuid AS thought, '10000000-0000-4000-8000-000000000003'::uuid AS other
  FROM projects p WHERE EXISTS (SELECT 1 FROM project_work_items w WHERE w.project_id = p.id) AND EXISTS (SELECT 1 FROM project_messages m WHERE m.project_id = p.id)
  ORDER BY p.id LIMIT 1;

-- the map, two thoughts and a link between them
INSERT INTO sketches (id, workspace_id, scope, project_id, title, created_by_user_id) SELECT sketch, ws, 'project', project, 'Synthetic map of the upgrade', person FROM ctx;
INSERT INTO sketch_thoughts (id, workspace_id, sketch_id, text, x, y, created_by_user_id) SELECT thought, ws, sketch, 'A synthetic thought', 0, 0, person FROM ctx;
INSERT INTO sketch_thoughts (id, workspace_id, sketch_id, text, x, y, created_by_user_id) SELECT other, ws, sketch, 'Another synthetic thought', 200, 0, person FROM ctx;
INSERT INTO sketch_links (id, workspace_id, sketch_id, from_id, to_id, label, created_by_user_id) SELECT gen_random_uuid(), ws, sketch, thought, other, 'because', person FROM ctx;

-- a message that cited the thought, a task and a message that point at it (and one link that is not a map's)
INSERT INTO message_references (workspace_id, project_message_id, position, kind, target_id) SELECT ws, msg, 0, 'thought', thought FROM ctx;
INSERT INTO project_object_links (id, workspace_id, project_id, role, from_type, from_id, to_type, to_id, created_by_kind, created_by_id)
  SELECT gen_random_uuid(), ws, project, 'related', 'work', work, 'thought', thought, 'human', person FROM ctx;
INSERT INTO project_object_links (id, workspace_id, project_id, role, from_type, from_id, to_type, to_id, created_by_kind, created_by_id)
  SELECT gen_random_uuid(), ws, project, 'related', 'work', work, 'sketch', sketch, 'human', person FROM ctx;
INSERT INTO project_object_links (id, workspace_id, project_id, role, from_type, from_id, to_type, to_id, created_by_kind, created_by_id)
  SELECT gen_random_uuid(), ws, project, 'related', 'work', work, 'message', msg, 'human', person FROM ctx;

-- a file attached to the thought only (a copy of one attached to a message)
CREATE TEMP TABLE f AS SELECT * FROM project_files WHERE message_id IS NOT NULL AND workspace_id = (SELECT ws FROM ctx) ORDER BY id LIMIT 1;
UPDATE f SET id = '10000000-0000-4000-8000-000000000004', upload_id = gen_random_uuid(), message_id = NULL, "position" = NULL, thought_id = (SELECT thought FROM ctx);
INSERT INTO project_files SELECT * FROM f;

-- a call about the map, with a presentation of it
INSERT INTO live_sessions (id, workspace_id, project_id, created_by, client_session_id, room_id, sketch_id)
  SELECT '10000000-0000-4000-8000-000000000005', ws, project, person, gen_random_uuid(), 'room-of-the-map-0129', sketch FROM ctx;
INSERT INTO live_presentations (id, workspace_id, project_id, session_id, generation, created_by, client_event_id, ref_type, ref_id, ref_version, selected_thought_ids)
  SELECT gen_random_uuid(), ws, project, '10000000-0000-4000-8000-000000000005', 1, person, gen_random_uuid(), 'sketch', sketch, 1, ARRAY[thought] FROM ctx;

-- a run asked about the thought (a copy of the dump's own run), and the answer of another that cited it between two other sources
CREATE TEMP TABLE r AS SELECT * FROM personal_runs ORDER BY id LIMIT 1;
UPDATE r SET id = '10000000-0000-4000-8000-000000000006', client_run_id = gen_random_uuid(), request_fingerprint = md5(random()::text), kind = 'map_thought',
  target_sketch_id = (SELECT sketch FROM ctx), target_thought_id = (SELECT thought FROM ctx);
INSERT INTO personal_runs SELECT * FROM r;
UPDATE personal_runs SET answer_sources = jsonb_build_array(jsonb_build_object('type', 'work', 'id', (SELECT work FROM ctx)), jsonb_build_object('type', 'thought', 'id', (SELECT thought FROM ctx)),
  jsonb_build_object('type', 'message', 'id', (SELECT msg FROM ctx))) WHERE id = (SELECT id FROM personal_runs WHERE kind <> 'map_thought' ORDER BY id LIMIT 1);

-- a task's creation notice that named the thought and the map
INSERT INTO project_task_notices (id, workspace_id, project_id, work_id, kind, created_by_kind, created_by_id, sources, created_at)
  SELECT '10000000-0000-4000-8000-000000000007', ws, project, work, 'task.created', 'human', person,
    jsonb_build_array(jsonb_build_object('type', 'message', 'id', msg), jsonb_build_object('type', 'thought', 'id', thought), jsonb_build_object('type', 'sketch', 'id', sketch)), now() FROM ctx
  ON CONFLICT (work_id, kind) DO UPDATE SET sources = EXCLUDED.sources;

-- an assistant's change on the map, a live editing intent of it, and its live head, journal and object version
INSERT INTO assistant_changes (id, workspace_id, project_id, owner_user_id, agent_id, client_command_id, fingerprint, tool, operation, object_type, state, authority, receipt, connection_id)
  SELECT gen_random_uuid(), ws, project, person, agent, gen_random_uuid(), repeat('c', 64), 'flux_map_create', 'map.create', 'map', 'applied', 'owner_request', '{}'::jsonb, connection FROM ctx;
INSERT INTO live_editing_intents (actor_id, command_id, workspace_id, kind, resource_id, generation, operation, fingerprint, byte_length, receipt)
  SELECT person, gen_random_uuid(), ws, 'map', sketch, gen_random_uuid(), 'move', repeat('a', 64), 10, '{}'::jsonb FROM ctx;
INSERT INTO map_live_heads (sketch_id, workspace_id, generation) SELECT sketch, ws, '20000000-0000-4000-8000-000000000001' FROM ctx;
INSERT INTO map_live_journal (sketch_id, generation, sequence, actor_kind, actor_id, command_id, fingerprint, change)
  SELECT sketch, '20000000-0000-4000-8000-000000000001', 1, 'human', 'human:' || person, gen_random_uuid(), repeat('b', 64), '{}'::jsonb FROM ctx;
INSERT INTO map_live_object_versions (kind, object_id, sketch_id, version) SELECT 'thought', thought, sketch, 1 FROM ctx;

-- a map event that is still in the outbox
INSERT INTO outbox (id, event_id) SELECT gen_random_uuid(), id FROM events WHERE kind LIKE 'sketch.%' ORDER BY id LIMIT 1;

-- a cowork unit that ended in the thought, and one that ended in a message
INSERT INTO cowork_units (id, workspace_id, project_id, work_id, lineage_work_id, run_id, unit_key, role, assignment_connection_id, ai_epoch, state, outcome_ref)
  SELECT gen_random_uuid(), c.ws, c.project, c.work, c.work, (SELECT id FROM personal_runs WHERE kind <> 'map_thought' ORDER BY id LIMIT 1), 'unit-of-0129-' || k.n, 'execute',
    c.connection, 1, 'completed',
    CASE k.n WHEN 1 THEN jsonb_build_object('type', 'thought', 'id', c.thought) ELSE jsonb_build_object('type', 'message', 'id', c.msg) END
  FROM ctx c, (VALUES (1), (2)) AS k(n);

DROP TABLE ctx, f, r;
