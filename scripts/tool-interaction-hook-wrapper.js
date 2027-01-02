#!/usr/bin/env node

/**
 * Retired 2027-01-02: nothing registers this PostToolUse hook any more, and it does
 * nothing. Sessions started before then, and settings an older version wrote, still
 * call it after every tool; without this file each call would report an error.
 * Delete it once no such session is left.
 */
