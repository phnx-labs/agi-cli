-- OpenCode 1.18.15 tables (DDL copied from a live opencode.db); rows are synthetic.
CREATE TABLE `project` (`id` text PRIMARY KEY);
INSERT INTO project (id) VALUES ('p1');
CREATE TABLE `session_v2` (
          `id` text PRIMARY KEY,
          `project_id` text NOT NULL,
          `workspace_id` text,
          `parent_id` text,
          `fork_session_id` text,
          `fork_boundary` text,
          `slug` text NOT NULL,
          `directory` text NOT NULL,
          `path` text,
          `title` text,
          `version` text NOT NULL,
          `share_url` text,
          `summary_additions` integer,
          `summary_deletions` integer,
          `summary_files` integer,
          `summary_diffs` text,
          `metadata` text,
          `cost` real DEFAULT 0 NOT NULL,
          `tokens_input` integer DEFAULT 0 NOT NULL,
          `tokens_output` integer DEFAULT 0 NOT NULL,
          `tokens_reasoning` integer DEFAULT 0 NOT NULL,
          `tokens_cache_read` integer DEFAULT 0 NOT NULL,
          `tokens_cache_write` integer DEFAULT 0 NOT NULL,
          `revert` text,
          `permission` text,
          `agent` text,
          `model` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `time_compacting` integer,
          `time_archived` integer,
          `time_suspended` integer, `resume_attempts` integer DEFAULT 0 NOT NULL, `time_idle` integer, `time_viewed` integer, `idle_outcome` text, `time_busy` integer,
          CONSTRAINT `fk_session_v2_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
        );
CREATE TABLE IF NOT EXISTS "session_message" (
          `id` text PRIMARY KEY,
          `session_id` text NOT NULL,
          `type` text NOT NULL,
          `seq` integer NOT NULL,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `fk_session_message_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
        );
CREATE TABLE `session_part` (
          `message_id` text NOT NULL,
          `session_id` text NOT NULL,
          `ordinal` integer NOT NULL,
          `type` text NOT NULL,
          `call_id` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `session_part_pk` PRIMARY KEY(`message_id`, `ordinal`),
          CONSTRAINT `fk_session_part_message_id_session_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `session_message`(`id`) ON DELETE CASCADE,
          CONSTRAINT `fk_session_part_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
        );
CREATE TABLE `session` (
          `id` text PRIMARY KEY,
          `project_id` text NOT NULL,
          `workspace_id` text,
          `parent_id` text,
          `slug` text NOT NULL,
          `directory` text NOT NULL,
          `path` text,
          `title` text NOT NULL,
          `version` text NOT NULL,
          `share_url` text,
          `summary_additions` integer,
          `summary_deletions` integer,
          `summary_files` integer,
          `summary_diffs` text,
          `metadata` text,
          `cost` real DEFAULT 0 NOT NULL,
          `tokens_input` integer DEFAULT 0 NOT NULL,
          `tokens_output` integer DEFAULT 0 NOT NULL,
          `tokens_reasoning` integer DEFAULT 0 NOT NULL,
          `tokens_cache_read` integer DEFAULT 0 NOT NULL,
          `tokens_cache_write` integer DEFAULT 0 NOT NULL,
          `revert` text,
          `permission` text,
          `agent` text,
          `model` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `time_compacting` integer,
          `time_archived` integer,
          CONSTRAINT `fk_session_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
        );
CREATE TABLE `part` (
          `id` text PRIMARY KEY,
          `message_id` text NOT NULL,
          `session_id` text NOT NULL,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `fk_part_message_id_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `message`(`id`) ON DELETE CASCADE
        );
INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, agent, model, time_created, time_updated, time_idle, idle_outcome, time_busy) VALUES
  ('ses_parent0000000000000000001', 'p1', NULL, 'parent', '/work/oc', 'release plan', '1.18.15', 'build', '{"id":"gemini-4-neon","providerID":"google-ai-plan"}', 1797700000000, 1797710000000, NULL, NULL, 1797709000000),
  ('ses_child00000000000000000001', 'p1', 'ses_parent0000000000000000001', 'review', '/work/oc', 'Review the launch plan', '1.18.15', 'general', '{"id":"gemini-4-neon","providerID":"google-ai-plan"}', 1797701000000, 1797705000000, 1797705000000, 'succeeded', 1797704000000),
  ('ses_child00000000000000000002', 'p1', 'ses_parent0000000000000000001', 'fix', '/work/oc', 'Fix the citations', '1.18.15', 'general', '{"id":"gemini-4-neon","providerID":"google-ai-plan"}', 1797706000000, 1797709500000, 1797706500000, 'succeeded', 1797709400000),
  ('ses_other0000000000000000001', 'p1', 'ses_elsewhere000000000000001', 'other', '/work/oc', 'Not ours', '1.18.15', 'general', NULL, 1797702000000, 1797702000000, NULL, NULL, NULL);
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES
  ('msg_c1u', 'ses_child00000000000000000001', 'user', 1, 1797701000000, 1797701000000, '{"time":{"created":1797701000000},"text":"You are a subagent spawned by another session.\nReview the launch plan and return a verdict."}'),
  ('msg_c1a', 'ses_child00000000000000000001', 'assistant', 2, 1797701000100, 1797705000000, '{"agent":"general","content":[]}'),
  ('msg_c2u', 'ses_child00000000000000000002', 'user', 1, 1797706000000, 1797706000000, '{"time":{"created":1797706000000},"text":"You are a subagent spawned by another session.\nFix the four citations."}'),
  ('msg_pa', 'ses_parent0000000000000000001', 'assistant', 1, 1797700000100, 1797710000000, '{"agent":"build","content":[]}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES
  ('msg_c1a', 'ses_child00000000000000000001', 0, 'tool', 'call_1', 1797702000000, 1797702000000, '{"type":"tool","name":"read","state":{"status":"completed","input":{"path":"plan.md"}}}'),
  ('msg_c1a', 'ses_child00000000000000000001', 1, 'tool', 'call_2', 1797703000000, 1797703000000, '{"type":"tool","name":"read","state":{"status":"completed","input":{"path":"plan.html"}}}'),
  ('msg_c1a', 'ses_child00000000000000000001', 2, 'text', NULL, 1797704900000, 1797704900000, '{"type":"text","text":"### Verdict: `pass`\nAll citations check out."}'),
  ('msg_pa', 'ses_parent0000000000000000001', 0, 'tool', 'call_p', 1797701000000, 1797701000000, '{"type":"tool","name":"subagent","state":{"status":"completed","input":{"agent":"general","description":"Review the launch plan"},"metadata":{"sessionID":"ses_child00000000000000000001","status":"running"}}}');
