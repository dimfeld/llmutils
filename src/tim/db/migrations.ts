import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getTimConfigRoot } from '../../common/config_paths.js';
import { debugLog, warn } from '../../logging.js';
import { deriveProjectNameFromRepositoryId } from '../../common/project_display.js';
import { getProjectNameUsername, pickUniqueProjectName } from './project.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';
import { isForeignKeyConstraintError, logForeignKeyCheck } from './sqlite_debug.js';

interface Migration {
  version: number;
  up: string;
  requiresFkOff?: boolean;
  afterUp?: (db: Database) => void;
}

const CANONICAL_TABLE_REMOVAL_VERSION = 93;

const migrations: Migration[] = [
  {
    version: 1,
    up: `
      CREATE TABLE project (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repository_id TEXT NOT NULL UNIQUE,
        remote_url TEXT,
        last_git_root TEXT,
        external_config_path TEXT,
        external_tasks_dir TEXT,
        remote_label TEXT,
        highest_plan_id INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );

      CREATE TABLE workspace (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        task_id TEXT,
        workspace_path TEXT NOT NULL UNIQUE,
        original_plan_file_path TEXT,
        branch TEXT,
        name TEXT,
        description TEXT,
        plan_id TEXT,
        plan_title TEXT,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX idx_workspace_project_id ON workspace(project_id);

      CREATE TABLE workspace_issue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
        issue_url TEXT NOT NULL,
        UNIQUE(workspace_id, issue_url)
      );

      CREATE TABLE workspace_lock (
        workspace_id INTEGER NOT NULL UNIQUE REFERENCES workspace(id) ON DELETE CASCADE,
        lock_type TEXT NOT NULL CHECK(lock_type IN ('persistent', 'pid')),
        pid INTEGER,
        started_at TEXT NOT NULL,
        hostname TEXT NOT NULL,
        command TEXT NOT NULL
      );

      CREATE TABLE permission (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        permission_type TEXT NOT NULL CHECK(permission_type IN ('allow', 'deny')),
        pattern TEXT NOT NULL
      );
      CREATE INDEX idx_permission_project_id ON permission(project_id);

      CREATE TABLE assignment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        plan_uuid TEXT NOT NULL,
        plan_id INTEGER,
        workspace_id INTEGER REFERENCES workspace(id) ON DELETE SET NULL,
        claimed_by_user TEXT,
        status TEXT,
        assigned_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        UNIQUE(project_id, plan_uuid)
      );
      CREATE INDEX idx_assignment_workspace_id ON assignment(workspace_id);
    `,
  },
  {
    version: 2,
    up: `
      CREATE TABLE plan (
        uuid TEXT NOT NULL PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        plan_id INTEGER NOT NULL,
        title TEXT,
        goal TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'in_progress', 'done', 'cancelled', 'deferred')),
        priority TEXT
          CHECK(priority IN ('low', 'medium', 'high', 'urgent', 'maybe') OR priority IS NULL),
        parent_uuid TEXT,
        epic INTEGER NOT NULL DEFAULT 0,
        filename TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX idx_plan_project_id ON plan(project_id);
      CREATE INDEX idx_plan_project_plan_id ON plan(project_id, plan_id);
      CREATE INDEX idx_plan_parent_uuid ON plan(parent_uuid);

      CREATE TABLE plan_task (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
        task_index INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0,
        UNIQUE(plan_uuid, task_index)
      );
      CREATE INDEX idx_plan_task_plan_uuid ON plan_task(plan_uuid);

      CREATE TABLE plan_dependency (
        plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
        depends_on_uuid TEXT NOT NULL,
        PRIMARY KEY(plan_uuid, depends_on_uuid)
      );
    `,
  },
  {
    version: 3,
    up: `
      ALTER TABLE plan ADD COLUMN details TEXT;
    `,
  },
  {
    version: 4,
    up: `
      ALTER TABLE plan ADD COLUMN branch TEXT;
    `,
  },
  {
    version: 5,
    up: `
      ALTER TABLE plan ADD COLUMN simple INTEGER;
      ALTER TABLE plan ADD COLUMN tdd INTEGER;
      ALTER TABLE plan ADD COLUMN discovered_from INTEGER;
      ALTER TABLE plan ADD COLUMN issue TEXT;
      ALTER TABLE plan ADD COLUMN pull_request TEXT;
      ALTER TABLE plan ADD COLUMN assigned_to TEXT;
      ALTER TABLE plan ADD COLUMN base_branch TEXT;

      CREATE TABLE plan_tag (
        plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        PRIMARY KEY(plan_uuid, tag)
      );
      CREATE INDEX idx_plan_tag_plan_uuid ON plan_tag(plan_uuid);
    `,
  },
  {
    version: 6,
    requiresFkOff: true,
    // add needs_review to status
    up: `
      CREATE TABLE plan_new (
        uuid TEXT NOT NULL PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        plan_id INTEGER NOT NULL,
        title TEXT,
        goal TEXT,
        details TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'in_progress', 'done', 'cancelled', 'deferred', 'needs_review')),
        priority TEXT
          CHECK(priority IN ('low', 'medium', 'high', 'urgent', 'maybe') OR priority IS NULL),
        branch TEXT,
        simple INTEGER,
        tdd INTEGER,
        discovered_from INTEGER,
        issue TEXT,
        pull_request TEXT,
        assigned_to TEXT,
        base_branch TEXT,
        parent_uuid TEXT,
        epic INTEGER NOT NULL DEFAULT 0,
        filename TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      INSERT INTO plan_new (
        uuid,
        project_id,
        plan_id,
        title,
        goal,
        details,
        status,
        priority,
        branch,
        simple,
        tdd,
        discovered_from,
        issue,
        pull_request,
        assigned_to,
        base_branch,
        parent_uuid,
        epic,
        filename,
        created_at,
        updated_at
      )
      SELECT
        uuid,
        project_id,
        plan_id,
        title,
        goal,
        details,
        status,
        priority,
        branch,
        simple,
        tdd,
        discovered_from,
        issue,
        pull_request,
        assigned_to,
        base_branch,
        parent_uuid,
        epic,
        filename,
        created_at,
        updated_at
      FROM plan;
      DROP TABLE plan;
      ALTER TABLE plan_new RENAME TO plan;
      CREATE INDEX idx_plan_project_id ON plan(project_id);
      CREATE INDEX idx_plan_project_plan_id ON plan(project_id, plan_id);
      CREATE INDEX idx_plan_parent_uuid ON plan(parent_uuid);
    `,
  },
  {
    version: 7,
    up: `
      ALTER TABLE workspace RENAME COLUMN is_primary TO workspace_type;
    `,
  },
  {
    version: 8,
    up: `
      CREATE TABLE pr_status (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_url TEXT NOT NULL UNIQUE,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        title TEXT,
        state TEXT NOT NULL,
        draft INTEGER NOT NULL DEFAULT 0,
        mergeable TEXT,
        head_sha TEXT,
        base_branch TEXT,
        head_branch TEXT,
        review_decision TEXT,
        check_rollup_state TEXT,
        merged_at TEXT,
        last_fetched_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );

      CREATE TABLE pr_check_run (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        conclusion TEXT,
        details_url TEXT,
        started_at TEXT,
        completed_at TEXT
      );
      CREATE INDEX idx_pr_check_run_pr_status_id ON pr_check_run(pr_status_id);

      CREATE TABLE pr_review (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
        author TEXT NOT NULL,
        state TEXT NOT NULL,
        submitted_at TEXT
      );
      CREATE INDEX idx_pr_review_pr_status_id ON pr_review(pr_status_id);

      CREATE TABLE pr_label (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        color TEXT
      );
      CREATE INDEX idx_pr_label_pr_status_id ON pr_label(pr_status_id);

      CREATE TABLE plan_pr (
        plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
        pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
        PRIMARY KEY (plan_uuid, pr_status_id)
      );
      CREATE INDEX idx_plan_pr_pr_status_id ON plan_pr(pr_status_id);
    `,
  },
  {
    version: 9,
    up: `
      ALTER TABLE plan ADD COLUMN temp INTEGER;
      ALTER TABLE plan ADD COLUMN docs TEXT;
      ALTER TABLE plan ADD COLUMN changed_files TEXT;
      ALTER TABLE plan ADD COLUMN plan_generated_at TEXT;
      ALTER TABLE plan ADD COLUMN review_issues TEXT;
    `,
  },
  {
    version: 10,
    requiresFkOff: true,
    up: `
      CREATE TABLE plan_new (
        uuid TEXT NOT NULL PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        plan_id INTEGER NOT NULL,
        title TEXT,
        goal TEXT,
        details TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'in_progress', 'done', 'cancelled', 'deferred', 'needs_review')),
        priority TEXT
          CHECK(priority IN ('low', 'medium', 'high', 'urgent', 'maybe') OR priority IS NULL),
        branch TEXT,
        simple INTEGER,
        tdd INTEGER,
        discovered_from INTEGER,
        issue TEXT,
        pull_request TEXT,
        assigned_to TEXT,
        base_branch TEXT,
        temp INTEGER,
        docs TEXT,
        changed_files TEXT,
        plan_generated_at TEXT,
        review_issues TEXT,
        parent_uuid TEXT,
        epic INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      INSERT INTO plan_new (
        uuid,
        project_id,
        plan_id,
        title,
        goal,
        details,
        status,
        priority,
        branch,
        simple,
        tdd,
        discovered_from,
        issue,
        pull_request,
        assigned_to,
        base_branch,
        temp,
        docs,
        changed_files,
        plan_generated_at,
        review_issues,
        parent_uuid,
        epic,
        created_at,
        updated_at
      )
      SELECT
        uuid,
        project_id,
        plan_id,
        title,
        goal,
        details,
        status,
        priority,
        branch,
        simple,
        tdd,
        discovered_from,
        issue,
        pull_request,
        assigned_to,
        base_branch,
        temp,
        docs,
        changed_files,
        plan_generated_at,
        review_issues,
        parent_uuid,
        epic,
        created_at,
        updated_at
      FROM plan;
      DROP TABLE plan;
      ALTER TABLE plan_new RENAME TO plan;
      CREATE INDEX idx_plan_project_id ON plan(project_id);
      CREATE INDEX idx_plan_project_plan_id ON plan(project_id, plan_id);
      CREATE INDEX idx_plan_parent_uuid ON plan(parent_uuid);
    `,
  },
  {
    version: 11,
    up: `
      ALTER TABLE pr_status ADD COLUMN requested_reviewers TEXT;
    `,
  },
  {
    version: 12,
    up: `
      ALTER TABLE pr_status ADD COLUMN author TEXT;
    `,
  },
  {
    version: 13,
    up: `
      CREATE TABLE webhook_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        action TEXT,
        repository_full_name TEXT,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL,
        ingested_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX idx_webhook_log_repo_id ON webhook_log(repository_full_name, id);

      CREATE TABLE webhook_cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_event_id INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      INSERT INTO webhook_cursor (id, last_event_id, updated_at)
      VALUES (1, 0, ${SQL_NOW_ISO_UTC});

      DELETE FROM pr_check_run
      WHERE id NOT IN (
        SELECT MAX(id)
        FROM pr_check_run
        GROUP BY pr_status_id, name
      );
      DROP INDEX IF EXISTS idx_pr_check_run_unique;
      CREATE UNIQUE INDEX idx_pr_check_run_unique ON pr_check_run(pr_status_id, name, source);

      DELETE FROM pr_review
      WHERE id NOT IN (
        SELECT MAX(id)
        FROM pr_review
        GROUP BY pr_status_id, author
      );
      DROP INDEX IF EXISTS idx_pr_review_unique;
      CREATE UNIQUE INDEX idx_pr_review_unique ON pr_review(pr_status_id, author);

      CREATE TABLE plan_pr_new (
        plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
        pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
        source TEXT NOT NULL DEFAULT 'explicit'
          CHECK(source IN ('explicit', 'auto')),
        PRIMARY KEY (plan_uuid, pr_status_id, source)
      );
      INSERT INTO plan_pr_new (plan_uuid, pr_status_id, source)
      SELECT plan_uuid, pr_status_id, 'explicit'
      FROM plan_pr;
      DROP TABLE plan_pr;
      ALTER TABLE plan_pr_new RENAME TO plan_pr;
      CREATE INDEX idx_plan_pr_pr_status_id ON plan_pr(pr_status_id);
      ALTER TABLE pr_status ADD COLUMN pr_updated_at TEXT;
    `,
  },
  {
    version: 14,
    up: `
      CREATE TABLE pr_review_request (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
        reviewer TEXT NOT NULL,
        last_event_at TEXT NOT NULL,
        requested_at TEXT,
        removed_at TEXT
      );
      CREATE UNIQUE INDEX idx_pr_review_request_unique ON pr_review_request(pr_status_id, reviewer);
      CREATE INDEX idx_pr_review_request_pr_status_id ON pr_review_request(pr_status_id);
    `,
  },
  {
    version: 15,
    up: `
      CREATE TABLE pr_review_thread (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL,
        path TEXT NOT NULL,
        line INTEGER,
        original_line INTEGER,
        original_start_line INTEGER,
        start_line INTEGER,
        diff_side TEXT,
        start_diff_side TEXT,
        is_resolved INTEGER NOT NULL DEFAULT 0,
        is_outdated INTEGER NOT NULL DEFAULT 0,
        subject_type TEXT
      );
      CREATE UNIQUE INDEX idx_pr_review_thread_unique ON pr_review_thread(pr_status_id, thread_id);
      CREATE INDEX idx_pr_review_thread_pr_status_id ON pr_review_thread(pr_status_id);

      CREATE TABLE pr_review_thread_comment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review_thread_id INTEGER NOT NULL REFERENCES pr_review_thread(id) ON DELETE CASCADE,
        comment_id TEXT NOT NULL,
        database_id INTEGER,
        author TEXT,
        body TEXT,
        diff_hunk TEXT,
        state TEXT,
        created_at TEXT
      );
      CREATE UNIQUE INDEX idx_pr_review_thread_comment_unique
        ON pr_review_thread_comment(review_thread_id, comment_id);
      CREATE INDEX idx_pr_review_thread_comment_thread_id
        ON pr_review_thread_comment(review_thread_id);
    `,
  },
  {
    version: 16,
    up: `
      CREATE TABLE project_setting (
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        setting TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (project_id, setting)
      );
    `,
  },
  {
    version: 17,
    up: `
      ALTER TABLE plan ADD COLUMN docs_updated_at TEXT;
      ALTER TABLE plan ADD COLUMN lessons_applied_at TEXT;
    `,
  },
  {
    version: 18,
    up: `
      ALTER TABLE pr_status ADD COLUMN latest_commit_pushed_at TEXT;
    `,
  },
  {
    version: 19,
    up: `
      ALTER TABLE plan ADD COLUMN note TEXT;
    `,
  },
  {
    version: 20,
    up: `
      ALTER TABLE pr_status ADD COLUMN additions INTEGER;
      ALTER TABLE pr_status ADD COLUMN deletions INTEGER;
      ALTER TABLE pr_status ADD COLUMN changed_files INTEGER;
    `,
  },
  {
    version: 21,
    up: `
      ALTER TABLE pr_review ADD COLUMN body TEXT;
    `,
  },
  {
    version: 22,
    up: `
      CREATE TABLE branch_merge_requirements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        last_fetched_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        UNIQUE(owner, repo, branch_name)
      );
      CREATE INDEX idx_branch_merge_requirements_repo_branch
        ON branch_merge_requirements(owner, repo, branch_name);

      CREATE TABLE branch_merge_requirement_source (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        branch_merge_requirements_id INTEGER NOT NULL
          REFERENCES branch_merge_requirements(id) ON DELETE CASCADE,
        source_kind TEXT NOT NULL
          CHECK(source_kind IN ('legacy_branch_protection', 'ruleset')),
        source_id INTEGER NOT NULL,
        source_name TEXT,
        strict INTEGER,
        UNIQUE(branch_merge_requirements_id, source_kind, source_id)
      );
      CREATE INDEX idx_branch_merge_requirement_source_parent
        ON branch_merge_requirement_source(branch_merge_requirements_id);

      CREATE TABLE branch_merge_requirement_check (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        branch_merge_requirement_source_id INTEGER NOT NULL
          REFERENCES branch_merge_requirement_source(id) ON DELETE CASCADE,
        context TEXT NOT NULL,
        integration_id INTEGER NOT NULL DEFAULT -1,
        UNIQUE(branch_merge_requirement_source_id, context, integration_id)
      );
      CREATE INDEX idx_branch_merge_requirement_check_parent
        ON branch_merge_requirement_check(branch_merge_requirement_source_id);
    `,
  },
  // Version 23 omitted
  {
    version: 24,
    up: `
      CREATE TABLE review (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        pr_status_id INTEGER REFERENCES pr_status(id) ON DELETE SET NULL,
        pr_url TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_branch TEXT,
        reviewed_sha TEXT,
        review_guide TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'in_progress', 'complete', 'error')),
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX idx_review_project_id ON review(project_id);
      CREATE INDEX idx_review_pr_url ON review(pr_url);

      CREATE TABLE review_issue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
        severity TEXT NOT NULL
          CHECK(severity IN ('critical', 'major', 'minor', 'info')),
        category TEXT NOT NULL
          CHECK(category IN ('security', 'performance', 'bug', 'style', 'compliance', 'testing', 'other')),
        content TEXT NOT NULL,
        file TEXT,
        line TEXT,
        start_line TEXT,
        suggestion TEXT,
        source TEXT
          CHECK(source IN ('claude-code', 'codex-cli', 'combined')),
        resolved INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX idx_review_issue_review_id ON review_issue(review_id);

      ALTER TABLE plan ADD COLUMN base_commit TEXT;
      ALTER TABLE plan ADD COLUMN base_change_id TEXT;
    `,
  },
  {
    version: 25,
    up: `
      ALTER TABLE review_issue ADD COLUMN side TEXT;

      CREATE TABLE pr_review_submission (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
        github_review_id INTEGER,
        github_review_url TEXT,
        event TEXT NOT NULL CHECK (event IN ('APPROVE', 'COMMENT', 'REQUEST_CHANGES')),
        body TEXT,
        commit_sha TEXT,
        submitted_by TEXT,
        submitted_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        error_message TEXT
      );
      CREATE INDEX idx_pr_review_submission_review_id ON pr_review_submission(review_id);

      ALTER TABLE review_issue ADD COLUMN submitted_in_pr_review_id INTEGER
        REFERENCES pr_review_submission(id) ON DELETE SET NULL;
    `,
  },
  {
    version: 26,
    up: `
      ALTER TABLE project ADD COLUMN uuid TEXT;
      UPDATE project
      SET uuid = lower(hex(randomblob(4))) || '-' ||
        lower(hex(randomblob(2))) || '-4' ||
        substr(lower(hex(randomblob(2))), 2) || '-' ||
        substr('89ab', (random() & 3) + 1, 1) ||
        substr(lower(hex(randomblob(2))), 2) || '-' ||
        lower(hex(randomblob(6)))
      WHERE uuid IS NULL;
      CREATE UNIQUE INDEX idx_project_uuid_unique ON project(uuid);

      ALTER TABLE plan ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;

      ALTER TABLE plan_task ADD COLUMN uuid TEXT;
      UPDATE plan_task
      SET uuid = lower(hex(randomblob(4))) || '-' ||
        lower(hex(randomblob(2))) || '-4' ||
        substr(lower(hex(randomblob(2))), 2) || '-' ||
        substr('89ab', (random() & 3) + 1, 1) ||
        substr(lower(hex(randomblob(2))), 2) || '-' ||
        lower(hex(randomblob(6)))
      WHERE uuid IS NULL;
      CREATE UNIQUE INDEX idx_plan_task_uuid_unique ON plan_task(uuid);
      ALTER TABLE plan_task ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;

      ALTER TABLE project_setting ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE project_setting ADD COLUMN updated_at TEXT;
      UPDATE project_setting SET updated_at = ${SQL_NOW_ISO_UTC} WHERE updated_at IS NULL;
      ALTER TABLE project_setting ADD COLUMN updated_by_node TEXT;

      CREATE TABLE tim_node (
        node_id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK(role IN ('main', 'persistent', 'ephemeral')),
        label TEXT,
        token_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE sync_operation (
        operation_uuid TEXT PRIMARY KEY,
        project_uuid TEXT NOT NULL,
        origin_node_id TEXT NOT NULL,
        batch_id TEXT,
        local_sequence INTEGER NOT NULL,
        target_type TEXT NOT NULL,
        target_key TEXT NOT NULL,
        operation_type TEXT NOT NULL,
        base_revision INTEGER,
        base_hash TEXT,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        acked_at TEXT,
        ack_metadata TEXT
      );
      CREATE UNIQUE INDEX idx_sync_operation_origin_sequence
        ON sync_operation(origin_node_id, local_sequence);
      CREATE INDEX idx_sync_operation_project_status ON sync_operation(project_uuid, status);
      CREATE INDEX idx_sync_operation_status_updated ON sync_operation(status, updated_at);
      CREATE INDEX idx_sync_operation_batch_id ON sync_operation(batch_id);

      CREATE TABLE sync_conflict (
        conflict_id TEXT PRIMARY KEY,
        operation_uuid TEXT NOT NULL,
        project_uuid TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_key TEXT NOT NULL,
        field_path TEXT,
        base_value TEXT,
        base_hash TEXT,
        incoming_value TEXT,
        attempted_patch TEXT,
        current_value TEXT,
        original_payload TEXT NOT NULL,
        normalized_payload TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        origin_node_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolution TEXT,
        resolved_by_node TEXT
      );
      CREATE INDEX idx_sync_conflict_project_status ON sync_conflict(project_uuid, status);

      CREATE TABLE sync_tombstone (
        entity_type TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        project_uuid TEXT NOT NULL,
        deletion_operation_uuid TEXT NOT NULL,
        deleted_revision INTEGER,
        deleted_at TEXT NOT NULL,
        origin_node_id TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_key)
      );

      CREATE TABLE sync_sequence (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        project_uuid TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_key TEXT NOT NULL,
        revision INTEGER,
        operation_uuid TEXT,
        origin_node_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_sync_sequence_project_sequence ON sync_sequence(project_uuid, sequence);

      CREATE TABLE tim_node_sequence (
        node_id TEXT PRIMARY KEY,
        next_sequence INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      INSERT INTO tim_node_sequence (node_id, next_sequence, updated_at)
      SELECT origin_node_id, COALESCE(MAX(local_sequence), -1) + 1, ${SQL_NOW_ISO_UTC}
      FROM sync_operation
      GROUP BY origin_node_id;

      CREATE TABLE tim_node_cursor (
        node_id TEXT PRIMARY KEY,
        last_known_sequence_id INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 27,
    up: `
      ALTER TABLE sync_operation ADD COLUMN batch_atomic INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 28,
    up: `
      ALTER TABLE sync_operation ADD COLUMN payload_plan_uuid TEXT;
      ALTER TABLE sync_operation ADD COLUMN payload_secondary_plan_uuid TEXT;
      ALTER TABLE sync_operation ADD COLUMN payload_task_uuid TEXT;

      UPDATE sync_operation
      SET payload_plan_uuid = COALESCE(
            JSON_EXTRACT(payload, '$.planUuid'),
            JSON_EXTRACT(payload, '$.newPlanUuid')
          ),
          payload_secondary_plan_uuid = JSON_EXTRACT(payload, '$.sourcePlanUuid'),
          payload_task_uuid = JSON_EXTRACT(payload, '$.taskUuid');

      CREATE INDEX idx_sync_operation_payload_plan_uuid
        ON sync_operation(payload_plan_uuid);
      CREATE INDEX idx_sync_operation_payload_secondary_plan_uuid
        ON sync_operation(payload_secondary_plan_uuid);
      CREATE INDEX idx_sync_operation_payload_task_uuid
        ON sync_operation(payload_task_uuid);
      CREATE INDEX idx_sync_operation_target_key
        ON sync_operation(target_key);
    `,
  },
  {
    version: 29,
    up: `
      SELECT 1;
    `,
  },
  {
    version: 30,
    up: `
      CREATE TABLE sync_operation_plan_ref (
        operation_uuid TEXT NOT NULL REFERENCES sync_operation(operation_uuid) ON DELETE CASCADE,
        project_uuid TEXT NOT NULL,
        plan_uuid TEXT NOT NULL,
        role TEXT NOT NULL,
        PRIMARY KEY (operation_uuid, plan_uuid, role)
      );
      CREATE INDEX idx_sync_operation_plan_ref_plan_uuid
        ON sync_operation_plan_ref(plan_uuid);
      CREATE INDEX idx_sync_operation_plan_ref_project_plan
        ON sync_operation_plan_ref(project_uuid, plan_uuid);

      INSERT OR IGNORE INTO sync_operation_plan_ref (operation_uuid, project_uuid, plan_uuid, role)
      SELECT operation_uuid, project_uuid, JSON_EXTRACT(payload, '$.planUuid'), 'target'
      FROM sync_operation
      WHERE JSON_EXTRACT(payload, '$.planUuid') IS NOT NULL;

      INSERT OR IGNORE INTO sync_operation_plan_ref (operation_uuid, project_uuid, plan_uuid, role)
      SELECT operation_uuid, project_uuid, JSON_EXTRACT(payload, '$.newPlanUuid'), 'target'
      FROM sync_operation
      WHERE operation_type = 'plan.promote_task'
        AND JSON_EXTRACT(payload, '$.newPlanUuid') IS NOT NULL;

      INSERT OR IGNORE INTO sync_operation_plan_ref (operation_uuid, project_uuid, plan_uuid, role)
      SELECT operation_uuid, project_uuid, JSON_EXTRACT(payload, '$.sourcePlanUuid'), 'source'
      FROM sync_operation
      WHERE JSON_EXTRACT(payload, '$.sourcePlanUuid') IS NOT NULL;

      INSERT OR IGNORE INTO sync_operation_plan_ref (operation_uuid, project_uuid, plan_uuid, role)
      SELECT operation_uuid, project_uuid, JSON_EXTRACT(payload, '$.newPlanUuid'), 'new_plan'
      FROM sync_operation
      WHERE JSON_EXTRACT(payload, '$.newPlanUuid') IS NOT NULL;

      INSERT OR IGNORE INTO sync_operation_plan_ref (operation_uuid, project_uuid, plan_uuid, role)
      SELECT operation_uuid, project_uuid, JSON_EXTRACT(payload, '$.parentUuid'), 'parent'
      FROM sync_operation
      WHERE JSON_EXTRACT(payload, '$.parentUuid') IS NOT NULL;

      INSERT OR IGNORE INTO sync_operation_plan_ref (operation_uuid, project_uuid, plan_uuid, role)
      SELECT operation_uuid, project_uuid, JSON_EXTRACT(payload, '$.newParentUuid'), 'new_parent'
      FROM sync_operation
      WHERE JSON_EXTRACT(payload, '$.newParentUuid') IS NOT NULL;

      INSERT OR IGNORE INTO sync_operation_plan_ref (operation_uuid, project_uuid, plan_uuid, role)
      SELECT operation_uuid, project_uuid, JSON_EXTRACT(payload, '$.previousParentUuid'), 'previous_parent'
      FROM sync_operation
      WHERE JSON_EXTRACT(payload, '$.previousParentUuid') IS NOT NULL;

      INSERT OR IGNORE INTO sync_operation_plan_ref (operation_uuid, project_uuid, plan_uuid, role)
      SELECT operation_uuid, project_uuid, JSON_EXTRACT(payload, '$.dependsOnPlanUuid'), 'depends_on'
      FROM sync_operation
      WHERE JSON_EXTRACT(payload, '$.dependsOnPlanUuid') IS NOT NULL;

      INSERT OR IGNORE INTO sync_operation_plan_ref (operation_uuid, project_uuid, plan_uuid, role)
      SELECT so.operation_uuid, so.project_uuid, je.value, 'dependency'
      FROM sync_operation AS so, json_each(JSON_EXTRACT(so.payload, '$.dependencies')) AS je
      WHERE JSON_EXTRACT(so.payload, '$.dependencies') IS NOT NULL;

      DROP INDEX idx_sync_operation_payload_plan_uuid;
      DROP INDEX idx_sync_operation_payload_secondary_plan_uuid;
      ALTER TABLE sync_operation DROP COLUMN payload_plan_uuid;
      ALTER TABLE sync_operation DROP COLUMN payload_secondary_plan_uuid;
    `,
  },
  {
    version: 31,
    up: `
      DELETE FROM sync_sequence
      WHERE operation_uuid IS NULL
        AND sequence NOT IN (
          SELECT MIN(sequence)
          FROM sync_sequence
          WHERE operation_uuid IS NULL
          GROUP BY project_uuid, target_type, target_key
        );

      DELETE FROM sync_sequence
      WHERE operation_uuid IS NOT NULL
        AND sequence NOT IN (
          SELECT MIN(sequence)
          FROM sync_sequence
          WHERE operation_uuid IS NOT NULL
          GROUP BY operation_uuid, target_type, target_key
        );

      CREATE UNIQUE INDEX idx_sync_sequence_bootstrap_target_unique
        ON sync_sequence(project_uuid, target_type, target_key)
        WHERE operation_uuid IS NULL;

      CREATE UNIQUE INDEX idx_sync_sequence_operation_target_unique
        ON sync_sequence(operation_uuid, target_type, target_key)
      WHERE operation_uuid IS NOT NULL;
    `,
  },
  {
    version: 32,
    up: `
      CREATE TABLE plan_canonical (
        uuid TEXT NOT NULL PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        plan_id INTEGER NOT NULL,
        title TEXT,
        goal TEXT,
        details TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'in_progress', 'done', 'cancelled', 'deferred', 'needs_review')),
        priority TEXT
          CHECK(priority IN ('low', 'medium', 'high', 'urgent', 'maybe') OR priority IS NULL),
        branch TEXT,
        simple INTEGER,
        tdd INTEGER,
        discovered_from INTEGER,
        issue TEXT,
        pull_request TEXT,
        assigned_to TEXT,
        base_branch TEXT,
        temp INTEGER,
        docs TEXT,
        changed_files TEXT,
        plan_generated_at TEXT,
        review_issues TEXT,
        parent_uuid TEXT,
        epic INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        docs_updated_at TEXT,
        lessons_applied_at TEXT,
        note TEXT,
        base_commit TEXT,
        base_change_id TEXT,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX idx_plan_canonical_project_id ON plan_canonical(project_id);
      CREATE INDEX idx_plan_canonical_project_plan_id ON plan_canonical(project_id, plan_id);
      CREATE INDEX idx_plan_canonical_parent_uuid ON plan_canonical(parent_uuid);

      -- task_canonical intentionally mirrors plan_task.uuid's nullable column
      -- plus unique index quirk. SQLite permits multiple NULLs in a UNIQUE index.
      CREATE TABLE task_canonical (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_uuid TEXT NOT NULL REFERENCES plan_canonical(uuid) ON DELETE CASCADE,
        task_index INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0,
        uuid TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        UNIQUE(plan_uuid, task_index)
      );
      CREATE INDEX idx_task_canonical_plan_uuid ON task_canonical(plan_uuid);
      CREATE UNIQUE INDEX idx_task_canonical_uuid_unique ON task_canonical(uuid);

      CREATE TABLE plan_dependency_canonical (
        plan_uuid TEXT NOT NULL REFERENCES plan_canonical(uuid) ON DELETE CASCADE,
        depends_on_uuid TEXT NOT NULL,
        PRIMARY KEY(plan_uuid, depends_on_uuid)
      );

      CREATE TABLE plan_tag_canonical (
        plan_uuid TEXT NOT NULL REFERENCES plan_canonical(uuid) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        PRIMARY KEY(plan_uuid, tag)
      );
      CREATE INDEX idx_plan_tag_canonical_plan_uuid ON plan_tag_canonical(plan_uuid);

      CREATE TABLE project_setting_canonical (
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        setting TEXT NOT NULL,
        value TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT,
        updated_by_node TEXT,
        PRIMARY KEY (project_id, setting)
      );

      DROP TABLE IF EXISTS sync_pending_rollback;
    `,
    afterUp: backfillCanonicalTables,
  },
  {
    version: 33,
    up: `
      CREATE TABLE plan_artifact (
        uuid TEXT PRIMARY KEY,
        plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
        project_uuid TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        message TEXT,
        storage_path TEXT NOT NULL,
        deleted_at TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX idx_plan_artifact_plan_deleted
        ON plan_artifact(plan_uuid, deleted_at);
      CREATE INDEX idx_plan_artifact_created_at
        ON plan_artifact(created_at);

      CREATE TABLE artifact_transfer (
        artifact_uuid TEXT NOT NULL REFERENCES plan_artifact(uuid) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        direction TEXT NOT NULL CHECK(direction IN ('upload', 'download')),
        status TEXT NOT NULL CHECK(status IN ('pending', 'in_progress', 'succeeded', 'failed')),
        last_attempt_at TEXT,
        last_error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        succeeded_at TEXT,
        PRIMARY KEY (artifact_uuid, node_id, direction)
      );
    `,
  },
  {
    version: 34,
    up: `SELECT 1;`,
    afterUp: addSyncTombstonePlanUuidColumn,
  },
  {
    version: 35,
    up: `
      CREATE TABLE plan_artifact_canonical (
        uuid TEXT PRIMARY KEY,
        plan_uuid TEXT NOT NULL REFERENCES plan_canonical(uuid) ON DELETE CASCADE,
        project_uuid TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        message TEXT,
        storage_path TEXT NOT NULL,
        deleted_at TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX idx_plan_artifact_canonical_plan_deleted
        ON plan_artifact_canonical(plan_uuid, deleted_at);
      CREATE INDEX idx_plan_artifact_canonical_created_at
        ON plan_artifact_canonical(created_at);

      INSERT INTO plan_artifact_canonical (
        uuid,
        plan_uuid,
        project_uuid,
        filename,
        mime_type,
        size,
        sha256,
        message,
        storage_path,
        deleted_at,
        created_at,
        updated_at,
        revision
      )
      SELECT
        pa.uuid,
        pa.plan_uuid,
        pa.project_uuid,
        pa.filename,
        pa.mime_type,
        pa.size,
        pa.sha256,
        pa.message,
        pa.storage_path,
        pa.deleted_at,
        pa.created_at,
        pa.updated_at,
        pa.revision
      FROM plan_artifact pa
      JOIN plan_canonical pc ON pc.uuid = pa.plan_uuid;
    `,
  },
  {
    version: 36,
    up: `SELECT 1;`,
    afterUp: addBasePlanUuidColumns,
  },
  {
    version: 37,
    requiresFkOff: true,
    up: `SELECT 1;`,
    afterUp: addReviewPlanLinkage,
  },
  {
    version: 38,
    requiresFkOff: true,
    up: `SELECT 1;`,
    afterUp: rebuildReviewIssueForNoteSeverity,
  },
  {
    version: 39,
    up: `
      CREATE TABLE IF NOT EXISTS slack_user_map (
        workspace TEXT NOT NULL,
        github_login TEXT NOT NULL,
        slack_user_id TEXT NOT NULL,
        slack_display TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        PRIMARY KEY (workspace, github_login)
      );
    `,
    afterUp: (db: Database) => {
      if (
        tableExists(db, 'pr_review_request') &&
        !tableColumns(db, 'pr_review_request').has('notified_at')
      ) {
        db.exec('ALTER TABLE pr_review_request ADD COLUMN notified_at TEXT');
      }
    },
  },
  {
    version: 40,
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (
        tableExists(db, 'pr_review_request') &&
        !tableColumns(db, 'pr_review_request').has('request_version')
      ) {
        db.exec(
          'ALTER TABLE pr_review_request ADD COLUMN request_version INTEGER NOT NULL DEFAULT 0'
        );
      }
    },
  },
  {
    version: 41,
    requiresFkOff: true,
    up: `SELECT 1;`,
    afterUp: rebuildPlanStatusConstraintsForReviewed,
  },
  {
    version: 42,
    up: `
      CREATE TABLE IF NOT EXISTS github_app_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        app_id TEXT NOT NULL,
        private_key_path TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );

      CREATE TABLE IF NOT EXISTS github_app_installation (
        app_id TEXT NOT NULL,
        installation_id INTEGER NOT NULL,
        account_login TEXT,
        token TEXT,
        token_expires_at TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        PRIMARY KEY (app_id, installation_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_github_app_installation_account
        ON github_app_installation(app_id, account_login COLLATE NOCASE);

      CREATE TABLE IF NOT EXISTS github_app_project_installation (
        project_id INTEGER NOT NULL PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
        app_id TEXT NOT NULL,
        installation_id INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        FOREIGN KEY (app_id, installation_id)
          REFERENCES github_app_installation(app_id, installation_id)
          ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_github_app_project_installation_installation
        ON github_app_project_installation(app_id, installation_id);
    `,
  },
  {
    version: 43,
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (tableExists(db, 'plan_dependency')) {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_plan_dependency_depends_on_uuid
            ON plan_dependency(depends_on_uuid);
        `);
      }
    },
  },
  {
    version: 44,
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (!tableExists(db, 'pr_status')) {
        return;
      }

      const columns = tableColumns(db, 'pr_status');
      if (!columns.has('ready_at')) {
        db.run('ALTER TABLE pr_status ADD COLUMN ready_at TEXT');
      }
      if (!columns.has('state') || !columns.has('draft')) {
        return;
      }

      const readyAtSources = [
        columns.has('latest_commit_pushed_at') ? 'latest_commit_pushed_at' : null,
        columns.has('pr_updated_at') ? 'pr_updated_at' : null,
        columns.has('created_at') ? 'created_at' : null,
      ].filter((source): source is string => source !== null);
      const readyAtExpression =
        readyAtSources.length > 0 ? `COALESCE(${readyAtSources.join(', ')})` : 'NULL';
      db.run(`
        UPDATE pr_status
        SET ready_at = ${readyAtExpression}
        WHERE ready_at IS NULL
          AND state = 'open'
          AND draft = 0
      `);
    },
  },
  {
    version: 45,
    up: `
      CREATE TABLE IF NOT EXISTS slack_daily_digest_message (
        workspace TEXT NOT NULL,
        channel TEXT NOT NULL,
        repo_full_name TEXT NOT NULL,
        digest_date TEXT NOT NULL,
        slack_channel TEXT NOT NULL,
        slack_ts TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        PRIMARY KEY (workspace, channel, repo_full_name, digest_date)
      );
      CREATE INDEX IF NOT EXISTS idx_slack_daily_digest_message_date
        ON slack_daily_digest_message(workspace, digest_date);
    `,
  },
  {
    version: 46,
    up: `
      CREATE TABLE IF NOT EXISTS slack_review_request_message (
        pr_status_id INTEGER PRIMARY KEY REFERENCES pr_status(id) ON DELETE CASCADE,
        workspace TEXT NOT NULL,
        slack_channel TEXT NOT NULL,
        slack_ts TEXT NOT NULL,
        posted_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX IF NOT EXISTS idx_slack_review_request_message_posted_at
        ON slack_review_request_message(posted_at);
    `,
  },
  {
    version: 47,
    up: `
      CREATE TABLE IF NOT EXISTS job (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER REFERENCES project(id) ON DELETE CASCADE,
        job_type TEXT NOT NULL,
        plan_id INTEGER,
        plan_uuid TEXT,
        plan_title TEXT,
        pr_url TEXT,
        pr_number INTEGER,
        workspace_path TEXT,
        git_remote TEXT,
        status TEXT NOT NULL DEFAULT 'running'
          CHECK(status IN ('running', 'completed', 'failed')),
        started_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        finished_at TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX IF NOT EXISTS idx_job_project_id ON job(project_id);
      CREATE INDEX IF NOT EXISTS idx_job_created_at ON job(created_at);
    `,
  },
  {
    version: 48,
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (tableExists(db, 'project') && !tableColumns(db, 'project').has('sync_announced_at')) {
        // Machine-local marker: when set, this node has already told the main
        // node about the project (or learned it from the main node), so the
        // sync write router does not need to queue a bootstrap project.upsert.
        db.exec('ALTER TABLE project ADD COLUMN sync_announced_at TEXT');
      }
    },
  },
  {
    version: 49,
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (tableExists(db, 'job')) {
        const columns = tableColumns(db, 'job');
        if (!columns.has('build_sha')) {
          db.exec('ALTER TABLE job ADD COLUMN build_sha TEXT');
        }
        if (!columns.has('build_time')) {
          db.exec('ALTER TABLE job ADD COLUMN build_time TEXT');
        }
        if (!columns.has('binary_path')) {
          db.exec('ALTER TABLE job ADD COLUMN binary_path TEXT');
        }
      }
    },
  },
  {
    version: 50,
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (tableExists(db, 'plan') && !tableColumns(db, 'plan').has('structural_review_at')) {
        db.exec('ALTER TABLE plan ADD COLUMN structural_review_at TEXT');
      }
      if (
        tableExists(db, 'plan_canonical') &&
        !tableColumns(db, 'plan_canonical').has('structural_review_at')
      ) {
        db.exec('ALTER TABLE plan_canonical ADD COLUMN structural_review_at TEXT');
      }
    },
  },
  {
    version: 51,
    up: `
      CREATE TABLE IF NOT EXISTS inbox_item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER REFERENCES project(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        pr_url TEXT NOT NULL,
        pr_number INTEGER,
        repo TEXT,
        pr_title TEXT,
        actor TEXT,
        event_count INTEGER NOT NULL DEFAULT 1,
        summary TEXT,
        dedupe_key TEXT NOT NULL UNIQUE,
        first_event_at TEXT NOT NULL,
        last_event_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        read_at TEXT,
        dismissed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_item_project_last_event
        ON inbox_item(project_id, last_event_at);
      CREATE INDEX IF NOT EXISTS idx_inbox_item_read_at
        ON inbox_item(read_at);
    `,
  },
  {
    version: 52,
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (
        tableExists(db, 'pr_review_thread_comment') &&
        !tableColumns(db, 'pr_review_thread_comment').has('reply_to_comment_id')
      ) {
        db.exec('ALTER TABLE pr_review_thread_comment ADD COLUMN reply_to_comment_id TEXT');
      }
    },
  },
  {
    version: 53,
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (tableExists(db, 'pr_status') && !tableColumns(db, 'pr_status').has('base_sha')) {
        db.exec('ALTER TABLE pr_status ADD COLUMN base_sha TEXT');
      }
    },
  },
  {
    version: 54,
    requiresFkOff: true,
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      for (const table of ['plan', 'plan_canonical'] as const) {
        if (tableExists(db, table)) {
          rebuildPlanTableWithReviewedStatus(db, table, true);
        }
      }
      addReviewPlanLinkage(db);
    },
  },
  {
    version: 55,
    requiresFkOff: true,
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      for (const table of ['plan', 'plan_canonical'] as const) {
        if (tableExists(db, table)) {
          rebuildPlanTableWithReviewedStatus(db, table, true, true);
        }
      }
      addReviewPlanLinkage(db);
    },
  },
  {
    version: 56,
    requiresFkOff: true,
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      for (const table of ['plan', 'plan_canonical'] as const) {
        if (tableExists(db, table)) {
          rebuildPlanTableWithReviewedStatus(db, table, true, true, true);
        }
      }
      addReviewPlanLinkage(db);
    },
  },
  {
    version: 57,
    up: `
      CREATE TABLE IF NOT EXISTS review_blob (
        hash TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );

      CREATE TABLE IF NOT EXISTS review_file (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        old_path TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('changed', 'context')),
        change_type TEXT CHECK(change_type IN ('added', 'deleted', 'modified', 'renamed')),
        patch TEXT,
        old_blob_hash TEXT REFERENCES review_blob(hash),
        new_blob_hash TEXT REFERENCES review_blob(hash),
        UNIQUE(review_id, path)
      );
      CREATE INDEX IF NOT EXISTS idx_review_file_old_blob ON review_file(old_blob_hash);
      CREATE INDEX IF NOT EXISTS idx_review_file_new_blob ON review_file(new_blob_hash);

      CREATE TABLE IF NOT EXISTS review_viewed_item (
        review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
        item_kind TEXT NOT NULL CHECK(item_kind IN ('section', 'file')),
        item_key TEXT NOT NULL,
        viewed_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        PRIMARY KEY (review_id, item_kind, item_key)
      );
    `,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'review_issue')) {
        return;
      }
      const columns = db.prepare('PRAGMA table_info(review_issue)').all() as Array<{
        name: string;
      }>;
      if (!columns.some((column) => column.name === 'annotation_kind')) {
        db.run('ALTER TABLE review_issue ADD COLUMN annotation_kind TEXT');
      }
    },
  },
  {
    version: 58,
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'pr_status')) {
        return;
      }
      if (!tableColumns(db, 'pr_status').has('behind_by')) {
        db.exec('ALTER TABLE pr_status ADD COLUMN behind_by INTEGER');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS pr_shepherd (
          pr_status_id INTEGER PRIMARY KEY REFERENCES pr_status(id) ON DELETE CASCADE,
          source TEXT NOT NULL CHECK(source IN ('auto', 'manual')),
          enrolled_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          removed_at TEXT,
          notified_flags TEXT,
          updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
        );
      `);
    },
  },
  {
    version: 59,
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'pr_status')) {
        return;
      }
      if (!tableColumns(db, 'pr_status').has('merge_queue_enqueued_at')) {
        db.exec('ALTER TABLE pr_status ADD COLUMN merge_queue_enqueued_at TEXT');
      }
    },
  },
  {
    version: 60,
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'pr_shepherd') || !tableExists(db, 'project')) {
        return;
      }
      const shepherdColumns = tableColumns(db, 'pr_shepherd');
      if (!shepherdColumns.has('bot_enabled_at')) {
        db.exec('ALTER TABLE pr_shepherd ADD COLUMN bot_enabled_at TEXT');
      }
      if (!shepherdColumns.has('bot_snapshot')) {
        db.exec('ALTER TABLE pr_shepherd ADD COLUMN bot_snapshot TEXT');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS shepherd_bot_project (
          project_id INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
          running INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
        );

        CREATE TABLE IF NOT EXISTS shepherd_bot_run (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          status TEXT NOT NULL
            CHECK(status IN ('running', 'completed', 'failed', 'interrupted')),
          pid INTEGER,
          started_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          heartbeat_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          finished_at TEXT,
          summary TEXT,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_shepherd_bot_run_project
          ON shepherd_bot_run(project_id, started_at);

        CREATE TABLE IF NOT EXISTS shepherd_bot_trigger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          pr_status_id INTEGER REFERENCES pr_status(id) ON DELETE SET NULL,
          pr_url TEXT,
          kind TEXT NOT NULL,
          details TEXT,
          created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          due_at TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          run_id INTEGER REFERENCES shepherd_bot_run(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_shepherd_bot_trigger_pending
          ON shepherd_bot_trigger(project_id, run_id, due_at);

        CREATE TABLE IF NOT EXISTS shepherd_bot_action (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          run_id INTEGER REFERENCES shepherd_bot_run(id) ON DELETE SET NULL,
          pr_status_id INTEGER REFERENCES pr_status(id) ON DELETE SET NULL,
          pr_url TEXT,
          pr_number INTEGER,
          kind TEXT NOT NULL,
          head_sha TEXT,
          dedupe_key TEXT,
          reason TEXT,
          status TEXT NOT NULL
            CHECK(status IN ('requested', 'launched', 'rejected', 'failed', 'done')),
          result TEXT,
          created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
        );
        CREATE INDEX IF NOT EXISTS idx_shepherd_bot_action_project
          ON shepherd_bot_action(project_id, status, created_at);
      `);
    },
  },
  {
    version: 61,
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'workspace')) {
        return;
      }
      if (!tableColumns(db, 'workspace').has('disabled_at')) {
        db.exec('ALTER TABLE workspace ADD COLUMN disabled_at TEXT');
      }
    },
  },
  {
    version: 62,
    // pruneOldWebhookLogs filters on ingested_at. Without this index each prune scans the
    // full table, payloads included, while it holds the write lock.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (tableExists(db, 'webhook_log')) {
        db.exec(
          'CREATE INDEX IF NOT EXISTS idx_webhook_log_ingested_at ON webhook_log(ingested_at)'
        );
      }
    },
  },
  {
    version: 63,
    // The FIFO floor for each origin, so that old sync_operation rows can be pruned
    // without lowering MAX(local_sequence). See src/tim/sync/origin_watermark.ts.
    up: `
      CREATE TABLE IF NOT EXISTS sync_origin_watermark (
        origin_node_id TEXT PRIMARY KEY,
        terminal_through_sequence INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'sync_operation')) {
        return;
      }
      db.exec(`
        INSERT OR IGNORE INTO sync_origin_watermark (
          origin_node_id, terminal_through_sequence, updated_at
        )
        SELECT origin_node_id, MAX(local_sequence), ${SQL_NOW_ISO_UTC}
        FROM sync_operation
        WHERE status IN ('applied', 'conflict', 'rejected', 'cleared_rejected')
        GROUP BY origin_node_id
      `);
    },
  },
  {
    version: 64,
    // Large PR text (the PR description and the tim review guide comment). This is a
    // separate table so that the PR list queries, which read pr_status rows, do not load it.
    up: `
      CREATE TABLE IF NOT EXISTS pr_status_content (
        pr_status_id INTEGER PRIMARY KEY REFERENCES pr_status(id) ON DELETE CASCADE,
        body TEXT,
        review_guide_comment_id INTEGER,
        review_guide_comment_body TEXT,
        review_guide_comment_url TEXT,
        review_guide_comment_updated_at TEXT
      );
    `,
  },
  {
    version: 65,
    // The process that runs the job, so that a job whose process died without recording an
    // outcome can be marked as failed.
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (tableExists(db, 'job') && !tableColumns(db, 'job').has('pid')) {
        db.exec('ALTER TABLE job ADD COLUMN pid INTEGER');
      }
    },
  },
  {
    version: 66,
    // Issue triage bot. All local-only (no sync), like the shepherd bot tables.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'project')) {
        return;
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS triage_bot_run (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          status TEXT NOT NULL
            CHECK(status IN ('running', 'completed', 'failed', 'interrupted')),
          reason TEXT,
          pid INTEGER,
          started_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          heartbeat_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          finished_at TEXT,
          summary TEXT,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_triage_bot_run_project
          ON triage_bot_run(project_id, started_at);

        CREATE TABLE IF NOT EXISTS triage_candidate (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          run_id INTEGER REFERENCES triage_bot_run(id) ON DELETE SET NULL,
          source TEXT NOT NULL,
          item_key TEXT NOT NULL,
          url TEXT,
          title TEXT NOT NULL,
          rank INTEGER NOT NULL,
          reason TEXT,
          details TEXT,
          created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          UNIQUE(project_id, source, item_key)
        );
        CREATE INDEX IF NOT EXISTS idx_triage_candidate_project
          ON triage_candidate(project_id, rank);

        CREATE TABLE IF NOT EXISTS triage_ignored_item (
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          source TEXT NOT NULL,
          item_key TEXT NOT NULL,
          url TEXT,
          title TEXT,
          note TEXT,
          created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          PRIMARY KEY (project_id, source, item_key)
        );
      `);
    },
  },
  {
    version: 67,
    // Deferred triage items: the user wants to come back to them later. Local-only, like
    // the other triage tables.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'project')) {
        return;
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS triage_deferred_item (
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          source TEXT NOT NULL,
          item_key TEXT NOT NULL,
          url TEXT,
          title TEXT NOT NULL,
          reason TEXT,
          details TEXT,
          note TEXT,
          created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          PRIMARY KEY (project_id, source, item_key)
        );
      `);
    },
  },
  {
    version: 68,
    // Boardflow inbox. Local-only (no sync): each node polls Boardflow itself.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'project')) {
        return;
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS boardflow_inbox_thread (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          thread_key TEXT NOT NULL,
          thread_id TEXT,
          title TEXT NOT NULL,
          url TEXT NOT NULL,
          category TEXT,
          issue_identifier TEXT,
          issue_status TEXT,
          board_project_name TEXT,
          kind TEXT NOT NULL CHECK(kind IN ('conversation', 'issue', 'update')),
          prep_status TEXT NOT NULL DEFAULT 'none'
            CHECK(prep_status IN ('none', 'pending', 'running', 'ready', 'failed')),
          prep_pid INTEGER,
          prep_started_at TEXT,
          prep_heartbeat_at TEXT,
          prep_item_id INTEGER,
          prepared_item_id INTEGER,
          prep_error TEXT,
          summary TEXT,
          question TEXT,
          draft_reply TEXT,
          context_notes TEXT,
          needs_reply INTEGER,
          chat_id TEXT,
          reply_sent_at TEXT,
          reply_url TEXT,
          created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          UNIQUE(project_id, thread_key)
        );

        CREATE TABLE IF NOT EXISTS boardflow_inbox_item (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          thread_row_id INTEGER NOT NULL REFERENCES boardflow_inbox_thread(id) ON DELETE CASCADE,
          board_item_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          event_type TEXT,
          actor_label TEXT,
          message_id TEXT,
          excerpt TEXT,
          url TEXT NOT NULL,
          board_created_at TEXT NOT NULL,
          board_read_at TEXT,
          seen_at TEXT,
          acknowledged_at TEXT,
          created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
          UNIQUE(project_id, board_item_id)
        );
        CREATE INDEX IF NOT EXISTS idx_boardflow_inbox_item_thread
          ON boardflow_inbox_item(thread_row_id, acknowledged_at);
      `);
    },
  },
  {
    version: 69,
    // Boardflow inbox: a readable detail of each event, such as "In progress → In review".
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'boardflow_inbox_item')) {
        return;
      }
      const columns = db.prepare('PRAGMA table_info(boardflow_inbox_item)').all() as Array<{
        name: string;
      }>;
      if (!columns.some((column) => column.name === 'detail')) {
        db.exec('ALTER TABLE boardflow_inbox_item ADD COLUMN detail TEXT');
      }
    },
  },
  {
    version: 70,
    // Before GraphQL bot logins got the `[bot]` suffix, some bot reviews and review requests
    // were stored without it. Closed and merged PRs are not fetched again, so those rows stayed
    // and the bots showed in the reviewer picker. When the same login is also stored with the
    // suffix, it is a bot: add the suffix to the old rows.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      const loginColumns = [
        { table: 'pr_review', column: 'author' },
        { table: 'pr_review_request', column: 'reviewer' },
        { table: 'pr_review_thread_comment', column: 'author' },
      ].filter(({ table }) => tableExists(db, table));
      if (loginColumns.length === 0) {
        return;
      }

      const allLogins = loginColumns
        .map(({ table, column }) => `SELECT ${column} AS login FROM ${table}`)
        .join(' UNION ALL ');
      db.exec(`
        CREATE TEMP TABLE migration_bot_login AS
          SELECT DISTINCT LOWER(substr(login, 1, length(login) - 5)) AS base
          FROM (${allLogins})
          WHERE LOWER(login) LIKE '%[bot]' AND length(login) > 5
      `);
      try {
        for (const { table, column } of loginColumns) {
          // pr_review_request has a unique (pr_status_id, reviewer) index. A row that cannot be
          // renamed collides with a row that already has the suffix, so remove it.
          db.exec(`
            UPDATE OR IGNORE ${table}
              SET ${column} = ${column} || '[bot]'
              WHERE LOWER(${column}) IN (SELECT base FROM migration_bot_login)
          `);
          db.exec(`
            DELETE FROM ${table}
              WHERE LOWER(${column}) IN (SELECT base FROM migration_bot_login)
          `);
        }
      } finally {
        db.exec('DROP TABLE migration_bot_login');
      }
    },
  },
  {
    version: 71,
    // Boardflow inbox: the full text of the message of an item. The inbox excerpt is short.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'boardflow_inbox_item')) {
        return;
      }
      const columns = db.prepare('PRAGMA table_info(boardflow_inbox_item)').all() as Array<{
        name: string;
      }>;
      if (!columns.some((column) => column.name === 'message_body')) {
        db.exec('ALTER TABLE boardflow_inbox_item ADD COLUMN message_body TEXT');
      }
    },
  },
  {
    version: 72,
    // Boardflow issues delegated to the tim agent, from agent webhook events. Local-only (no sync):
    // each node reads the webhook relay itself.
    up: `
      CREATE TABLE IF NOT EXISTS boardflow_delegation (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL UNIQUE,
        issue_identifier TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        issue_status TEXT NOT NULL,
        agent_actor_id TEXT NOT NULL,
        delegated INTEGER NOT NULL DEFAULT 1,
        delegated_by TEXT,
        delegated_at TEXT,
        undelegated_at TEXT,
        last_event_id TEXT NOT NULL,
        last_event_type TEXT NOT NULL,
        last_event_seq INTEGER,
        last_event_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX IF NOT EXISTS idx_boardflow_delegation_delegated
        ON boardflow_delegation(delegated, updated_at);
    `,
  },
  {
    version: 73,
    // The delegation action that the person chose in Boardflow, the plan that tim made for the
    // issue, and the result of the action.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'boardflow_delegation')) {
        return;
      }
      const columns = new Set(
        (
          db.prepare('PRAGMA table_info(boardflow_delegation)').all() as Array<{ name: string }>
        ).map((column) => column.name)
      );
      for (const column of [
        'delegate_action',
        'delegate_action_label',
        'plan_uuid',
        'action_result',
      ]) {
        if (!columns.has(column)) {
          db.exec(`ALTER TABLE boardflow_delegation ADD COLUMN ${column} TEXT`);
        }
      }
    },
  },
  {
    version: 74,
    // The last removal of the PR from the merge queue, so that the shepherd bot can diagnose it.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'pr_status')) {
        return;
      }
      const columns = tableColumns(db, 'pr_status');
      for (const column of ['merge_queue_dequeued_at', 'merge_queue_dequeue_reason']) {
        if (!columns.has(column)) {
          db.exec(`ALTER TABLE pr_status ADD COLUMN ${column} TEXT`);
        }
      }
    },
  },
  {
    version: 75,
    // The auto-merge state of the PR on GitHub.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'pr_status')) {
        return;
      }
      const columns = tableColumns(db, 'pr_status');
      for (const column of ['auto_merge_enabled_at', 'auto_merge_method']) {
        if (!columns.has(column)) {
          db.exec(`ALTER TABLE pr_status ADD COLUMN ${column} TEXT`);
        }
      }
    },
  },
  {
    version: 76,
    // Agent runs for the Boardflow KB integration queue, from `kb_integration.queued` webhook
    // events. Local-only (no sync). The unique index permits one pending and one running row.
    up: `
      CREATE TABLE IF NOT EXISTS boardflow_kb_run (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        status TEXT NOT NULL
          CHECK(status IN ('pending', 'running', 'done', 'failed', 'skipped')),
        prompt TEXT NOT NULL,
        event_id TEXT,
        previous_item_ids TEXT,
        item_ids TEXT,
        pid INTEGER,
        started_at TEXT,
        heartbeat_at TEXT,
        finished_at TEXT,
        note TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_boardflow_kb_run_active
        ON boardflow_kb_run(status) WHERE status IN ('pending', 'running');
    `,
  },
  {
    version: 77,
    // Files marked as viewed on the Diff tab of the PR detail page. Local-only (no sync).
    up: `
      CREATE TABLE IF NOT EXISTS pr_viewed_file (
        pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        patch_hash TEXT NOT NULL,
        viewed_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        PRIMARY KEY (pr_status_id, path)
      );
    `,
  },
  {
    version: 78,
    // `manual` reviews hold the comments that the user writes on the Diff tab of the PR detail
    // page. There is one for each PR and head commit. Local-only (no sync).
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'review')) {
        return;
      }
      if (!tableColumns(db, 'review').has('kind')) {
        db.exec(
          `ALTER TABLE review ADD COLUMN kind TEXT NOT NULL DEFAULT 'generated'
             CHECK(kind IN ('generated', 'manual'))`
        );
      }
      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_review_manual
           ON review(pr_url, reviewed_sha) WHERE kind = 'manual'`
      );
    },
  },
  {
    version: 79,
    // Boardflow inbox: the pull request of a review request.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'boardflow_inbox_thread')) {
        return;
      }
      const columns = tableColumns(db, 'boardflow_inbox_thread');
      for (const [column, type] of [
        ['pr_repository', 'TEXT'],
        ['pr_number', 'INTEGER'],
        ['pr_github_url', 'TEXT'],
      ]) {
        if (!columns.has(column)) {
          db.exec(`ALTER TABLE boardflow_inbox_thread ADD COLUMN ${column} ${type}`);
        }
      }
    },
  },
  {
    version: 80,
    // Boardflow inbox: snooze, finished preparations that the user did not see, instructions for
    // a preparation, and the items that the stored results and the last chat cover.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      if (!tableExists(db, 'boardflow_inbox_thread') || !tableExists(db, 'boardflow_inbox_item')) {
        return;
      }
      const columns = tableColumns(db, 'boardflow_inbox_thread');
      for (const [column, type] of [
        ['prep_instructions', 'TEXT'],
        ['result_item_id', 'INTEGER'],
        ['prep_unseen', 'INTEGER NOT NULL DEFAULT 0'],
        ['prep_notify', 'INTEGER NOT NULL DEFAULT 0'],
        ['chat_item_id', 'INTEGER'],
        ['snoozed_until', 'TEXT'],
      ]) {
        if (!columns.has(column)) {
          db.exec(`ALTER TABLE boardflow_inbox_thread ADD COLUMN ${column} ${type}`);
        }
      }
      if (!tableColumns(db, 'boardflow_inbox_item').has('reopened_at')) {
        db.exec('ALTER TABLE boardflow_inbox_item ADD COLUMN reopened_at TEXT');
      }
      db.exec(`
        UPDATE boardflow_inbox_thread SET result_item_id = prepared_item_id
          WHERE summary IS NOT NULL AND prep_status != 'failed';
        UPDATE boardflow_inbox_thread SET chat_item_id = prepared_item_id
          WHERE chat_id IS NOT NULL;
        UPDATE boardflow_inbox_thread SET chat_id = NULL WHERE chat_id = 'failed';
      `);
    },
  },
  {
    version: 81,
    // Runs of `tim pr review-guide-comment`, so that a queued or running guide comment or
    // review is known to other processes. Local-only (no sync).
    up: `
      CREATE TABLE IF NOT EXISTS pr_review_guide_run (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_url TEXT NOT NULL,
        guide_status TEXT CHECK(guide_status IN ('queued', 'running', 'posted', 'failed')),
        review_status TEXT CHECK(review_status IN ('queued', 'running', 'posted', 'failed')),
        pid INTEGER,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX IF NOT EXISTS idx_pr_review_guide_run_pr_url ON pr_review_guide_run(pr_url);
    `,
  },
  {
    version: 82,
    // The review feedback that `tim pr fix` sessions handled. Local-only (no sync).
    up: `
      CREATE TABLE IF NOT EXISTS pr_fix_item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_url TEXT NOT NULL,
        job_id INTEGER REFERENCES job(id) ON DELETE SET NULL,
        outcome TEXT NOT NULL
          CHECK(outcome IN ('fixed', 'declined', 'needs_decision', 'duplicate')),
        source_key TEXT NOT NULL,
        item_number INTEGER NOT NULL,
        source_updated_at TEXT,
        thread_id TEXT,
        fix_branch TEXT NOT NULL,
        author TEXT,
        path TEXT,
        line INTEGER,
        title TEXT NOT NULL,
        original_text TEXT,
        action TEXT,
        behavior_change INTEGER NOT NULL DEFAULT 0,
        options TEXT,
        recommendation TEXT,
        context TEXT,
        duplicate_of TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        UNIQUE(pr_url, source_key, item_number)
      );
      CREATE INDEX IF NOT EXISTS idx_pr_fix_item_fix_branch ON pr_fix_item(fix_branch);
    `,
  },
  {
    version: 83,
    // The automatic review and fix session of a draft PR after an agent run, and the reason why
    // a review run failed. Local-only (no sync).
    up: `
      CREATE TABLE IF NOT EXISTS pr_draft_preparation (
        pr_status_id INTEGER PRIMARY KEY REFERENCES pr_status(id) ON DELETE CASCADE,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        plan_uuid TEXT,
        batch_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'requested'
          CHECK(state IN ('requested', 'reviewing', 'fixing', 'prepared', 'failed', 'ended')),
        error TEXT,
        agent_ended_at TEXT NOT NULL,
        review_attempts INTEGER NOT NULL DEFAULT 0,
        fix_started_at TEXT,
        prepared_at TEXT,
        ready_at TEXT,
        merged_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX IF NOT EXISTS idx_pr_draft_preparation_batch ON pr_draft_preparation(batch_id);
    `,
    afterUp: (db: Database): void => {
      if (!tableColumns(db, 'pr_review_guide_run').has('error')) {
        db.run('ALTER TABLE pr_review_guide_run ADD COLUMN error TEXT');
      }
    },
  },
  {
    version: 84,
    // `tim correct`: runs, copies of the review findings, and the mistake classes. Local-only (no
    // sync). `correct_finding` has no foreign key to `pr_status` or `plan`, because it is the copy
    // that stays after the PR cache cleanup deletes the review threads.
    up: `
      CREATE TABLE IF NOT EXISTS correct_run (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        status TEXT NOT NULL
          CHECK(status IN ('running', 'completed', 'failed', 'interrupted')),
        reason TEXT,
        pid INTEGER,
        started_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        heartbeat_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        finished_at TEXT,
        since TEXT NOT NULL,
        until TEXT,
        summary TEXT,
        report TEXT,
        report_data TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_correct_run_project
        ON correct_run(project_id, started_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_correct_run_active
        ON correct_run(project_id) WHERE status = 'running';

      CREATE TABLE IF NOT EXISTS correct_finding (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        finding_key TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('thread', 'issue', 'plan')),
        merged_keys TEXT NOT NULL DEFAULT '[]',
        occurrence_key TEXT NOT NULL,
        pr_url TEXT,
        pr_number INTEGER,
        pr_author TEXT,
        base_branch TEXT,
        head_branch TEXT,
        plan_uuid TEXT,
        url TEXT,
        path TEXT,
        line TEXT,
        reviewer TEXT NOT NULL,
        origin TEXT NOT NULL CHECK(origin IN ('human', 'agent')),
        origin_locked INTEGER NOT NULL,
        severity TEXT,
        category TEXT,
        text TEXT NOT NULL,
        diff_hunk TEXT,
        replies TEXT NOT NULL DEFAULT '[]',
        reviewed_sha TEXT,
        fix_sha TEXT,
        outcome TEXT NOT NULL
          CHECK(outcome IN ('fixed', 'incorrect', 'declined', 'deferred', 'unknown')),
        outcome_reason TEXT,
        outcome_source TEXT NOT NULL CHECK(outcome_source IN ('rule', 'model', 'none')),
        outcome_locked INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        label TEXT,
        is_finding INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        UNIQUE(project_id, finding_key)
      );
      CREATE INDEX IF NOT EXISTS idx_correct_finding_project_created
        ON correct_finding(project_id, created_at);

      CREATE TABLE IF NOT EXISTS correct_class (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'mistake'
          CHECK(kind IN ('mistake', 'review-rule', 'needs-decision')),
        title TEXT NOT NULL,
        description TEXT,
        state TEXT NOT NULL DEFAULT 'proposed'
          CHECK(state IN ('proposed', 'accepted', 'rejected', 'completed')),
        permanent INTEGER NOT NULL DEFAULT 0,
        user_context TEXT,
        prevention_level TEXT
          CHECK(prevention_level IN ('architecture', 'types', 'lint', 'test', 'docs')),
        proposal TEXT,
        plan_uuid TEXT,
        reserved_plan_uuid TEXT,
        decision_reason TEXT,
        decided_at TEXT,
        completed_at TEXT,
        first_run_id INTEGER REFERENCES correct_run(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX IF NOT EXISTS idx_correct_class_project
        ON correct_class(project_id, state);

      CREATE TABLE IF NOT EXISTS correct_class_finding (
        finding_id INTEGER PRIMARY KEY REFERENCES correct_finding(id) ON DELETE CASCADE,
        class_id INTEGER NOT NULL REFERENCES correct_class(id) ON DELETE CASCADE,
        repeat_of_finding_id INTEGER REFERENCES correct_finding(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_correct_class_finding_class
        ON correct_class_finding(class_id);
      CREATE INDEX IF NOT EXISTS idx_correct_class_finding_repeat
        ON correct_class_finding(repeat_of_finding_id);
    `,
  },
  {
    version: 85,
    requiresFkOff: true,
    // The inbox item of a `tim correct` report has no PR. All other kinds still need a PR URL.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => rebuildInboxItemTable(db, ['correct_report']),
  },
  {
    version: 86,
    // The structured result of each proof run. Local-only (no sync). `plan_uuid` has no foreign
    // key, because a projection rebuild can delete and insert the plan row.
    up: `
      CREATE TABLE IF NOT EXISTS proof_run (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        plan_uuid TEXT NOT NULL,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        overall TEXT NOT NULL,
        result_json TEXT NOT NULL,
        run_error TEXT,
        checked_commit TEXT,
        base_commit TEXT,
        patch_files_json TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX IF NOT EXISTS idx_proof_run_plan ON proof_run(plan_uuid, created_at DESC, id DESC);
    `,
  },
  {
    version: 87,
    // A gap that the user checked by hand, or a failure that the user accepted. Local-only (no
    // sync). One row for each plan, scenario, and check title; a new row replaces the earlier one.
    up: `
      CREATE TABLE IF NOT EXISTS proof_manual_check (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_uuid TEXT NOT NULL,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        scenario_id TEXT NOT NULL,
        check_title TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('checked', 'accepted')),
        note TEXT NOT NULL CHECK (length(trim(note)) > 0),
        run_id TEXT NOT NULL,
        scenario_checked_by_run_id TEXT,
        head_commit TEXT,
        base_commit TEXT,
        patch_files_json TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        UNIQUE (plan_uuid, scenario_id, check_title)
      );
    `,
  },
  {
    version: 88,
    // The draft preparation runs proof again for the tip PR of a batch: the state `proving` and
    // the column `proof_started_at`. `state` has a CHECK constraint, so the table is rebuilt.
    up: `SELECT 1;`,
    afterUp: rebuildPrDraftPreparationWithProving,
  },
  {
    version: 89,
    requiresFkOff: true,
    // Scheduled tasks: the definitions, the runs, and the proposals of the runs. Local-only (no
    // sync). A run has a copy of the settings that it uses, so that an edit does not change an
    // active run. The `type` of a proposal has no CHECK, so a new type needs no migration.
    // `inbox_item` is rebuilt, because the item of a run has no PR.
    up: `
      CREATE TABLE IF NOT EXISTS scheduled_task (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cron TEXT NOT NULL,
        timezone TEXT NOT NULL,
        output_schema TEXT,
        proposal_types TEXT NOT NULL DEFAULT '[]',
        notify_when_empty INTEGER NOT NULL DEFAULT 0,
        result_command TEXT,
        result_command_mode TEXT NOT NULL DEFAULT 'automatic'
          CHECK(result_command_mode IN ('automatic', 'manual')),
        executor TEXT NOT NULL,
        model TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_task_project ON scheduled_task(project_id);

      CREATE TABLE IF NOT EXISTS scheduled_task_run (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scheduled_task_id INTEGER NOT NULL REFERENCES scheduled_task(id) ON DELETE CASCADE,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'running'
          CHECK(status IN ('running', 'completed', 'failed', 'interrupted')),
        reason TEXT NOT NULL CHECK(reason IN ('schedule', 'manual')),
        prompt TEXT NOT NULL,
        output_schema TEXT,
        proposal_types TEXT NOT NULL,
        notify_when_empty INTEGER NOT NULL,
        result_command TEXT,
        result_command_mode TEXT NOT NULL,
        executor TEXT NOT NULL,
        model TEXT,
        pid INTEGER,
        started_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        heartbeat_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        finished_at TEXT,
        summary TEXT,
        nothing_to_report INTEGER NOT NULL DEFAULT 0,
        data TEXT,
        error TEXT,
        command_pid INTEGER,
        command_started_at TEXT,
        command_finished_at TEXT,
        command_exit_code INTEGER,
        command_output TEXT,
        command_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_task_run_task
        ON scheduled_task_run(scheduled_task_id, id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_task_run_active
        ON scheduled_task_run(project_id) WHERE status = 'running';

      CREATE TABLE IF NOT EXISTS scheduled_task_proposal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES scheduled_task_run(id) ON DELETE CASCADE,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        original_payload TEXT NOT NULL,
        edited_payload TEXT,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK(state IN ('pending', 'applying', 'applied', 'dismissed')),
        result TEXT,
        error TEXT,
        open_request TEXT,
        claimed_at TEXT,
        decided_at TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_task_proposal_run
        ON scheduled_task_proposal(run_id);
      CREATE INDEX IF NOT EXISTS idx_scheduled_task_proposal_state
        ON scheduled_task_proposal(state, project_id);
    `,
    afterUp: (db: Database): void =>
      rebuildInboxItemTable(db, ['correct_report', 'scheduled_task_result']),
  },
  {
    version: 90,
    // Node sync was removed: drop the peer list, the peer cursors, and the artifact transfer
    // state. No other table refers to these tables, so the drops do not cascade.
    up: `
      DROP TABLE IF EXISTS artifact_transfer;
      DROP TABLE IF EXISTS tim_node_cursor;
      DROP TABLE IF EXISTS tim_node;
    `,
  },
  {
    version: 91,
    // The marker of the removed project announcements. No index, trigger, or constraint uses it.
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (tableExists(db, 'project') && tableColumns(db, 'project').has('sync_announced_at')) {
        db.exec('ALTER TABLE project DROP COLUMN sync_announced_at');
      }
    },
  },
  {
    version: 92,
    // The operation log keeps only applied operations, and an operation has no sequence. Rejected
    // writes and conflicts are not stored. sync_operation_plan_ref has a foreign key to
    // sync_operation, so it must go first. sync_tombstone stays.
    up: `
      DROP TABLE IF EXISTS sync_operation_plan_ref;
      DROP TABLE IF EXISTS sync_conflict;
      DROP TABLE IF EXISTS sync_sequence;
      DROP TABLE IF EXISTS tim_node_sequence;
      DROP TABLE IF EXISTS sync_origin_watermark;
    `,
    afterUp: rebuildSyncOperationAsAppliedLog,
  },
  {
    version: CANONICAL_TABLE_REMOVAL_VERSION,
    // The second copy of the plan data. runMigrations() first makes sure that these tables have no
    // data that the other tables do not have. plan_canonical is the parent of three of the tables,
    // so it must go last.
    up: `
      DROP TABLE IF EXISTS plan_artifact_canonical;
      DROP TABLE IF EXISTS plan_tag_canonical;
      DROP TABLE IF EXISTS plan_dependency_canonical;
      DROP TABLE IF EXISTS task_canonical;
      DROP TABLE IF EXISTS plan_canonical;
      DROP TABLE IF EXISTS project_setting_canonical;
    `,
  },
  {
    version: 94,
    // Plans are no longer assigned to workspaces. A plan is active in a workspace only while the
    // workspace is locked and its plan_id names the plan.
    up: `
      DROP INDEX IF EXISTS idx_assignment_workspace_id;
      DROP TABLE IF EXISTS assignment;
    `,
  },
  {
    version: 95,
    // Hosts: the server itself and the remote machines that run `tim runner`. Only the hash of a
    // runner token is stored. `report_json` is the latest project and workspace report of the host.
    up: `
      CREATE TABLE IF NOT EXISTS host (
        host_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        platform TEXT,
        version TEXT,
        protocol_version INTEGER,
        token_hash TEXT UNIQUE,
        token_created_at TEXT,
        revoked_at TEXT,
        last_seen_at TEXT,
        last_connected_at TEXT,
        last_error TEXT,
        last_error_at TEXT,
        report_json TEXT,
        report_at TEXT,
        ephemeral INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
    `,
  },
  {
    version: 96,
    // The directories of the last directory chats that the web interface started on each host.
    up: `
      CREATE TABLE IF NOT EXISTS recent_directory (
        host_id TEXT NOT NULL,
        path TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        PRIMARY KEY (host_id, path)
      );
    `,
  },
  {
    version: 97,
    // Project metadata: name, description, kind, origin, and archive time. Values are checked in
    // the write path (a CHECK would need a table rebuild). The unique name index is made after the
    // backfill gives each name.
    up: `SELECT 1;`,
    afterUp: addProjectMetadataColumns,
  },
  {
    version: 98,
    // Projects without an origin remote get the stable ID `local__<uuid>`, and their known
    // location becomes the primary workspace, so that the lookup by workspace path finds them.
    up: `SELECT 1;`,
    afterUp: convertProjectsWithoutRemoteToLocalIds,
  },
  {
    version: 99,
    // Runner locations are server-owned host data. The server location remains the primary
    // workspace, so this table stores runner locations only.
    up: `
      CREATE TABLE IF NOT EXISTS project_host_location (
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        host_id TEXT NOT NULL REFERENCES host(host_id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        state TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        PRIMARY KEY (project_id, host_id)
      );
    `,
  },
  {
    version: 100,
    // The runner host of a scheduled task run. Null is the server. There is no foreign key: the
    // history of the runs must stay when the host is removed.
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (
        tableExists(db, 'scheduled_task_run') &&
        !tableColumns(db, 'scheduled_task_run').has('host_id')
      ) {
        db.exec('ALTER TABLE scheduled_task_run ADD COLUMN host_id TEXT');
      }
    },
  },
  {
    version: 101,
    // Chats that an agent started, or that can use the session tools. `host_id` has no foreign key:
    // the record must stay when the host is removed. `last_result_seq` and `notified_seq` are
    // output sequence numbers of the session.
    up: `
      CREATE TABLE IF NOT EXISTS launched_chat (
        chat_id TEXT PRIMARY KEY,
        parent_chat_id TEXT,
        host_id TEXT,
        project_id INTEGER REFERENCES project(id) ON DELETE SET NULL,
        title TEXT,
        session_access TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        ended_at TEXT,
        last_result TEXT,
        last_result_characters INTEGER,
        last_result_seq INTEGER,
        notified_seq INTEGER NOT NULL DEFAULT 0,
        notified_prompts TEXT NOT NULL DEFAULT '[]',
        end_notified INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_launched_chat_parent ON launched_chat(parent_chat_id);
    `,
  },
  {
    version: 102,
    // The state of the plan data that a remote host copied from the server. `project_uuid` has no
    // foreign key, because the merge of a project snapshot can change the UUID of a project.
    up: `
      CREATE TABLE IF NOT EXISTS plan_copy_project (
        project_uuid TEXT PRIMARY KEY,
        version TEXT,
        generation INTEGER NOT NULL DEFAULT 0,
        last_refreshed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS plan_copy_plan (
        plan_uuid TEXT PRIMARY KEY REFERENCES plan(uuid) ON DELETE CASCADE,
        project_uuid TEXT NOT NULL,
        version_token TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plan_copy_plan_project ON plan_copy_plan(project_uuid);
    `,
  },
  {
    version: 103,
    // The results that a remote host did not send to the server yet, and the UUID and the host of
    // each job. Null in `host_id` is this machine. There is no foreign key: the jobs must stay when
    // the host is removed. `send_to_server` is 1 only for a job that started on a remote host after
    // this migration. The existing jobs get 0, so they are never sent, also when they change later.
    up: `
      CREATE TABLE IF NOT EXISTS pending_result (
        kind TEXT NOT NULL,
        record_uuid TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        last_error TEXT,
        PRIMARY KEY (kind, record_uuid)
      );
    `,
    afterUp: (db: Database) => {
      if (!tableExists(db, 'job') || tableColumns(db, 'job').has('uuid')) {
        return;
      }
      db.exec(`
        ALTER TABLE job ADD COLUMN uuid TEXT;
        ALTER TABLE job ADD COLUMN host_id TEXT;
        ALTER TABLE job ADD COLUMN send_to_server INTEGER NOT NULL DEFAULT 0;
        UPDATE job
        SET uuid = lower(hex(randomblob(4))) || '-' ||
          lower(hex(randomblob(2))) || '-4' ||
          substr(lower(hex(randomblob(2))), 2) || '-' ||
          substr('89ab', (random() & 3) + 1, 1) ||
          substr(lower(hex(randomblob(2))), 2) || '-' ||
          lower(hex(randomblob(6)));
        CREATE UNIQUE INDEX idx_job_uuid_unique ON job(uuid);
      `);
    },
  },
  {
    version: 104,
    // The UUID of each review. It names the review in the requests of a remote host. The existing
    // reviews get no entry in `pending_result`, so they are never sent.
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (!tableExists(db, 'review') || tableColumns(db, 'review').has('uuid')) {
        return;
      }
      db.exec(`
        ALTER TABLE review ADD COLUMN uuid TEXT;
        UPDATE review
        SET uuid = lower(hex(randomblob(4))) || '-' ||
          lower(hex(randomblob(2))) || '-4' ||
          substr(lower(hex(randomblob(2))), 2) || '-' ||
          substr('89ab', (random() & 3) + 1, 1) ||
          substr(lower(hex(randomblob(2))), 2) || '-' ||
          lower(hex(randomblob(6)));
        CREATE UNIQUE INDEX idx_review_uuid_unique ON review(uuid);
      `);
    },
  },
  {
    version: 105,
    // A proof run UUID names the same run on a remote host and on the server.
    up: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_proof_run_run_id_unique ON proof_run(run_id);',
  },
  {
    version: 106,
    // The launch that started a job. It connects a launch to its job across machines.
    up: `SELECT 1;`,
    afterUp: (db: Database) => {
      if (!tableExists(db, 'job') || tableColumns(db, 'job').has('launch_request_id')) return;
      db.exec('ALTER TABLE job ADD COLUMN launch_request_id TEXT;');
    },
  },
  {
    version: 107,
    // Launches on runner hosts that are not finished. They stay reserved after a server restart.
    up: `
      CREATE TABLE IF NOT EXISTS launch_reservation (
        request_id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        host_name TEXT,
        command TEXT NOT NULL,
        plan_uuids TEXT NOT NULL,
        pr_urls TEXT NOT NULL,
        hold_until_session_ends INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `,
    afterUp: (db: Database) => {
      if (!tableExists(db, 'job')) return;
      db.exec('CREATE INDEX IF NOT EXISTS idx_job_launch_request_id ON job(launch_request_id);');
    },
  },
  {
    version: 108,
    // Agent runs of the auto-run scheduler that did not end yet.
    up: `
      CREATE TABLE IF NOT EXISTS auto_run_launch (
        request_id TEXT PRIMARY KEY,
        plan_uuid TEXT NOT NULL UNIQUE,
        project_id INTEGER NOT NULL,
        host_id TEXT,
        started_at TEXT NOT NULL,
        last_evidence_at TEXT NOT NULL,
        job_uuid TEXT
      );
    `,
  },
  {
    version: 109,
    // Draft preparation on runner hosts: the origin host of a preparation, the launch of its
    // current step, the host of a review run, and the review result that a runner sends.
    up: `
      CREATE TABLE IF NOT EXISTS draft_review_result (
        launch_request_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
    `,
    afterUp: (db: Database) => {
      const columns: Array<[table: string, column: string]> = [
        ['pr_draft_preparation', 'host_id'],
        ['pr_draft_preparation', 'step_host_id'],
        ['pr_draft_preparation', 'launch_request_id'],
        ['pr_draft_preparation', 'step_confirmed_at'],
        ['pr_draft_preparation', 'wait_reason'],
        ['pr_review_guide_run', 'host_id'],
        ['pr_review_guide_run', 'launch_request_id'],
      ];
      for (const [table, column] of columns) {
        if (tableExists(db, table) && !tableColumns(db, table).has(column)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT;`);
        }
      }
    },
  },
  {
    version: 110,
    // The registry of managed machines and their launches (`src/tim/db/managed_machine.ts`).
    // The rows are history and record who owns a provider resource, so nothing cascades to them.
    // `host_id`, `plan_uuid`, `job_uuid`, and `session_id` have no foreign key: the row must keep
    // the value after the host, plan, job, or session is removed.
    up: `
      CREATE TABLE IF NOT EXISTS managed_machine (
        id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL,
        resource_name TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        provider_id TEXT,
        host_id TEXT,
        project_id INTEGER REFERENCES project(id) ON DELETE SET NULL,
        phase TEXT NOT NULL,
        idle_deadline_at TEXT,
        deletion_deadline_at TEXT,
        setup_script_path TEXT,
        setup_script_hash TEXT,
        last_error TEXT,
        last_error_at TEXT,
        phase_changed_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        destroyed_at TEXT,
        UNIQUE (provider, resource_name)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_managed_machine_host
        ON managed_machine(host_id) WHERE host_id IS NOT NULL AND phase <> 'destroyed';

      CREATE TABLE IF NOT EXISTS managed_launch (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        project_id INTEGER REFERENCES project(id) ON DELETE SET NULL,
        target_json TEXT NOT NULL,
        request_json TEXT NOT NULL,
        state TEXT NOT NULL,
        machine_id TEXT REFERENCES managed_machine(id),
        plan_uuid TEXT,
        action TEXT,
        job_uuid TEXT,
        session_id TEXT,
        workspace_ref TEXT,
        delivery_status TEXT NOT NULL,
        last_error TEXT,
        last_error_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        assigned_at TEXT,
        finished_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_managed_launch_active_machine
        ON managed_launch(machine_id) WHERE state IN ('assigned', 'running', 'unknown');
      CREATE INDEX IF NOT EXISTS idx_managed_launch_machine ON managed_launch(machine_id, id);
      CREATE INDEX IF NOT EXISTS idx_managed_launch_queue ON managed_launch(provider, state, id);
    `,
  },
  {
    version: 111,
    up: `
      ALTER TABLE managed_launch ADD COLUMN publication_status TEXT NOT NULL DEFAULT 'pending';
      ALTER TABLE managed_launch ADD COLUMN publication_error TEXT;
      ALTER TABLE managed_launch ADD COLUMN results_status TEXT NOT NULL DEFAULT 'pending';
      ALTER TABLE managed_launch ADD COLUMN results_error TEXT;
      ALTER TABLE managed_launch ADD COLUMN delivery_reported_at TEXT;
      UPDATE managed_launch SET publication_status = delivery_status, results_status = delivery_status;
    `,
  },
  {
    version: 112,
    // The last successful step of a managed launch (`src/tim/launch/managed_steps.ts`).
    up: `
      ALTER TABLE managed_launch ADD COLUMN last_step TEXT;
    `,
  },
  {
    version: 113,
    // Long-lived agent conversations (`src/tim/db/agent_conversation.ts`).
    up: `
      CREATE TABLE agent_identity (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
        project_uuid TEXT REFERENCES project(uuid) ON UPDATE CASCADE ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        CHECK ((scope = 'global') = (project_uuid IS NULL))
      );
      CREATE UNIQUE INDEX agent_identity_global ON agent_identity(scope) WHERE scope = 'global';
      CREATE UNIQUE INDEX agent_identity_project ON agent_identity(project_uuid);

      CREATE TABLE agent_conversation (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agent_identity(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('main', 'task')),
        title TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        working_directory TEXT NOT NULL,
        native_id TEXT,
        chat_id TEXT,
        bound_at TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE UNIQUE INDEX agent_conversation_main ON agent_conversation(agent_id)
        WHERE kind = 'main';
      CREATE UNIQUE INDEX agent_conversation_chat ON agent_conversation(chat_id)
        WHERE chat_id IS NOT NULL;

      CREATE TABLE agent_message (
        conversation_id TEXT NOT NULL REFERENCES agent_conversation(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        source TEXT NOT NULL,
        source_ref TEXT,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        PRIMARY KEY (conversation_id, seq)
      );
    `,
  },
  {
    version: 114,
    // A turn of an agent conversation that did not end. It shows interrupted work after a restart.
    up: `
      ALTER TABLE agent_conversation ADD COLUMN turn_in_progress INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 115,
    // The failure of an agent conversation, and archived conversations. An agent has one main
    // conversation that is not archived.
    up: `
      ALTER TABLE agent_conversation ADD COLUMN last_error TEXT;
      ALTER TABLE agent_conversation ADD COLUMN archived_at TEXT;
      DROP INDEX agent_conversation_main;
      CREATE UNIQUE INDEX agent_conversation_main ON agent_conversation(agent_id)
        WHERE kind = 'main' AND archived_at IS NULL;
    `,
  },
  {
    version: 116,
    // The archived agent conversation that a conversation replaced.
    up: `
      ALTER TABLE agent_conversation ADD COLUMN replaces_id TEXT;
    `,
  },
  {
    version: 117,
    // The provider and model of the new conversations of an agent. A null provider means Codex.
    up: `
      ALTER TABLE agent_identity ADD COLUMN default_provider TEXT;
      ALTER TABLE agent_identity ADD COLUMN default_model TEXT;
    `,
  },
  {
    version: 118,
    // The agent identity of the chat of an agent conversation. No foreign key: the ID of a deleted
    // identity must stay non-null, so that the row never becomes an ordinary grant.
    up: `
      ALTER TABLE launched_chat ADD COLUMN agent_id TEXT;
    `,
  },
  {
    version: 119,
    // The requests that the overseer sent to project agents. No foreign key for the project, and a
    // deleted target only clears its column, so that an open request fails and is not lost.
    up: `
      CREATE TABLE agent_request (
        id TEXT PRIMARY KEY,
        origin_conversation_id TEXT NOT NULL
          REFERENCES agent_conversation(id) ON DELETE CASCADE,
        project_uuid TEXT NOT NULL,
        target_conversation_id TEXT REFERENCES agent_conversation(id) ON DELETE SET NULL,
        content TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'failed')),
        reply TEXT,
        delivered_at TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX agent_request_target ON agent_request(target_conversation_id);
      CREATE INDEX agent_request_origin ON agent_request(origin_conversation_id);
    `,
  },
  {
    version: 120,
    // The protected actions that an agent proposed, and the decision of the user for each of them.
    up: `
      CREATE TABLE agent_approval (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agent_identity(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES agent_conversation(id) ON DELETE CASCADE,
        operation TEXT NOT NULL,
        payload TEXT NOT NULL,
        targets TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (
          state IN ('pending', 'approved', 'completed', 'failed', 'stale', 'rejected', 'expired')
        ),
        result TEXT,
        decided_at TEXT,
        delivered_at TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX agent_approval_conversation ON agent_approval(conversation_id);
    `,
  },
  {
    version: 121,
    // The plan action launches that an agent conversation requested. The request ID is the ID of
    // the launch reservation, or of the managed launch.
    up: `
      CREATE TABLE agent_plan_launch (
        request_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES agent_conversation(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        plan_uuid TEXT NOT NULL,
        action TEXT NOT NULL,
        caller_request_id TEXT,
        host_id TEXT,
        state TEXT NOT NULL CHECK (
          state IN ('queued', 'unconfirmed', 'running', 'finished', 'failed', 'cancelled')
        ),
        session_id TEXT,
        job_uuid TEXT,
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
      );
      CREATE INDEX agent_plan_launch_conversation ON agent_plan_launch(conversation_id);
    `,
  },
  {
    version: 122,
    // Agents also start PR actions. A launch has a plan or a pull request as its target.
    up: `
      CREATE TABLE agent_launch (
        request_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES agent_conversation(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        plan_uuid TEXT,
        pr_number INTEGER,
        pr_url TEXT,
        action TEXT NOT NULL,
        caller_request_id TEXT,
        host_id TEXT,
        state TEXT NOT NULL CHECK (
          state IN ('queued', 'unconfirmed', 'running', 'finished', 'failed', 'cancelled')
        ),
        session_id TEXT,
        job_uuid TEXT,
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        CHECK ((plan_uuid IS NULL) <> (pr_number IS NULL)),
        CHECK ((pr_number IS NULL) = (pr_url IS NULL))
      );
      INSERT INTO agent_launch
        (request_id, conversation_id, chat_id, project_id, plan_uuid, action, caller_request_id,
         host_id, state, session_id, job_uuid, result, error, created_at, updated_at)
      SELECT request_id, conversation_id, chat_id, project_id, plan_uuid, action, caller_request_id,
             host_id, state, session_id, job_uuid, result, error, created_at, updated_at
        FROM agent_plan_launch;
      DROP TABLE agent_plan_launch;
      CREATE INDEX agent_launch_conversation ON agent_launch(conversation_id);
    `,
  },
  {
    version: 123,
    // The conversation that started a child chat, and its prompt, for the related work list. The
    // parent chat ID alone changes when a conversation gets a new process or is replaced.
    up: `
      ALTER TABLE launched_chat ADD COLUMN parent_conversation_id TEXT;
      ALTER TABLE launched_chat ADD COLUMN prompt TEXT;
      UPDATE launched_chat SET parent_conversation_id =
        (SELECT id FROM agent_conversation WHERE chat_id = launched_chat.parent_chat_id)
        WHERE parent_chat_id IS NOT NULL;
      CREATE INDEX launched_chat_parent_conversation ON launched_chat(parent_conversation_id);
    `,
  },
  {
    version: 124,
    // The reports to agent conversations (`src/tim/db/agent_event.ts`). Launches that ended before
    // this get a delivered row, so they are not reported. `event_turn` marks a turn that tim
    // started for an event, and `attribution` gives the links of an event message.
    up: `
      CREATE TABLE agent_event_delivery (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES agent_conversation(id) ON DELETE CASCADE,
        event_key TEXT NOT NULL UNIQUE,
        content TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        attribution TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        delivered_at TEXT
      );
      CREATE INDEX agent_event_delivery_pending ON agent_event_delivery(conversation_id)
        WHERE delivered_at IS NULL;
      INSERT INTO agent_event_delivery
        (id, conversation_id, event_key, content, sender_name, delivered_at)
      SELECT lower(hex(randomblob(16))), conversation_id,
             'launch:' || request_id || ':' || state, '', 'tim', ${SQL_NOW_ISO_UTC}
        FROM agent_launch WHERE state IN ('finished', 'failed', 'cancelled');
      ALTER TABLE agent_conversation ADD COLUMN event_turn INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_message ADD COLUMN attribution TEXT;
    `,
  },
  {
    version: 125,
    // The transitions of project objects that agents can report (`src/tim/db/project_event.ts`),
    // and the event selection of the overseer.
    up: `
      CREATE TABLE project_event (
        event_key TEXT PRIMARY KEY,
        project_id INTEGER REFERENCES project(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        object_key TEXT NOT NULL,
        subject TEXT NOT NULL,
        status TEXT NOT NULL,
        link TEXT NOT NULL,
        work_href TEXT NOT NULL,
        work_label TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        routed_at TEXT,
        delivery_id TEXT REFERENCES agent_event_delivery(id) ON DELETE SET NULL
      );
      CREATE INDEX project_event_pending ON project_event(created_at) WHERE routed_at IS NULL;
      CREATE INDEX project_event_object ON project_event(object_key, category);
      ALTER TABLE agent_identity ADD COLUMN event_settings TEXT;
    `,
  },
  {
    version: 126,
    // A request that the overseer sent in a turn that tim started for an event.
    up: `
      ALTER TABLE agent_request ADD COLUMN from_event INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 127,
    // Unread reports of agent conversations. A report is a response of the agent in a turn that
    // tim started for an event. `report_from_seq` is the message that started such a turn.
    up: `
      ALTER TABLE agent_conversation ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_conversation ADD COLUMN report_from_seq INTEGER;
      ALTER TABLE agent_conversation ADD COLUMN turn_escalated INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_message ADD COLUMN is_report INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 128,
    // Keep a plan's host ID even when a host is later removed, so the plan cannot silently route elsewhere.
    up: `SELECT 1;`,
    afterUp: (db: Database): void => {
      const columns = db.prepare("PRAGMA table_info('plan')").all() as Array<{ name: string }>;
      if (!columns.some((column) => column.name === 'host_id')) {
        db.exec('ALTER TABLE plan ADD COLUMN host_id TEXT');
      }
    },
  },
  {
    version: 129,
    // The status that a project agent shows to the user. It is local and not synced.
    up: `
      CREATE TABLE IF NOT EXISTS project_agent_status (
        project_id INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      -- The plans that started and that the web server did not handle yet. The triggers see each
      -- write of a plan, from the commands of any process and from sync.
      CREATE TABLE IF NOT EXISTS plan_start_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_uuid TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TRIGGER IF NOT EXISTS plan_start_event_after_insert
      AFTER INSERT ON plan WHEN NEW.status = 'in_progress'
      BEGIN
        INSERT INTO plan_start_event (plan_uuid) VALUES (NEW.uuid);
      END;
      CREATE TRIGGER IF NOT EXISTS plan_start_event_after_update
      AFTER UPDATE OF status ON plan
      WHEN NEW.status = 'in_progress' AND OLD.status IS NOT 'in_progress'
      BEGIN
        INSERT INTO plan_start_event (plan_uuid) VALUES (NEW.uuid);
      END;
    `,
  },
];

const WORKSPACE_ID_PREFIX = 'workspace:';

/**
 * Converts projects without a remote (folder-name IDs and `workspace:<path>` fallback IDs) to
 * `local__<uuid>`. Plans, settings, and other rows keep their `project_id`, so they stay. IDs with
 * a `__` separator come from a remote (`host__owner__repo`), even when `remote_url` was never
 * stored, so they do not change.
 *
 * The external storage directory under the old ID is renamed. File errors are logged and do not
 * fail the migration.
 */
function convertProjectsWithoutRemoteToLocalIds(db: Database): void {
  if (!tableExists(db, 'project') || !tableExists(db, 'workspace')) {
    return;
  }

  const rows = db
    .prepare(
      `
        SELECT id, uuid, repository_id, name, last_git_root, external_config_path, external_tasks_dir
        FROM project
        WHERE remote_url IS NULL
          AND substr(repository_id, 1, 7) != 'local__'
          AND (
            substr(repository_id, 1, ${WORKSPACE_ID_PREFIX.length}) = '${WORKSPACE_ID_PREFIX}'
            OR instr(repository_id, '__') = 0
          )
        ORDER BY id
      `
    )
    .all() as Array<{
    id: number;
    uuid: string;
    repository_id: string;
    name: string | null;
    last_git_root: string | null;
    external_config_path: string | null;
    external_tasks_dir: string | null;
  }>;

  const storageBaseDir = path.join(getTimConfigRoot(), 'repositories');
  const username = getProjectNameUsername();
  const updateProjectRow = db.prepare(
    `
      UPDATE project
      SET repository_id = ?, name = ?, last_git_root = ?, external_config_path = ?,
        external_tasks_dir = ?, updated_at = ${SQL_NOW_ISO_UTC}
      WHERE id = ?
    `
  );

  for (const row of rows) {
    const oldId = row.repository_id;
    const newId = `local__${row.uuid}`;
    const isWorkspaceId = oldId.startsWith(WORKSPACE_ID_PREFIX);
    const location = isWorkspaceId ? oldId.slice(WORKSPACE_ID_PREFIX.length) : row.last_git_root;

    // The old name came from the ID. Keep it, because a name derived from `local__` means nothing.
    const name =
      row.name ??
      pickUniqueProjectName(
        db,
        isWorkspaceId
          ? path.basename(location ?? '') || 'project'
          : deriveProjectNameFromRepositoryId(oldId, username),
        row.id
      );

    const renamed = renameExternalStorageDir(storageBaseDir, oldId, newId);
    const movePath = (value: string | null): string | null => {
      if (!renamed || !value) {
        return value;
      }
      const oldDir = path.join(storageBaseDir, oldId);
      return value === oldDir || value.startsWith(oldDir + path.sep)
        ? path.join(storageBaseDir, newId, value.slice(oldDir.length))
        : value;
    };

    updateProjectRow.run(
      newId,
      name,
      row.last_git_root ?? location ?? null,
      movePath(row.external_config_path),
      movePath(row.external_tasks_dir),
      row.id
    );

    if (location) {
      recordMigratedPrimaryWorkspace(db, row.id, location);
    }
  }
}

/** Renames `<base>/<old id>` to `<base>/<new id>`. Returns true when the directory was moved. */
function renameExternalStorageDir(baseDir: string, oldId: string, newId: string): boolean {
  // `workspace:<path>` IDs contain slashes, so no storage directory exists under that name.
  if (oldId.includes('/') || oldId.includes(path.sep)) {
    return false;
  }
  const oldDir = path.join(baseDir, oldId);
  const newDir = path.join(baseDir, newId);
  try {
    if (!fs.existsSync(oldDir) || fs.existsSync(newDir)) {
      return false;
    }
    fs.renameSync(oldDir, newDir);
    return true;
  } catch (error) {
    warn(`Could not rename tim storage directory ${oldDir} to ${newDir}: ${String(error)}`);
    return false;
  }
}

/**
 * Makes `location` the primary workspace of a project that has none. A workspace row of the same
 * project at that path is promoted. A path that another project uses is skipped.
 */
function recordMigratedPrimaryWorkspace(db: Database, projectId: number, location: string): void {
  const hasPrimary = db
    .prepare('SELECT 1 FROM workspace WHERE project_id = ? AND workspace_type = 1 LIMIT 1')
    .get(projectId);
  if (hasPrimary) {
    return;
  }

  let workspacePath = path.resolve(location);
  try {
    workspacePath = fs.realpathSync(workspacePath);
  } catch {
    // A missing path is stored as it is. `tim project relocate` can fix it later.
  }

  const existing = db
    .prepare('SELECT id, project_id FROM workspace WHERE workspace_path = ?')
    .get(workspacePath) as { id: number; project_id: number } | null;
  if (existing) {
    if (existing.project_id === projectId) {
      db.prepare(
        `UPDATE workspace SET workspace_type = 1, updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
      ).run(existing.id);
    }
    return;
  }

  db.prepare(
    `
      INSERT INTO workspace (project_id, workspace_path, workspace_type, created_at, updated_at)
      VALUES (?, ?, 1, ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})
    `
  ).run(projectId, workspacePath);
}

/**
 * Adds the project metadata columns. A project with a plan, a primary workspace, or a setting is
 * `created` and gets the name that the web interface showed for it. All others are `discovered`.
 */
function addProjectMetadataColumns(db: Database): void {
  if (!tableExists(db, 'project')) {
    return;
  }
  const columns = tableColumns(db, 'project');
  for (const column of ['name', 'description', 'kind', 'origin', 'archived_at']) {
    if (!columns.has(column)) {
      db.exec(`ALTER TABLE project ADD COLUMN ${column} TEXT`);
    }
  }

  db.exec(`UPDATE project SET kind = 'repository' WHERE kind IS NULL`);

  const createdConditions: string[] = [];
  if (tableExists(db, 'plan')) {
    createdConditions.push('EXISTS (SELECT 1 FROM plan WHERE plan.project_id = project.id)');
  }
  if (tableExists(db, 'workspace') && tableColumns(db, 'workspace').has('workspace_type')) {
    createdConditions.push(
      'EXISTS (SELECT 1 FROM workspace WHERE workspace.project_id = project.id AND workspace.workspace_type = 1)'
    );
  }
  if (tableExists(db, 'project_setting')) {
    createdConditions.push(
      'EXISTS (SELECT 1 FROM project_setting WHERE project_setting.project_id = project.id)'
    );
  }
  const isCreated = createdConditions.length > 0 ? createdConditions.join(' OR ') : '0';
  db.exec(`
    UPDATE project
    SET origin = CASE WHEN ${isCreated} THEN 'created' ELSE 'discovered' END
    WHERE origin IS NULL
  `);

  const username = getProjectNameUsername();
  const unnamed = db
    .prepare(
      `SELECT id, repository_id FROM project WHERE origin = 'created' AND name IS NULL ORDER BY id`
    )
    .all() as Array<{ id: number; repository_id: string }>;
  const setName = db.prepare('UPDATE project SET name = ? WHERE id = ?');
  for (const project of unnamed) {
    const baseName = deriveProjectNameFromRepositoryId(project.repository_id, username);
    setName.run(pickUniqueProjectName(db, baseName, project.id), project.id);
  }

  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_project_name ON project(name COLLATE NOCASE)');
}

/** Rebuild `inbox_item`, so that only the given kinds can have no PR URL. */
function rebuildInboxItemTable(db: Database, kindsWithoutPr: readonly string[]): void {
  if (!tableExists(db, 'inbox_item')) {
    return;
  }
  const kinds = kindsWithoutPr.map((kind) => `'${kind}'`).join(', ');
  const columns = `
    id, project_id, kind, pr_url, pr_number, repo, pr_title, actor, event_count, summary,
    dedupe_key, first_event_at, last_event_at, created_at, updated_at, read_at, dismissed_at
  `;
  db.exec(`
    CREATE TABLE inbox_item_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER REFERENCES project(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      pr_url TEXT CHECK(pr_url IS NOT NULL OR kind IN (${kinds})),
      pr_number INTEGER,
      repo TEXT,
      pr_title TEXT,
      actor TEXT,
      event_count INTEGER NOT NULL DEFAULT 1,
      summary TEXT,
      dedupe_key TEXT NOT NULL UNIQUE,
      first_event_at TEXT NOT NULL,
      last_event_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
      updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
      read_at TEXT,
      dismissed_at TEXT
    );
    INSERT INTO inbox_item_new (${columns}) SELECT ${columns} FROM inbox_item;
    DROP TABLE inbox_item;
    ALTER TABLE inbox_item_new RENAME TO inbox_item;
    CREATE INDEX idx_inbox_item_project_last_event
      ON inbox_item(project_id, last_event_at);
    CREATE INDEX idx_inbox_item_read_at
      ON inbox_item(read_at);
  `);
}

/** The current columns of `pr_draft_preparation`, in table order. */
const PR_DRAFT_PREPARATION_COLUMNS = [
  'pr_status_id',
  'project_id',
  'plan_uuid',
  'batch_id',
  'state',
  'error',
  'agent_ended_at',
  'review_attempts',
  'fix_started_at',
  'prepared_at',
  'ready_at',
  'merged_at',
  'updated_at',
  'proof_started_at',
] as const;

function rebuildPrDraftPreparationWithProving(db: Database): void {
  // Some upgrade tests start from a partial schema. The rename needs the referenced tables.
  if (!tableExists(db, 'pr_status') || !tableExists(db, 'project')) {
    return;
  }
  const existing = tableColumns(db, 'pr_draft_preparation');
  // Copy only the columns that the old table has. The others get their defaults.
  const copied = PR_DRAFT_PREPARATION_COLUMNS.filter((column) => existing.has(column)).join(', ');
  db.run(`
    CREATE TABLE pr_draft_preparation_new (
      pr_status_id INTEGER PRIMARY KEY REFERENCES pr_status(id) ON DELETE CASCADE,
      project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      plan_uuid TEXT,
      batch_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'requested'
        CHECK(state IN ('requested', 'reviewing', 'fixing', 'proving', 'prepared', 'failed', 'ended')),
      error TEXT,
      agent_ended_at TEXT NOT NULL,
      review_attempts INTEGER NOT NULL DEFAULT 0,
      fix_started_at TEXT,
      prepared_at TEXT,
      ready_at TEXT,
      merged_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
      proof_started_at TEXT
    );
    INSERT INTO pr_draft_preparation_new (${copied})
    SELECT ${copied} FROM pr_draft_preparation;
    DROP TABLE pr_draft_preparation;
    ALTER TABLE pr_draft_preparation_new RENAME TO pr_draft_preparation;
    CREATE INDEX IF NOT EXISTS idx_pr_draft_preparation_batch ON pr_draft_preparation(batch_id);
  `);
}

function rebuildPlanStatusConstraintsForReviewed(db: Database): void {
  if (tableExists(db, 'plan')) {
    rebuildPlanTableWithReviewedStatus(db, 'plan');
  }

  if (tableExists(db, 'plan_canonical')) {
    rebuildPlanTableWithReviewedStatus(db, 'plan_canonical');
  }

  addReviewPlanLinkage(db);
}

function rebuildPlanTableWithReviewedStatus(
  db: Database,
  tableName: 'plan' | 'plan_canonical',
  includeNeedsAttention: boolean = false,
  includeReviewDeferred: boolean = false,
  includeQueued: boolean = false
): void {
  const existingColumns = tableColumns(db, tableName);
  const newTableName = `${tableName}_new`;
  const finalColumns = [
    'uuid',
    'project_id',
    'plan_id',
    'title',
    'goal',
    'details',
    'status',
    'priority',
    'branch',
    'simple',
    'tdd',
    'discovered_from',
    'issue',
    'pull_request',
    'assigned_to',
    'base_branch',
    'temp',
    'docs',
    'changed_files',
    'plan_generated_at',
    'review_issues',
    'parent_uuid',
    'epic',
    'created_at',
    'updated_at',
    'docs_updated_at',
    'lessons_applied_at',
    'note',
    'base_commit',
    'base_change_id',
    'revision',
    'base_plan_uuid',
    ...(includeNeedsAttention ? (['structural_review_at'] as const) : []),
  ] as const;
  const defaultExpressionByColumn: Partial<Record<(typeof finalColumns)[number], string>> = {
    status: "'pending'",
    epic: '0',
    created_at: SQL_NOW_ISO_UTC,
    updated_at: SQL_NOW_ISO_UTC,
    revision: '1',
  };
  const selectExpressions = finalColumns.map((column) => {
    if (existingColumns.has(column)) {
      return column;
    }
    return `${defaultExpressionByColumn[column] ?? 'NULL'} AS ${column}`;
  });

  if (tableName === 'plan') {
    db.run('DROP TRIGGER IF EXISTS review_delete_plan_only_before_plan_delete');
  }

  db.run(`
      CREATE TABLE ${newTableName} (
        uuid TEXT NOT NULL PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        plan_id INTEGER NOT NULL,
        title TEXT,
        goal TEXT,
        details TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'in_progress', 'needs_review', 'reviewed', 'done', 'cancelled', 'deferred'${includeNeedsAttention ? ", 'needs_attention'" : ''}${includeReviewDeferred ? ", 'review_deferred'" : ''}${includeQueued ? ", 'queued'" : ''})),
        priority TEXT
          CHECK(priority IN ('low', 'medium', 'high', 'urgent', 'maybe') OR priority IS NULL),
        branch TEXT,
        simple INTEGER,
        tdd INTEGER,
        discovered_from INTEGER,
        issue TEXT,
        pull_request TEXT,
        assigned_to TEXT,
        base_branch TEXT,
        temp INTEGER,
        docs TEXT,
        changed_files TEXT,
        plan_generated_at TEXT,
        review_issues TEXT,
        parent_uuid TEXT,
        epic INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        docs_updated_at TEXT,
        lessons_applied_at TEXT,
        note TEXT,
        base_commit TEXT,
        base_change_id TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        base_plan_uuid TEXT${includeNeedsAttention ? ', structural_review_at TEXT' : ''}
      );

      INSERT INTO ${newTableName} (${finalColumns.join(', ')})
      SELECT ${selectExpressions.join(', ')}
      FROM ${tableName};

      DROP TABLE ${tableName};
      ALTER TABLE ${newTableName} RENAME TO ${tableName};
      CREATE INDEX idx_${tableName}_project_id ON ${tableName}(project_id);
      CREATE INDEX idx_${tableName}_project_plan_id ON ${tableName}(project_id, plan_id);
      CREATE INDEX idx_${tableName}_parent_uuid ON ${tableName}(parent_uuid);
    `);
}

function addReviewPlanLinkage(db: Database): void {
  if (!tableExists(db, 'review')) {
    return;
  }

  if (!tableColumns(db, 'review').has('plan_uuid')) {
    // Drop the plan trigger before rebuilding review so it is recreated against the new table.
    db.run(`
      DROP TRIGGER IF EXISTS review_delete_plan_only_before_plan_delete;

      CREATE TABLE review_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        pr_status_id INTEGER REFERENCES pr_status(id) ON DELETE SET NULL,
        pr_url TEXT,
        branch TEXT,
        base_branch TEXT,
        reviewed_sha TEXT,
        review_guide TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'in_progress', 'complete', 'error')),
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
        plan_uuid TEXT REFERENCES plan(uuid) ON DELETE SET NULL,
        CHECK (pr_url IS NOT NULL OR plan_uuid IS NOT NULL)
      );

      INSERT INTO review_new (
        id,
        project_id,
        pr_status_id,
        pr_url,
        branch,
        base_branch,
        reviewed_sha,
        review_guide,
        status,
        error_message,
        created_at,
        updated_at,
        plan_uuid
      )
      SELECT
        id,
        project_id,
        pr_status_id,
        pr_url,
        branch,
        base_branch,
        reviewed_sha,
        review_guide,
        status,
        error_message,
        created_at,
        updated_at,
        NULL
      FROM review;

      DROP TABLE review;
      ALTER TABLE review_new RENAME TO review;
    `);
  }

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_review_project_id ON review(project_id);
    CREATE INDEX IF NOT EXISTS idx_review_pr_url ON review(pr_url);
    CREATE INDEX IF NOT EXISTS idx_review_plan_uuid ON review(plan_uuid);
  `);

  if (!tableExists(db, 'plan')) {
    return;
  }

  db.run(`
    CREATE TRIGGER IF NOT EXISTS review_delete_plan_only_before_plan_delete
    BEFORE DELETE ON plan
    FOR EACH ROW
    BEGIN
      DELETE FROM review WHERE plan_uuid = OLD.uuid AND pr_url IS NULL;
    END;
  `);
}

function rebuildReviewIssueForNoteSeverity(db: Database): void {
  if (!tableExists(db, 'review_issue')) {
    return;
  }

  db.run(`
    CREATE TABLE review_issue_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
      severity TEXT NOT NULL
        CHECK(severity IN ('critical', 'major', 'minor', 'info', 'note')),
      category TEXT NOT NULL
        CHECK(category IN ('security', 'performance', 'bug', 'style', 'compliance', 'testing', 'other')),
      content TEXT NOT NULL,
      file TEXT,
      line TEXT,
      start_line TEXT,
      suggestion TEXT,
      source TEXT
        CHECK(source IN ('claude-code', 'codex-cli', 'combined')),
      side TEXT,
      resolved INTEGER NOT NULL DEFAULT 0,
      submitted_in_pr_review_id INTEGER REFERENCES pr_review_submission(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC}),
      updated_at TEXT NOT NULL DEFAULT (${SQL_NOW_ISO_UTC})
    );

    INSERT INTO review_issue_new (
      id,
      review_id,
      severity,
      category,
      content,
      file,
      line,
      start_line,
      suggestion,
      source,
      side,
      resolved,
      submitted_in_pr_review_id,
      created_at,
      updated_at
    )
    SELECT
      id,
      review_id,
      severity,
      category,
      content,
      file,
      line,
      start_line,
      suggestion,
      source,
      side,
      resolved,
      submitted_in_pr_review_id,
      created_at,
      updated_at
    FROM review_issue;

    DROP TABLE review_issue;
    ALTER TABLE review_issue_new RENAME TO review_issue;
    CREATE INDEX idx_review_issue_review_id ON review_issue(review_id);
  `);
}

function addBasePlanUuidColumns(db: Database): void {
  if (tableExists(db, 'plan') && !tableColumns(db, 'plan').has('base_plan_uuid')) {
    db.run('ALTER TABLE plan ADD COLUMN base_plan_uuid TEXT');
  }
  if (
    tableExists(db, 'plan_canonical') &&
    !tableColumns(db, 'plan_canonical').has('base_plan_uuid')
  ) {
    db.run('ALTER TABLE plan_canonical ADD COLUMN base_plan_uuid TEXT');
  }
}

function getCurrentVersion(db: Database): number {
  const row = db
    .prepare('SELECT version FROM schema_version ORDER BY rowid DESC LIMIT 1')
    .get() as { version?: number } | null;
  return row?.version ?? 0;
}

function rebuildSyncOperationAsAppliedLog(db: Database): void {
  db.run(`
    CREATE TABLE sync_operation_new (
      operation_uuid TEXT PRIMARY KEY,
      batch_id TEXT,
      project_uuid TEXT NOT NULL,
      origin_node_id TEXT NOT NULL,
      target_key TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      resolved_plan_id INTEGER,
      created_at TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);
  if (tableExists(db, 'sync_operation')) {
    db.run(`
      INSERT INTO sync_operation_new (
        operation_uuid, batch_id, project_uuid, origin_node_id, target_key, operation_type,
        payload, resolved_plan_id, created_at, applied_at
      )
      SELECT
        operation_uuid, batch_id, project_uuid, origin_node_id, target_key, operation_type,
        payload,
        CASE WHEN json_valid(ack_metadata)
          THEN json_extract(ack_metadata, '$.resolvedNumericPlanId') END,
        created_at,
        COALESCE(acked_at, updated_at)
      FROM sync_operation
      WHERE status = 'applied'
    `);
    db.run('DROP TABLE sync_operation');
  }
  db.run('ALTER TABLE sync_operation_new RENAME TO sync_operation');
  db.run('CREATE INDEX idx_sync_operation_applied_at ON sync_operation(applied_at)');
}

function tableExists(db: Database, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
  );
}

function tableColumns(db: Database, tableName: string): Set<string> {
  if (!tableExists(db, tableName)) {
    return new Set();
  }
  return new Set(
    (
      db.prepare(`PRAGMA table_info('${tableName}')`).all() as Array<{
        name: string;
      }>
    ).map((column) => column.name)
  );
}

function sourceColumn(
  columns: ReadonlySet<string>,
  column: string,
  fallback: string,
  tableAlias?: string
): string {
  return columns.has(column) ? `${tableAlias ?? ''}${tableAlias ? '.' : ''}${column}` : fallback;
}

function backfillCanonicalTables(db: Database): void {
  debugLog('[migrations] Starting canonical table backfill');
  if (tableExists(db, 'plan')) {
    const columns = tableColumns(db, 'plan');
    const skippedCount = countOrphanRows(
      db,
      `
        SELECT COUNT(*) AS count
        FROM plan
        LEFT JOIN project ON project.id = plan.project_id
        WHERE plan.uuid IS NOT NULL AND plan.project_id IS NOT NULL AND project.id IS NULL
      `
    );
    runBackfillStatement(
      db,
      'plan_canonical',
      `
      INSERT INTO plan_canonical (
        uuid, project_id, plan_id, title, goal, details, status, priority, branch,
        simple, tdd, discovered_from, issue, pull_request, assigned_to, base_branch,
        temp, docs, changed_files, plan_generated_at, review_issues, parent_uuid,
        epic, created_at, updated_at, docs_updated_at, lessons_applied_at, note,
        base_commit, base_change_id, revision
      )
      SELECT
        ${sourceColumn(columns, 'uuid', 'NULL', 'plan')},
        ${sourceColumn(columns, 'project_id', 'NULL', 'plan')},
        ${sourceColumn(columns, 'plan_id', '0', 'plan')},
        ${sourceColumn(columns, 'title', 'NULL', 'plan')},
        ${sourceColumn(columns, 'goal', 'NULL', 'plan')},
        ${sourceColumn(columns, 'details', 'NULL', 'plan')},
        ${sourceColumn(columns, 'status', "'pending'", 'plan')},
        ${sourceColumn(columns, 'priority', 'NULL', 'plan')},
        ${sourceColumn(columns, 'branch', 'NULL', 'plan')},
        ${sourceColumn(columns, 'simple', 'NULL', 'plan')},
        ${sourceColumn(columns, 'tdd', 'NULL', 'plan')},
        ${sourceColumn(columns, 'discovered_from', 'NULL', 'plan')},
        ${sourceColumn(columns, 'issue', 'NULL', 'plan')},
        ${sourceColumn(columns, 'pull_request', 'NULL', 'plan')},
        ${sourceColumn(columns, 'assigned_to', 'NULL', 'plan')},
        ${sourceColumn(columns, 'base_branch', 'NULL', 'plan')},
        ${sourceColumn(columns, 'temp', 'NULL', 'plan')},
        ${sourceColumn(columns, 'docs', 'NULL', 'plan')},
        ${sourceColumn(columns, 'changed_files', 'NULL', 'plan')},
        ${sourceColumn(columns, 'plan_generated_at', 'NULL', 'plan')},
        ${sourceColumn(columns, 'review_issues', 'NULL', 'plan')},
        ${sourceColumn(columns, 'parent_uuid', 'NULL', 'plan')},
        ${sourceColumn(columns, 'epic', '0', 'plan')},
        ${sourceColumn(columns, 'created_at', SQL_NOW_ISO_UTC, 'plan')},
        ${sourceColumn(columns, 'updated_at', SQL_NOW_ISO_UTC, 'plan')},
        ${sourceColumn(columns, 'docs_updated_at', 'NULL', 'plan')},
        ${sourceColumn(columns, 'lessons_applied_at', 'NULL', 'plan')},
        ${sourceColumn(columns, 'note', 'NULL', 'plan')},
        ${sourceColumn(columns, 'base_commit', 'NULL', 'plan')},
        ${sourceColumn(columns, 'base_change_id', 'NULL', 'plan')},
        ${sourceColumn(columns, 'revision', '1', 'plan')}
      FROM plan
      JOIN project ON project.id = plan.project_id
      WHERE plan.uuid IS NOT NULL AND plan.project_id IS NOT NULL
    `
    );
    logSkippedRows('plan_canonical', skippedCount);
  }

  if (tableExists(db, 'plan_task')) {
    const columns = tableColumns(db, 'plan_task');
    const skippedCount = countOrphanRows(
      db,
      `
        SELECT COUNT(*) AS count
        FROM plan_task
        LEFT JOIN plan ON plan.uuid = plan_task.plan_uuid
        WHERE plan.uuid IS NULL
      `
    );
    runBackfillStatement(
      db,
      'task_canonical',
      `
      INSERT INTO task_canonical (
        id, plan_uuid, task_index, title, description, done, uuid, revision
      )
      SELECT
        ${sourceColumn(columns, 'id', 'NULL', 'plan_task')},
        ${sourceColumn(columns, 'plan_uuid', 'NULL', 'plan_task')},
        ${sourceColumn(columns, 'task_index', '0', 'plan_task')},
        ${sourceColumn(columns, 'title', "''", 'plan_task')},
        ${sourceColumn(columns, 'description', "''", 'plan_task')},
        ${sourceColumn(columns, 'done', '0', 'plan_task')},
        ${sourceColumn(columns, 'uuid', 'NULL', 'plan_task')},
        ${sourceColumn(columns, 'revision', '1', 'plan_task')}
      FROM plan_task
      JOIN plan ON plan.uuid = plan_task.plan_uuid
      WHERE plan_task.plan_uuid IS NOT NULL
    `
    );
    logSkippedRows('task_canonical', skippedCount);
  }

  if (tableExists(db, 'plan_dependency')) {
    const skippedCount = countOrphanRows(
      db,
      `
        SELECT COUNT(*) AS count
        FROM plan_dependency
        LEFT JOIN plan plan_owner ON plan_owner.uuid = plan_dependency.plan_uuid
        LEFT JOIN plan plan_dep ON plan_dep.uuid = plan_dependency.depends_on_uuid
        WHERE plan_owner.uuid IS NULL OR plan_dep.uuid IS NULL
      `
    );
    runBackfillStatement(
      db,
      'plan_dependency_canonical',
      `
      INSERT INTO plan_dependency_canonical (plan_uuid, depends_on_uuid)
      SELECT plan_dependency.plan_uuid, plan_dependency.depends_on_uuid
      FROM plan_dependency
      JOIN plan plan_owner ON plan_owner.uuid = plan_dependency.plan_uuid
      JOIN plan plan_dep ON plan_dep.uuid = plan_dependency.depends_on_uuid
    `
    );
    logSkippedRows('plan_dependency_canonical', skippedCount);
  }

  if (tableExists(db, 'plan_tag')) {
    const skippedCount = countOrphanRows(
      db,
      `
        SELECT COUNT(*) AS count
        FROM plan_tag
        LEFT JOIN plan ON plan.uuid = plan_tag.plan_uuid
        WHERE plan.uuid IS NULL
      `
    );
    runBackfillStatement(
      db,
      'plan_tag_canonical',
      `
      INSERT INTO plan_tag_canonical (plan_uuid, tag)
      SELECT plan_tag.plan_uuid, plan_tag.tag
      FROM plan_tag
      JOIN plan ON plan.uuid = plan_tag.plan_uuid
    `
    );
    logSkippedRows('plan_tag_canonical', skippedCount);
  }

  if (tableExists(db, 'project_setting')) {
    const columns = tableColumns(db, 'project_setting');
    const skippedCount = countOrphanRows(
      db,
      `
        SELECT COUNT(*) AS count
        FROM project_setting
        LEFT JOIN project ON project.id = project_setting.project_id
        WHERE project.id IS NULL
      `
    );
    runBackfillStatement(
      db,
      'project_setting_canonical',
      `
      INSERT INTO project_setting_canonical (
        project_id, setting, value, revision, updated_at, updated_by_node
      )
      SELECT
        ${sourceColumn(columns, 'project_id', 'NULL', 'project_setting')},
        ${sourceColumn(columns, 'setting', 'NULL', 'project_setting')},
        ${sourceColumn(columns, 'value', "''", 'project_setting')},
        ${sourceColumn(columns, 'revision', '1', 'project_setting')},
        ${sourceColumn(columns, 'updated_at', SQL_NOW_ISO_UTC, 'project_setting')},
        ${sourceColumn(columns, 'updated_by_node', 'NULL', 'project_setting')}
      FROM project_setting
      JOIN project ON project.id = project_setting.project_id
      WHERE project_setting.project_id IS NOT NULL AND project_setting.setting IS NOT NULL
      `
    );
    logSkippedRows('project_setting_canonical', skippedCount);
  }

  debugLog('[migrations] Completed canonical table backfill');
}

function runBackfillStatement(db: Database, targetTable: string, sql: string): void {
  try {
    db.run(sql);
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      debugLog(
        `[migrations] Foreign key constraint failed while backfilling ${targetTable}:`,
        error
      );
      logForeignKeyCheck(db, `[migrations] backfill ${targetTable}`);
    } else {
      debugLog(`[migrations] Failed while backfilling ${targetTable}:`, error);
    }
    throw error;
  }
}

function countOrphanRows(db: Database, sql: string): number {
  const row = db.prepare(sql).get() as { count?: number } | null;
  return row?.count ?? 0;
}

function logSkippedRows(targetTable: string, skippedCount: number): void {
  if (skippedCount > 0) {
    debugLog(`[migrations] Skipped ${skippedCount} orphan row(s) while backfilling ${targetTable}`);
  }
}

function addSyncTombstonePlanUuidColumn(db: Database): void {
  if (!tableExists(db, 'sync_tombstone')) {
    return;
  }
  const columns = tableColumns(db, 'sync_tombstone');
  if (!columns.has('plan_uuid')) {
    db.run('ALTER TABLE sync_tombstone ADD COLUMN plan_uuid TEXT');
  }
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_sync_tombstone_plan_artifact_plan
      ON sync_tombstone(entity_type, plan_uuid)
      WHERE entity_type = 'plan_artifact'
  `);
}

const MAX_LISTED_CANONICAL_ONLY_ROWS = 20;

/**
 * Throws an error if an obsolete *_canonical table has a plan, task, project setting, or artifact
 * that the visible table does not have. Such a row would be lost.
 *
 * These rows do not stop the upgrade:
 * - A row that a tombstone explains: the user deleted the plan, task, or artifact.
 * - A task, if the same plan has a visible task with the same title and description. `tim renumber`
 *   and `tim sync backfill-uuids` wrote a new task UUID to the visible table only.
 * - A plan with an empty UUID, if the project has a visible plan with the same number. An import
 *   replaces such a plan with one that has a UUID.
 * - The tasks and artifacts of a plan that is not visible. The check of the plan covers them.
 */
function assertNoCanonicalOnlyRows(db: Database): void {
  const descriptions: string[] = [];
  const isDeleted = (entityType: string, key: string): string =>
    `EXISTS (SELECT 1 FROM sync_tombstone WHERE entity_type = '${entityType}' AND entity_key = ${key})`;

  if (tableExists(db, 'plan_canonical')) {
    const plans = db
      .prepare(
        `
          SELECT c.plan_id, c.uuid, c.title, project.repository_id
          FROM plan_canonical c
          LEFT JOIN project ON project.id = c.project_id
          WHERE NOT EXISTS (SELECT 1 FROM plan WHERE plan.uuid = c.uuid)
            AND NOT ${isDeleted('plan', "'plan:' || c.uuid")}
            AND NOT (c.uuid = '' AND EXISTS (
              SELECT 1 FROM plan WHERE plan.project_id = c.project_id AND plan.plan_id = c.plan_id
            ))
          ORDER BY c.project_id, c.plan_id
        `
      )
      .all() as Array<{
      plan_id: number;
      uuid: string;
      title: string | null;
      repository_id: string | null;
    }>;
    for (const row of plans) {
      descriptions.push(
        `Plan ${row.plan_id} "${row.title ?? ''}" of project ${row.repository_id}, ` +
          `UUID ${row.uuid || '(empty)'} (table plan_canonical)`
      );
    }
  }

  if (tableExists(db, 'task_canonical')) {
    const tasks = db
      .prepare(
        `
          SELECT c.id, c.title, plan.plan_id, plan.title AS plan_title, project.repository_id
          FROM task_canonical c
          JOIN plan ON plan.uuid = c.plan_uuid
          LEFT JOIN project ON project.id = plan.project_id
          WHERE NOT EXISTS (SELECT 1 FROM plan_task WHERE plan_task.uuid = c.uuid)
            AND NOT ${isDeleted('task', "'task:' || c.uuid")}
            AND NOT EXISTS (
              SELECT 1 FROM plan_task
              WHERE plan_task.plan_uuid = c.plan_uuid
                AND plan_task.title = c.title
                AND plan_task.description = c.description
            )
          ORDER BY plan.project_id, plan.plan_id, c.task_index
        `
      )
      .all() as Array<{
      id: number;
      title: string;
      plan_id: number;
      plan_title: string | null;
      repository_id: string | null;
    }>;
    for (const row of tasks) {
      descriptions.push(
        `Task "${row.title}" of plan ${row.plan_id} "${row.plan_title ?? ''}" ` +
          `of project ${row.repository_id} (table task_canonical, id ${row.id})`
      );
    }
  }

  if (tableExists(db, 'project_setting_canonical')) {
    const settings = db
      .prepare(
        `
          SELECT c.setting, c.project_id, project.repository_id
          FROM project_setting_canonical c
          LEFT JOIN project ON project.id = c.project_id
          WHERE NOT EXISTS (
            SELECT 1 FROM project_setting
            WHERE project_setting.project_id = c.project_id AND project_setting.setting = c.setting
          )
          ORDER BY c.project_id, c.setting
        `
      )
      .all() as Array<{ setting: string; project_id: number; repository_id: string | null }>;
    for (const row of settings) {
      descriptions.push(
        `Setting "${row.setting}" of project ${row.repository_id} ` +
          `(table project_setting_canonical, project_id ${row.project_id})`
      );
    }
  }

  if (tableExists(db, 'plan_artifact_canonical')) {
    const artifacts = db
      .prepare(
        `
          SELECT c.uuid, c.filename, plan.plan_id, plan.title AS plan_title, project.repository_id
          FROM plan_artifact_canonical c
          JOIN plan ON plan.uuid = c.plan_uuid
          LEFT JOIN project ON project.id = plan.project_id
          WHERE NOT EXISTS (SELECT 1 FROM plan_artifact WHERE plan_artifact.uuid = c.uuid)
            AND NOT ${isDeleted('plan_artifact', 'c.uuid')}
          ORDER BY plan.project_id, plan.plan_id, c.filename
        `
      )
      .all() as Array<{
      uuid: string;
      filename: string;
      plan_id: number;
      plan_title: string | null;
      repository_id: string | null;
    }>;
    for (const row of artifacts) {
      descriptions.push(
        `Artifact "${row.filename}" of plan ${row.plan_id} "${row.plan_title ?? ''}" ` +
          `of project ${row.repository_id}, UUID ${row.uuid} (table plan_artifact_canonical)`
      );
    }
  }

  if (descriptions.length === 0) {
    return;
  }
  const listed = descriptions.slice(0, MAX_LISTED_CANONICAL_ONLY_ROWS).map((text) => `- ${text}`);
  if (descriptions.length > listed.length) {
    listed.push(`- and ${descriptions.length - listed.length} more`);
  }
  throw new Error(
    `tim did not upgrade the database, because the upgrade would delete data. Rows that exist only in an obsolete table: ${descriptions.length}.\n` +
      `${listed.join('\n')}\n` +
      'Nothing was changed. To continue:\n' +
      '1. Make a copy of the database file.\n' +
      '2. If you need the data of a row, read it from the obsolete table with the sqlite3 program, and add it again with the version of tim that you used before.\n' +
      '3. Delete the rows from the obsolete tables.\n' +
      '4. Start this version of tim again.'
  );
}

export function runMigrations(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER NOT NULL DEFAULT 0,
      import_completed INTEGER NOT NULL DEFAULT 0,
      bootstrap_completed INTEGER NOT NULL DEFAULT 0
    );
  `);
  const schemaVersionColumns = db.prepare("PRAGMA table_info('schema_version')").all() as Array<{
    name: string;
  }>;
  const hasImportCompleted = schemaVersionColumns.some(
    (column) => column.name === 'import_completed'
  );
  if (!hasImportCompleted) {
    db.run('ALTER TABLE schema_version ADD COLUMN import_completed INTEGER NOT NULL DEFAULT 0');
  }
  const hasBootstrapCompleted = schemaVersionColumns.some(
    (column) => column.name === 'bootstrap_completed'
  );
  if (!hasBootstrapCompleted) {
    db.run('ALTER TABLE schema_version ADD COLUMN bootstrap_completed INTEGER NOT NULL DEFAULT 0');
  }

  let currentVersion = getCurrentVersion(db);
  const schemaVersionRow = db
    .prepare(
      'SELECT import_completed, bootstrap_completed FROM schema_version ORDER BY rowid DESC LIMIT 1'
    )
    .get() as { import_completed?: number; bootstrap_completed?: number } | null;
  const importCompleted = schemaVersionRow?.import_completed ?? 0;
  const bootstrapCompleted = schemaVersionRow?.bootstrap_completed ?? 0;

  const persistVersion = (version: number): void => {
    db.run('DELETE FROM schema_version');
    db.prepare(
      'INSERT INTO schema_version (version, import_completed, bootstrap_completed) VALUES (?, ?, ?)'
    ).run(version, importCompleted, bootstrapCompleted);
  };

  // Each migration has its own transaction. Do this check before the first one, because an older
  // version of tim cannot use the database after an earlier migration of the same run.
  if (currentVersion < CANONICAL_TABLE_REMOVAL_VERSION) {
    assertNoCanonicalOnlyRows(db);
  }

  for (const migration of migrations) {
    if (migration.version <= currentVersion) {
      continue;
    }

    if (migration.requiresFkOff) {
      db.run('PRAGMA foreign_keys = OFF');
      try {
        db.transaction(() => {
          db.run(migration.up);
          migration.afterUp?.(db);
          persistVersion(migration.version);
        }).immediate();
      } finally {
        db.run('PRAGMA foreign_keys = ON');
      }
    } else {
      db.transaction(() => {
        db.run(migration.up);
        migration.afterUp?.(db);
        persistVersion(migration.version);
      }).immediate();
    }

    currentVersion = migration.version;
  }

  if (currentVersion === 0) {
    db.transaction(() => {
      db.prepare(
        'INSERT INTO schema_version (version, import_completed, bootstrap_completed) VALUES (0, 0, 0)'
      ).run();
    }).immediate();
  }
}
