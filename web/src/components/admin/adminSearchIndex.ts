import type { SettingsPage } from '@/state/ui';
import { TOOL_META, WIPE_KINDS } from '../settings/constants';

/* What the settings search finds inside the pages: every card title, setting
 * label and hint, by its i18n key, filed under the page (and tab) that renders
 * it. The texts themselves come from the current language at search time, so
 * translations need nothing here — but a new setting, card or tab does: add
 * its key to the place below that mirrors the component.
 *
 * A row is a label key; its hint is found by itself when it is named
 * `<label>Hint` (or by the place's `hint` rule). Anything else spells the hint
 * out: `{ k, hint }`. Card titles work the same way. */

export type IndexRow = string | { k: string; hint?: string };

export interface IndexCard {
  /** Heading of the card (a `Section`, a block, or a sub-heading). Leave it out
   *  for rows that sit right under the page or tab. */
  title?: string;
  /** Hint under the heading, when it isn't `<title>Hint`. */
  hint?: string;
  rows?: IndexRow[];
}

export interface IndexPlace {
  page: SettingsPage;
  /** i18n key of the tab label, for pages built from tabs. The search clicks
   *  the tab whose text this is. */
  tab?: string;
  /** Pages whose settings sit one level down: `ragGlobal` is the global
   *  defaults of the knowledge-base page. */
  space?: 'ragGlobal';
  /** Card headings are buttons that fold their rows away (the tool list):
   *  opening the card shows the row. */
  expand?: boolean;
  /** Where the hint of a row lives, when it isn't `<label>Hint`. */
  hint?: (key: string) => string;
  cards: IndexCard[];
}

const ai = (section: string) => `settings.ai.page.sections.${section}.label`;
const mcp = (section: string) => `mcpServer.nav.${section}`;
const mcpTools = (names: string[]): IndexRow[] =>
  names.map((n) => ({ k: `mcpServer.toolNames.${n}`, hint: `settings.mcp.toolHints.${n}` }));
const ragHint = (k: string) => k.replace(/^settings\.rag\./, 'settings.rag.hint.');
const ragService = (k: string, use: string): IndexRow => ({ k, hint: `settings.rag.service.${use}Use` });

const vis = (keys: string[]): IndexRow[] => keys.map((k) => `settings.appearance.vis.${k}`);

/** The built-in tools, by category, as the Agent tools page lists them. */
const toolCards: IndexCard[] = (() => {
  const byCat = new Map<string, string[]>();
  for (const [id, meta] of Object.entries(TOOL_META)) {
    if (!byCat.has(meta.cat)) byCat.set(meta.cat, []);
    byCat.get(meta.cat)!.push(id);
  }
  return [...byCat].map(([cat, ids]) => ({
    title: `settings.tools.cats.${cat}`,
    rows: ids.map((id) => ({ k: `settings.toolMeta.${id}.name`, hint: `settings.toolMeta.${id}.desc` })),
  }));
})();

export const ADMIN_SEARCH_INDEX: IndexPlace[] = [
  /* ── Personal (settings/PersonalPage.tsx) ── */
  {
    page: 'appearance',
    cards: [
      { rows: ['theme', 'language', 'llmLanguage', 'density', 'workingAnimation'].map((k) => `settings.appearance.${k}`) },
      { title: 'settings.appearance.sec.sidebar', rows: vis(['sidebarUserBar', 'sidebarSettingsBtn']) },
      { title: 'settings.appearance.sec.chatArea', rows: ['settings.appearance.turnSummary', ...vis(['welcomeText', 'showThinking', 'incognitoBtn', 'messageMetrics'])] },
      { title: 'settings.appearance.sec.chatBar', rows: vis(['composerAttach', 'composerModelPicker', 'contextMeter']) },
    ],
  },
  { page: 'personalization', cards: [{ rows: ['settings.personalization.enabled', 'settings.personalization.instructions'] }] },
  {
    page: 'shortcuts',
    cards: [{ rows: ['search', 'toggle_sidebar', 'new_session', 'dictate', 'star_session', 'delete_session', 'admin_panel', 'cancel'].map((k) => `settings.shortcuts.labels.${k}`) }],
  },
  {
    page: 'account',
    cards: [
      { rows: ['settings.account.displayName'] },
      { title: 'settings.account.changePassword' },
      { title: 'settings.account.twoFactor' },
    ],
  },

  /* ── AI defaults (ai/AiWorkspace.tsx) ── */
  {
    page: 'ai',
    tab: ai('models'),
    cards: [
      { title: 'settings.ai.chatCard', rows: ['settings.ai.chatModel', 'settings.ai.fallbacksLabel'] },
      { title: 'settings.ai.utilityModel', hint: 'settings.ai.utilityHint', rows: ['settings.ai.fallbacksLabel'] },
      { title: 'settings.ai.vision', rows: ['settings.ai.visionEnabled', 'settings.ai.visionModel', 'settings.ai.fallbacksLabel'] },
    ],
  },
  {
    page: 'ai',
    tab: ai('prompt'),
    cards: [
      { title: 'settings.ai.systemPrompt' },
      { title: 'settings.ai.promptStyleSection', rows: ['settings.ai.promptStyle'] },
    ],
  },
  {
    page: 'ai',
    tab: ai('agent'),
    cards: [
      { title: 'settings.ai.limitsCard', hint: 'settings.ai.toolCallLimitHint', rows: ['settings.ai.maxSteps', 'settings.ai.toolCallLimit', 'settings.ai.goalMaxRounds'] },
      { title: 'settings.ai.toolsCard', rows: ['settings.ai.toolParallelism', 'settings.ai.toolScripts'] },
    ],
  },
  {
    page: 'ai',
    tab: ai('subagents'),
    cards: [
      { title: 'settings.ai.subagents', hint: 'settings.ai.subagentsEnabledHint', rows: ['settings.ai.subagentsEnabled', 'settings.ai.subagentModel', 'settings.ai.subagentReasoning'] },
      { title: 'settings.ai.limitsCard', rows: ['settings.ai.subagentParallelism', 'settings.ai.subagentMaxRounds', 'settings.ai.deepResearchMaxRounds'] },
      { title: 'settings.ai.agentTypes.title' },
    ],
  },
  {
    page: 'ai',
    tab: ai('context'),
    cards: [
      { title: 'settings.ai.compactCard', rows: ['settings.ai.autoCompact', 'settings.ai.compactionModel'] },
      { title: 'settings.ai.contextCard', rows: ['settings.ai.toolCompression', 'settings.ai.reasoningPassback'] },
    ],
  },
  {
    page: 'ai',
    tab: ai('answers'),
    cards: [{ title: ai('answers'), rows: ['settings.ai.interactiveAnswers', 'settings.ai.uiMaps'] }],
  },

  /* ── Monitoring (monitoring/SettingsTab.tsx) ── */
  {
    page: 'monitoring',
    tab: 'monitoring.tabs.settings',
    cards: [
      { title: 'monitoring.settings.sources', rows: ['monitoring.settings.prometheus', 'monitoring.settings.docker', 'monitoring.settings.extra'] },
      { title: 'monitoring.settings.found' },
    ],
  },

  /* ── Model test (modeltest/SettingsTab.tsx) ── */
  {
    page: 'modeltest',
    tab: 'modelTest.tabs.settings',
    cards: [
      { title: 'modelTest.settings.claude' },
      { title: 'modelTest.settings.grader', rows: ['modelTest.settings.graderModel', 'modelTest.settings.graderEffort', 'modelTest.settings.graderEnabled', 'modelTest.settings.webCheck'] },
      {
        title: 'modelTest.settings.limits',
        rows: ['runs', 'turn_timeout_min', 'question_timeout_min', 'run_max_hours', 'pause_between_turns_s', 'pause_between_questions_s', 'grade_timeout_min', 'limit_max_wait_min', 'reasoning_effort'].map((k) => `modelTest.fields.${k}`),
      },
    ],
  },

  /* ── Agent tools (settings/ToolsPanel) ── */
  { page: 'tools', expand: true, cards: toolCards },

  /* ── Web access (settings/WebPanel) ── */
  {
    page: 'web',
    cards: [
      { title: 'settings.web.backend', rows: ['settings.web.provider', 'settings.web.instance'] },
      { title: 'settings.web.privacy', rows: ['settings.web.leakGuard'] },
      { title: 'settings.web.allowlist' },
      { title: 'settings.web.blocklist' },
    ],
  },

  /* ── Integrations (settings/IntegrationsPanel) ── */
  {
    page: 'integrations',
    cards: [
      { title: 'settings.integrations.title', hint: 'settings.integrations.hint', rows: ['settings.integrations.preset', 'settings.integrations.name', 'settings.integrations.baseUrl', 'settings.integrations.apiKey'] },
      {
        title: 'settings.sql.title',
        hint: 'settings.sql.intro',
        rows: ['settings.sql.type', 'settings.sql.host', 'settings.sql.port', 'settings.sql.database', 'settings.sql.readonlyUser', 'settings.sql.password', 'settings.sql.odbcDriver'],
      },
      { title: 'settings.sql.contextTitle', hint: 'settings.sql.contextHint' },
    ],
  },

  /* ── MCP connections (settings/McpServersPanel.tsx) ── */
  {
    page: 'mcpServers',
    cards: [
      { title: 'settings.mcpServers.title', hint: 'settings.mcpServers.intro' },
      { title: 'settings.mcpServers.presetsTitle' },
      { title: 'settings.mcpServers.addTitle', rows: ['settings.mcpServers.addMode'] },
    ],
  },

  /* ── Plugins (settings/PluginsPanel.tsx) ── */
  {
    page: 'plugins',
    cards: [{ title: 'settings.plugins.addTitle', hint: 'settings.plugins.addHint' }],
  },

  /* ── Sandboxes (settings/SandboxesPanel.tsx) ── */
  {
    page: 'sandboxes',
    cards: [
      { title: 'settings.sandboxes.limitTitle', rows: [{ k: 'settings.sandboxes.defaultLimit', hint: 'settings.sandboxes.limitHint' }] },
      { title: 'settings.sandboxes.accountsTitle' },
    ],
  },

  /* ── Knowledge bases: global defaults (rag/RagSettingsForm.tsx) ── */
  {
    page: 'rag',
    space: 'ragGlobal',
    hint: ragHint,
    cards: [{ title: 'settings.rag.group.general', rows: [{ k: 'settings.rag.ragEnabled', hint: 'settings.rag.hint.enabled' }, 'settings.rag.provider'] }],
  },
  {
    page: 'rag',
    space: 'ragGlobal',
    tab: 'settings.rag.tabs.services',
    hint: ragHint,
    cards: [
      {
        title: 'settings.rag.group.core',
        rows: [
          ragService('settings.rag.service.embedding', 'embedding'),
          ragService('settings.rag.service.qdrant', 'qdrant'),
          ragService('settings.rag.service.rerank', 'rerank'),
          ragService('settings.rag.sparseModel', 'sparse'),
        ],
      },
      {
        title: 'settings.rag.group.optional',
        rows: [
          ragService('settings.rag.vlmModel', 'vlm'),
          ragService('settings.rag.service.llm', 'llm'),
          ragService('settings.rag.service.asr', 'asr'),
          ragService('settings.rag.service.image', 'image'),
        ],
      },
    ],
  },
  {
    page: 'rag',
    space: 'ragGlobal',
    tab: 'settings.rag.tabs.ingest',
    hint: ragHint,
    cards: [
      {
        title: 'settings.rag.group.sources',
        rows: [
          'settings.rag.asrEnabled', 'settings.rag.asrLanguage', 'settings.rag.asrCorrect', 'settings.rag.asrPrompt',
          'settings.rag.videoFramesEnabled', 'settings.rag.videoFramesInterval', 'settings.rag.videoFramesMax',
          'settings.rag.pdfVlmEnabled', 'settings.rag.captionLanguage', 'settings.rag.imageEnabled', 'settings.rag.codeEnabled',
        ],
      },
      { title: 'settings.rag.group.chunking', rows: ['settings.rag.chunkMaxChars', 'settings.rag.chunkOverlapChars', 'settings.rag.embeddingTokenizer', 'settings.rag.embeddingMaxTokens'] },
      { title: 'settings.rag.group.enrichment', rows: ['settings.rag.contextualEnabled', 'settings.rag.autoKeywords', 'settings.rag.autoQuestions'] },
      { title: 'settings.rag.group.privacy', rows: ['settings.rag.redactEnabled'] },
    ],
  },
  {
    page: 'rag',
    space: 'ragGlobal',
    tab: 'settings.rag.tabs.search',
    hint: ragHint,
    cards: [
      {
        title: 'settings.rag.group.results',
        rows: ['settings.rag.chatTopK', 'settings.rag.searchTopK', 'settings.rag.candidateTopK', 'settings.rag.rerankMinScore', 'settings.rag.similarityThreshold', 'settings.rag.maxContextChars'],
      },
      {
        title: 'settings.rag.group.behavior',
        rows: [
          'settings.rag.autoInjectEnabled', 'settings.rag.queryRewriteEnabled', 'settings.rag.sufficiencyGate', 'settings.rag.groundingGate',
          'settings.rag.numberGate', 'settings.rag.expandToParent', 'settings.rag.parentMaxChars', 'settings.rag.contextWindow',
        ],
      },
      { title: 'settings.rag.group.prompts', rows: ['settings.rag.queryPrefix', 'settings.rag.contextPrompt'] },
    ],
  },

  /* ── AI endpoints (settings/AssistantsPanel) ── */
  {
    page: 'assistants',
    cards: [
      {
        title: 'settings.assistants.title',
        hint: 'settings.assistants.intro',
        rows: [
          'settings.assistants.endpoint', 'settings.assistants.model', 'settings.assistants.systemPrompt', 'settings.assistants.temperature',
          'settings.assistants.maxTokens', 'settings.assistants.useRag', 'settings.assistants.useSql', 'settings.assistants.reasoning',
          'settings.assistants.requireAuth',
        ],
      },
      { title: 'settings.assistants.usageTitle' },
    ],
  },

  /* ── Talos as MCP server (mcp/McpWorkspace.tsx) ── */
  {
    page: 'mcp',
    tab: mcp('overview'),
    cards: [
      { rows: ['offer', 'token', 'connect'].map((s) => ({ k: `mcpServer.overview.steps.${s}.title`, hint: `mcpServer.overview.steps.${s}.text` })) },
      { title: 'mcpServer.overview.familiesTitle' },
      { title: 'mcpServer.overview.connectTitle', rows: ['mcpServer.overview.endpoint', 'mcpServer.overview.header', 'mcpServer.overview.claudeCode'] },
    ],
  },
  {
    page: 'mcp',
    tab: mcp('access'),
    cards: [
      { title: 'settings.mcp.tokens.title', hint: 'settings.mcp.tokens.intro' },
      { title: 'mcpServer.access.profilesTitle', hint: 'mcpServer.access.profilesHint' },
      { title: 'mcpServer.access.limits', rows: ['settings.mcp.rateLimit'] },
    ],
  },
  {
    page: 'mcp',
    tab: mcp('rag'),
    cards: [
      { rows: [{ k: 'settings.mcp.ragEnabled', hint: 'mcpServer.rag.lead' }] },
      { title: 'mcpServer.family.content', rows: ['mcpServer.rag.all', 'mcpServer.rag.some'] },
      { title: 'mcpServer.family.tools', hint: 'mcpServer.family.toolsHint', rows: mcpTools(['rag_query', 'rag_list_collections', 'rag_list_documents', 'rag_get_document']) },
      { title: 'mcpServer.rag.special', hint: 'settings.mcp.ragScopesHint', rows: ['settings.mcp.ragScopes.sql'] },
      { title: 'mcpServer.family.limits', rows: ['settings.mcp.ragMaxResults'] },
    ],
  },
  {
    page: 'mcp',
    tab: mcp('skills'),
    cards: [
      { rows: [{ k: 'settings.mcp.skillsEnabled', hint: 'mcpServer.skills.lead' }] },
      { title: 'mcpServer.family.content', rows: ['mcpServer.skills.all', 'mcpServer.skills.some'] },
      { title: 'mcpServer.family.tools', hint: 'mcpServer.family.toolsHint', rows: mcpTools(['skills_list', 'skills_search', 'skills_get', 'skills_read_reference']) },
      { title: 'mcpServer.skills.presentation', rows: ['settings.mcp.perSkillTools'] },
    ],
  },
  {
    page: 'mcp',
    tab: mcp('web'),
    cards: [
      { rows: [{ k: 'settings.mcp.webEnabled', hint: 'mcpServer.web.lead' }] },
      { title: 'mcpServer.web.rules', rows: ['mcpServer.web.inherit', 'mcpServer.web.own', 'settings.mcp.safesearch'] },
      { title: 'mcpServer.web.search', rows: ['settings.mcp.searxng', 'settings.mcp.maxResults', 'settings.mcp.maxChars'] },
      { title: 'mcpServer.web.domains', rows: ['settings.mcp.allowlist', 'settings.mcp.blocklist'] },
      { title: 'mcpServer.family.tools', hint: 'mcpServer.family.toolsHint', rows: mcpTools(['web_search', 'web_fetch']) },
    ],
  },
  {
    page: 'mcp',
    tab: mcp('sql'),
    cards: [
      { rows: [{ k: 'settings.mcp.sqlEnabled', hint: 'settings.mcp.sqlDescription' }] },
      { title: 'mcpServer.sql.connection', hint: 'settings.mcp.sqlConnectionHint' },
      { title: 'mcpServer.sql.network', rows: ['settings.mcp.sqlDnsSearch'] },
    ],
  },
  {
    page: 'mcp',
    tab: mcp('sandbox'),
    cards: [
      { rows: [{ k: 'settings.mcp.sandboxEnabled', hint: 'mcpServer.sandbox.lead' }] },
      { title: 'mcpServer.sandbox.howTitle' },
    ],
  },
  {
    page: 'mcp',
    tab: mcp('git'),
    cards: [
      {
        title: 'settings.mcp.git.title',
        rows: [
          'settings.mcp.git.url', 'settings.mcp.git.branch', 'settings.mcp.git.token', 'settings.mcp.git.default',
          'settings.mcp.git.skillsInterval', 'settings.mcp.git.exclude', { k: 'settings.mcp.git.openOnLan', hint: 'mcpServer.git.openOnLanHint' },
        ],
      },
    ],
  },

  /* ── System (settings/SystemPanel) ── */
  {
    page: 'system',
    cards: [
      { title: 'settings.system.about', rows: ['settings.system.version', 'settings.system.updates'] },
      { title: 'settings.system.dataBackup', rows: ['settings.system.backupHint', 'settings.system.exportData', 'settings.system.importData'] },
      {
        title: 'settings.system.dangerZone',
        hint: 'settings.system.dangerHint',
        rows: WIPE_KINDS.map((kind) => ({ k: `settings.system.rows.${kind}.label`, hint: `settings.system.rows.${kind}.sub` })),
      },
    ],
  },
];
