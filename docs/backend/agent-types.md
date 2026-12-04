# Subagent types

The assistant hands independent pieces of work to subagents with the `delegate`
tool (`src/subagents.py`). Two types are built in:

| Type | Tools |
|------|-------|
| `research` (default) | knowledge base, web, read-only database |
| `worker` | research tools plus files, Python and bash in the chat's sandbox, and the skill library (`read_skill`) |

An admin can add types of their own, for a kind of helper the company needs
again and again. Each type is one Markdown file in `data/agents/` (in Docker:
the app's data volume), the same way opencode, Qwen Code and Claude Code
define agents:

```markdown
---
name: controlling-analyst
description: Answers questions on cost centres and monthly figures from the ERP database.
base: research
tools: query_sql, search_knowledge, read_knowledge
model: large
---
You work for the controlling team. Figures come from the ERP database; amounts
are in EUR, the fiscal year starts in April. Name the table each figure comes from.
```

| Field | Meaning |
|-------|---------|
| `name` | Lowercase letters, digits, `-` and `_`; not `research` or `worker`. This is what the assistant passes as `type`. |
| `description` | When to use the type. It is listed in the `delegate` tool, so the assistant picks the type from it. Keep it to one sentence. |
| `base` | `research` (default) or `worker`. Decides the built-in instructions and which tools are possible. |
| `tools` | Optional, comma-separated. Narrows the base's tools; names the base does not allow are ignored. Without it the type gets all of the base's tools. |
| `model` | Optional, `small` or `large`: the default model size (see the subagent model in Settings). A task can still ask for the other one. |
| Body | Added to the subagent's instructions as its role. |

Files are read again when they change, with no restart. A file without valid
frontmatter is skipped and logged. Like the built-in types, a custom type never
gets `delegate` itself, so it cannot start subagents of its own.

The list of types is part of the `delegate` tool, so adding or changing a type
changes the tool list once; with no files in `data/agents/` nothing changes.
Implementation: `src/agent_types.py`.
