import { isDeepStrictEqual } from 'node:util';
import Ajv, { type AnySchema } from 'ajv';
import { RE2JS } from 're2js';

type ScorerSpec = { type: string; config?: Record<string, unknown> };
type ScorerCheck = (output: unknown, expectedOutput: unknown) => string | undefined;
type EvalScore = { scorer: string; score: 0 | 1; passed: boolean; reasoning?: string };

const numericOperators = {
  '<': (value: number, threshold: number) => value < threshold,
  '<=': (value: number, threshold: number) => value <= threshold,
  '=': (value: number, threshold: number) => value === threshold,
  '>=': (value: number, threshold: number) => value >= threshold,
  '>': (value: number, threshold: number) => value > threshold,
};
const regexFlags = { i: RE2JS.CASE_INSENSITIVE, m: RE2JS.MULTILINE, s: RE2JS.DOTALL } as const;

export class EvalScorerConfigError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyFields(config: Record<string, unknown>, fields: readonly string[]) {
  if (Object.keys(config).some((key) => !fields.includes(key))) {
    throw new Error(fields.length ? `Supported settings are ${fields.join(', ')}.` : 'This scorer accepts no settings.');
  }
}

function compilePattern(pattern: unknown, flags: unknown = '') {
  if (typeof pattern !== 'string' || pattern.length > 1_024) throw new Error('Use a pattern of up to 1,024 characters.');
  if (typeof flags !== 'string' || !/^[ims]*$/.test(flags) || new Set(flags).size !== flags.length) {
    throw new Error('Regex flags can include i, m, and s once each.');
  }
  let options = 0;
  for (const flag of flags) options |= regexFlags[flag as keyof typeof regexFlags];
  try {
    return RE2JS.compile(pattern, options);
  } catch {
    throw new Error('The pattern is invalid or uses syntax unsupported by RE2.');
  }
}

function boundedJson(root: unknown, limits: { nodes: number; depth: number; array: number }) {
  const stack = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const current = stack.pop();
    if (!current) break;
    const { value, depth } = current;
    if (++nodes > limits.nodes || depth > limits.depth) return false;
    if (Array.isArray(value) && value.length > limits.array) return false;
    if (!Array.isArray(value) && !isObject(value)) continue;
    const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
    if (nodes + stack.length + children.length > limits.nodes) return false;
    for (const child of children) stack.push({ value: child, depth: depth + 1 });
  }
  return true;
}

function requireInlineSchema(schema: unknown): asserts schema is AnySchema {
  if (typeof schema !== 'boolean' && !isObject(schema)) throw new Error('Provide a JSON Schema object or boolean.');
  if (!boundedJson(schema, { nodes: 1_024, depth: 24, array: 1_024 })
    || Buffer.byteLength(JSON.stringify(schema)) > 32_768) throw new Error('The JSON Schema exceeds the size or depth limit.');

  // Inspect subschemas, leaving literal data such as enum values and property names alone.
  const pending: unknown[] = [schema];
  for (const candidate of pending) {
    if (!isObject(candidate)) continue;
    if (Object.hasOwn(candidate, '$ref') || Object.hasOwn(candidate, '$async')) {
      throw new Error('Use an inline JSON Schema without references or asynchronous validation.');
    }
    for (const key of ['items', 'additionalItems', 'additionalProperties', 'contains', 'propertyNames',
      'if', 'then', 'else', 'not', 'allOf', 'anyOf', 'oneOf']) {
      const child = candidate[key];
      if (Array.isArray(child)) pending.push(...child);
      else if (isObject(child)) pending.push(child);
    }
    for (const key of ['properties', 'patternProperties', 'dependencies', 'definitions', '$defs']) {
      const children = candidate[key];
      if (isObject(children)) pending.push(...Object.values(children));
    }
  }
}

function uniqueJsonItems(required: boolean, items: unknown[]) {
  if (!required) return true;
  const scalars = new Set<unknown>();
  const objects: unknown[] = [];
  for (const item of items) {
    if (item === null || typeof item !== 'object') {
      if (scalars.has(item)) return false;
      scalars.add(item);
    } else {
      if (objects.some((other) => isDeepStrictEqual(item, other))) return false;
      objects.push(item);
    }
  }
  return true;
}

function createSchemaValidator() {
  const regExp = Object.assign((pattern: string) => compilePattern(pattern), {
    code: '(pattern) => require("re2js").RE2JS.compile(pattern)',
  });
  const validator = new Ajv({
    strictTypes: false,
    strictTuples: false,
    validateFormats: false,
    ownProperties: true,
    allowMatchingProperties: true,
    addUsedSchema: false,
    code: { regExp },
  });
  // Use the same JSON equality checks throughout, including for objects with method-like keys.
  validator.removeKeyword('const').addKeyword({
    keyword: 'const', errors: false,
    validate: (expected: unknown, output: unknown) => isDeepStrictEqual(expected, output),
  });
  validator.removeKeyword('enum').addKeyword({
    keyword: 'enum', schemaType: 'array', errors: false,
    validate: (values: unknown[], output: unknown) => values.some((value) => isDeepStrictEqual(value, output)),
  });
  validator.removeKeyword('uniqueItems').addKeyword({
    keyword: 'uniqueItems', schemaType: 'boolean', type: 'array', errors: false, validate: uniqueJsonItems,
  });
  return validator;
}

function exact(output: unknown, expected: unknown) {
  if (expected === undefined) return 'No expected output was configured for this item.';
  return isDeepStrictEqual(output, expected) ? undefined : 'Output differs from the expected JSON value.';
}

function contains(output: unknown, target: unknown) {
  if (target === undefined) return 'No value was configured to search for.';
  if (Array.isArray(output)) {
    return output.some((entry: unknown) => isDeepStrictEqual(entry, target)) ? undefined : 'Array does not contain the requested value.';
  }
  if (typeof output === 'string' && typeof target === 'string') {
    return output.includes(target) ? undefined : 'Text does not contain the requested substring.';
  }
  return 'Contains requires an array output or text with a text search value.';
}

export function compileEvalScorers(
  specs: readonly ScorerSpec[],
  options: { invalidConfig?: 'reject' | 'fail-scorer' } = {},
) {
  let schemaValidator: Ajv | undefined;
  function prepare(type: string, config: Record<string, unknown>): ScorerCheck {
    switch (type) {
      case 'exact':
        onlyFields(config, []);
        return exact;
      case 'contains': {
        onlyFields(config, ['value']);
        const { value } = config;
        return (output, expected) => contains(output, value === undefined ? expected : value);
      }
      case 'regex': {
        onlyFields(config, ['pattern', 'flags']);
        const pattern = compilePattern(config.pattern, config.flags);
        return (output) => typeof output !== 'string' ? 'Regex requires a text output.'
          : pattern.test(output) ? undefined : 'Text does not match the pattern.';
      }
      case 'json_schema': {
        onlyFields(config, ['schema']);
        const { schema } = config;
        requireInlineSchema(schema);
        schemaValidator ??= createSchemaValidator();
        let validate;
        try {
          validate = schemaValidator.compile(schema);
        } catch {
          throw new Error('Provide a valid inline Draft 7 JSON Schema with RE2-compatible patterns.');
        }
        return (output) => {
          if (!boundedJson(output, { nodes: 16_384, depth: 64, array: 1_024 })) {
            return 'Output exceeds the JSON Schema scorer limits.';
          }
          try {
            return validate(output) ? undefined : 'Output does not satisfy the JSON Schema.';
          } catch {
            return 'The JSON Schema validator could not check this output.';
          }
        };
      }
      case 'numeric': {
        onlyFields(config, ['operator', 'threshold']);
        const { operator, threshold } = config;
        if (typeof operator !== 'string' || !Object.hasOwn(numericOperators, operator)) {
          throw new Error('Use one of <, <=, =, >=, or > as the numeric operator.');
        }
        if (typeof threshold !== 'number' || !Number.isFinite(threshold)) throw new Error('Provide a finite numeric threshold.');
        const compare = numericOperators[operator as keyof typeof numericOperators];
        return (output) => typeof output !== 'number' || !Number.isFinite(output) ? 'Numeric scoring requires a finite number.'
          : compare(output, threshold) ? undefined : 'Output does not meet the numeric threshold.';
      }
      default: throw new Error('Choose exact, contains, regex, json_schema, or numeric.');
    }
  }

  const checks = specs.map<{ scorer: string; check: ScorerCheck }>(({ type, config = {} }, index) => {
    try {
      const check = prepare(type, config);
      return {
        scorer: type,
        check: (output, expectedOutput) => output === undefined ? 'No output was recorded.' : check(output, expectedOutput),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid scorer settings.';
      const detail = `Scorer ${index + 1}. ${message}`;
      if (options.invalidConfig === 'fail-scorer') return { scorer: type, check: () => detail };
      throw new EvalScorerConfigError(detail);
    }
  });

  return (output: unknown, expectedOutput?: unknown): EvalScore[] => checks.map(({ scorer, check }) => {
    try {
      const reasoning = check(output, expectedOutput);
      return reasoning === undefined ? { scorer, score: 1, passed: true } : { scorer, score: 0, passed: false, reasoning };
    } catch {
      return { scorer, score: 0, passed: false, reasoning: 'The scorer could not check this output.' };
    }
  });
}
