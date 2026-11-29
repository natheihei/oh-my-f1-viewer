import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getEnvFilePath, loadConfigEnv, parseEnvFile, resolveEnv } from './config';

describe('refdata config & secrets', () => {
  it('parses KEY=VALUE files with comments, quotes and export prefixes', () => {
    const parsed = parseEnvFile(`
      # comment
      OMFV_R2_ACCOUNT_ID=acct123
      export OMFV_R2_BUCKET="omfv-refdata"
      OMFV_R2_SECRET_ACCESS_KEY='sec#ret'
      OMFV_R2_BACKUP_BUCKET=omfv-refdata-backups # trailing comment
    `);
    expect(parsed).toEqual({
      OMFV_R2_ACCOUNT_ID: 'acct123',
      OMFV_R2_BUCKET: 'omfv-refdata',
      OMFV_R2_SECRET_ACCESS_KEY: 'sec#ret',
      OMFV_R2_BACKUP_BUCKET: 'omfv-refdata-backups',
    });
  });

  it('loads config.env with shell environment taking precedence', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omfv-refdata-cfg-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'config.env'),
        'OMFV_R2_ACCOUNT_ID=from-file\nOMFV_R2_BUCKET=from-file-bucket\n',
        'utf8',
      );
      expect(getEnvFilePath(dir)).toBe(path.join(dir, 'config.env'));
      expect(loadConfigEnv(dir).exists).toBe(true);
      const merged = resolveEnv(dir, { OMFV_R2_ACCOUNT_ID: 'from-shell' });
      expect(merged.OMFV_R2_ACCOUNT_ID).toBe('from-shell');
      expect(merged.OMFV_R2_BUCKET).toBe('from-file-bucket');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
