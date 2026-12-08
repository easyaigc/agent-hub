#!/usr/bin/env node
import { runAgentHubCli } from '../packages/service-runtime/dist/agent-hub-cli.js';

const exitCode = await runAgentHubCli(process.argv.slice(2));
process.exit(exitCode);
