import fs from "node:fs";

export const DIGEST_SCHEMA_VERSION = "2.1";

export const VALID_DIGEST_DOMAINS = [
  "math_theory",
  "engineering_design",
  "engineering_code",
  "general_deep",
];

// Verbatim / technical fields exempt from prose length & markdown-syntax guards.
// Subagents must ONLY put strings literally observed in raw-rN.md, diff-rN.patch, or inspected files here.
const VERBATIM_KEYS = new Set([
  "formula",
  "formula_verbatim",
  "code",
  "code_or_spec",
  "key_output",
  "command",
  "command_output",
  "verbatim",
  "file",
  "path",
  "lines",
  "lines_or_symbols",
  "raw_output_path",
  "r1_output_path",
  "diff_path",
  "run_id",
  "thread_id",
  "model",
  "evidence",
  "cwd",
  "sandbox",
  "completed_at",
]);

const PROSE_MAX_CHARS = 360;

const LEAKAGE_PATTERNS = [
  {
    code: "markdown_heading_leak",
    regex: /(?:^|\n)\s*#{1,6}\s+\S/,
    message:
      "Plain fact field contains a Markdown heading (# ...); split into structured fields instead.",
  },
  {
    code: "bold_colon_fragment_leak",
    regex: /\*\*[^*\n]{1,40}[:：]\*\*/,
    message:
      "Plain fact field contains GPT-style bold-colon formatting (**xxx:**); use plain atomic prose.",
  },
  {
    code: "nested_list_leak",
    regex: /\n\s*[-*•]\s+.+\n\s*[-*•]\s+/,
    message:
      "Plain fact field contains multi-line bullet lists; split items into JSON array elements.",
  },
  {
    code: "third_person_meta_framing",
    regex:
      /(?:^|[，。；\s])(?:GPT|Codex|后台模型|原报告|原文)(?:认为|指出|建议|表示|提到|称|给出)/,
    message:
      "Plain fact field uses third-person meta-reporting ('GPT指出...'); state objective facts directly.",
  },
];

// Action-slang jargon check emitted as non-blocking warnings so domain terms (e.g. network firewalls) never deadlock validation
const ACTION_SLANG_REGEX =
  /落盘|写死|锁死|排雷|手术刀|防火墙|断流|叠甲|劫持|空烧|降载底线|闭环|归口/;

export const DOMAIN_CORE_REQUIRED_KEYS = {
  math_theory: [
    "theorems_or_claims",
    "derivation_steps",
    "worked_examples_or_special_cases",
    "numerical_or_empirical_checks",
  ],
  engineering_design: [
    "architecture_or_plan",
    "tradeoffs_and_alternatives",
    "evidence_refs",
    "action_sequence",
  ],
  general_deep: [
    "architecture_or_plan",
    "tradeoffs_and_alternatives",
    "evidence_refs",
    "action_sequence",
  ],
  engineering_code: [
    "root_cause_or_objective",
    "file_changes",
    "artifacts",
    "verification",
    "experiment_findings",
    "untested_or_followup_items",
  ],
};

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function scanProseFields(
  node,
  fieldPath,
  parentKey,
  violations,
  warnings,
  stats
) {
  if (node === null || node === undefined) return;
  if (typeof node === "string") {
    stats.total_string_fields += 1;
    if (VERBATIM_KEYS.has(parentKey)) {
      stats.verbatim_fields += 1;
      return;
    }
    stats.prose_fields += 1;
    const trimmed = node.trim();
    if (trimmed.length > PROSE_MAX_CHARS) {
      violations.push({
        code: "prose_blob_too_long",
        path: fieldPath,
        chars: trimmed.length,
        limit: PROSE_MAX_CHARS,
        message: `Field "${fieldPath}" is ${trimmed.length} chars (limit ${PROSE_MAX_CHARS}); split into atomic array items or move formulas/code into verbatim fields.`,
      });
    }
    for (const pat of LEAKAGE_PATTERNS) {
      if (pat.regex.test(trimmed)) {
        violations.push({
          code: pat.code,
          path: fieldPath,
          message: `${pat.message} (at ${fieldPath})`,
        });
      }
    }
    const slangMatch = trimmed.match(ACTION_SLANG_REGEX);
    if (slangMatch) {
      warnings.push(
        `Action-slang/metaphor "${slangMatch[0]}" detected at ${fieldPath}; prefer plain technical Chinese.`
      );
    }
    return;
  }

  if (Array.isArray(node)) {
    // Table rows and column headers are raw data cells; skip prose-length/markdown checks
    if (parentKey === "rows" || parentKey === "columns") return;
    for (let i = 0; i < node.length; i += 1) {
      scanProseFields(
        node[i],
        `${fieldPath}[${i}]`,
        parentKey,
        violations,
        warnings,
        stats
      );
    }
    return;
  }

  if (typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      const nextPath = fieldPath ? `${fieldPath}.${k}` : k;
      scanProseFields(v, nextPath, k, violations, warnings, stats);
    }
  }
}

function checkRawCoverageHints(digest, serializedLength, warnings) {
  const rawPath = digest?.run_meta?.raw_output_path;
  if (!rawPath || typeof rawPath !== "string" || !fs.existsSync(rawPath)) {
    return;
  }
  let rawText = "";
  try {
    rawText = fs.readFileSync(rawPath, "utf8");
  } catch {
    return;
  }

  // Strip our archive metadata header before checking body signals
  const sepIdx = rawText.indexOf("\n---\n");
  const body = sepIdx >= 0 ? rawText.slice(sepIdx + 5) : rawText;

  // 1. Check if raw body has Markdown tables while digest.tables is empty
  const hasMdTable = /\n\|[^\n]+\|\s*\n\|\s*:?-{3,}/.test(body);
  if (hasMdTable && (!Array.isArray(digest.tables) || digest.tables.length === 0)) {
    warnings.push(
      "Source raw output contains Markdown table(s), but digest.tables is empty. Verify no quantitative/comparison table was dropped."
    );
  }

  // 2. Check if math_theory body has display equations while digest has zero formulas
  if (digest.domain === "math_theory") {
    const hasMath = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]/.test(body);
    const serialized = JSON.stringify(digest.core_content || {});
    const hasFormulaInDigest =
      /"formula"\s*:\s*"[^"]+/.test(serialized) ||
      /"formula_verbatim"\s*:\s*"[^"]+/.test(serialized);
    if (hasMath && !hasFormulaInDigest) {
      warnings.push(
        "Source math_theory output contains display equations, but no verbatim formula fields were populated in core_content."
      );
    }
  }

  // 3. Check if engineering_code has non-empty diff_path while file_changes is empty
  const diffPath = digest?.run_meta?.diff_path;
  if (
    digest.domain === "engineering_code" &&
    diffPath &&
    typeof diffPath === "string" &&
    fs.existsSync(diffPath)
  ) {
    try {
      const diffText = fs.readFileSync(diffPath, "utf8");
      if (
        diffText.trim().length > 0 &&
        (!digest.core_content?.file_changes ||
          digest.core_content.file_changes.length === 0)
      ) {
        warnings.push(
          "diff_path is non-empty, but core_content.file_changes is empty. List all modified files."
        );
      }
    } catch {
      // Ignore read errors
    }
  }

  // 4. Warn on excessive bloat (usually cross-slot duplication)
  const bloatLimit = Math.max(6000, Math.round(body.length * 2.2));
  if (serializedLength > bloatLimit) {
    warnings.push(
      `Digest JSON (${serializedLength} chars) exceeds 2.2x of raw body (${body.length} chars); remove cross-slot duplication so each fact lives once in its most specific slot.`
    );
  }
}

/**
 * Deterministically validate a structured digest JSON produced by duo-digest / duo-bridge.
 * Enforces schema completeness, atomic field granularity, and anti-style-leakage rules.
 */
export function validateDigestPayload(input) {
  let digest = input;
  if (typeof input === "string") {
    try {
      digest = JSON.parse(input);
    } catch (err) {
      return {
        valid: false,
        violations: [
          {
            code: "invalid_json",
            path: "$",
            message: `Digest string is not valid JSON: ${err.message}`,
          },
        ],
        warnings: [],
        stats: { total_string_fields: 0, prose_fields: 0, verbatim_fields: 0 },
      };
    }
  }

  const violations = [];
  const warnings = [];
  const stats = { total_string_fields: 0, prose_fields: 0, verbatim_fields: 0 };

  if (!isPlainObject(digest)) {
    return {
      valid: false,
      violations: [
        {
          code: "root_not_object",
          path: "$",
          message: "Digest root must be a JSON object.",
        },
      ],
      warnings,
      stats,
    };
  }

  if (digest.schema_version !== DIGEST_SCHEMA_VERSION) {
    violations.push({
      code: "invalid_schema_version",
      path: "schema_version",
      message: `schema_version must be "${DIGEST_SCHEMA_VERSION}".`,
    });
  }

  if (!VALID_DIGEST_DOMAINS.includes(digest.domain)) {
    violations.push({
      code: "invalid_domain",
      path: "domain",
      message: `domain must be one of: ${VALID_DIGEST_DOMAINS.join(", ")}.`,
    });
  }

  // Required top-level structure
  if (!isPlainObject(digest.run_meta)) {
    violations.push({
      code: "missing_run_meta",
      path: "run_meta",
      message: "run_meta object is required.",
    });
  } else {
    for (const k of ["run_id", "raw_output_path"]) {
      if (typeof digest.run_meta[k] !== "string" || !digest.run_meta[k].trim()) {
        violations.push({
          code: "missing_run_meta_field",
          path: `run_meta.${k}`,
          message: `run_meta.${k} must be a non-empty string.`,
        });
      }
    }
  }

  if (!Array.isArray(digest.direct_answers) || digest.direct_answers.length === 0) {
    violations.push({
      code: "missing_direct_answers",
      path: "direct_answers",
      message:
        "direct_answers must be a non-empty array answering each part of the user's request.",
    });
  } else {
    for (let i = 0; i < digest.direct_answers.length; i += 1) {
      const item = digest.direct_answers[i];
      if (!isPlainObject(item)) continue;
      const hasTopic =
        (typeof item.topic_or_question === "string" && item.topic_or_question.trim()) ||
        (typeof item.question === "string" && item.question.trim());
      if (!hasTopic) {
        violations.push({
          code: "missing_direct_answer_topic",
          path: `direct_answers[${i}].topic_or_question`,
          message: `direct_answers[${i}] must provide non-empty topic_or_question (or question).`,
        });
      }
    }
  }

  for (const arrField of [
    "definitions_and_premises",
    "tables",
    "referenced_files",
    "boundaries_and_risks",
    "clarifications_resolved",
    "supplementary_facts",
  ]) {
    if (!Array.isArray(digest[arrField])) {
      violations.push({
        code: "missing_array_field",
        path: arrField,
        message: `${arrField} must be an array (use [] if none apply).`,
      });
    }
  }

  if (!isPlainObject(digest.core_content)) {
    violations.push({
      code: "missing_core_content",
      path: "core_content",
      message: "core_content object is required.",
    });
  } else if (VALID_DIGEST_DOMAINS.includes(digest.domain)) {
    const reqKeys = DOMAIN_CORE_REQUIRED_KEYS[digest.domain] || [];
    for (const k of reqKeys) {
      if (!(k in digest.core_content)) {
        violations.push({
          code: "missing_core_field",
          path: `core_content.${k}`,
          message: `core_content.${k} is required for domain "${digest.domain}".`,
        });
      }
    }
  }

  if (!isPlainObject(digest.audit)) {
    violations.push({
      code: "missing_audit",
      path: "audit",
      message: "audit object is required.",
    });
  } else {
    if (typeof digest.audit.needs_callback !== "boolean") {
      violations.push({
        code: "invalid_audit_flag",
        path: "audit.needs_callback",
        message: "audit.needs_callback must be a boolean.",
      });
    }
    for (const k of ["triggered_rules", "keep_parts", "defects"]) {
      if (!Array.isArray(digest.audit[k])) {
        violations.push({
          code: "invalid_audit_array",
          path: `audit.${k}`,
          message: `audit.${k} must be an array.`,
        });
      }
    }
  }

  // Scan all prose fields for style leakage & oversized prose blobs
  scanProseFields(digest, "", "", violations, warnings, stats);

  // Check raw file coverage hints and cross-slot bloat
  const serializedLength = JSON.stringify(digest).length;
  checkRawCoverageHints(digest, serializedLength, warnings);

  return {
    valid: violations.length === 0,
    violations,
    warnings,
    stats,
  };
}

/**
 * Compact schema specification returned to subagents (or embedded in prompts)
 * so they know exact field names without reading long documentation.
 */
export function getDigestSchemaSpec(domain = "engineering_design") {
  const effectiveDomain = VALID_DIGEST_DOMAINS.includes(domain)
    ? domain
    : "engineering_design";

  const coreShapes = {
    math_theory: {
      theorems_or_claims: [{ id: "T1", statement: "string", formula: "verbatim LaTeX or ''" }],
      derivation_steps: [
        {
          step: 1,
          goal: "string",
          formula: "verbatim LaTeX or ''",
          justification: "string",
          edge_note: "string or ''",
        },
      ],
      worked_examples_or_special_cases: [
        { case: "string", setup: "string", result: "string", formula: "verbatim LaTeX or ''" },
      ],
      numerical_or_empirical_checks: [
        { check: "string", value: "string", implication: "string" },
      ],
    },
    engineering_design: {
      architecture_or_plan: [
        {
          component: "string",
          responsibility: "string",
          interface_or_contract: "string",
          code_or_spec: "verbatim code/spec or ''",
        },
      ],
      tradeoffs_and_alternatives: [
        {
          decision_point: "string",
          recommended: "string",
          rationale: "string",
          alternatives: "OPTIONAL: [{ option, pros, cons }] — omit or [] if source discussed no alternatives",
        },
      ],
      evidence_refs: [{ file: "path", lines: "L1-L20", fact: "string" }],
      action_sequence: [
        { order: 1, action: "string", target: "string", verification: "string" },
      ],
    },
    engineering_code: {
      root_cause_or_objective: "string",
      file_changes: [
        {
          file: "path",
          change_type: "add|modify|delete|rename|delivered|unknown (use delivered/unknown when no git diff exists)",
          lines_or_symbols: "string",
          what_changed: "string",
          why: "string",
        },
      ],
      artifacts: [
        {
          path: "generated report/csv/log/result path",
          kind: "report|results|manifest|log|other",
          summary: "string",
          checksum_or_scale: "optional string e.g. '1,132 SHA-256 entries' or ''",
        },
      ],
      verification: [
        { command: "verbatim command", passed: true, summary: "string", key_output: "verbatim output" },
      ],
      experiment_findings: [
        { topic: "string", metric_or_result: "string", detail: "string" },
      ],
      untested_or_followup_items: [{ item: "string", reason: "string" }],
    },
  };
  coreShapes.general_deep = coreShapes.engineering_design;

  return {
    schema_version: DIGEST_SCHEMA_VERSION,
    domain: effectiveDomain,
    rules: {
      prose_max_chars_per_field: PROSE_MAX_CHARS,
      forbidden_in_prose_fields: [
        "Markdown headings (# / ## / ###)",
        "Bold-colon GPT fragments (**Key:** ...)",
        "Multi-line bullet lists inside a single string",
        "Third-person meta-reporting ('GPT指出...', 'Codex认为...')",
      ],
      anti_fabrication_rules: [
        "verbatim / formula / code_or_spec / key_output MUST contain ONLY exact strings literally observed in raw-rN.md, diff-rN.patch, or inspected workspace files — never synthesize env vars, formulas, or code.",
        "Zero cross-slot duplication: store each fact ONCE in its single most specific slot (do NOT duplicate verification in tables[], or re-state full specs inside direct_answers).",
        "Omit alternatives when source mentions none; use change_type='delivered' or 'unknown' when no git diff exists, and separate non-code deliverables into core_content.artifacts[].",
      ],
      verbatim_exempt_fields: Array.from(VERBATIM_KEYS),
    },
    template: {
      schema_version: DIGEST_SCHEMA_VERSION,
      domain: effectiveDomain,
      run_meta: {
        run_id: "string",
        round: 1,
        thread_id: "string",
        kind: "think|code",
        trigger: "initial|user_followup|callback_guidance|clarification",
        model: "string",
        reasoning_effort: "string",
        fast_mode: false,
        sandbox: "read-only|workspace-write",
        cwd: "abs path or null",
        duration_sec: 0,
        completed_at: "ISO timestamp or ''",
        usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
        callback_count: 0,
        clarification_rounds: 0,
        raw_output_path: "abs path",
        r1_output_path: null,
        diff_path: null,
      },
      direct_answers: [
        { topic_or_question: "string", answer: "concise 1-2 sentence direct answer without repeating full core_content", confidence: "high|medium|low" },
      ],
      definitions_and_premises: [{ term_or_symbol: "string", definition: "string" }],
      core_content: coreShapes[effectiveDomain],
      tables: [
        {
          title: "string",
          notes: "per-table symbol definitions, formulas, hyperparameters, or significance legend",
          columns: ["col1"],
          rows: [["val1"]],
        },
      ],
      referenced_files: [{ path: "abs or repo path", lines: "optional line range or ''", role: "string" }],
      boundaries_and_risks: [
        { type: "boundary|counterexample|risk|limitation|uncertainty", condition: "string", detail: "string" },
      ],
      clarifications_resolved: [
        { ambiguity: "string", method: "code_inspection|codex_followup", resolution: "string", evidence: "string" },
      ],
      supplementary_facts: [{ topic: "string", fact: "string", verbatim: "" }],
      audit: {
        needs_callback: false,
        triggered_rules: [],
        keep_parts: [],
        defects: [
          {
            rule: "over_engineering|missed_requirement|scope_creep|constraint_violation|poor_structure|test_failure|math_error",
            location: "string",
            evidence: "string",
            target_fix: "string",
          },
        ],
      },
    },
  };
}
