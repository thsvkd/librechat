import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, chromium } from '@playwright/test';
import type Result from 'lighthouse/types/lhr/lhr';
import type { Cookie } from '@playwright/test';

import { runLighthouse } from './process.mts';

/** Median budgets keyed by Lighthouse audit id. */
export type MedianBudgets = Record<string, number>;

const REPORTS_DIRECTORY = '.lighthouse';

const DEFAULT_RUNS = 3;

const DEFAULT_BUDGETS: MedianBudgets = {
  'largest-contentful-paint': 4500,
  'cumulative-layout-shift': 0.1,
  'total-blocking-time': 500,
};

/**
 * Lighthouse 13 removed `largest-contentful-paint-element` and moved the LCP node into the
 * breakdown insight. Scenarios read the element through here so a future rename fails once,
 * loudly, instead of silently passing an assertion against an absent audit.
 */
export function lcpElement(report: Result): string {
  const details = report.audits['lcp-breakdown-insight']?.details;
  if (!details) {
    throw new Error('Lighthouse reported no LCP element; check the `lcp-breakdown-insight` audit.');
  }
  return JSON.stringify(details);
}

function medianOf(results: Result[], audit: string): number {
  const values = results
    .map((report) => report.audits[audit]?.numericValue)
    .filter((value): value is number => typeof value === 'number')
    .sort((a, b) => a - b);
  expect(values, `Lighthouse must report a numeric ${audit} for every run`).toHaveLength(
    results.length,
  );
  const middle = values.length >> 1;
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

export async function auditPage({
  url,
  cookies,
  runs = DEFAULT_RUNS,
  budgets = DEFAULT_BUDGETS,
}: {
  url: string;
  cookies: Cookie[];
  runs?: number;
  budgets?: MedianBudgets;
}): Promise<Result[]> {
  const directory = path.resolve(REPORTS_DIRECTORY);
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true });

  const cli = require.resolve('lighthouse/cli/index.js');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'librechat-lighthouse-'));
  const secrets = new Set(cookies.map(({ value }) => value).filter((value) => value.length >= 16));
  try {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      locale: 'en-US',
      executablePath: process.env.CHROME_PATH || undefined,
      channel: process.env.E2E_CHROMIUM_CHANNEL || undefined,
      args: [
        '--remote-debugging-port=0',
        ...(process.env.LIGHTHOUSE_CHROME_FLAGS?.split(/\s+/).filter(Boolean) ?? []),
      ],
    });
    try {
      // A real cookie jar survives application cookie writes and refresh-token rotation.
      await context.addCookies(cookies);
      const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
      const flags = [
        url,
        '--quiet',
        '--preset=desktop',
        '--throttling-method=provided',
        '--only-categories=performance',
        `--port=${port}`,
        '--output=json',
        '--output=html',
      ];

      for (let run = 1; run <= runs; run++) {
        const output = path.join(directory, `lhr-${run}`);
        await runLighthouse({ cli, flags, output, run, runs });
      }
    } finally {
      try {
        for (const { value } of await context.cookies()) {
          if (value.length >= 16) secrets.add(value);
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
    // Keep disposable session cookies out of report artifacts, including rotated values.
    for (const file of fs.existsSync(directory) ? fs.readdirSync(directory) : []) {
      if (!/\.report\.(json|html)$/.test(file)) continue;
      const filename = path.join(directory, file);
      let content = fs.readFileSync(filename, 'utf8');
      for (const secret of secrets) {
        content = content.replaceAll(secret, '[redacted]');
      }
      fs.writeFileSync(filename, content);
    }
  }

  const reports = fs.readdirSync(directory).filter((file) => /^lhr-.*\.report\.json$/.test(file));
  expect(reports.length, 'Lighthouse must produce one report per run').toBe(runs);
  const results = reports.map(
    (file) => JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8')) as Result,
  );
  for (const report of results) {
    console.log(
      `${report.finalDisplayedUrl}: LCP ${report.audits['largest-contentful-paint'].displayValue}`,
    );
    const requests = report.audits['network-requests'].details;
    if (requests?.type === 'table') {
      console.table(
        requests.items
          .filter((item) => typeof item.url === 'string' && item.url.includes('/api/'))
          .map((item) => ({
            url: item.url,
            startMs: item.networkRequestTime,
            endMs: item.networkEndTime,
            status: item.statusCode,
          })),
      );
    }
    expect(report.runtimeError, 'Lighthouse navigation must succeed').toBeUndefined();
  }
  console.log(
    `Inspect ${REPORTS_DIRECTORY} HTML/JSON and e2e/lighthouse/README.md. Reuse loaded user/config data; overlap independent reads without bypassing authorization.`,
  );

  const measured = Object.entries(budgets).map(([audit, limit]) => ({
    audit,
    median: medianOf(results, audit),
    limit,
  }));
  console.table(measured);
  for (const { audit, median, limit } of measured) {
    expect(median, `Median ${audit} must stay within ${limit}`).toBeLessThanOrEqual(limit);
  }
  return results;
}
