import {
  HOSTED_COMMENT_TABLE,
  HOSTED_DOCUMENT_TABLE,
  HOSTED_INTERVAL_TABLE,
  HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE,
  HOSTED_STATUS_EVENT_TABLE,
} from '../shared/hosted-hub-tables.ts'
export type ProjectSpaceOwnership =
  | { table: string; kind: 'project'; ownerColumns: readonly string[] }
  | {
      table: string
      kind: 'parent'
      parents: readonly { table: string; column: string }[]
    }
  | { table: string; kind: 'space'; reason: string }

/**
 * Exhaustive classification of hosted tables carrying space_id.
 *
 * Project rows are moved through one of the named owner columns, parent rows
 * follow a declared project-owned parent, and space rows deliberately remain
 * in their space. The migration replay gate compares this declaration with the
 * live migrated catalogue and with record_move_project_space's declaration.
 */
export const RECORD_PROJECT_SPACE_OWNERSHIP = [
  { table: 'brief_injection', kind: 'space', reason: 'personal-space session telemetry' },
  { table: 'context_review', kind: 'space', reason: 'personal-space session telemetry' },
  { table: 'hook_emission', kind: 'space', reason: 'personal-space session telemetry' },
  { table: 'branch_disposal', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'lifecycle_change', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'lifecycle_stage_attempt', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'lifecycle_resource', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'lifecycle_claim', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'board_presence', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'config_entry', kind: 'space', reason: 'space configuration' },
  {
    table: 'config_value',
    kind: 'space',
    reason: 'typed config stays under its space data key and resolves across declared reach',
  },
  { table: 'context_item', kind: 'space', reason: 'space-scoped working context' },
  { table: 'space_agent', kind: 'space', reason: 'space-scoped agent declarations' },
  {
    table: 'contention',
    kind: 'parent',
    parents: [
      { table: 'run', column: 'run_id' },
      { table: 'landing', column: 'landing_id' },
    ],
  },
  {
    table: 'no_destination_write',
    kind: 'space',
    reason: 'space-attributed telemetry',
  },
  { table: 'doc', kind: 'project', ownerColumns: ['project_id'] },
  {
    table: 'doc_related_subject',
    kind: 'parent',
    parents: [{ table: 'doc', column: 'doc_id' }],
  },
  { table: 'doc_revision', kind: 'project', ownerColumns: ['project_id'] },
  {
    table: 'record_change',
    kind: 'space',
    reason: 'space-attributed global synchronization journal',
  },
  { table: 'hub_day', kind: 'space', reason: 'space-and-day aggregate' },
  { table: 'hub_applied_change', kind: 'space', reason: 'space change replay journal' },
  {
    table: HOSTED_INTERVAL_TABLE,
    kind: 'project',
    ownerColumns: ['project_id', 'project_name', 'task_key'],
  },
  {
    table: 'hub_note',
    kind: 'project',
    ownerColumns: ['project_id', 'project_name'],
  },
  {
    table: HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE,
    kind: 'project',
    ownerColumns: ['project_id', 'project_name'],
  },
  {
    table: 'hub_report_subscription',
    kind: 'project',
    ownerColumns: ['project_id', 'project_name'],
  },
  {
    table: 'hub_report_subscription_member',
    kind: 'parent',
    parents: [{ table: 'hub_report_subscription', column: 'subscription_id' }],
  },
  {
    table: 'hub_report_subscription_project',
    kind: 'space',
    reason: 'space report selector; project_space_id is re-pointed without moving the selector',
  },
  {
    table: 'hub_report_subscription_recipient',
    kind: 'parent',
    parents: [{ table: 'hub_report_subscription', column: 'subscription_id' }],
  },
  {
    table: 'hub_send',
    kind: 'space',
    reason: 'delivery may summarize several projects',
  },
  {
    table: 'hub_send_recipient',
    kind: 'space',
    reason: 'recipient follows a space delivery',
  },
  {
    table: 'hub_task',
    kind: 'project',
    ownerColumns: ['project_id', 'project_name'],
  },
  {
    table: HOSTED_COMMENT_TABLE,
    kind: 'project',
    ownerColumns: ['project_id', 'project_name'],
  },
  {
    table: HOSTED_DOCUMENT_TABLE,
    kind: 'project',
    ownerColumns: ['project_id', 'project_name'],
  },
  {
    table: 'hub_task_document_revision',
    kind: 'parent',
    parents: [{ table: HOSTED_DOCUMENT_TABLE, column: 'document_id' }],
  },
  {
    table: HOSTED_STATUS_EVENT_TABLE,
    kind: 'project',
    ownerColumns: ['project_id', 'project_name'],
  },
  { table: 'invitation', kind: 'space', reason: 'space membership invitation' },
  { table: 'landing', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'landing_override', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'refusal_override', kind: 'project', ownerColumns: ['project_id'] },
  {
    table: 'landing_review_carry',
    kind: 'project',
    ownerColumns: ['project_id'],
  },
  {
    table: 'landing_triage_snapshot',
    kind: 'project',
    ownerColumns: ['project_id'],
  },
  { table: 'pull_request_ci', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'lens', kind: 'space', reason: 'space lens catalogue' },
  {
    table: 'lens_profile',
    kind: 'space',
    reason: 'space lens profile catalogue',
  },
  {
    table: 'lens_profile_revision',
    kind: 'space',
    reason: 'space lens profile history',
  },
  { table: 'lens_revision', kind: 'space', reason: 'space lens history' },
  {
    table: 'machine_key_claim_challenge',
    kind: 'space',
    reason: 'space machine-key ownership proof',
  },
  {
    table: 'machine_join_message',
    kind: 'space',
    reason: 'space machine-join relay messages',
  },
  {
    table: 'machine_join_nameplate',
    kind: 'space',
    reason: 'space machine-join pairing allocation',
  },
  {
    table: 'machine_public_key',
    kind: 'space',
    reason: 'space machine authorization',
  },
  {
    table: 'machine_trust_log',
    kind: 'space',
    reason: 'space machine trust history',
  },
  { table: 'machine_name_claim', kind: 'space', reason: 'space machine name reservation' },
  { table: 'ssh_host', kind: 'space', reason: 'personal-space signed SSH host entry' },
  { table: 'membership', kind: 'space', reason: 'space membership' },
  {
    table: 'operator_waiting_email',
    kind: 'space',
    reason:
      'user delivery episode; project and task key are display metadata, not stable ownership',
  },
  { table: 'orch_snapshot', kind: 'space', reason: 'space snapshot' },
  {
    table: 'port_baseline',
    kind: 'parent',
    parents: [{ table: 'port_pair', column: 'pair_id' }],
  },
  { table: 'port_doctrine', kind: 'space', reason: 'space porting doctrine' },
  { table: 'port_pair', kind: 'project', ownerColumns: ['target_project_id'] },
  { table: 'port_ref', kind: 'project', ownerColumns: ['target_project_id'] },
  {
    table: 'port_ref_source',
    kind: 'parent',
    parents: [{ table: 'port_ref', column: 'ref_id' }],
  },
  {
    table: 'port_skip',
    kind: 'parent',
    parents: [{ table: 'port_pair', column: 'pair_id' }],
  },
  { table: 'project', kind: 'project', ownerColumns: ['id'] },
  {
    table: 'project_lens_profile',
    kind: 'project',
    ownerColumns: ['project_id'],
  },
  {
    table: 'project_lens_profile_revision',
    kind: 'parent',
    parents: [{ table: 'project_lens_profile', column: 'selection_id' }],
  },
  { table: 'public_doc_space', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'question', kind: 'project', ownerColumns: ['project_id'] },
  {
    table: 'question_number_counter',
    kind: 'space',
    reason: 'space question number sequence',
  },
  {
    table: 'question_mutation_audit',
    kind: 'parent',
    parents: [{ table: 'question', column: 'question_id' }],
  },
  { table: 'release', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'review', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'review_funnel_decision', kind: 'project', ownerColumns: ['project_id'] },
  {
    table: 'review_finding',
    kind: 'parent',
    parents: [{ table: 'review', column: 'review_id' }],
  },
  {
    table: 'review_lens',
    kind: 'parent',
    parents: [{ table: 'review', column: 'review_id' }],
  },
  { table: 'review_read', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'run', kind: 'project', ownerColumns: ['project_id'] },
  {
    table: 'routing_evidence_head',
    kind: 'space',
    reason: 'space routing-evidence cursor',
  },
  {
    table: 'run_exclusion',
    kind: 'parent',
    parents: [{ table: 'run', column: 'run_id' }],
  },
  {
    table: 'run_score',
    kind: 'parent',
    parents: [{ table: 'run', column: 'run_id' }],
  },
  {
    table: 'config_secret',
    kind: 'space',
    reason: 'credentials stay sealed under their space data key',
  },
  { table: 'credential_payer_preference', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'secret_dek', kind: 'space', reason: 'space encryption key' },
  { table: 'space_outside_intake', kind: 'project', ownerColumns: ['project_id'] },
  {
    table: 'space_outside_write',
    kind: 'space',
    reason: 'historical outside-write abuse ledger',
  },
  { table: 'space_posting_block', kind: 'space', reason: 'space posting moderation' },
  {
    table: 'secret_dek_wrap',
    kind: 'space',
    reason: 'space encryption key wrapping',
  },
  { table: 'seq', kind: 'project', ownerColumns: ['project_id'] },
  {
    table: 'step_catalogue',
    kind: 'space',
    reason: 'space workflow catalogue',
  },
  {
    table: 'step_catalogue_event',
    kind: 'space',
    reason: 'space workflow catalogue history',
  },
  {
    table: 'step_catalogue_version',
    kind: 'space',
    reason: 'space workflow catalogue version',
  },
  { table: 'subject', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'task_flow', kind: 'project', ownerColumns: ['project_id'] },
  {
    table: 'task_flow_stage',
    kind: 'parent',
    parents: [{ table: 'task_flow', column: 'flow_record_id' }],
  },
  {
    table: 'workflow_obligation',
    kind: 'parent',
    parents: [
      { table: 'task_flow_stage', column: 'stage_record_id' },
      { table: 'lifecycle_stage_attempt', column: 'stage_attempt_id' },
    ],
  },
  {
    table: 'workflow_step_text',
    kind: 'parent',
    parents: [
      { table: 'task_flow_stage', column: 'stage_record_id' },
      { table: 'lifecycle_stage_attempt', column: 'stage_attempt_id' },
    ],
  },
  {
    table: 'workflow_text_copy',
    kind: 'parent',
    parents: [
      { table: 'task_flow_stage', column: 'stage_record_id' },
      { table: 'lifecycle_stage_attempt', column: 'stage_attempt_id' },
    ],
  },
  { table: 'test_flake', kind: 'project', ownerColumns: ['project_id'] },
  { table: 'workflow', kind: 'space', reason: 'space workflow catalogue' },
  { table: 'workflow_event', kind: 'space', reason: 'space workflow history' },
  {
    table: 'workflow_version',
    kind: 'space',
    reason: 'space workflow version',
  },
] as const satisfies readonly ProjectSpaceOwnership[]

/** Project references that identify a related source but do not own the row. */
export const NON_OWNING_PROJECT_REFERENCES = [
  { table: 'board_claim', column: 'project_id' },
  { table: 'board_message', column: 'author_project_id' },
  { table: 'config_secret', column: 'project_id' },
  { table: 'config_value', column: 'project_id' },
  { table: 'hub_report_subscription_project', column: 'project_id' },
  { table: 'port_pair', column: 'source_project_id' },
  { table: 'port_ref_source', column: 'source_project_id' },
  { table: 'task_flow_stage', column: 'project_id' },
] as const
