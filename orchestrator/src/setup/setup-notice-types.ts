// concern: setup-notice-types
/** Shared setup notice values without coupling producers to the setup engine. */

export type SetupNotice = {
  message: string
  fix: string | null
  blocking: boolean
  folderPath?: string
}
