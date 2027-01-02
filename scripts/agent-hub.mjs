#!/usr/bin/env node
import { runAgentHubCli } from '../packages/service-runtime/dist/agent-hub-cli.js';

const exitCode = await runAgentHubCli(process.argv.slice(2));
// Use process.exitCode instead of hard process.exit so streamed stdout/stderr drains cleanly
process.exitCode = exitCode;
