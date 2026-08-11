/**
 * Seed Playbooks for the Prompt Operations Workbench
 *
 * These ten starter workflows are derived from the POW product mission and typical use cases:
 * POW helps users clarify goals, assemble context, build reusable workflows, run them with
 * explicit review, evaluate results, and preserve evidence for improvement. The ten playbooks
 * demonstrate:
 *   1. Research/information synthesis (evidence-synthesis, research-briefing)
 *   2. Technical analysis (code-review, technical-documentation, audit-checklist)
 *   3. Creative/structured content (content-generation, decision-memo, proposal-generation)
 *   4. Data and process (data-transformation)
 *   5. Customer-facing work (customer-support-response)
 *
 * Source: Derived from PRODUCT_SCOPE_AND_DECISIONS.md (product principles #4–5, success measures),
 * UX_FLOWS_AND_WIREFRAMES.md (guided intake workflow), and IMPLEMENTATION_PLAN.md (M7 deliverables).
 * All titles and descriptions use plain language suitable for users unfamiliar with prompt engineering,
 * per product principle #5 and acceptance criterion 7 (nontechnical person understanding).
 *
 * Each playbook includes complete, real seed PromptSpecs for every llm_run step so that
 * a nontechnical user can materialize a playbook and run it without authoring prompts.
 */

import { contentHash, newId } from "@pow/domain";
import {
  PROMPT_SPEC_SCHEMA_VERSION,
  PromptSpecSchema,
  promptSpecHash,
  type PromptSpec,
} from "@pow/prompt-engine";
import { WorkflowSpecSchema, type WorkflowSpec, type WorkflowStep } from "@pow/workflow-engine";

// ============================================================================
// Type Definitions
// ============================================================================

export interface PromptSeed {
  readonly id: string;
  readonly version: string;
  readonly spec: PromptSpec;
  readonly contentHash: string;
}

export interface PlaybookSeed {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;
  readonly purpose: string;
  readonly spec: WorkflowSpec;
  readonly contentHash: string;
  readonly prompts: readonly PromptSeed[];
}

export interface MaterializedPlaybook {
  readonly workflow: WorkflowSpec;
  readonly prompts: readonly PromptSpec[];
}

/**
 * Materializes a seed playbook into an editable unit with fresh IDs.
 * Returns both the workflow and accompanying prompts with new IDs that are wired consistently.
 * The materialized copies are independent and mutable; seeds remain immutable.
 */
export function materializePlaybook(seed: PlaybookSeed): MaterializedPlaybook {
  const idMap = new Map<string, string>();

  // Generate new IDs for all prompts and create independent copies
  const materializedPrompts = seed.prompts.map((promptSeed) => {
    const newPromptId = newId();
    idMap.set(promptSeed.id, newPromptId);
    return structuredClone(promptSeed.spec);
  });

  // Clone workflow and update all prompt references with new IDs
  const workflowClone = structuredClone(seed.spec);
  for (const step of workflowClone.steps) {
    if (step.promptTemplateId && idMap.has(step.promptTemplateId)) {
      step.promptTemplateId = idMap.get(step.promptTemplateId) ?? step.promptTemplateId;
    }
    if (step.promptVersionId && idMap.has(step.promptVersionId)) {
      step.promptVersionId = idMap.get(step.promptVersionId) ?? step.promptVersionId;
    }
  }

  const materializedWorkflow = WorkflowSpecSchema.parse(workflowClone);
  return { workflow: materializedWorkflow, prompts: materializedPrompts };
}

// ============================================================================
// Helper Functions
// ============================================================================

const contract = (kind: "text" | "json", description: string) => ({ kind, description });

function workflowStep(
  id: string,
  type: "user_input" | "context_select" | "llm_run" | "transform" | "schema_validate" | "evaluate" | "human_approval" | "export_artifact",
  dependsOn: string[],
  promptVersionId: string | null = null,
  overrides: Partial<WorkflowStep> = {},
): WorkflowStep {
  return {
    id,
    name: id.replaceAll("_", " "),
    type,
    dependsOn,
    inputContract: contract("json", "Structured workflow input"),
    outputContract: contract("json", "Structured workflow output"),
    promptTemplateId: promptVersionId ? promptVersionId : null,
    promptVersionId,
    inputMapping: dependsOn.length === 0 ? "run.input" : `${dependsOn.join(",")} outputs`,
    optional: false,
    approvalRequired: type === "human_approval",
    timeoutMs: 30_000,
    maxAttempts: 1,
    costLimitMicrousd: 100_000,
    ...overrides,
  };
}

function createPromptSeed(id: string, version: string, spec: Omit<PromptSpec, "evidenceRules" | "failurePolicy" | "modelConfig" | "toolPolicy"> & Partial<Pick<PromptSpec, "evidenceRules" | "failurePolicy" | "modelConfig" | "toolPolicy">>): PromptSeed {
  const withDefaults: PromptSpec = {
    ...spec,
    evidenceRules: spec.evidenceRules ?? {
      sourcePolicy: "approved_context_only",
      citationPolicy: "when_context_used",
      conflictPolicy: "report_conflict",
      unsupportedClaimPolicy: "omit",
    },
    failurePolicy: spec.failurePolicy ?? {
      missingRequiredInput: "stop_and_report",
      ambiguity: "ask_for_clarification",
      outputContractViolation: "reject",
      providerFailure: "return_error_without_fabrication",
    },
    modelConfig: spec.modelConfig ?? {
      capabilityTier: "balanced",
      reasoningEffort: "medium",
      temperatureBps: 0,
      maxOutputTokens: 4_096,
      costTier: "standard",
    },
    toolPolicy: spec.toolPolicy ?? {
      mode: "none",
      allowedTools: [],
      networkAccess: "forbidden",
      writeActions: "forbidden",
    },
  } as PromptSpec;
  const parsed = PromptSpecSchema.parse(withDefaults);
  const hash = promptSpecHash(parsed);
  return { id, version, spec: parsed, contentHash: hash };
}

function createPlaybookSeed(
  id: string,
  version: string,
  title: string,
  description: string,
  purpose: string,
  spec: WorkflowSpec,
  prompts: readonly PromptSeed[],
): PlaybookSeed {
  const parsed = WorkflowSpecSchema.parse(spec);
  const hash = contentHash(parsed);
  return { id, version, title, description, purpose, spec: parsed, contentHash: hash, prompts };
}

// ============================================================================
// Prompt Seeds (Real, Complete PromptSpecs)
// ============================================================================

const promptEvidenceSynthesis = createPromptSeed(
  "prompt-evidence-synthesis",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Evidence Synthesis",
    purpose: "Consolidate information from multiple sources into a coherent summary.",
    task: "Review the approved sources and synthesize a coherent summary that preserves key facts and relationships.",
    variables: [
      {
        name: "synthesis_style",
        description: "Preferred style for the summary (brief, detailed, outline)",
        type: "string",
        scope: "instruction",
        required: false,
        defaultValue: "detailed",
      },
      {
        name: "focus_area",
        description: "Optional area to emphasize in the synthesis",
        type: "string",
        scope: "instruction",
        required: false,
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are a careful research analyst. Your role is to read approved context and extract only what is explicitly supported by the sources.",
      },
      {
        kind: "objective",
        text: "Create a {{synthesis_style}} synthesis from approved sources that connects related information and preserves important details.",
      },
      {
        kind: "constraints",
        items: [
          "Use only information explicitly stated in approved context.",
          "Do not infer, speculate, or add external knowledge.",
          "Clearly mark any conflicting information across sources.",
          "Preserve citations to source locations when possible.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "The synthesis is organized logically with clear structure.",
          "All major facts from the sources are included.",
          "No information from outside approved context appears.",
        ],
      },
    ],
    contextPolicy: { enabled: true, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "json",
      instructions: "Return a JSON object with synthesis and structure.",
      root: {
        type: "object" as const,
        properties: {
          synthesis: { type: "string" as const, minLength: 100, maxLength: 10_000 },
          structure: {
            type: "array" as const,
            items: { type: "string" as const, minLength: 1, maxLength: 500 },
            minItems: 1,
            maxItems: 20,
          },
          conflicts_noted: { type: "boolean" as const },
        },
        required: ["synthesis", "structure"],
      },
    },
  }
);

const promptCodeReview = createPromptSeed(
  "prompt-code-review",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Code Review Analyzer",
    purpose: "Analyze code for quality, security, and maintainability issues.",
    task: "Review the submitted code and identify potential issues, risks, and improvements.",
    variables: [
      {
        name: "focus_areas",
        description: "Areas to emphasize (security, performance, style, correctness)",
        type: "string_array",
        scope: "instruction",
        required: false,
        defaultValue: ["security", "correctness"],
      },
      {
        name: "language",
        description: "Programming language of the code being reviewed",
        type: "string",
        scope: "data",
        required: false,
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are an experienced code reviewer. Focus on {{focus_areas}}. Provide constructive feedback with specific, actionable suggestions.",
      },
      {
        kind: "objective",
        text: "Identify issues, risks, and improvement opportunities in the provided code.",
      },
      {
        kind: "constraints",
        items: [
          "Only comment on code that is actually present.",
          "Provide specific line references or examples when possible.",
          "Distinguish between issues (must fix) and suggestions (nice to have).",
          "Do not comment on style unless it affects readability or safety.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "Each issue includes an explanation and suggested fix.",
          "Issues are categorized by severity or type.",
          "Feedback is specific, not generic.",
        ],
      },
    ],
    contextPolicy: { enabled: false, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "json",
      instructions: "Return a JSON object with review findings.",
      root: {
        type: "object" as const,
        properties: {
          issues: {
            type: "array" as const,
            items: {
              type: "object" as const,
              properties: {
                severity: { type: "enum" as const, values: ["critical", "high", "medium", "low"] as const },
                category: { type: "string" as const, minLength: 1, maxLength: 200 },
                description: { type: "string" as const, minLength: 1, maxLength: 2_000 },
                suggestion: { type: "string" as const, minLength: 1, maxLength: 2_000 },
              },
              required: ["severity", "category", "description"],
            },
            minItems: 0,
            maxItems: 50,
          },
          overall_quality: { type: "string" as const, minLength: 1, maxLength: 500 },
        },
        required: ["issues"],
      },
    },
  }
);

const promptContentGeneration = createPromptSeed(
  "prompt-content-generation",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Content Generator",
    purpose: "Create written content following guidelines and tone requirements.",
    task: "Generate {{content_type}} that matches the specified tone, style, and requirements.",
    variables: [
      {
        name: "content_type",
        description: "Type of content to create (article, email, description, etc.)",
        type: "string",
        scope: "instruction",
        required: true,
      },
      {
        name: "tone",
        description: "Desired tone (professional, friendly, academic, casual)",
        type: "string",
        scope: "instruction",
        required: false,
        defaultValue: "professional",
      },
      {
        name: "topic",
        description: "Main topic or subject for the content",
        type: "string",
        scope: "instruction",
        required: true,
      },
      {
        name: "length_preference",
        description: "Preferred length (brief, moderate, comprehensive)",
        type: "string",
        scope: "instruction",
        required: false,
        defaultValue: "moderate",
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are a skilled writer. Create content in a {{tone}} tone that is clear, engaging, and well-organized.",
      },
      {
        kind: "objective",
        text: "Write {{content_type}} about {{topic}} that meets the specified requirements.",
      },
      {
        kind: "constraints",
        items: [
          "Follow the specified tone and style consistently.",
          "Organize content logically with clear structure.",
          "Use simple, direct language.",
          "Proofread for grammar and clarity.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "Content matches the requested tone and style.",
          "Content is well-organized and easy to follow.",
          "No grammatical or spelling errors.",
        ],
      },
    ],
    contextPolicy: { enabled: false, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "text",
      format: "plain",
      instructions: "Return the generated content as plain text.",
      minLength: 50,
      maxLength: 50_000,
      forbiddenSubstrings: [],
    },
  }
);

const promptDecisionMemo = createPromptSeed(
  "prompt-decision-memo",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Decision Memo Writer",
    purpose: "Create structured decision memos with options and recommendations.",
    task: "Analyze the problem and options, then recommend a decision with clear trade-offs.",
    variables: [
      {
        name: "analysis_depth",
        description: "Level of analysis (quick, standard, comprehensive)",
        type: "string",
        scope: "instruction",
        required: false,
        defaultValue: "standard",
      },
      {
        name: "problem_statement",
        description: "The decision or problem to be addressed",
        type: "string",
        scope: "instruction",
        required: true,
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are a strategic analyst. Think clearly about tradeoffs and make recommendations based on evidence.",
      },
      {
        kind: "objective",
        text: "Analyze the decision options and recommend a course of action with clear reasoning.",
      },
      {
        kind: "constraints",
        items: [
          "Consider multiple options, not just one.",
          "Clearly state the trade-offs for each option.",
          "Base recommendations on evidence, not preferences.",
          "Acknowledge risks and uncertainties.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "The memo clearly states the problem.",
          "Multiple options are analyzed.",
          "Trade-offs are explicit.",
          "The recommendation is justified.",
        ],
      },
    ],
    contextPolicy: { enabled: true, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "text",
      format: "markdown",
      instructions: "Return the memo formatted in markdown.",
      minLength: 200,
      maxLength: 20_000,
      forbiddenSubstrings: [],
    },
  }
);

const promptTechnicalDocumentation = createPromptSeed(
  "prompt-technical-documentation",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Documentation Generator",
    purpose: "Generate technical documentation from specifications or code.",
    task: "Create clear, well-organized technical documentation from the provided specifications.",
    variables: [
      {
        name: "doc_type",
        description: "Type of documentation (API, architecture, user guide, installation)",
        type: "string",
        scope: "instruction",
        required: false,
        defaultValue: "API",
      },
      {
        name: "subject",
        description: "What is being documented",
        type: "string",
        scope: "instruction",
        required: true,
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are a technical writer. Create documentation that is clear, accurate, and easy to follow.",
      },
      {
        kind: "objective",
        text: "Write {{doc_type}} documentation for {{subject}}.",
      },
      {
        kind: "constraints",
        items: [
          "Use clear headings and logical structure.",
          "Include examples where helpful.",
          "Define technical terms on first use.",
          "Be precise and avoid ambiguity.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "Documentation is well-organized with clear headings.",
          "Examples are provided where needed.",
          "Language is clear and precise.",
          "Technical terms are defined.",
        ],
      },
    ],
    contextPolicy: { enabled: true, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "text",
      format: "markdown",
      instructions: "Return documentation formatted in markdown.",
      minLength: 200,
      maxLength: 50_000,
      forbiddenSubstrings: [],
    },
  }
);

const promptCustomerSupport = createPromptSeed(
  "prompt-customer-support",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Support Response Drafter",
    purpose: "Draft helpful responses to customer inquiries.",
    task: "Draft a helpful, accurate response to the customer inquiry.",
    variables: [
      {
        name: "tone",
        description: "Response tone (friendly, formal, empathetic)",
        type: "string",
        scope: "instruction",
        required: false,
        defaultValue: "friendly",
      },
      {
        name: "inquiry",
        description: "The customer's question or issue",
        type: "string",
        scope: "instruction",
        required: true,
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are a helpful customer support agent. Respond in a {{tone}} tone, with accuracy and empathy.",
      },
      {
        kind: "objective",
        text: "Draft a response that addresses the customer's inquiry clearly and helpfully.",
      },
      {
        kind: "constraints",
        items: [
          "Only provide information you're confident is accurate.",
          "If uncertain, offer to research further.",
          "Be empathetic to the customer's situation.",
          "Provide next steps when possible.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "The response directly addresses the inquiry.",
          "Tone matches the specified style.",
          "Information is accurate.",
          "Next steps are clear if applicable.",
        ],
      },
    ],
    contextPolicy: { enabled: true, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "text",
      format: "plain",
      instructions: "Return the response as plain text.",
      minLength: 50,
      maxLength: 5_000,
      forbiddenSubstrings: [],
    },
  }
);

const promptDataTransformation = createPromptSeed(
  "prompt-data-transformation",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Data Transformer",
    purpose: "Transform data between formats with validation.",
    task: "Transform the provided data to the target format while ensuring completeness and correctness.",
    variables: [
      {
        name: "source_format",
        description: "Format of the input data",
        type: "string",
        scope: "instruction",
        required: true,
      },
      {
        name: "target_format",
        description: "Desired output format",
        type: "string",
        scope: "instruction",
        required: true,
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are a data transformation specialist. Ensure accuracy and completeness in every transformation.",
      },
      {
        kind: "objective",
        text: "Transform data from {{source_format}} to {{target_format}} without loss or corruption.",
      },
      {
        kind: "constraints",
        items: [
          "Preserve all data during transformation.",
          "Handle edge cases and missing values appropriately.",
          "Validate output structure.",
          "Report any issues encountered.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "All source data is present in the output.",
          "Output structure matches the target format.",
          "No data corruption or loss occurred.",
        ],
      },
    ],
    contextPolicy: { enabled: false, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "json",
      instructions: "Return the transformed data as JSON.",
      root: {
        type: "object" as const,
        properties: {
          data: { type: "object" as const, properties: {}, required: [] },
          validation_status: { type: "string" as const, minLength: 1, maxLength: 500 },
          issues: {
            type: "array" as const,
            items: { type: "string" as const, minLength: 1, maxLength: 500 },
            minItems: 0,
            maxItems: 100,
          },
        },
        required: ["data", "validation_status"],
      },
    },
  }
);

const promptProposalGeneration = createPromptSeed(
  "prompt-proposal-generation",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Proposal Writer",
    purpose: "Create compelling business or project proposals.",
    task: "Write a compelling {{proposal_type}} proposal that addresses all key requirements.",
    variables: [
      {
        name: "proposal_type",
        description: "Type of proposal (business, project, research, etc.)",
        type: "string",
        scope: "instruction",
        required: false,
        defaultValue: "business",
      },
      {
        name: "subject",
        description: "What the proposal is about",
        type: "string",
        scope: "instruction",
        required: true,
      },
      {
        name: "key_requirements",
        description: "Key requirements the proposal must address",
        type: "string_array",
        scope: "instruction",
        required: false,
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are an experienced proposal writer. Create persuasive, well-structured proposals.",
      },
      {
        kind: "objective",
        text: "Write a {{proposal_type}} proposal for {{subject}} that is compelling and addresses all key concerns.",
      },
      {
        kind: "constraints",
        items: [
          "Address all stated requirements.",
          "Provide clear benefits and justification.",
          "Include realistic timeline and budget if applicable.",
          "Use persuasive but honest language.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "All requirements are addressed.",
          "The proposal is well-organized.",
          "Benefits are clearly explained.",
          "Tone is professional and persuasive.",
        ],
      },
    ],
    contextPolicy: { enabled: true, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "text",
      format: "markdown",
      instructions: "Return the proposal formatted in markdown.",
      minLength: 500,
      maxLength: 50_000,
      forbiddenSubstrings: [],
    },
  }
);

const promptAuditChecklist = createPromptSeed(
  "prompt-audit-checklist",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Audit Validator",
    purpose: "Verify compliance with standards and identify gaps.",
    task: "Review the subject against applicable standards and identify any gaps or issues.",
    variables: [
      {
        name: "standard_type",
        description: "Type of standard to check against (compliance, best practices, policy)",
        type: "string",
        scope: "instruction",
        required: false,
        defaultValue: "best practices",
      },
      {
        name: "subject",
        description: "What is being audited",
        type: "string",
        scope: "instruction",
        required: true,
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are a compliance auditor. Be thorough and objective in identifying gaps.",
      },
      {
        kind: "objective",
        text: "Audit {{subject}} against {{standard_type}} standards and identify compliance gaps.",
      },
      {
        kind: "constraints",
        items: [
          "Only comment on gaps that are verifiable from the provided information.",
          "Categorize findings by severity.",
          "Suggest remediation for each gap.",
          "Note areas that are compliant.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "All standards are checked.",
          "Gaps are clearly described.",
          "Remediation suggestions are practical.",
          "Findings are organized logically.",
        ],
      },
    ],
    contextPolicy: { enabled: true, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "json",
      instructions: "Return audit findings as JSON.",
      root: {
        type: "object" as const,
        properties: {
          compliant_areas: {
            type: "array" as const,
            items: { type: "string" as const, minLength: 1, maxLength: 500 },
            minItems: 0,
            maxItems: 100,
          },
          gaps: {
            type: "array" as const,
            items: {
              type: "object" as const,
              properties: {
                issue: { type: "string" as const, minLength: 1, maxLength: 1_000 },
                severity: { type: "enum" as const, values: ["critical", "high", "medium", "low"] as const },
                remediation: { type: "string" as const, minLength: 1, maxLength: 1_000 },
              },
              required: ["issue", "severity"],
            },
            minItems: 0,
            maxItems: 100,
          },
          overall_compliance: { type: "string" as const, minLength: 1, maxLength: 500 },
        },
        required: ["gaps"],
      },
    },
  }
);

const promptResearchBriefing = createPromptSeed(
  "prompt-research-briefing",
  "1.0.0",
  {
    schemaVersion: PROMPT_SPEC_SCHEMA_VERSION,
    name: "Research Synthesizer",
    purpose: "Synthesize research into comprehensive briefings with actionable insights.",
    task: "Synthesize the research findings into a comprehensive briefing with analysis and actionable insights.",
    variables: [
      {
        name: "analysis_focus",
        description: "Primary focus of the analysis (implications, actions, trends, etc.)",
        type: "string",
        scope: "instruction",
        required: false,
        defaultValue: "implications and actions",
      },
      {
        name: "topic",
        description: "The research topic",
        type: "string",
        scope: "instruction",
        required: true,
      },
    ],
    modules: [
      {
        kind: "authority",
        text: "You are a research analyst. Synthesize findings thoughtfully and identify actionable insights.",
      },
      {
        kind: "objective",
        text: "Create a comprehensive research briefing on {{topic}} focused on {{analysis_focus}}.",
      },
      {
        kind: "constraints",
        items: [
          "Ground all findings in the research provided.",
          "Distinguish between findings and interpretations.",
          "Identify patterns and relationships across findings.",
          "Propose specific, actionable recommendations.",
        ],
      },
      {
        kind: "quality",
        checks: [
          "Key findings are clearly summarized.",
          "Analysis identifies trends and patterns.",
          "Recommendations are specific and actionable.",
          "All sources are properly referenced.",
        ],
      },
    ],
    contextPolicy: { enabled: true, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
    outputContract: {
      kind: "text",
      format: "markdown",
      instructions: "Return the briefing formatted in markdown.",
      minLength: 500,
      maxLength: 50_000,
      forbiddenSubstrings: [],
    },
  }
);

// ============================================================================
// Playbook Definitions
// ============================================================================

/**
 * Playbook 1: Evidence Synthesis
 */
export const evidenceSynthesisPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-evidence-synthesis",
  "1.0.0",
  "Evidence Synthesis",
  "Gather and summarize information from multiple sources into a coherent overview",
  "Use this when you need to consolidate information from articles, documents, or prior research into a single comprehensive summary.",
  {
    schemaVersion: "1.0.0",
    name: "Evidence Synthesis",
    description: "Gather information from multiple sources and create a coherent summary without losing important details.",
    steps: [
      workflowStep("gather_input", "user_input", []),
      workflowStep("select_sources", "context_select", ["gather_input"]),
      workflowStep("synthesize", "llm_run", ["select_sources"], "prompt-evidence-synthesis"),
      workflowStep("validate_claims", "schema_validate", ["synthesize"]),
      workflowStep("export_summary", "export_artifact", ["validate_claims"]),
    ],
    maxTotalTokens: 100_000,
    maxTotalCostMicrousd: 500_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptEvidenceSynthesis]
);

/**
 * Playbook 2: Code Review
 */
export const codeReviewPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-code-review",
  "1.0.0",
  "Code Review",
  "Analyze code for quality issues, security risks, and maintainability concerns",
  "Use this when you want a structured review of code changes or new code for potential problems before merge.",
  {
    schemaVersion: "1.0.0",
    name: "Code Review",
    description: "Review code changes for quality, security, and maintainability with structured feedback.",
    steps: [
      workflowStep("input_code", "user_input", []),
      workflowStep("gather_context", "context_select", ["input_code"]),
      workflowStep("analyze", "llm_run", ["gather_context"], "prompt-code-review"),
      workflowStep("categorize_issues", "transform", ["analyze"]),
      workflowStep("approve_review", "human_approval", ["categorize_issues"]),
      workflowStep("export_feedback", "export_artifact", ["approve_review"]),
    ],
    maxTotalTokens: 100_000,
    maxTotalCostMicrousd: 500_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptCodeReview]
);

/**
 * Playbook 3: Content Generation
 */
export const contentGenerationPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-content-generation",
  "1.0.0",
  "Content Generation",
  "Create written content like articles, emails, or descriptions following your style and requirements",
  "Use this when you need to generate new written material while maintaining consistent tone and meeting specific requirements.",
  {
    schemaVersion: "1.0.0",
    name: "Content Generation",
    description: "Generate written content with specified tone, length, and style requirements.",
    steps: [
      workflowStep("define_requirements", "user_input", []),
      workflowStep("load_guidelines", "context_select", ["define_requirements"]),
      workflowStep("generate_draft", "llm_run", ["load_guidelines"], "prompt-content-generation"),
      workflowStep("evaluate_quality", "evaluate", ["generate_draft"]),
      workflowStep("review_content", "human_approval", ["evaluate_quality"]),
      workflowStep("export_content", "export_artifact", ["review_content"]),
    ],
    maxTotalTokens: 100_000,
    maxTotalCostMicrousd: 300_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptContentGeneration]
);

/**
 * Playbook 4: Decision Memo
 */
export const decisionMemoPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-decision-memo",
  "1.0.0",
  "Decision Memo",
  "Create a structured memo analyzing options and recommending a decision with clear trade-offs",
  "Use this when you need to make an important decision and want a clear analysis of options, risks, and recommendations.",
  {
    schemaVersion: "1.0.0",
    name: "Decision Memo",
    description: "Create a structured memo for decision-making with options, trade-offs, and recommendations.",
    steps: [
      workflowStep("state_problem", "user_input", []),
      workflowStep("gather_facts", "context_select", ["state_problem"]),
      workflowStep("analyze_options", "llm_run", ["gather_facts"], "prompt-decision-memo"),
      workflowStep("structure_memo", "transform", ["analyze_options"]),
      workflowStep("review_memo", "human_approval", ["structure_memo"]),
      workflowStep("export_memo", "export_artifact", ["review_memo"]),
    ],
    maxTotalTokens: 80_000,
    maxTotalCostMicrousd: 400_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptDecisionMemo]
);

/**
 * Playbook 5: Technical Documentation
 */
export const technicalDocumentationPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-technical-documentation",
  "1.0.0",
  "Technical Documentation",
  "Create clear technical documentation from specifications, code, or architectural designs",
  "Use this when you need to document a system, API, or technical process in a clear and organized way.",
  {
    schemaVersion: "1.0.0",
    name: "Technical Documentation",
    description: "Generate clear technical documentation from specifications or code.",
    steps: [
      workflowStep("input_spec", "user_input", []),
      workflowStep("load_templates", "context_select", ["input_spec"]),
      workflowStep("generate_docs", "llm_run", ["load_templates"], "prompt-technical-documentation"),
      workflowStep("format_markdown", "transform", ["generate_docs"]),
      workflowStep("validate_structure", "schema_validate", ["format_markdown"]),
      workflowStep("export_docs", "export_artifact", ["validate_structure"]),
    ],
    maxTotalTokens: 100_000,
    maxTotalCostMicrousd: 400_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptTechnicalDocumentation]
);

/**
 * Playbook 6: Customer Support Response
 */
export const customerSupportPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-customer-support",
  "1.0.0",
  "Customer Support Response",
  "Draft helpful and appropriate responses to customer inquiries or support tickets",
  "Use this when you need to respond to customer questions or issues while maintaining your brand voice and ensuring accuracy.",
  {
    schemaVersion: "1.0.0",
    name: "Customer Support Response",
    description: "Draft helpful responses to customer inquiries with accurate information and appropriate tone.",
    steps: [
      workflowStep("input_inquiry", "user_input", []),
      workflowStep("gather_knowledge", "context_select", ["input_inquiry"]),
      workflowStep("draft_response", "llm_run", ["gather_knowledge"], "prompt-customer-support"),
      workflowStep("evaluate_tone", "evaluate", ["draft_response"]),
      workflowStep("review_accuracy", "human_approval", ["evaluate_tone"]),
      workflowStep("export_response", "export_artifact", ["review_accuracy"]),
    ],
    maxTotalTokens: 50_000,
    maxTotalCostMicrousd: 200_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptCustomerSupport]
);

/**
 * Playbook 7: Data Transformation
 */
export const dataTransformationPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-data-transformation",
  "1.0.0",
  "Data Transformation",
  "Convert data between formats while validating that structure and content remain correct",
  "Use this when you need to transform data from one structure to another while ensuring nothing is lost or corrupted.",
  {
    schemaVersion: "1.0.0",
    name: "Data Transformation",
    description: "Transform data between formats with validation of structure and completeness.",
    steps: [
      workflowStep("input_data", "user_input", []),
      workflowStep("load_schema", "context_select", ["input_data"]),
      workflowStep("transform_data", "llm_run", ["load_schema"], "prompt-data-transformation"),
      workflowStep("validate_output", "schema_validate", ["transform_data"]),
      workflowStep("export_data", "export_artifact", ["validate_output"]),
    ],
    maxTotalTokens: 100_000,
    maxTotalCostMicrousd: 300_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptDataTransformation]
);

/**
 * Playbook 8: Proposal Generation
 */
export const proposalGenerationPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-proposal-generation",
  "1.0.0",
  "Proposal Generation",
  "Create compelling business or project proposals following templates and addressing specific requirements",
  "Use this when you need to create a proposal and want to ensure it's comprehensive, well-structured, and persuasive.",
  {
    schemaVersion: "1.0.0",
    name: "Proposal Generation",
    description: "Generate business or project proposals from templates and requirements.",
    steps: [
      workflowStep("define_proposal", "user_input", []),
      workflowStep("load_templates", "context_select", ["define_proposal"]),
      workflowStep("generate_proposal", "llm_run", ["load_templates"], "prompt-proposal-generation"),
      workflowStep("structure_sections", "transform", ["generate_proposal"]),
      workflowStep("review_proposal", "human_approval", ["structure_sections"]),
      workflowStep("export_proposal", "export_artifact", ["review_proposal"]),
    ],
    maxTotalTokens: 100_000,
    maxTotalCostMicrousd: 500_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptProposalGeneration]
);

/**
 * Playbook 9: Audit Checklist
 */
export const auditChecklistPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-audit-checklist",
  "1.0.0",
  "Audit Checklist",
  "Verify compliance with standards, regulations, or internal policies and identify any gaps",
  "Use this when you need to assess whether a system, process, or document meets required standards or policies.",
  {
    schemaVersion: "1.0.0",
    name: "Audit Checklist",
    description: "Verify compliance with standards and identify gaps or missing elements.",
    steps: [
      workflowStep("input_subject", "user_input", []),
      workflowStep("load_standards", "context_select", ["input_subject"]),
      workflowStep("check_compliance", "llm_run", ["load_standards"], "prompt-audit-checklist"),
      workflowStep("categorize_findings", "transform", ["check_compliance"]),
      workflowStep("validate_checklist", "schema_validate", ["categorize_findings"]),
      workflowStep("export_audit", "export_artifact", ["validate_checklist"]),
    ],
    maxTotalTokens: 80_000,
    maxTotalCostMicrousd: 300_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptAuditChecklist]
);

/**
 * Playbook 10: Research Briefing
 */
export const researchBriefingPlaybook: PlaybookSeed = createPlaybookSeed(
  "pb-research-briefing",
  "1.0.0",
  "Research Briefing",
  "Synthesize research findings into a comprehensive briefing with analysis and actionable insights",
  "Use this when you need to research a topic thoroughly and create a briefing that summarizes findings and recommends actions.",
  {
    schemaVersion: "1.0.0",
    name: "Research Briefing",
    description: "Comprehensive research synthesis with analysis and actionable insights.",
    steps: [
      workflowStep("define_research", "user_input", []),
      workflowStep("gather_sources", "context_select", ["define_research"]),
      workflowStep("analyze_research", "llm_run", ["gather_sources"], "prompt-research-briefing"),
      workflowStep("synthesize_findings", "transform", ["analyze_research"]),
      workflowStep("evaluate_insights", "evaluate", ["synthesize_findings"]),
      workflowStep("review_briefing", "human_approval", ["evaluate_insights"]),
      workflowStep("export_briefing", "export_artifact", ["review_briefing"]),
    ],
    maxTotalTokens: 150_000,
    maxTotalCostMicrousd: 700_000,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
  },
  [promptResearchBriefing]
);

/**
 * Export all playbook seeds as a read-only array.
 */
export const allPlaybookSeeds: readonly PlaybookSeed[] = [
  evidenceSynthesisPlaybook,
  codeReviewPlaybook,
  contentGenerationPlaybook,
  decisionMemoPlaybook,
  technicalDocumentationPlaybook,
  customerSupportPlaybook,
  dataTransformationPlaybook,
  proposalGenerationPlaybook,
  auditChecklistPlaybook,
  researchBriefingPlaybook,
];

/**
 * Helper: get a playbook by ID
 */
export function getPlaybookById(id: string): PlaybookSeed | undefined {
  return allPlaybookSeeds.find((pb) => pb.id === id);
}

/**
 * Helper: get a prompt by ID (search across all playbooks)
 */
export function getPromptById(id: string): PromptSeed | undefined {
  for (const playbook of allPlaybookSeeds) {
    const prompt = playbook.prompts.find((p) => p.id === id);
    if (prompt) return prompt;
  }
  return undefined;
}
