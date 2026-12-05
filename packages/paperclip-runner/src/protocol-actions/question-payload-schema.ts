import { questionSetSchema } from "../protocol/generated/schema-bundle.js";

// Inline the protocol's local references so each provider tool schema is
// self-contained, without a second definition of the canonical question form.
// The question and option items are the caller's own content: the shared create
// parser keeps them lenient (SYNA-5681), so the advertised item schema must not
// add `additionalProperties: false` here.
const lenientItem = <T extends { additionalProperties?: unknown }>(item: T) => ({
  ...item,
  additionalProperties: true,
});

const canonicalQuestionSchema = {
  ...questionSetSchema.$defs.question,
  additionalProperties: true,
  properties: {
    ...questionSetSchema.$defs.question.properties,
    options: {
      ...questionSetSchema.$defs.question.properties.options,
      items: lenientItem(questionSetSchema.$defs.option),
    },
    customAnswer: lenientItem(questionSetSchema.$defs.customAnswer),
    textValidation: lenientItem(questionSetSchema.$defs.textValidation),
  },
} as const;

// The shared parser trims a string before it checks its length, so the advertised
// schema must measure the trimmed value too: a padded value that is valid after
// trimming must not be refused here. JSON Schema cannot trim, so the pattern counts
// the characters that survive trimming. Padding is bounded at 256 spaces a side:
// unbounded `\s*` lets a large whitespace run backtrack quadratically, and 256 is
// far beyond real formatting.
const TRIM_PADDING_MAX = 256;
const trimmedPattern = (min: number, max: number): string =>
  min >= 1
    ? `^\\s{0,${TRIM_PADDING_MAX}}\\S(?:[\\s\\S]{0,${max - 2}}\\S)?\\s{0,${TRIM_PADDING_MAX}}$`
    : `^\\s{0,${TRIM_PADDING_MAX}}(?:\\S(?:[\\s\\S]{0,${max - 2}}\\S)?)?\\s{0,${TRIM_PADDING_MAX}}$`;

export const trimmedString = (max: number, nullable = false, min = 0) => ({
  type: nullable ? ["string", "null"] : "string",
  // The scenario runtime's validator reads minLength and ignores pattern; keep
  // it so an empty min-1 value still fails there, as it did before.
  ...(min >= 1 ? { minLength: 1 } : {}),
  pattern: trimmedPattern(min, max),
});

export const questionPayloadSchema = {
  type: "object",
  description: "Kind-specific interaction data. For questions, send version:1 and one complete questionSet containing every text and choice question. Paperclip generates compatibility questions. Each canonical question needs id, prompt, required, and answerMode: text, single_select, or multi_select. Text questions have no options or customAnswer. Choice questions need at least two meaningful options with id/label. Use customAnswer:{enabled:true} for an optional written answer to a choice question. Legacy questions remain supported; if both representations are supplied, they must describe the same complete form. Keep IDs stable across retries. For confirmation, payload may be {}.",
  properties: {
    version: { const: 1 },
    questionSet: {
      type: "object",
      required: questionSetSchema.required,
      properties: {
        ...questionSetSchema.properties,
        questions: { ...questionSetSchema.properties.questions, items: canonicalQuestionSchema },
      },
      additionalProperties: false,
    },
    questions: {
      type: "array", minItems: 1, maxItems: 64,
      items: {
        type: "object", required: ["id", "prompt", "selectionMode", "options"],
        properties: {
          id: trimmedString(160, false, 1),
          prompt: trimmedString(4000, false, 1),
          helpText: trimmedString(4000, true),
          selectionMode: { enum: ["single", "multi"] },
          required: { type: "boolean" },
          allowOther: { type: "boolean" },
          options: {
            type: "array", minItems: 1, maxItems: 129,
            items: {
              type: "object", required: ["id", "label"],
              properties: {
                id: trimmedString(160, false, 1),
                label: trimmedString(1000, false, 1),
                description: trimmedString(4000, true),
                freeText: { type: "boolean" },
              },
              additionalProperties: true,
            },
          },
        },
        additionalProperties: true,
      },
    },
  },
  additionalProperties: true,
} as const;

export const questionsPayloadRequirement = {
  if: { properties: { interactionKind: { const: "questions" } }, required: ["interactionKind"] },
  then: {
    required: ["payload"],
    properties: {
      payload: {
        required: ["version"],
        anyOf: [{ required: ["questionSet"] }, { required: ["questions"] }],
        // For questions the payload is a control object: declare every field the
        // shared create payload accepts and refuse the rest at the bridge, instead
        // of letting an undeclared field reach create (SYNA-5685). The question set
        // and its items keep their own schemas.
        properties: {
          version: { const: 1 },
          title: trimmedString(240, true),
          submitLabel: trimmedString(120, true),
          supersedeOnUserComment: { type: "boolean" },
          questions: questionPayloadSchema.properties.questions,
          questionSet: questionPayloadSchema.properties.questionSet,
          // The parser trims and then requires one character.
          runtimeRequestId: trimmedString(255, true, 1),
        },
        additionalProperties: false,
      },
    },
  },
} as const;
