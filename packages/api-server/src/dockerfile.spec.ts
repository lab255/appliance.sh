import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('api-server Dockerfile tooling pins', () => {
  it('checks both pinned crane architecture tarballs before extraction', () => {
    const dockerfile = readFileSync(join(__dirname, '../Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/ARG CRANE_VERSION=v0\.20\.6/);
    expect(dockerfile).toMatch(/ARG CRANE_SHA256_AMD64=[0-9a-f]{64}/);
    expect(dockerfile).toMatch(/ARG CRANE_SHA256_ARM64=[0-9a-f]{64}/);
    expect(dockerfile).toContain('sha256sum -c -');
    expect(dockerfile.indexOf('sha256sum -c -')).toBeLessThan(dockerfile.indexOf('tar -xzf /tmp/crane.tar.gz'));
  });

  it('runs on the Node that the workspace is built and tested with', () => {
    const root = join(__dirname, '../../..');
    const version = readFileSync(join(root, '.nvmrc'), 'utf8').trim();
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const dockerfile = readFileSync(join(__dirname, '../Dockerfile'), 'utf8');
    // Only the lines that Docker follows, so none in a comment.
    const stages = dockerfile.split('\n').filter((line) => /^\s*FROM\s/i.test(line));
    const [, tag] = /^FROM node:(\S+)-slim@sha256:[0-9a-f]{64} AS base$/.exec(stages[0]!) ?? [];
    expect(tag).toBe(version);
    // The image that is published is the last stage.
    expect(stages.at(-1)).toBe('FROM base');
    expect(manifest.pnpm.executionEnv.nodeVersion).toBe(version);
    expect(manifest.engines.node).toBe(`>=${version} <25`);
  });
});
