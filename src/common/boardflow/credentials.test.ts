import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  applyTimBoardflowEnvFile,
  boardflowCredentialsFromEnv,
  getBoardflowCredentials,
  getBoardflowEnvFilePath,
  getTimBoardflowEnvFilePath,
} from './credentials.js';

const BOARD_KEYS = [
  'BOARD_URL',
  'BOARD_CLIENT_ID',
  'BOARD_CLIENT_SECRET',
  'BOARD_DEV_IDENTITY',
  'BOARD_ENV_FILE',
  'TIM_BOARDFLOW_ENV_FILE',
  'XDG_CONFIG_HOME',
];

describe('Boardflow credentials', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tempDir: string;

  beforeEach(async () => {
    for (const key of BOARD_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-boardflow-creds-'));
    // Never read the real ~/.config/boardflow/env during tests.
    process.env.XDG_CONFIG_HOME = tempDir;
  });

  afterEach(async () => {
    for (const key of BOARD_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('boardflowCredentialsFromEnv requires BOARD_URL and trims the trailing slash', () => {
    expect(boardflowCredentialsFromEnv({ BOARD_CLIENT_ID: 'id' })).toBeUndefined();
    expect(
      boardflowCredentialsFromEnv({
        BOARD_URL: 'https://board.example.com/',
        BOARD_CLIENT_ID: ' id ',
        BOARD_CLIENT_SECRET: 'secret',
      })
    ).toEqual({
      baseUrl: 'https://board.example.com',
      clientId: 'id',
      clientSecret: 'secret',
      devIdentity: undefined,
    });
  });

  test('the env file path follows BOARD_ENV_FILE, then XDG_CONFIG_HOME', () => {
    expect(getBoardflowEnvFilePath({ XDG_CONFIG_HOME: '/cfg' })).toBe('/cfg/boardflow/env');
    expect(getBoardflowEnvFilePath({ BOARD_ENV_FILE: '/x/env', XDG_CONFIG_HOME: '/cfg' })).toBe(
      '/x/env'
    );
  });

  test('returns undefined when nothing is configured', async () => {
    expect(await getBoardflowCredentials()).toBeUndefined();
  });

  test('reads the board CLI env file', async () => {
    await fs.mkdir(path.join(tempDir, 'boardflow'));
    await fs.writeFile(
      path.join(tempDir, 'boardflow', 'env'),
      'BOARD_URL=https://board.example.com\nBOARD_CLIENT_ID=file-id\nBOARD_CLIENT_SECRET=file-secret\n'
    );

    expect(await getBoardflowCredentials()).toEqual({
      baseUrl: 'https://board.example.com',
      clientId: 'file-id',
      clientSecret: 'file-secret',
      devIdentity: undefined,
    });
  });

  test('the process environment takes precedence over the env file', async () => {
    const envFile = path.join(tempDir, 'custom-env');
    await fs.writeFile(envFile, 'BOARD_URL=https://file.example.com\n');
    process.env.BOARD_ENV_FILE = envFile;
    expect((await getBoardflowCredentials())?.baseUrl).toBe('https://file.example.com');

    process.env.BOARD_URL = 'http://localhost:5173';
    process.env.BOARD_DEV_IDENTITY = 'dev@example.com';
    expect(await getBoardflowCredentials()).toEqual({
      baseUrl: 'http://localhost:5173',
      clientId: undefined,
      clientSecret: undefined,
      devIdentity: 'dev@example.com',
    });
  });

  test('the tim boardflow.env file is the default tim path and follows TIM_BOARDFLOW_ENV_FILE', () => {
    if (process.platform !== 'win32') {
      expect(getTimBoardflowEnvFilePath({})).toBe(path.join(tempDir, 'tim', 'boardflow.env'));
    }
    expect(getTimBoardflowEnvFilePath({ TIM_BOARDFLOW_ENV_FILE: ' /x/tim.env ' })).toBe(
      '/x/tim.env'
    );
  });

  test('the tim boardflow.env file takes precedence over BOARD_ENV_FILE when it exists', async () => {
    const boardEnvFile = path.join(tempDir, 'board-env');
    await fs.writeFile(boardEnvFile, 'BOARD_URL=https://board-cli.example.com\n');
    process.env.BOARD_ENV_FILE = boardEnvFile;
    const timEnvFile = path.join(tempDir, 'tim-boardflow.env');
    process.env.TIM_BOARDFLOW_ENV_FILE = timEnvFile;

    // The tim file does not exist yet, so BOARD_ENV_FILE is used.
    expect(getBoardflowEnvFilePath()).toBe(boardEnvFile);
    expect((await getBoardflowCredentials())?.baseUrl).toBe('https://board-cli.example.com');

    await fs.writeFile(
      timEnvFile,
      'BOARD_URL=https://tim.example.com\nBOARD_CLIENT_ID=tim-id\nBOARD_CLIENT_SECRET=tim-secret\n'
    );
    expect(getBoardflowEnvFilePath()).toBe(timEnvFile);
    expect(await getBoardflowCredentials()).toEqual({
      baseUrl: 'https://tim.example.com',
      clientId: 'tim-id',
      clientSecret: 'tim-secret',
      devIdentity: undefined,
    });

    // The process environment still takes precedence over the file.
    process.env.BOARD_URL = 'http://localhost:5173';
    expect((await getBoardflowCredentials())?.baseUrl).toBe('http://localhost:5173');
  });

  test('applyTimBoardflowEnvFile sets BOARD_ENV_FILE only when the tim file exists', async () => {
    const timEnvFile = path.join(tempDir, 'tim-boardflow.env');
    const env: Record<string, string | undefined> = {
      TIM_BOARDFLOW_ENV_FILE: timEnvFile,
      BOARD_ENV_FILE: '/other/env',
    };

    expect(applyTimBoardflowEnvFile(env)).toBeUndefined();
    expect(env.BOARD_ENV_FILE).toBe('/other/env');

    await fs.writeFile(timEnvFile, 'BOARD_URL=https://tim.example.com\n');
    expect(applyTimBoardflowEnvFile(env)).toBe(timEnvFile);
    expect(env.BOARD_ENV_FILE).toBe(timEnvFile);
  });
});
