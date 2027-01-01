#!/usr/bin/env node

/**
 * PostToolUse hook, registered through tool-interaction-hook-wrapper.js.
 * It only takes the event off stdin. The transcript monitor reads tool calls from
 * the session transcript; the buffer this hook used to fill was never read.
 */

process.stdin.on('error', () => {}).on('end', () => process.exit(0)).resume();
if (process.stdin.isTTY) process.exit(0);
