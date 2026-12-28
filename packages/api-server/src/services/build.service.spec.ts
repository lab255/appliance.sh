import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { ECRClient } from '@aws-sdk/client-ecr';
import { ApplianceBaseType, type ApplianceBaseConfig } from '@appliance.sh/sdk';
import { link, zip, type Item } from '../../test/build-zip';
import { runWithBaseConfig } from './base-config.service';
import { BuildService, cloudBuildImageTag } from './build.service';
import { buildUploadService } from './build-upload.service';

describe('cloud build image tags', () => {
  it('uses the lifecycle-scoped workload prefix', () => {
    expect(cloudBuildImageTag('project-prod-deployment_123')).toBe('build-project-prod-deployment_123');
  });
});

describe('uploads on the AWS base', () => {
  const config = {
    type: ApplianceBaseType.ApplianceAwsPublic,
    aws: { region: 'eu-west-1', dataBucketName: 'data', ecrRepositoryUrl: '1.dkr.ecr/x' },
  } as unknown as ApplianceBaseConfig;
  const outside = link('node_modules/lib', '../../../lib');
  let temp: string;

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'build-service-spec-'));
    vi.stubEnv('TMPDIR', temp);
    vi.spyOn(buildUploadService, 'get').mockResolvedValue({ source: 'builds/b.zip' } as never);
    vi.spyOn(ECRClient.prototype, 'send').mockRejectedValue(new Error('asked ECR') as never);
  });

  afterEach(() => {
    expect(fs.readdirSync(temp)).toEqual([]);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  function resolve(manifest: object, ...items: Item[]) {
    const body = zip(
      { name: 'appliance.json', data: JSON.stringify({ manifest: 'v1', name: 'a', ...manifest }) },
      ...items
    );
    vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({ Body: { transformToByteArray: () => body } } as never);
    return runWithBaseConfig(config, () => new BuildService().resolve('b', 'tag'));
  }

  it('reads only the manifest of what Lambda gets as a zip', async () => {
    expect(await resolve({ type: 'other' }, outside)).toEqual({ codeS3Key: 'builds/b.zip' });
    expect(await resolve({ type: 'framework', port: 80 }, outside)).toMatchObject({
      codeS3Key: 'builds/b.zip',
      handler: 'run.sh',
      environment: { AWS_LWA_PORT: '80' },
    });
  });

  it('unpacks a container build before it does anything else', async () => {
    const container = { type: 'container', port: 80 };
    await expect(resolve(container, { name: 'Dockerfile' })).rejects.toThrow('asked ECR');
    await expect(resolve(container, { name: 'Dockerfile' }, outside)).rejects.toThrow(/leads out of the project/);
  });
});
