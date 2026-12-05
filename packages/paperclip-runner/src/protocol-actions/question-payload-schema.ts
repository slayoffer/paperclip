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
          id: { type: "string", minLength: 1, maxLength: 160 },
          prompt: { type: "string", minLength: 1, maxLength: 4000 },
          helpText: { type: ["string", "null"], maxLength: 4000 },
          selectionMode: { enum: ["single", "multi"] },
          required: { type: "boolean" },
          allowOther: { type: "boolean" },
          options: {
            type: "array", minItems: 1, maxItems: 129,
            items: {
              type: "object", required: ["id", "label"],
              properties: {
                id: { type: "string", minLength: 1, maxLength: 160 },
                label: { type: "string", minLength: 1, maxLength: 1000 },
                description: { type: ["string", "null"], maxLength: 4000 },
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
          title: { type: ["string", "null"], maxLength: 240 },
          submitLabel: { type: ["string", "null"], maxLength: 120 },
          supersedeOnUserComment: { type: "boolean" },
          questions: questionPayloadSchema.properties.questions,
          questionSet: questionPayloadSchema.properties.questionSet,
          // The parser trims and then requires one character; a pattern rejects a
          // blank or whitespace-only id without trimming.
          runtimeRequestId: { type: ["string", "null"], minLength: 1, maxLength: 255, pattern: "\\S" },
        },
        additionalProperties: false,
      },
    },
  },
} as const;
