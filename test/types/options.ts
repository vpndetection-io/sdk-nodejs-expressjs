// Compiled by types.test.mjs, never run. The core's options, such as apiKey, reach Options through the SDK's types,
// which a project on moduleResolution "node" finds by another route.

import type { Options } from '../../dist/index.js';

export const options: Options = { apiKey: 'key', blockCondition: { isVpn: true } };
