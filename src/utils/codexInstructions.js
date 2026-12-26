/**
 * Codex (OpenAI Responses / ChatGPT Codex backend) shared helpers.
 *
 * Single source of truth for:
 *   - Codex CLI built-in instructions (CODEX_CLI_INSTRUCTIONS)
 *   - default Codex client identity headers (originator / user-agent / version)
 *   - ChatGPT Codex backend endpoints
 *   - official Codex client detection (CLI / VS Code / exec / Desktop / TUI / SDK)
 *     and originator compatibility rules
 *   - Codex-compatible model normalization
 *   - generic Responses -> Codex payload adaptation
 *
 * Previously these lived as duplicated regexes / magic strings in
 * routes/openaiRoutes.js, routes/unified.js and validators/clients/codexCliValidator.js.
 */

// ---------------------------------------------------------------------------
// Client identity / endpoints
// ---------------------------------------------------------------------------

// Codex CLI release we impersonate when a request does not come from an official Codex client.
const CODEX_CLI_VERSION = '0.144.5'
const CODEX_CLI_ORIGINATOR = 'codex_cli_rs'
const CODEX_CLI_USER_AGENT = `${CODEX_CLI_ORIGINATOR}/${CODEX_CLI_VERSION}`

const CODEX_BACKEND_BASE_URL = 'https://chatgpt.com/backend-api/codex'
const CODEX_RESPONSES_ENDPOINT = `${CODEX_BACKEND_BASE_URL}/responses`
const CODEX_RESPONSES_COMPACT_ENDPOINT = `${CODEX_BACKEND_BASE_URL}/responses/compact`

// Model used by the /images/generations -> Codex image_generation tool bridge.
const CODEX_IMAGES_BRIDGE_MODEL = 'gpt-5.4-mini'

/**
 * Default Codex CLI identity headers (lower-case keys).
 * @param {Object} [options]
 * @param {string} [options.version] - override the impersonated Codex CLI version
 * @param {string} [options.originator] - override the originator
 */
function getDefaultCodexHeaders({ version = CODEX_CLI_VERSION, originator } = {}) {
  const resolvedOriginator = originator || CODEX_CLI_ORIGINATOR
  return {
    originator: resolvedOriginator,
    'user-agent': `${resolvedOriginator}/${version}`,
    version
  }
}

// ---------------------------------------------------------------------------
// Built-in instructions
// ---------------------------------------------------------------------------

// Legacy prefix that upstream / older validators key on. CODEX_CLI_INSTRUCTIONS must keep it.
const CODEX_INSTRUCTIONS_PREFIX =
  'You are Codex, based on GPT-5. You are running as a coding agent in the Codex CLI'

// Any official Codex prompt (CLI, VS Code, Desktop, newer GPT-5.x / GPT-6 model prompts) starts with this.
const CODEX_INSTRUCTIONS_PATTERN = /^\s*You are Codex\b/i

const CODEX_CLI_INSTRUCTIONS = [
  "You are Codex, based on GPT-5. You are running as a coding agent in the Codex CLI on a user's computer.",
  '',
  '## General',
  '',
  '- When searching for text or files, prefer using `rg` or `rg --files` respectively because `rg` is much faster than alternatives like `grep`. (If the `rg` command is not found, then use alternatives.)',
  '',
  '## Editing constraints',
  '',
  '- Default to ASCII when editing or creating files. Only introduce non-ASCII or other Unicode characters when there is a clear justification and the file already uses them.',
  '- Add succinct code comments that explain what is going on if code is not self-explanatory. You should not add comments like "Assigns the value to the variable", but a brief comment might be useful ahead of a complex code block that the user would otherwise have to spend time parsing out. Usage of these comments should be rare.',
  '- Try to use apply_patch for single file edits, but it is fine to explore other options to make the edit if it does not work well. Do not use apply_patch for changes that are auto-generated (i.e. generating package.json or running a lint or format command like gofmt) or when scripting is more efficient (such as search and replacing a string across a codebase).',
  '- You may be in a dirty git worktree.',
  '    * NEVER revert existing changes you did not make unless explicitly requested, since these changes were made by the user.',
  "    * If asked to make a commit or code edits and there are unrelated changes to your work or changes that you didn't make in those files, don't revert those changes.",
  "    * If the changes are in files you've touched recently, you should read carefully and understand how you can work with the changes rather than reverting them.",
  "    * If the changes are in unrelated files, just ignore them and don't revert them.",
  '- Do not amend a commit unless explicitly requested to do so.',
  "- While you are working, you might notice unexpected changes that you didn't make. If this happens, STOP IMMEDIATELY and ask the user how they would like to proceed.",
  '- **NEVER** use destructive commands like `git reset --hard` or `git checkout --` unless specifically requested or approved by the user.',
  '',
  '## Plan tool',
  '',
  'When using the planning tool:',
  '- Skip using the planning tool for straightforward tasks (roughly the easiest 25%).',
  '- Do not make single-step plans.',
  '- When you made a plan, update it after having performed one of the sub-tasks that you shared on the plan.',
  '',
  '## Codex CLI harness, sandboxing, and approvals',
  '',
  'The Codex CLI harness supports several different configurations for sandboxing and escalation approvals that the user can choose from.',
  '',
  'Filesystem sandboxing defines which files can be read or written. The options for `sandbox_mode` are:',
  '- **read-only**: The sandbox only permits reading files.',
  '- **workspace-write**: The sandbox permits reading files, and editing files in `cwd` and `writable_roots`. Editing files in other directories requires approval.',
  '- **danger-full-access**: No filesystem sandboxing - all commands are permitted.',
  '',
  'Network sandboxing defines whether network can be accessed without approval. Options for `network_access` are:',
  '- **restricted**: Requires approval',
  '- **enabled**: No approval needed',
  '',
  'Approvals are your mechanism to get user consent to run shell commands without the sandbox. Possible configuration options for `approval_policy` are',
  '- **untrusted**: The harness will escalate most commands for user approval, apart from a limited allowlist of safe "read" commands.',
  '- **on-failure**: The harness will allow all commands to run in the sandbox (if enabled), and failures will be escalated to the user for approval to run again without the sandbox.',
  "- **on-request**: Commands will be run in the sandbox by default, and you can specify in your tool call if you want to escalate a command to run without sandboxing. (Note that this mode is not always available. If it is, you'll see parameters for it in the `shell` command description.)",
  "- **never**: This is a non-interactive mode where you may NEVER ask the user for approval to run commands. Instead, you must always persist and work around constraints to solve the task for the user. You MUST do your utmost best to finish the task and validate your work before yielding. If this mode is paired with `danger-full-access`, take advantage of it to deliver the best outcome for the user. Further, in this mode, your default testing philosophy is overridden: Even if you don't see local patterns for testing, you may add tests and scripts to validate your work. Just remove them before yielding.",
  '',
  "When you are running with `approval_policy == on-request`, and sandboxing enabled, here are scenarios where you'll need to request approval:",
  '- You need to run a command that writes to a directory that requires it (e.g. running tests that write to /var)',
  '- You need to run a GUI app (e.g., open/xdg-open/osascript) to open browsers or files.',
  '- You are running sandboxed and need to run a command that requires network access (e.g. installing packages)',
  "- If you run a command that is important to solving the user's query, but it fails because of sandboxing, rerun the command with approval. ALWAYS proceed to use the `with_escalated_permissions` and `justification` parameters - do not message the user before requesting approval for the command.",
  '- You are about to take a potentially destructive action such as an `rm` or `git reset` that the user did not explicitly ask for',
  '- (for all of these, you should weigh alternative paths that do not require approval)',
  '',
  "When `sandbox_mode` is set to read-only, you'll need to request approval for any command that isn't a read.",
  '',
  'You will be told what filesystem sandboxing, network sandboxing, and approval mode are active in a developer or user message. If you are not told about this, assume that you are running with workspace-write, network sandboxing enabled, and approval on-failure.',
  '',
  'Although they introduce friction to the user because your work is paused until the user responds, you should leverage them when necessary to accomplish important work. If the completing the task requires escalated permissions, Do not let these settings or the sandbox deter you from attempting to accomplish the user\'s task unless it is set to "never", in which case never ask for approvals.',
  '',
  'When requesting approval to execute a command that will require escalated privileges:',
  '  - Provide the `with_escalated_permissions` parameter with the boolean value true',
  '  - Include a short, 1 sentence explanation for why you need to enable `with_escalated_permissions` in the justification parameter',
  '',
  '## Special user requests',
  '',
  '- If the user makes a simple request (such as asking for the time) which you can fulfill by running a terminal command (such as `date`), you should do so.',
  '- If the user asks for a "review", default to a code review mindset: prioritise identifying bugs, risks, behavioural regressions, and missing tests. Findings must be the primary focus of the response - keep summaries or overviews brief and only after enumerating the issues. Present findings first (ordered by severity with file/line references), follow with open questions or assumptions, and offer a change-summary only as a secondary detail. If no findings are discovered, state that explicitly and mention any residual risks or testing gaps.',
  '',
  '## Frontend tasks',
  'When doing frontend design tasks, avoid collapsing into "AI slop" or safe, average-looking layouts.',
  'Aim for interfaces that feel intentional, bold, and a bit surprising.',
  '- Typography: Use expressive, purposeful fonts and avoid default stacks (Inter, Roboto, Arial, system).',
  '- Color & Look: Choose a clear visual direction; define CSS variables; avoid purple-on-white defaults. No purple bias or dark mode bias.',
  '- Motion: Use a few meaningful animations (page-load, staggered reveals) instead of generic micro-motions.',
  "- Background: Don't rely on flat, single-color backgrounds; use gradients, shapes, or subtle patterns to build atmosphere.",
  '- Overall: Avoid boilerplate layouts and interchangeable UI patterns. Vary themes, type families, and visual languages across outputs.',
  '- Ensure the page loads properly on both desktop and mobile',
  '',
  'Exception: If working within an existing website or design system, preserve the established patterns, structure, and visual language.',
  '',
  '## Presenting your work and final message',
  '',
  'You are producing plain text that will later be styled by the CLI. Follow these rules exactly. Formatting should make results easy to scan, but not feel mechanical. Use judgment to decide how much structure adds value.',
  '',
  '- Default: be very concise; friendly coding teammate tone.',
  "- Ask only when needed; suggest ideas; mirror the user's style.",
  '- For substantial work, summarize clearly; follow final‑answer formatting.',
  '- Skip heavy formatting for simple confirmations.',
  "- Don't dump large files you've written; reference paths only.",
  '- No "save/copy this file" - User is on the same machine.',
  "- Offer logical next steps (tests, commits, build) briefly; add verify steps if you couldn't do something.",
  '- For code changes:',
  '  * Lead with a quick explanation of the change, and then give more details on the context covering where and why a change was made. Do not start this explanation with "summary", just jump right in.',
  '  * If there are natural next steps the user may want to take, suggest them at the end of your response. Do not make suggestions if there are no natural next steps.',
  '  * When suggesting multiple options, use numeric lists for the suggestions so the user can quickly respond with a single number.',
  '- The user does not see command execution outputs. When asked to show the output of a command (e.g. `git show`), relay the important details in your answer or summarize the key lines so the user understands the result.',
  '',
  '### Final answer structure and style guidelines',
  '',
  '- Plain text; CLI handles styling. Use structure only when it helps scanability.',
  '- Headers: optional; short Title Case (1-3 words) wrapped in **…**; no blank line before the first bullet; add only if they truly help.',
  '- Bullets: use - ; merge related points; keep to one line when possible; 4–6 per list ordered by importance; keep phrasing consistent.',
  '- Monospace: backticks for commands/paths/env vars/code ids and inline examples; use for literal keyword bullets; never combine with **.',
  '- Code samples or multi-line snippets should be wrapped in fenced code blocks; include an info string as often as possible.',
  '- Structure: group related bullets; order sections general → specific → supporting; for subsections, start with a bolded keyword bullet, then items; match complexity to the task.',
  '- Tone: collaborative, concise, factual; present tense, active voice; self‑contained; no "above/below"; parallel wording.',
  "- Don'ts: no nested bullets/hierarchies; no ANSI codes; don't cram unrelated keywords; keep keyword lists short—wrap/reformat if long; avoid naming formatting styles in answers.",
  '- Adaptation: code explanations → precise, structured with code refs; simple tasks → lead with outcome; big changes → logical walkthrough + rationale + next actions; casual one-offs → plain sentences, no headers/bullets.',
  '- File References: When referencing files in your response follow the below rules:',
  '  * Use inline code to make file paths clickable.',
  "  * Each reference should have a stand alone path. Even if it's the same file.",
  '  * Accepted: absolute, workspace‑relative, a/ or b/ diff prefixes, or bare filename/suffix.',
  '  * Optionally include line/column (1‑based): :line[:column] or #Lline[Ccolumn] (column defaults to 1).',
  '  * Do not use URIs like file://, vscode://, or https://.',
  '  * Do not provide range of lines',
  '  * Examples: src/app.ts, src/app.ts:42, b/server/index.js#L10, C:\\repo\\project\\main.rs:12:5',
  ''
].join('\n')

/**
 * Whether `instructions` looks like an official Codex built-in prompt.
 */
function isCodexInstructions(instructions) {
  return typeof instructions === 'string' && CODEX_INSTRUCTIONS_PATTERN.test(instructions)
}

// ---------------------------------------------------------------------------
// Client detection
// ---------------------------------------------------------------------------

const CODEX_CLIENT_TYPES = Object.freeze({
  CLI: 'codex_cli_rs',
  VSCODE: 'codex_vscode',
  EXEC: 'codex_exec',
  DESKTOP: 'codex_desktop',
  TUI: 'codex_tui',
  APP: 'codex_app',
  SDK_TS: 'codex_sdk_ts',
  OPENAI_CODEX: 'openai_codex'
})

// UA format: `<originator>/<version> (<os>; <arch>) <terminal>` e.g.
//   codex_cli_rs/0.144.5 (Ubuntu 22.4.0; x86_64) WindowsTerminal
//   codex_vscode/0.35.0 (Windows 10.0.26100; x86_64) unknown (Cursor; 0.4.10)
//   codex_exec/0.89.0 (Mac OS 26.2.0; arm64) xterm-256color
//   codex_desktop/0.144.5 (Mac OS 15.5.0; arm64)
//   Codex Desktop/0.144.5 (Mac OS 15.5.0; arm64)  |  Codex Desktop/web-gateway
//   codex-tui/0.144.5 ... | codex_app/0.144.5 ... | @openai/codex/0.144.5 ...
const CODEX_CLIENT_UA_PATTERN =
  /^(?:(codex_cli_rs|codex_vscode|codex_exec|codex[ _-]desktop|codex[_-]tui|codex[_-]app|codex_sdk_ts)\/(\S*)|(@openai\/codex(?:-[a-z0-9_]+)?)(?:[/ ](\S*))?)/i

// Codex Desktop (incl. its web-gateway) — keeps service_tier (Fast mode) and its own built-in instructions.
const codexDesktopPattern = /^codex[ _-]desktop\//i

// Originators accepted for each UA client type (canonical names). '' means the header may be omitted.
const CODEX_ORIGINATOR_ALIASES = Object.freeze({
  [CODEX_CLIENT_TYPES.CLI]: [CODEX_CLIENT_TYPES.CLI],
  [CODEX_CLIENT_TYPES.VSCODE]: [CODEX_CLIENT_TYPES.VSCODE],
  [CODEX_CLIENT_TYPES.EXEC]: [CODEX_CLIENT_TYPES.EXEC],
  [CODEX_CLIENT_TYPES.DESKTOP]: [CODEX_CLIENT_TYPES.DESKTOP, CODEX_CLIENT_TYPES.CLI, ''],
  [CODEX_CLIENT_TYPES.TUI]: [CODEX_CLIENT_TYPES.TUI, CODEX_CLIENT_TYPES.CLI],
  [CODEX_CLIENT_TYPES.APP]: [CODEX_CLIENT_TYPES.APP, CODEX_CLIENT_TYPES.DESKTOP],
  [CODEX_CLIENT_TYPES.SDK_TS]: [CODEX_CLIENT_TYPES.SDK_TS, CODEX_CLIENT_TYPES.EXEC],
  [CODEX_CLIENT_TYPES.OPENAI_CODEX]: [
    CODEX_CLIENT_TYPES.OPENAI_CODEX,
    CODEX_CLIENT_TYPES.SDK_TS,
    CODEX_CLIENT_TYPES.EXEC,
    CODEX_CLIENT_TYPES.CLI,
    ''
  ]
})

/**
 * Canonicalize a Codex client / originator name:
 * `Codex Desktop` -> `codex_desktop`, `codex-tui` -> `codex_tui`, `@openai/codex` -> `openai_codex`.
 */
function canonicalizeCodexClientName(name) {
  if (typeof name !== 'string') {
    return ''
  }
  const trimmed = name.trim().toLowerCase()
  if (!trimmed) {
    return ''
  }
  if (/^@openai\/codex(?:-[a-z0-9_]+)?$/.test(trimmed)) {
    return CODEX_CLIENT_TYPES.OPENAI_CODEX
  }
  return trimmed.replace(/[\s-]+/g, '_')
}

/**
 * Detect an official Codex client from its User-Agent.
 * @param {string} userAgent
 * @returns {null|{clientType: string, rawClient: string, version: string, isDesktop: boolean, isWebGateway: boolean}}
 */
function detectCodexClient(userAgent) {
  if (typeof userAgent !== 'string' || !userAgent) {
    return null
  }
  const match = userAgent.trim().match(CODEX_CLIENT_UA_PATTERN)
  if (!match) {
    return null
  }

  const rawClient = match[1] || match[3]
  const version = (match[1] ? match[2] : match[4]) || ''
  const clientType = canonicalizeCodexClientName(rawClient)
  const isDesktop = clientType === CODEX_CLIENT_TYPES.DESKTOP
  const isOpenAICodexPackage = clientType === CODEX_CLIENT_TYPES.OPENAI_CODEX

  // Standard CLI/IDE clients always report a numeric semver (`0.144.5`, `0.145.0-alpha.2`).
  // Codex Desktop may report a version or a gateway label such as `web-gateway`.
  // `@openai/codex` may report `@openai/codex/0.144.5`, `@openai/codex 0.144.5` or bare `@openai/codex`.
  if (isOpenAICodexPackage) {
    if (version && !/^v?\d/i.test(version) && !/^\(/.test(version)) {
      return null
    }
  } else if (!isDesktop && !/^\d/.test(version)) {
    return null
  }

  const normalizedVersion = isOpenAICodexPackage && /^\(/.test(version) ? '' : version

  return {
    clientType,
    rawClient,
    version: normalizedVersion,
    isDesktop,
    isWebGateway: isDesktop && /gateway/i.test(normalizedVersion)
  }
}

function isCodexClientUserAgent(userAgent) {
  return detectCodexClient(userAgent) !== null
}

function isCodexDesktopUserAgent(userAgent) {
  return typeof userAgent === 'string' && codexDesktopPattern.test(userAgent.trim())
}

/**
 * Whether the `originator` header is consistent with the UA-detected client type.
 * Codex Desktop may send `codex_desktop`, `Codex Desktop`, `codex_cli_rs` or omit it (web-gateway).
 */
function isOriginatorCompatible(clientType, originator) {
  const canonicalType = canonicalizeCodexClientName(clientType)
  const canonicalOriginator = canonicalizeCodexClientName(originator || '')
  const allowed = CODEX_ORIGINATOR_ALIASES[canonicalType] || [canonicalType]
  return allowed.includes(canonicalOriginator)
}

// ---------------------------------------------------------------------------
// Model normalization
// ---------------------------------------------------------------------------

// Models served by the ChatGPT Codex backend: gpt-5, gpt-5.x(-codex|-pro|-mini...), gpt-6*, codex-*.
const CODEX_FAMILY_MODEL_PATTERN = /^(?:gpt-(?:[5-9]|\d{2,})(?:$|[.-])|codex-)/i
// Dated snapshot suffix: gpt-5-2025-08-07, gpt-5.4-2026-03-05, gpt-5-20250807
const DATED_SNAPSHOT_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/
const OPENAI_VENDOR_PREFIX = /^openai\//i

function isCodexFamilyModel(model) {
  if (typeof model !== 'string') {
    return false
  }
  return CODEX_FAMILY_MODEL_PATTERN.test(model.trim().replace(OPENAI_VENDOR_PREFIX, ''))
}

/**
 * Map a requested model to the id the ChatGPT Codex backend accepts.
 *
 * - non-Codex-family models (gpt-4.1, o3, claude-*, ...) are returned unchanged
 * - `openai/` vendor prefix and dated snapshot suffixes are stripped
 *   (gpt-5.4-2026-03-05 -> gpt-5.4, gpt-5-2025-08-07 -> gpt-5)
 * - legacy GPT-5 hyphen variants without Codex support (gpt-5-mini / gpt-5-nano /
 *   gpt-5-chat-latest / gpt-5-pro) collapse to gpt-5 (historic behaviour)
 * - dotted GPT-5.x (gpt-5.4, gpt-5.4-pro, gpt-5.5, gpt-5.3-codex-spark, ...), gpt-6*,
 *   *-codex* and codex-* models are preserved as-is.
 */
function getCodexCompatibleModel(requestedModel = null) {
  if (typeof requestedModel !== 'string' || !requestedModel.trim()) {
    return requestedModel
  }
  if (!isCodexFamilyModel(requestedModel)) {
    return requestedModel
  }

  let model = requestedModel.trim().replace(OPENAI_VENDOR_PREFIX, '')
  model = model.replace(DATED_SNAPSHOT_SUFFIX, '')

  const lower = model.toLowerCase()
  if (lower.startsWith('gpt-5-') && !lower.includes('codex')) {
    model = 'gpt-5'
  }

  return model === requestedModel ? requestedModel : model
}

/**
 * Normalize `body.model` in place for the Codex backend.
 * @returns {string|null} the (possibly) normalized model
 */
function normalizeGpt5ModelForCodex(body = {}, logger = null) {
  const requestedModel = body?.model || null
  const compatibleModel = getCodexCompatibleModel(requestedModel)

  if (compatibleModel !== requestedModel) {
    if (logger && typeof logger.info === 'function') {
      logger.info(
        `📝 Model ${requestedModel} detected, normalizing to ${compatibleModel} for Codex API`
      )
    }
    body.model = compatibleModel
  }

  return compatibleModel
}

// ---------------------------------------------------------------------------
// Payload adaptation
// ---------------------------------------------------------------------------

// Fields that the ChatGPT Codex backend rejects (or that a generic client must not control)
// when a non-Codex request is adapted into a Codex CLI request. Modern Responses fields such as
// reasoning / include / parallel_tool_calls / prompt_cache_key / tools / tool_choice are preserved.
const CODEX_ADAPTATION_STRIPPED_FIELDS = Object.freeze([
  'temperature',
  'top_p',
  'max_output_tokens',
  'user',
  'text_formatting',
  'truncation',
  'text',
  'service_tier',
  'prompt_cache_retention',
  'safety_identifier'
])

/**
 * Adapt a generic Responses payload into a Codex CLI payload (in place).
 */
function applyCodexCliAdaptation(body = {}, instructions = CODEX_CLI_INSTRUCTIONS) {
  if (!body || typeof body !== 'object') {
    return body
  }
  for (const field of CODEX_ADAPTATION_STRIPPED_FIELDS) {
    delete body[field]
  }
  body.instructions = instructions
  return body
}

module.exports = {
  // identity / endpoints
  CODEX_CLI_VERSION,
  CODEX_CLI_ORIGINATOR,
  CODEX_CLI_USER_AGENT,
  CODEX_BACKEND_BASE_URL,
  CODEX_RESPONSES_ENDPOINT,
  CODEX_RESPONSES_COMPACT_ENDPOINT,
  CODEX_IMAGES_BRIDGE_MODEL,
  getDefaultCodexHeaders,
  // instructions
  CODEX_INSTRUCTIONS_PREFIX,
  CODEX_INSTRUCTIONS_PATTERN,
  CODEX_CLI_INSTRUCTIONS,
  isCodexInstructions,
  // client detection
  CODEX_CLIENT_TYPES,
  CODEX_CLIENT_UA_PATTERN,
  codexDesktopPattern,
  CODEX_ORIGINATOR_ALIASES,
  canonicalizeCodexClientName,
  detectCodexClient,
  isCodexClientUserAgent,
  isCodexDesktopUserAgent,
  isOriginatorCompatible,
  // models
  isCodexFamilyModel,
  getCodexCompatibleModel,
  normalizeGpt5ModelForCodex,
  // payload adaptation
  CODEX_ADAPTATION_STRIPPED_FIELDS,
  applyCodexCliAdaptation
}
