#!/usr/bin/env node
// Kept for scripts that call it directly; poki update runs the same command.
import { runUpdate } from '../src/update-command.mjs';

process.exitCode = runUpdate(process.argv.slice(2));
