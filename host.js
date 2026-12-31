import Schema from '@deepseek-ai/schemastery';
import { DEFAULT_MAX_RECOVERIES } from './index.js';

export { apply, inject } from './index.js';

// Only this field is editable live. Other profile settings remain unchanged.
export const Config = Schema.object({
  maxRecoveries: Schema.union([
    Schema.natural().max(Number.MAX_SAFE_INTEGER),
    Schema.const('unlimited'),
  ]).default(DEFAULT_MAX_RECOVERIES).volatile(),
});
