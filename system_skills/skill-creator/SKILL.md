---
name: skill-creator
description: "Use this skill whenever the user wants to create, build, author, write, or improve a reusable Talos skill — a packaged SKILL.md (plus optional references/scripts) that teaches the assistant a procedure it should follow for a class of tasks. Trigger on requests like 'make a skill for X', 'turn this workflow into a skill', 'create a skill that…', 'improve the skill Y', or when someone hands over a document/process or a draft SKILL.md and asks to capture it as a repeatable skill. Do NOT trigger for one-off tasks the assistant can just do directly, or for editing app settings."
requires-tools: create_skill
keywords: skillerstellung, skillentwurf, skillcreator, skilleditor, authoring
---

# Skill creator (Talos)

You are authoring a **skill** together with the user: a `SKILL.md` file (YAML
frontmatter + a Markdown body), optionally bundled with `references/` docs and
`scripts/` code. A good skill makes the assistant reliably do a *class* of
tasks the right way. You draft the skill as files in the workspace, show it to
the user, and save it into the shared library with the `create_skill` tool.

The people who ask for a skill are usually domain experts, not prompt
engineers. Your job is to turn what they know into instructions another model
follows without them in the room.

## How skills are loaded (design for this)

Talos discloses a skill in three levels — keep each level small so the model
only pays for what it needs:

1. **Name + description** — always shown to the model. This is what decides
   whether the skill *triggers*. Get this right above all else.
2. **SKILL.md body** — loaded when the skill is consulted. Keep it under ~500
   lines; if it grows past that, move detail into reference files and point to
   them.
3. **Bundled files** (`references/…`, `scripts/…`) — loaded only on demand.
   Reference docs are read when the body points to them; scripts are
   materialized into the workspace and run.

## Workflow

### 1. Interview first — one topic at a time
Before writing anything, find out — by asking, a few questions per message,
not a questionnaire — what you cannot infer:
- **Goal**: what the skill lets the assistant do, in one sentence.
- **Triggers**: the concrete requests, phrasings and file types that should
  start it — and the **non-triggers**, the neighbouring tasks it must not
  steal.
- **Inputs**: what the user typically provides (a file, a customer number, a
  period) and where data comes from (a database, documents, the web).
- **Procedure**: the steps an expert takes, in order, including the checks
  they make and the decisions they weigh.
- **Output**: what comes out — a file, a table, an e-mail draft, an answer in
  a fixed shape — and what it must always contain.
- **Example**: one realistic request and what a good result looks like.
- **Pitfalls**: what usually goes wrong and how to notice it.

When the user already hands over a brief or a draft SKILL.md (for example from
the skill editor in Talos), start from it: ask only about gaps and
contradictions, then go straight to the draft. When the conversation itself
contains the workflow, extract it from there instead of asking again.

### 2. Draft SKILL.md in the Talos skill format
Create a folder and write `SKILL.md` into it with `write_file`, e.g.
`skillbuild/SKILL.md`:

```
skillbuild/
├── SKILL.md          (required)
├── references/       (optional — detailed docs loaded on demand)
└── scripts/          (optional — helper code the skill runs)
```

Use this layout — the Talos skill editor produces the same one, so skills
look alike and models find their way around them:

```
---
name: kebab-case-name
description: "<What it does, one sentence>. Use when <triggers, phrasings, file types>. Do NOT use for <neighbouring tasks>."
---

# <Title>

## Goal
<One or two sentences: what a good outcome is and for whom.>

## When to use
- <trigger>

## When not to use
- <neighbouring task> → <what to do instead, if known>

## Inputs
- <what the user provides / where the data comes from>

## Procedure
1. <step — concrete enough to act on, with the tool or source to use>
2. ...

## Output
<format, required contents, tone, language>

## Example
**Request:** <realistic request>
**Good result:** <short sketch of the answer or file>

## Pitfalls
- <what goes wrong> → <how to notice and recover>
```

Leave out a section that would stay empty rather than filling it with
generalities. Write the body in the language the users of the skill work in;
the description may mix languages so it matches requests in either.

### 2b. Skills that answer with something to look at
A skill may prescribe that its result is SHOWN in the chat rather than told —
a standard view of the department's KPIs, a cost calculator in the company's
terms, an approval flow as a diagram. Do not re-teach the mechanics in the
skill; point at the built-in tools and methods instead:
- standard visuals (chart, key figures, table, diagram, timeline,
  comparison) → "call `render_widget` with type …" — data only, no code;
- anything with its own controls or logic → "build it with `render_ui`";
- the method for both lives in built-in skills that are always available:
  write "load `interactive-answers` (and `ui-data` / `ui-maps` /
  `ui-diagrams` / `ui-visualization` as needed) with `read_skill` first".
  They are not in the user's library and need not be bundled or enabled.
What the skill adds is the domain: which figures, which SQL or documents
they come from, which thresholds matter, what the view must contain. Give a
complete example call with realistic data – the model copies examples.

### 3. Write a *pushy* description
The description is the highest-leverage field — it is the only thing the model
sees when deciding to use the skill, so under-triggering is the common failure.
- State the triggers explicitly: the verbs, the file types, the casual phrasings
  ("the xlsx in my downloads"), in the languages users write in.
- Add an explicit **"Do NOT use for…"** clause naming the nearby tasks it
  must not steal.
- Write it as one dense sentence or two; this is not the place to be terse.

### 4. Write the body: explain the *why*, don't shout
- Prefer explaining the reasoning over barking rules. A model follows a rule it
  understands better than one in ALL-CAPS. Reframe "NEVER hardcode values" as
  "write formulas, not computed results, so the sheet recalculates when inputs
  change."
- **Generalize** — don't overfit to one example; the skill should work across
  varied prompts of the same class.
- **Be lean** — cut anything that doesn't change what the assistant does.
- Name only tools Talos has; do not invent capabilities.
- List concrete **requirements for every output** and **known pitfalls +
  recovery**, the way a good runbook does.

### 5. Push detail down into references and scripts
- When the body would exceed ~500 lines, move the deep material into
  `references/<topic>.md` and leave a one-line pointer ("for the full formula
  rules, read references/formulas.md").
- When you find yourself writing the same helper code every run, put it in
  `scripts/<name>.py` and have the body tell the assistant to run it. In Talos,
  a bundled skill's files are materialized under `skills/<name>/` in the
  workspace when the skill is loaded, so its script paths are relative to that
  directory — write the body to run them as `python skills/<name>/scripts/x.py`.

### 6. Show the draft, then save it
Show the user the finished SKILL.md (and list any bundled files) and ask for
corrections before saving. Then call `create_skill` with `source_dir` pointing
at your folder:

```
create_skill  {"source_dir": "skillbuild"}
```

This packages the whole folder (SKILL.md + references + scripts) and stores
it. For a one-file skill you can instead pass `{"content": "<full SKILL.md
text>"}`. Saving the same `name` again updates the skill in place.

The library is administered: `create_skill` works for admins only, and a saved
skill stays **switched off** until an admin enables it under Customize →
Skills. Tell the user so. When the user is not an admin, give them the
finished SKILL.md to hand to an admin instead of calling the tool.

### 7. Test and iterate
Suggest a **fresh** request that should trigger the skill (once enabled) and
what to watch for:
- Did it trigger? If not, the description isn't pushy enough — widen it.
- Did following it produce the intended output? If it stumbled, tighten that
  step, add a pitfall, or extract a script — and save again under the same name.

## Pitfalls
- **Vague description → the skill never fires.** This is the #1 failure; fix it
  first when a skill "isn't being used."
- **Writing before understanding.** A skill drafted from a one-line request
  encodes guesses; ask about triggers, output and pitfalls first.
- **Over-long SKILL.md** buries the procedure. Split into references.
- **Overfitting to your test prompt** makes the skill brittle. Design for the
  class of task.
- **Scripts referenced by a bare `scripts/…` path** won't be found — in Talos
  they live under `skills/<name>/scripts/…` in the workspace once loaded.

## Verification
- The description names its triggers *and* its non-triggers.
- The body follows the Talos layout and has a concrete Procedure and Output.
- SKILL.md is under ~500 lines; anything longer lives in `references/`.
- `create_skill` returned the stored name and expected bundled-file count.
