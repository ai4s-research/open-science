# Scientific manuscript audit workflow on Open Science Desktop

**Integration report — 2026-12-06**

## Scope and environment

This is a user-side integration report, not a change to Open Science's application code. The goal was to configure a Windows research workstation for evidence-based manuscript auditing, reproducible numerical checks, and selective AI-assisted peer review while preserving original research data and limiting model usage.

- Open Science Desktop: 0.7.3 (installed executable version).
- Bundled OpenCode: 2.2.5 (CLI version).
- Operating system: Windows; Python 3.12.10 for existing scientific MCP environment; Python 3.13.15 in an isolated environment for AI Peer Review.
- Primary agent: Codex 6.2 Sol, as displayed by the installed client. Claude Code is available for independent review on demand. No automatic escalation to higher-cost models.
- Approval mode: approve; unchanged. No new paid API credentials were configured.

## Configuration and validation

| Component | Installation or integration | Validation |
|---|---|---|
| Paper Search MCP | Existing OpenCode connector; registered the same local stdio command in Codex and Claude Code | MCP initialization, 57 tool definitions, successful Crossref DOI lookup |
| BioMCP | Existing OpenCode connector; registered in Codex and Claude Code | MCP initialization, 36 tool definitions; Claude reports connected |
| Jupyter MCP | Existing OpenCode connector | Session diagnostic reported a response and zero active kernels; no notebook analysis tested in that diagnostic |
| Open Science Browser | Existing OpenCode connector | Registered; no separate functional test performed |
| Paper2Agent | Skill installed from official repository | Skill files present; a complete upstream Paper2Agent conversion remains unverified |
| SciWrite | Skill installed from official repository | Skill files present; manuscript-specific efficacy not established |
| K-Dense scientific-agent-skills | Eleven selected skills installed | SKILL.md presence checked |
| RefChecker | Version 3.1.18, isolated Python environment | Package metadata and CLI help verified; reference-checking run not independently tested |
| AI Peer Review | Version 0.1.0, isolated Python 3.13 environment | Package metadata and CLI help verified; provider authorization and real review pending |
| Desktop Commander | Existing Codex MCP registration; OpenCode registration attempted | Remote workstation access verified separately; OpenCode UI showed pending, connection not confirmed; Claude registration not verified |
| Elicit / Consensus | Exposed in a Codex session | User-reported successful public-paper retrieval; not independently retested here |

The two MCP probes used the Python MCP client with stdio transport, ClientSession.initialize(), and list_tools(). Paper Search successfully resolved the public DOI [10.1038/s41586-026-11044-y](https://doi.org/10.1038/s41586-026-11044-y) to the corresponding Nature article. Optional CORE, DOAJ, and Unpaywall configuration was absent; some search capabilities may therefore be limited. Listing tools is not equivalent to exercising every tool.

## Reproducible installation approach

Repositories checked out at the following commits:

| Repository | Commit |
|---|---|
| [Paper2Agent](https://github.com/jmiao24/Paper2Agent) | `8c2d059165ef8cdcb70dbea76655b9c2b55b38e6` |
| [SciWrite](https://github.com/labarba/sciwrite) | `5b2ef3bb4477d69c61e0480359894ac04136bb32` |
| [Scientific Agent Skills](https://github.com/K-Dense-AI/scientific-agent-skills) | `4c84072e38c381581b8217a314211d24cc20a4d3` |
| [RefChecker](https://github.com/markrussinovich/refchecker) | `684f9b3` |
| [AI Peer Review](https://github.com/poldrack/ai-peer-review) | `9c474f7` |

Selected K-Dense skills: scientific-writing, scientific-critical-thinking, peer-review, literature-review, citation-management, experimental-design, statistical-analysis, statistical-power, statsmodels, uncertainty-and-units, analytical-method-validation.

Skills were copied without overwriting existing directories into the user agent skills directory, Claude's skills directory, and the Open Science bundled OpenCode profile's skills directory. A custom manuscript-evidence-audit skill was added for section-level evidence tracking and preservation of source files. Restart or refresh may be necessary to load newly added skills; verify recognition in each agent rather than assuming a shared registry.

For the existing scientific MCP virtual environment, the registered commands were:

- `<science-mcp-env>/Scripts/python.exe -m paper_search_mcp.server`
- `<science-mcp-env>/Scripts/python.exe -m biomcp run`

Register with each supported client using its native MCP registration interface. For Codex, use `codex mcp add NAME -- COMMAND ARGUMENTS`; for Claude, use `claude mcp add --scope user --transport stdio NAME -- COMMAND ARGUMENTS`. Check existing registrations first. Do not duplicate existing servers or copy secrets between configurations.

RefChecker was installed from its checkout in a separate venv. AI Peer Review initially failed on Python 3.12 because the package requires Python >=3.13; creating a Python 3.13 venv with uv resolved the incompatibility. CLI help is a smoke test, not scientific validation.

## Specialists and memory

Six OpenCode subagents were created in the profile's agent directory, using the managed specialist file format described by Open Science's source. Each has a focused description, instructions, and a skill allowlist.

| Specialist | Purpose |
|---|---|
| revision-literatura | Evidence and bibliographic verification |
| auditoria-estadistica | Experimental design and statistical reproducibility |
| revision-disciplinar | Domain-specific scientific interpretation |
| editor-cientifico | Scientific editing without changing verified results |
| revisor-critico | Critical review and issue prioritization |
| reproducibilidad | Local scripts, traceability, and reproducible tools |

The bundled OpenCode command `debug agents` recognized all six. No model override was assigned. Direct invocation of these native specialists from Codex or Claude via ACP remains unverified; they should not be advertised as cross-agent subagents until tested.

Global memory was configured with evidence verification, data integrity, reproducibility, selective delegation, and approval rules. Project-specific instructions were backed up before replacing the generic single-agent template in a newly created research project. Existing unrelated projects were preserved.

## Research workflow

1. Inventory source documents and data; record file provenance, version, and hashes locally.
2. Reconcile raw measurements, spreadsheet formulas, statistical exports and manuscript tables. Do not select a source merely because it fits a reported value.
3. Independently reproduce numerical results; distinguish agreement with a historical export from validity of input data and model assumptions.
4. Implement read-only manuscript-specific MCP tools with explicit inputs, units, provenance and tests.
5. Audit bibliographic support and scientific claims before editing prose.
6. Use an independent reviewer selectively; retain researcher approval for final conclusions.

A user-reported pilot reproduced historical statistical exports and exercised four prototype local MCP tools over stdio. It also identified unresolved input provenance and model-fit issues. This is a useful demonstration of the distinction between computational reproducibility and experimental validity, not an independent certification of the manuscript or the upstream Paper2Agent implementation.

## Open issues / suggested improvements

- Show MCP startup errors and executable resolution failures explicitly instead of an indefinite pending state, particularly for Windows npm/npx commands.
- Clarify whether OpenCode's native specialist registry is available to external ACP agents and which connector/skill configurations are inherited.
- Provide a low-cost health-check view that separates installed, registered, protocol-initialized, and functionally tested components.
- Support exporting a redacted configuration manifest with versions, test status and reproducibility metadata, excluding credentials and research data.
- Validate full Paper2Agent conversion, RefChecker reference verification, and cross-agent coordination with public or synthetic fixtures before production use.

## Privacy and limitations

No private manuscripts, experimental data, local personal paths, research-specific hashes, credentials, email contents or model conversation histories are included in this public report. This is an observational setup record from one workstation; it does not claim universal compatibility or upstream support for untested configurations.

See [Open Science documentation](https://github.com/ai4s-research/open-science/blob/master/docs/CONNECT_YOUR_TOOLS.md) for the native connector and skill model.
