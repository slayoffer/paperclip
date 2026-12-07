import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { PAPERCLIP_CORE_PROTOCOL_ACTIONS } from "./core.js";

describe("core Paperclip protocol action contracts", () => {
  const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: false });

  it("advertises a complete typed form for mixed text and choice questions", () => {
    const action = PAPERCLIP_CORE_PROTOCOL_ACTIONS.find(action => action.id === "request_human_input")!;
    const payload = { version: 1, questionSet: { schema: "paperclip.question_set.v1", questions: [
      { id: "repo", prompt: "Repository URL?", required: true, answerMode: "text" },
      { id: "scope", prompt: "Review scope?", required: true, answerMode: "single_select", options: [{ id: "all", label: "All changes" }, { id: "selected", label: "Selected changes" }] },
    ] } };
    for (const schema of [action.live!.descriptor.inputSchema, action.scenario!.descriptor.inputSchema]) {
      const input = { ...action.examples.call.input, interactionKind: "questions", payload };
      if (schema === action.scenario!.descriptor.inputSchema) delete (input as { idempotencyKey?: string }).idempotencyKey;
      expect(ajv.validate(schema, input), JSON.stringify(ajv.errors)).toBe(true);
      expect(ajv.validate(schema, { ...input, payload: { version: 1 } })).toBe(false);
      expect(ajv.validate(schema, { ...input, payload: { version: 1, questionSet: { ...payload.questionSet, questions: [{ ...payload.questionSet.questions[0], options: [{ id: "a", label: "A" }] }] } } })).toBe(false);
    }
    expect(action.documentation.description).not.toContain("questions for choices");
  });

  // SYNA-5681: the shared create parser keeps question and option items lenient,
  // so the advertised schema must accept the caller's own content fields there.
  it("accepts content fields on question and option items but not on the question set", () => {
    const action = PAPERCLIP_CORE_PROTOCOL_ACTIONS.find(action => action.id === "request_human_input")!;
    const questions = [{
      id: "scope",
      prompt: "Review scope?",
      required: true,
      answerMode: "single_select",
      draftNote: "review later",
      customAnswer: { enabled: true, extra: true },
      options: [
        { id: "all", label: "All changes", recommendedBy: "draft" },
        { id: "selected", label: "Selected changes" },
      ],
    }, {
      id: "goal",
      prompt: "What next?",
      required: true,
      answerMode: "text",
      textValidation: { maxLength: 100, extra: true },
    }];
    const payload = { version: 1, questionSet: { schema: "paperclip.question_set.v1", questions } };
    for (const schema of [action.live!.descriptor.inputSchema, action.scenario!.descriptor.inputSchema]) {
      const input = { ...action.examples.call.input, interactionKind: "questions", payload };
      if (schema === action.scenario!.descriptor.inputSchema) delete (input as { idempotencyKey?: string }).idempotencyKey;
      expect(ajv.validate(schema, input), JSON.stringify(ajv.errors)).toBe(true);
      // The question set itself stays strict.
      expect(ajv.validate(schema, {
        ...input,
        payload: { version: 1, questionSet: { ...payload.questionSet, extra: true } },
      })).toBe(false);
    }
  });

  // SYNA-5685: for the questions kind the payload is a control object; the bridge
  // must refuse an undeclared field instead of passing it to create.
  it("refuses an undeclared question payload field and accepts the declared ones", () => {
    const action = PAPERCLIP_CORE_PROTOCOL_ACTIONS.find(action => action.id === "request_human_input")!;
    const questionSet = {
      schema: "paperclip.question_set.v1",
      questions: [{ id: "repo", prompt: "Repository URL?", required: true, answerMode: "text" }],
    };
    for (const schema of [action.live!.descriptor.inputSchema, action.scenario!.descriptor.inputSchema]) {
      const input = { ...action.examples.call.input, interactionKind: "questions" };
      if (schema === action.scenario!.descriptor.inputSchema) delete (input as { idempotencyKey?: string }).idempotencyKey;
      expect(ajv.validate(schema, {
        ...input,
        payload: { version: 1, questionSet, requestedResolverPolicy: "human_only" },
      })).toBe(false);
      expect(ajv.validate(schema, {
        ...input,
        payload: {
          version: 1,
          questionSet,
          title: "Release checks",
          submitLabel: "Send review",
          supersedeOnUserComment: true,
          runtimeRequestId: "runtime-1",
        },
      }), JSON.stringify(ajv.errors)).toBe(true);
      expect(ajv.validate(schema, { ...input, payload: null })).toBe(false);
      // A blank or whitespace-only runtime id is refused; the parser trims first.
      expect(ajv.validate(schema, {
        ...input,
        payload: { version: 1, questionSet, runtimeRequestId: "" },
      })).toBe(false);
      expect(ajv.validate(schema, {
        ...input,
        payload: { version: 1, questionSet, runtimeRequestId: "   " },
      })).toBe(false);
      // Declared legacy item fields keep their types; unknown fields stay lenient.
      const legacyQuestions = [{
        id: "scope",
        prompt: "Review scope?",
        selectionMode: "single",
        allowOther: "yes",
        options: [{ id: "all", label: "All changes" }],
      }];
      expect(ajv.validate(schema, {
        ...input,
        payload: { version: 1, questions: legacyQuestions },
      })).toBe(false);
      expect(ajv.validate(schema, {
        ...input,
        payload: {
          version: 1,
          questions: [{ ...legacyQuestions[0], allowOther: true, helpText: "Pick one.", draftNote: "x" }],
        },
      }), JSON.stringify(ajv.errors)).toBe(true);
      // The parser accepts a null help text; a non-string stays refused.
      expect(ajv.validate(schema, {
        ...input,
        payload: {
          version: 1,
          questions: [{ ...legacyQuestions[0], allowOther: true, helpText: null }],
        },
      }), JSON.stringify(ajv.errors)).toBe(true);
      expect(ajv.validate(schema, {
        ...input,
        payload: {
          version: 1,
          questions: [{ ...legacyQuestions[0], allowOther: true, helpText: 42 }],
        },
      })).toBe(false);
      // A declared option description keeps its type; null matches the parser.
      expect(ajv.validate(schema, {
        ...input,
        payload: {
          version: 1,
          questions: [{
            ...legacyQuestions[0],
            allowOther: true,
            options: [{ id: "all", label: "All changes", description: 42 }],
          }],
        },
      })).toBe(false);
      expect(ajv.validate(schema, {
        ...input,
        payload: {
          version: 1,
          questions: [{
            ...legacyQuestions[0],
            allowOther: true,
            options: [{ id: "all", label: "All changes", description: null }],
          }],
        },
      }), JSON.stringify(ajv.errors)).toBe(true);
    }
  });

  // SYNA-5699: the parser trims before it measures, so a padded value that is
  // valid after trimming must pass the advertised schema too.
  it("measures trimmed strings, not padded ones", () => {
    const action = PAPERCLIP_CORE_PROTOCOL_ACTIONS.find(action => action.id === "request_human_input")!;
    const questionSet = {
      schema: "paperclip.question_set.v1",
      questions: [{ id: "repo", prompt: "Repository URL?", required: true, answerMode: "text" }],
    };
    const legacy = {
      id: "scope",
      prompt: "Review scope?",
      selectionMode: "single",
      options: [{ id: "all", label: "All changes" }],
    };
    for (const schema of [action.live!.descriptor.inputSchema, action.scenario!.descriptor.inputSchema]) {
      const input = { ...action.examples.call.input, interactionKind: "questions" };
      if (schema === action.scenario!.descriptor.inputSchema) delete (input as { idempotencyKey?: string }).idempotencyKey;
      const payload = (extra: object) => ({ version: 1, questionSet, ...extra });
      // Padded but valid after trimming: the old schema refused these.
      expect(ajv.validate(schema, { ...input, payload: payload({ title: ` ${"a".repeat(240)} ` }) }), JSON.stringify(ajv.errors)).toBe(true);
      expect(ajv.validate(schema, { ...input, payload: payload({ submitLabel: ` ${"b".repeat(120)} ` }) }), JSON.stringify(ajv.errors)).toBe(true);
      expect(ajv.validate(schema, { ...input, payload: payload({ runtimeRequestId: ` ${"r".repeat(255)} ` }) }), JSON.stringify(ajv.errors)).toBe(true);
      // Over the cap after trimming stays refused: the widening is not a hole.
      expect(ajv.validate(schema, { ...input, payload: payload({ title: "a".repeat(241) }) })).toBe(false);
      expect(ajv.validate(schema, { ...input, payload: payload({ submitLabel: "b".repeat(121) }) })).toBe(false);
      expect(ajv.validate(schema, { ...input, payload: payload({ runtimeRequestId: "r".repeat(256) }) })).toBe(false);
      // The legacy item fields are trimmed the same way.
      const legacyPayload = (item: object) => ({ version: 1, questions: [item] });
      expect(ajv.validate(schema, { ...input, payload: legacyPayload({
        ...legacy,
        prompt: ` ${"p".repeat(4000)} `,
        options: [{ id: "all", label: ` ${"l".repeat(1000)} `, description: ` ${"d".repeat(4000)} ` }],
      }) }), JSON.stringify(ajv.errors)).toBe(true);
      expect(ajv.validate(schema, { ...input, payload: legacyPayload({
        ...legacy,
        prompt: "p".repeat(4001),
        options: [{ id: "all", label: "All changes" }],
      }) })).toBe(false);
      // Top-level fields the parser trims: padded but valid, refused by the old cap.
      const topBase = { ...input, payload: { version: 1, questionSet } };
      const hasKey = "idempotencyKey" in topBase;
      // The live caps are the create caps: title 240, prompt (summary) 1000,
      // idempotencyKey 255. Padded values within those caps pass.
      expect(ajv.validate(schema, {
        ...topBase,
        title: ` ${"T".repeat(240)} `,
        prompt: ` ${"Q".repeat(1000)} `,
        ...(hasKey ? { idempotencyKey: ` ${"k".repeat(255)} ` } : {}),
      }), JSON.stringify(ajv.errors)).toBe(true);
      if (hasKey) {
        // The live schema carries the create caps; over them stays refused.
        expect(ajv.validate(schema, { ...topBase, title: "T".repeat(241) })).toBe(false);
        expect(ajv.validate(schema, { ...topBase, prompt: "Q".repeat(1001) })).toBe(false);
        expect(ajv.validate(schema, { ...topBase, idempotencyKey: " ".repeat(255) })).toBe(false);
        expect(ajv.validate(schema, { ...topBase, idempotencyKey: "k".repeat(256) })).toBe(false);
      } else {
        // The scenario runtime only needs a nonblank title; the old schema had no cap.
        expect(ajv.validate(schema, { ...topBase, title: "T".repeat(301) })).toBe(true);
        expect(ajv.validate(schema, { ...topBase, title: "   " })).toBe(false);
        // The scenario validator reads minLength, so an empty value must fail too.
        expect(ajv.validate(schema, { ...topBase, title: "" })).toBe(false);
        expect(ajv.validate(schema, { ...topBase, prompt: "" })).toBe(false);
      }
      // Each legacy field keeps its own cap after trimming.
      expect(ajv.validate(schema, { ...input, payload: legacyPayload({
        ...legacy,
        id: ` ${"i".repeat(160)} `,
        helpText: ` ${"h".repeat(4000)} `,
        options: [{ id: "all", label: "All changes" }],
      }) }), JSON.stringify(ajv.errors)).toBe(true);
      expect(ajv.validate(schema, { ...input, payload: legacyPayload({
        ...legacy,
        id: "i".repeat(161),
        options: [{ id: "all", label: "All changes" }],
      }) })).toBe(false);
      // The option id is trimmed the same way, with its own 160 cap.
      expect(ajv.validate(schema, { ...input, payload: legacyPayload({
        ...legacy,
        options: [{ id: ` ${"i".repeat(160)} `, label: "All changes" }],
      }) }), JSON.stringify(ajv.errors)).toBe(true);
      expect(ajv.validate(schema, { ...input, payload: legacyPayload({
        ...legacy,
        options: [{ id: "i".repeat(161), label: "All changes" }],
      }) })).toBe(false);
      expect(ajv.validate(schema, { ...input, payload: legacyPayload({
        ...legacy,
        options: [{ id: "all", label: "l".repeat(1001) }],
      }) })).toBe(false);
      expect(ajv.validate(schema, { ...input, payload: legacyPayload({
        ...legacy,
        options: [{ id: "all", label: "All changes", description: "d".repeat(4001) }],
      }) })).toBe(false);
      expect(ajv.validate(schema, { ...input, payload: legacyPayload({
        ...legacy,
        helpText: "h".repeat(4001),
      }) })).toBe(false);
    }
  });

  it("keeps the live input tool's guidance consistent with conversational confirmation recording", () => {
    const action = PAPERCLIP_CORE_PROTOCOL_ACTIONS.find(action => action.id === "request_human_input")!;
    expect(action.live!.descriptor.description).toBe(action.documentation.description);
    expect(action.live!.descriptor.description).toContain("resolve-from-comment");
    expect(action.live!.descriptor.description).toContain("resolver permissions");
    expect(action.live!.descriptor.description).not.toContain("Never infer answers, answer your own card");
  });

  it.each(PAPERCLIP_CORE_PROTOCOL_ACTIONS.map((action) => [action.id, action] as const))(
    "%s has immutable metadata and schema-valid examples",
    (operationId, action) => {
      expect(action.canonical.operationId).toBe(operationId);
      expect(action.canonical.placement).toBe("always_agent_tool");
      expect(action.examples.call.operationId).toBe(operationId);
      expect(action.examples.success.operationId).toBe(operationId);
      expect(Object.isFrozen(action)).toBe(true);
      expect(Object.isFrozen(action.canonical)).toBe(true);

      expect(action.live !== null || action.scenario !== null).toBe(true);

      if (action.live !== null) {
        expect(
          ajv.validate(action.live.descriptor.inputSchema, action.examples.call.input),
          JSON.stringify(ajv.errors),
        ).toBe(true);
        expect(
          ajv.validate(action.live.descriptor.outputSchema, action.examples.success.result),
          JSON.stringify(ajv.errors),
        ).toBe(true);
      }

      if (action.scenario !== null) {
        expect(action.scenario.successExample.operationId).toBe(operationId);
        const scenarioProperties = action.scenario.descriptor.inputSchema.properties ?? {};
        const callEntries = Object.entries(action.examples.call.input);
        const outOfBandKeys = callEntries
          .map(([key]) => key)
          .filter((key) => !(key in scenarioProperties));
        // Scenario mutation idempotency is carried by the invocation envelope,
        // not the operation input. No other example field may be omitted.
        expect(outOfBandKeys).toEqual(
          "idempotencyKey" in action.examples.call.input ? ["idempotencyKey"] : [],
        );
        const scenarioInput = Object.fromEntries(
          callEntries.filter(([key]) => key !== "idempotencyKey"),
        );
        expect(
          ajv.validate(action.scenario.descriptor.inputSchema, scenarioInput),
          JSON.stringify(ajv.errors),
        ).toBe(true);
        expect(
          ajv.validate(
            action.scenario.descriptor.outputSchema,
            action.scenario.successExample,
          ),
          JSON.stringify(ajv.errors),
        ).toBe(true);
      }
    },
  );
});
