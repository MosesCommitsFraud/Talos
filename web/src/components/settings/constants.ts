/** Category + approximate context cost per tool. Display name & description
 *  come from i18n (settings.toolMeta.<id>.name/desc). */
export const TOOL_META: Record<string, { cat: string; ctx: string }> = {
  bash: { cat: 'Code', ctx: '~200' },
  python: { cat: 'Code', ctx: '~200' },
  read_file: { cat: 'Code', ctx: '~150' },
  write_file: { cat: 'Code', ctx: '~150' },
  search_chats: { cat: 'Search', ctx: '~150' },
  web_search: { cat: 'Search', ctx: '~250' },
  web_fetch: { cat: 'Search', ctx: '~150' },
  create_document: { cat: 'Documents', ctx: '~200' },
  update_document: { cat: 'Documents', ctx: '~200' },
  edit_document: { cat: 'Documents', ctx: '~200' },
  suggest_document: { cat: 'Documents', ctx: '~200' },
  manage_documents: { cat: 'Documents', ctx: '~150' },
  generate_image: { cat: 'Media', ctx: '~150' },
  manage_skills: { cat: 'Knowledge', ctx: '~200' },
  manage_rag: { cat: 'Knowledge', ctx: '~150' },
  query_sql: { cat: 'Knowledge', ctx: '~200' },
  db_memory: { cat: 'Knowledge', ctx: '~200' },
  memory: { cat: 'Knowledge', ctx: '~200' },
  background_task: { cat: 'Sessions', ctx: '~200' },
  send_to_session: { cat: 'Sessions', ctx: '~100' },
  create_session: { cat: 'Sessions', ctx: '~100' },
  list_sessions: { cat: 'Sessions', ctx: '~100' },
  manage_session: { cat: 'Sessions', ctx: '~100' },
  list_models: { cat: 'System', ctx: '~100' },
  api_call: { cat: 'System', ctx: '~200' },
  manage_endpoints: { cat: 'System', ctx: '~100' },
  manage_mcp: { cat: 'System', ctx: '~100' },
  manage_tokens: { cat: 'System', ctx: '~100' },
  manage_settings: { cat: 'System', ctx: '~100' },
};

/** What the system page can wipe, one row each. */
export const WIPE_KINDS = ['chats', 'skills', 'notes', 'documents', 'gallery', 'calendar'];
