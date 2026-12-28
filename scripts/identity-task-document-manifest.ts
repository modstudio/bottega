/** The local task document tables' UUID columns, split from the key manifest to respect its ceiling. */
export const TASK_DOCUMENT_KEY_COLUMNS = [
  'task_document.record_id',
  'task_document.task_record_id',
  'task_document_revision.record_id',
  'task_document_revision.task_record_id',
  'task_document_revision.document_record_id',
]
