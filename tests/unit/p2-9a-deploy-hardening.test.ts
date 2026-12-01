/**
 * Phase 2.9A Unit & Workflow Hardening Suite
 *
 * Verifies without touching any database or remote service:
 *  1. `.github/workflows/deploy.yml` enforces fail-fast PowerShell, invokes
 *     schema-only `db:init-schemas:prod` (never `seed.js` or `clean-db.js`),
 *     triggers only on `main`, checks PM2 online state, and verifies bounded
 *     `/api/ready` dependency health (`customerDb`, `merchantDb`, `redis`).
 *  2. `resolveSchemaInitConfig` rejects missing/placeholder DB URLs in
 *     `production` and `staging` without exposing secrets.
 *  3. Legacy `seed.js` blocks `NODE_ENV=production` and `staging` with non-zero exit.
 *  4. Destructive `clean-db.js` blocks `production`/`staging` and requires `--confirm-clean`.
 *  5. `docs/DEPLOYMENT.md` documents Vercel cross-origin env vars and Gateway host env.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSchemaInitConfig } from '../../services/api-gateway/src/scripts/initSchemas';

const repoRoot = path.resolve(__dirname, '..', '..');

function runNodeExpectFailure(scriptRelPath: string, args: string[], envOverrides: Record<string, string>) {
  try {
    execFileSync(process.execPath, [path.join(repoRoot, scriptRelPath), ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...envOverrides },
      encoding: 'utf8',
      stdio: 'pipe'
    });
    assert.fail(`Expected ${scriptRelPath} (${JSON.stringify(envOverrides)}) to exit non-zero.`);
  } catch (err: any) {
    assert.notEqual(err?.status, 0, `${scriptRelPath} must exit non-zero when blocked.`);
    return String(err?.stderr || '') + String(err?.stdout || '');
  }
}

function run(): void {
  const passed: string[] = [];

  // 1. Workflow hardening & readiness verification checks
  {
    const workflowPath = path.join(repoRoot, '.github', 'workflows', 'deploy.yml');
    const yml = fs.readFileSync(workflowPath, 'utf8');

    assert.match(yml, /on:\s*\r?\n\s*push:\s*\r?\n\s*branches:\s*\r?\n\s*-\s*main\b/, 'Trigger must remain restricted to main');
    assert.ok(!yml.includes('seed.js'), 'deploy.yml must never invoke legacy seed.js');
    assert.ok(!yml.includes('clean-db.js'), 'deploy.yml must never invoke clean-db.js');
    assert.ok(!yml.includes('continue-on-error: true'), 'deploy.yml must not mask step failures with continue-on-error');
    assert.ok(!yml.includes("ErrorActionPreference = 'Continue'"), 'deploy.yml must not use ErrorActionPreference = Continue');
    assert.ok(yml.includes("ErrorActionPreference = 'Stop'"), 'deploy.yml must enforce ErrorActionPreference = Stop');
    assert.ok(yml.includes('db:init-schemas:prod'), 'deploy.yml must run schema-only db:init-schemas:prod');
    assert.ok(yml.includes('clean: false'), 'deploy.yml must preserve host .env files across checkout');
    assert.ok(yml.includes('RUNNER_TRACKING_ID'), 'deploy.yml must detach PM2 daemon from runner job cleanup');
    assert.ok(yml.includes('bootstrapGatewayConfig'), 'deploy.yml must preflight production gateway config before PM2');
    assert.ok(yml.includes('pm2 jlist'), 'deploy.yml must verify PM2 process status');
    assert.ok(yml.includes('streetverse-gateway') && yml.includes('streetverse-ai-engine'), 'deploy.yml must verify core PM2 services');
    assert.ok(yml.includes('/api/ready'), 'deploy.yml must probe /api/ready');
    assert.ok(yml.includes('customerDb') && yml.includes('merchantDb') && yml.includes('redis'), 'deploy.yml must verify all 3 readiness checks');
    assert.ok(yml.includes('$maxAttempts = 15'), 'deploy.yml must use bounded readiness retry loop');
    assert.ok(!yml.includes('while ($true)'), 'deploy.yml must never poll endlessly');

    // Validate PowerShell syntax of every `run: |` block using Windows PowerShell AST parser when available
    if (process.platform === 'win32') {
      const blocks = [...yml.matchAll(/run:\s*\|\r?\n([\s\S]*?)(?=\r?\n\s*- name:|\r?\n\s*$|$)/g)].map((m) =>
        m[1].replace(/^ {10}/gm, '')
      );
      assert.ok(blocks.length >= 4, 'Expected at least 4 PowerShell run blocks in deploy.yml');
      for (const block of blocks) {
        const checkScript = `
$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($env:SW_PS_BLOCK, [ref]$null, [ref]$errors)
if ($errors -and $errors.Count -gt 0) {
  $errors | ForEach-Object { Write-Error $_.Message }
  exit 1
}`;
        execFileSync('powershell', ['-NoProfile', '-Command', checkScript], {
          env: { ...process.env, SW_PS_BLOCK: block },
          encoding: 'utf8'
        });
      }
    }

    passed.push('deploy-workflow-hardening-and-powershell-ast');
  }

  // 2. Schema init config fails closed in production/staging if DB URLs are missing or placeholder
  {
    assert.throws(
      () => resolveSchemaInitConfig({ NODE_ENV: 'production' }),
      /CUSTOMER_DB_URL must be configured/i
    );
    assert.throws(
      () =>
        resolveSchemaInitConfig({
          NODE_ENV: 'production',
          CUSTOMER_DB_URL: 'postgresql://u:p@host:5433/cust',
          MERCHANT_DB_URL: 'YOUR_MERCHANT_DB_URL'
        }),
      /MERCHANT_DB_URL must be configured/i
    );
    assert.throws(
      () =>
        resolveSchemaInitConfig({
          NODE_ENV: 'staging',
          CUSTOMER_DB_URL: 'REPLACE_WITH_DB_URL',
          MERCHANT_DB_URL: 'postgresql://u:p@host:5434/merch'
        }),
      /CUSTOMER_DB_URL must be configured/i
    );

    const validProd = resolveSchemaInitConfig({
      NODE_ENV: 'production',
      CUSTOMER_DB_URL: 'postgresql://u:p@db-host:5433/cust',
      MERCHANT_DB_URL: 'postgresql://u:p@db-host:5434/merch'
    });
    assert.equal(validProd.nodeEnv, 'production');
    assert.equal(validProd.customerDbUrl, 'postgresql://u:p@db-host:5433/cust');
    assert.equal(validProd.merchantDbUrl, 'postgresql://u:p@db-host:5434/merch');
    passed.push('schema-init-config-validation');
  }

  // 3. Legacy seed.js blocks production and staging execution
  {
    const prodOut = runNodeExpectFailure('packages/database-schemas/seed.js', [], { NODE_ENV: 'production' });
    assert.match(prodOut, /Seed Blocked/i);
    const stagingOut = runNodeExpectFailure('packages/database-schemas/seed.js', [], { NODE_ENV: 'staging' });
    assert.match(stagingOut, /Seed Blocked/i);
    passed.push('legacy-seed-production-guard');
  }

  // 4. Destructive clean-db.js blocks production/staging and requires --confirm-clean
  {
    const noFlagOut = runNodeExpectFailure('packages/database-schemas/clean-db.js', [], { NODE_ENV: 'development' });
    assert.match(noFlagOut, /--confirm-clean/);
    const prodOut = runNodeExpectFailure('packages/database-schemas/clean-db.js', ['--confirm-clean'], {
      NODE_ENV: 'production'
    });
    assert.match(prodOut, /Clean Blocked/i);
    passed.push('clean-db-safety-guards');
  }

  // 5. Deployment documentation covers Vercel cross-origin and Gateway production requirements
  {
    const doc = fs.readFileSync(path.join(repoRoot, 'docs', 'DEPLOYMENT.md'), 'utf8');
    for (const requiredToken of [
      'NEXT_PUBLIC_API_URL',
      'NEXT_PUBLIC_BUYER_URL',
      'NEXT_PUBLIC_SELLER_URL',
      'ALLOWED_ORIGINS',
      'NODE_ENV=production',
      'db:init-schemas:prod',
      '/api/ready'
    ]) {
      assert.ok(doc.includes(requiredToken), `docs/DEPLOYMENT.md missing ${requiredToken}`);
    }
    passed.push('deployment-documentation-completeness');
  }

  console.log(`ALL ${passed.length} PHASE 2.9A UNIT CHECKS PASSED: ${passed.join(', ')}`);
}

run();
