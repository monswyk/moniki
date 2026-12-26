# Diagrams and voice-to-text

## Diagrams
Agents create diagrams through MCP; the web UI shows them and lets users edit the source. The source is always text stored in the page document. No graphical editor, no extra container.

| Type | Block | Source | Covers |
|---|---|---|---|
| mermaid | `mermaid` (04) | Mermaid text | flowchart, UML (sequence, class, state), ER, Gantt |
| bpmn | `bpmn` | BPMN 2.0 XML | business processes |

### BPMN block
- Attributes: `blockId`, `xml`. Block-level atom, allowed wherever `mermaid` is allowed.
- Rendered in the browser with the bpmn-js viewer, loaded lazily. The bpmn.io watermark stays visible (license condition).
- Web editing: source and preview side by side. A changed source is sent to the validation service; only a valid, normalised source is written to the document. An invalid draft stays local to the editing user with the error shown.
- Markdown: fenced code block with language `bpmn`. Export and import round-trip without loss.

### Validation and layout (one shared server function for web and MCP)
- Limit 512 KB per source. XML is parsed with bpmn-moddle; DOCTYPE/ENTITY declarations are rejected.
- Source with complete diagram information (BPMNDI): stored unchanged.
- Source without BPMNDI: coordinates are computed on save, including pools, lanes and message flows. Agents never have to supply coordinates.
- If an element cannot be laid out, the call fails and lists the element ids. Elements never disappear silently.
- Failure: error code `invalid_diagram` with message and, if known, line and column. Nothing is stored.

### MCP tools
| Tool | Input | Result |
|---|---|---|
| list_diagrams | page_id | block_id, type, position in the page |
| get_diagram | page_id, block_id | type, source, page version |
| create_diagram | page_id, type, source, position | block_id, version, published |
| update_diagram | page_id, block_id, source, base_version | version, published |
| validate_diagram | type, source | valid, errors, normalised source |

`position`: `start`, `end` (default) or `after_block_id`.

## MCP write semantics (applies to all content tools)
- Writes go to the live document inside one transaction; concurrent edits elsewhere on the page survive.
- Page published and without pending changes: the write is published as a new version (source `mcp`), result `published: true`.
- Page is a draft or has unpublished changes by someone else: the write stays in the draft, result `published: false`. The agent never publishes foreign changes implicitly; `publish_page` does it explicitly.
- `base_version` differs from the current version: `version_conflict` with the current version, nothing written.

## Voice-to-text
- Microphone button in the editor toolbar: click starts, click stops, automatic stop after `STT_MAX_SECONDS`. The text is inserted at the cursor as a normal undoable edit.
- `POST /api/speech/transcribe` forwards the audio to `STT_URL`, an OpenAI-compatible `/v1/audio/transcriptions` endpoint (e.g. a self-hosted Whisper server). Language = UI language of the user.
- Requires `edit` on the page. Audio is kept in memory only, never stored or logged; the transcript is not logged.
- Not exposed via MCP: agents write text directly.

| Variable | Meaning |
|---|---|
| `STT_URL` | base URL of the speech endpoint; empty = feature off, button hidden |
| `STT_MODEL` | model name sent to the endpoint |
| `STT_API_KEY` | optional bearer key |
| `STT_MAX_SECONDS` | maximum recording length, default 120 |
