import type { ToolExecutionOptions as AiToolExecutionOptions, ToolResultPart, ToolSet } from "ai";
import type { Schema } from "effect";
import { toAiSchema } from "#/utils/schema";
import { Effect } from "effect";

export type ToolExecutionOptions = AiToolExecutionOptions<unknown>;
type ToModelOutput<Input, Output> = (options: { toolCallId: string; input: Input; output: Output }) => ToolResultPart["output"];

/** A model-callable tool whose executor is an Effect that may need services from the reply's context */
export type EffectTool<Input, Output = unknown, Services = never> = {
  readonly description: string;
  readonly inputSchema: Schema.Top & { readonly Type: Input };
  readonly execute: (input: Input, options: ToolExecutionOptions) => Effect.Effect<Output, unknown, Services>;
  readonly toModelOutput?: ToModelOutput<Input, Output>;
};

/** Any tool of a set, whose inputs and outputs differ from one tool to another */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- function parameters are contravariant, so only any accepts every tool input
export type AnyEffectTool<Services = never> = EffectTool<any, any, Services>;

type ToolServices<Tools> = { [Name in keyof Tools]-?: Tools[Name] extends AnyEffectTool<infer Services> ? Services : never }[keyof Tools];

/** Define a model-callable tool whose executor is an Effect */
export const effectTool = <S extends Schema.Top, Output, Services = never>(definition: {
  readonly description: string;
  readonly inputSchema: S;
  readonly execute: (input: S["Type"], options: ToolExecutionOptions) => Effect.Effect<Output, unknown, Services>;
  readonly toModelOutput?: ToModelOutput<S["Type"], NoInfer<Output>>;
}): EffectTool<S["Type"], Output, Services> => definition;

/** Convert Effect tools to AI SDK tools that run in the caller's fiber context (services, logs, spans and interruption) */
export const toAiTools = Effect.fnUntraced(function* <Tools extends Record<string, AnyEffectTool<unknown>>>(tools: Tools) {
  const context = yield* Effect.context<ToolServices<Tools>>();
  const runPromise = Effect.runPromiseWith(context);

  const aiTools: ToolSet = {};
  for (const [name, definition] of Object.entries(tools)) {
    aiTools[name] = {
      description: definition.description,
      inputSchema: toAiSchema(definition.inputSchema),
      // Reject with the tool failure so the AI SDK reports it to the model:
      execute: (input: unknown, options: ToolExecutionOptions) => runPromise(
        (definition.execute(input, options) as Effect.Effect<unknown, unknown, ToolServices<Tools>>).pipe(Effect.withSpan(`tool.${name}`)),
        { signal: options.abortSignal },
      ),
      toModelOutput: definition.toModelOutput,
    };
  }
  return aiTools;
});
