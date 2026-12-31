// Run every suite in this process. Node's multi-process test runner cannot
// start its child workers inside some restricted Windows sandboxes.
await import('./detector.test.mjs');
await import('./handoff.test.mjs');
await import('./repair.test.mjs');
await import('./client.test.mjs');
await import('./plugin.test.mjs');
