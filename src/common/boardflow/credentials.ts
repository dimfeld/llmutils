/**
 * Credentials for the Boardflow REST API.
 *
 * tim reads the same settings as the `board` CLI:
 * - `BOARD_URL` (required): the Boardflow origin, such as https://board.deviceflow.com
 * - `BOARD_CLIENT_ID` and `BOARD_CLIENT_SECRET`: the Cloudflare Access service token
 * - `BOARD_DEV_IDENTITY`: a development identity, for a local server only
 *
 * The settings come from the first of these sources that sets `BOARD_URL`:
 * 1. The `.env` file in the project's primary workspace (when a project is known)
 * 2. The process environment
 * 3. The file at `BOARD_ENV_FILE`, or `$XDG_CONFIG_HOME/boardflow/env`
 *    (default `~/.config/boardflow/env`), which `board setup` writes
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as dotenv from 'dotenv';
import { readDotEnvFromDirectory } from '../env.ts';
import { getDatabase } from '../../tim/db/database.ts';
import { getPrimaryWorkspacePath } from '../../tim/db/workspace.ts';

export interface BoardflowCredentials {
  /** The Boardflow origin, without a trailing slash. */
  baseUrl: string;
  clientId?: string;
  clientSecret?: string;
  devIdentity?: string;
}

type EnvSource = Record<string, string | undefined>;

/** Make credentials from a set of environment values, or return undefined if `BOARD_URL` is not set. */
export function boardflowCredentialsFromEnv(env: EnvSource): BoardflowCredentials | undefined {
  const baseUrl = env.BOARD_URL?.trim();
  if (!baseUrl) {
    return undefined;
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    clientId: env.BOARD_CLIENT_ID?.trim() || undefined,
    clientSecret: env.BOARD_CLIENT_SECRET?.trim() || undefined,
    devIdentity: env.BOARD_DEV_IDENTITY?.trim() || undefined,
  };
}

/** The path of the `board` CLI's env file. */
export function getBoardflowEnvFilePath(env: EnvSource = process.env): string {
  if (env.BOARD_ENV_FILE?.trim()) {
    return env.BOARD_ENV_FILE.trim();
  }

  const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(configHome, 'boardflow', 'env');
}

async function readBoardflowEnvFile(filePath: string): Promise<EnvSource | null> {
  try {
    return dotenv.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

async function readProjectEnv(projectId: number): Promise<EnvSource | null> {
  const primaryWorkspacePath = getPrimaryWorkspacePath(getDatabase(), projectId);
  if (!primaryWorkspacePath) {
    return null;
  }
  return readDotEnvFromDirectory(primaryWorkspacePath);
}

/** Find the Boardflow credentials, or return undefined if `BOARD_URL` is not set anywhere. */
export async function getBoardflowCredentials(
  projectId?: number
): Promise<BoardflowCredentials | undefined> {
  if (projectId !== undefined) {
    const projectEnv = await readProjectEnv(projectId);
    const fromProject = projectEnv ? boardflowCredentialsFromEnv(projectEnv) : undefined;
    if (fromProject) {
      return fromProject;
    }
  }

  const fromProcess = boardflowCredentialsFromEnv(process.env);
  if (fromProcess) {
    return fromProcess;
  }

  const fileEnv = await readBoardflowEnvFile(getBoardflowEnvFilePath());
  return fileEnv ? boardflowCredentialsFromEnv(fileEnv) : undefined;
}
