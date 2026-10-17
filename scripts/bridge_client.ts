/**
 * Larua AI — External Assistant CLI Bridge Runner
 * Usage:
 *   npx tsx scripts/bridge_client.ts --action=health
 *   npx tsx scripts/bridge_client.ts --action=inspect-file --path=package.json
 *   npx tsx scripts/bridge_client.ts --action=run-command --command=test
 *   npx tsx scripts/bridge_client.ts --action=diagnostics
 *   npx tsx scripts/bridge_client.ts --action=write-file --path=tests/temp.txt --content="hello"
 *   npx tsx scripts/bridge_client.ts --action=restore --backupId=bk_...
 */

import { LaruaBridgeClient } from '../bridge_connector.js';
import fs from 'node:fs';
import path from 'node:path';

function getArgs(): Record<string, string> {
  const args: Record<string, string> = {};
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        args[key] = val;
      } else {
        args[arg.slice(2)] = 'true';
      }
    }
  }
  return args;
}

function resolveToken(role: string = 'admin'): string {
  // Check env first
  if (process.env.LARUA_BRIDGE_API_KEY) {
    return process.env.LARUA_BRIDGE_API_KEY.trim();
  }

  // Check state tokens
  const tokensPath = path.resolve(process.cwd(), '.sovereign_state/bridge_tokens.json');
  if (fs.existsSync(tokensPath)) {
    try {
      const tokens = JSON.parse(fs.readFileSync(tokensPath, 'utf8'));
      if (Array.isArray(tokens) && tokens.length > 0) {
        if (role === 'operator') {
          const t = tokens.find(tok => tok.role === 'OPERATE');
          if (t) return t.token;
        } else if (role === 'inspector') {
          const t = tokens.find(tok => tok.role === 'INSPECT');
          if (t) return t.token;
        }
        return tokens[0].token;
      }
    } catch {}
  }
  return 'missing-token';
}

async function main() {
  const args = getArgs();
  const action = args.action || 'health';
  const baseUrl = args.baseUrl || process.env.APP_URL || 'http://localhost:3000';
  const role = args.role || 'admin';
  const token = args.token || resolveToken(role);

  const client = new LaruaBridgeClient({ baseUrl, token });

  try {
    let result: any;
    switch (action) {
      case 'health':
        result = await client.getHealth();
        break;
      case 'inspect-file':
        result = await client.inspectFile(args.path || 'package.json');
        break;
      case 'list-dir':
        result = await client.listDirectory(args.path || '.');
        break;
      case 'diagnostics':
        result = await client.getDiagnostics();
        break;
      case 'audit':
        result = await client.getAuditTrail(Number(args.limit) || 20);
        break;
      case 'run-command':
        result = await client.runCommand((args.command as any) || 'test');
        break;
      case 'write-file':
        result = await client.writeFile(args.path || '', args.content || '', args.explicitApproval === 'true');
        break;
      case 'restore':
        result = await client.restoreFile(args.backupId || '');
        break;
      case 'tools':
        result = await client.getToolsSchema();
        break;
      case 'openapi':
        result = await client.getOpenApiSpec();
        break;
      default:
        console.error(`Unknown action: ${action}`);
        process.exit(1);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (err: any) {
    console.error('Bridge Client Error:', err.message || err);
    process.exit(1);
  }
}

main();
